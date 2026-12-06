import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import type { Usage } from '../config.ts';
import { ProviderError, type CallResult, type DiscoveredModel, type JudgeRequest, type Provider, type StreamRequest, type ToolCall, type ToolSpec, type Turn } from './types.ts';

type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

function usageOf(u: { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null }): Usage {
  return { input: u.input_tokens, output: u.output_tokens, cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0 };
}

function describe(err: unknown, label: string, keyEnv?: string): Error {
  if (err instanceof Anthropic.AuthenticationError) return new ProviderError(`${label}: not signed in. Set ${keyEnv ?? 'ANTHROPIC_API_KEY'} or run \`ant auth login\`.`);
  if (err instanceof Anthropic.PermissionDeniedError) return new ProviderError(`${label}: this account does not have access to this model.`);
  if (err instanceof Anthropic.NotFoundError) return new ProviderError(`${label}: model not found for this account.`);
  if (err instanceof Anthropic.RateLimitError) return new ProviderError(`${label}: rate limited. Try again in a moment.`);
  if (err instanceof Anthropic.BadRequestError) return new ProviderError(`${label}: bad request: ${err.message}`);
  if (err instanceof Anthropic.APIError) return new ProviderError(`${label}: API error ${err.status ?? ''}: ${err.message}`);
  return err instanceof Error ? err : new Error(String(err));
}

export function toAnthropicTools(tools: ToolSpec[]): Anthropic.Tool[] {
  return tools.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: { ...t.inputSchema, type: 'object' } as Anthropic.Tool.InputSchema,
  }));
}

/**
 * Converts the response's content blocks back into request blocks. Thinking blocks must be passed
 * back unchanged (with their signatures) when continuing after a tool call.
 */
function toParams(content: Anthropic.ContentBlock[]): Anthropic.ContentBlockParam[] {
  const out: Anthropic.ContentBlockParam[] = [];
  for (const b of content) {
    if (b.type === 'text') out.push({ type: 'text', text: b.text });
    else if (b.type === 'thinking') out.push({ type: 'thinking', thinking: b.thinking, signature: b.signature });
    else if (b.type === 'redacted_thinking') out.push({ type: 'redacted_thinking', data: b.data });
    else if (b.type === 'tool_use') out.push({ type: 'tool_use', id: b.id, name: b.name, input: b.input });
  }
  return out;
}

/** The conversation: the user's prompt, then any assistant and tool turns from earlier steps. */
export function toAnthropicMessages(prompt: string, turns: Turn[] = []): Anthropic.MessageParam[] {
  const messages: Anthropic.MessageParam[] = [{ role: 'user', content: prompt }];
  for (const t of turns) {
    if (t.role === 'assistant') {
      const content = (t.raw as Anthropic.ContentBlockParam[] | undefined) ?? [
        ...(t.text ? [{ type: 'text' as const, text: t.text }] : []),
        ...t.toolCalls.map((c) => ({ type: 'tool_use' as const, id: c.id, name: c.name, input: c.args })),
      ];
      messages.push({ role: 'assistant', content });
    } else {
      messages.push({
        role: 'user',
        content: t.results.map((r) => ({ type: 'tool_result' as const, tool_use_id: r.id, content: r.content, is_error: r.isError })),
      });
    }
  }
  return messages;
}

export function anthropicProvider(opts: { label: string; apiKey?: string; apiKeyEnv?: string; baseURL?: string }): Provider {
  // With no key given, the SDK falls back to ANTHROPIC_API_KEY or an `ant auth login` profile.
  const client = new Anthropic({ ...(opts.apiKey ? { apiKey: opts.apiKey } : {}), ...(opts.baseURL ? { baseURL: opts.baseURL } : {}) });

  return {
    async stream(req: StreamRequest, onText): Promise<CallResult> {
      try {
        // No refusal fallback on purpose: a fallback would silently answer with a different model,
        // which defeats a side-by-side comparison. A refusal is shown as that model's result instead.
        const stream = client.messages.stream(
          {
            model: req.model,
            max_tokens: 64000,
            ...(req.effort ? { output_config: { effort: req.effort as Effort } } : {}),
            ...(req.tools?.length ? { tools: toAnthropicTools(req.tools) } : {}),
            messages: toAnthropicMessages(req.prompt, req.turns),
          },
          { signal: req.signal },
        );
        for await (const event of stream) {
          if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') onText(event.delta.text);
        }
        const final = await stream.finalMessage();
        const refusal = final.stop_reason === 'refusal' ? (final.stop_details?.explanation ?? 'The model declined this prompt.') : undefined;
        const toolCalls: ToolCall[] = final.content.flatMap((b) => (b.type === 'tool_use' ? [{ id: b.id, name: b.name, args: (b.input ?? {}) as Record<string, unknown> }] : []));
        const text = final.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('');
        return {
          usage: usageOf(final.usage),
          stopReason: final.stop_reason,
          refusal,
          toolCalls,
          assistant: toolCalls.length ? { role: 'assistant', text, toolCalls, raw: toParams(final.content) } : undefined,
        };
      } catch (err) {
        throw describe(err, opts.label, opts.apiKeyEnv);
      }
    },

    async judge<T>(req: JudgeRequest<T>) {
      try {
        const res = await client.messages.parse(
          {
            model: req.model,
            max_tokens: 16000,
            output_config: { format: zodOutputFormat(req.schema) },
            system: req.system,
            messages: [{ role: 'user', content: req.prompt }],
          },
          { signal: req.signal },
        );
        if (res.parsed_output == null) throw new ProviderError(`${opts.label}: the judge returned no verdict.`);
        return { value: res.parsed_output as T, usage: usageOf(res.usage) };
      } catch (err) {
        throw describe(err, opts.label, opts.apiKeyEnv);
      }
    },

    async listModels(): Promise<DiscoveredModel[]> {
      const out: DiscoveredModel[] = [];
      for await (const m of client.models.list()) out.push({ model: m.id, label: m.display_name });
      return out;
    },
  };
}
