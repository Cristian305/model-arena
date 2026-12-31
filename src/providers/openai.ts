import { z } from 'zod';
import type { Usage } from '../config.ts';
import { ProviderError, type CallResult, type DiscoveredModel, type JudgeRequest, type Provider, type StreamRequest, type ToolCall, type ToolSpec, type Turn } from './types.ts';

/*
  Any OpenAI-compatible Chat Completions API: OpenAI, Google Gemini, xAI, Mistral, DeepSeek, Groq,
  OpenRouter, Together, Ollama, LM Studio, vLLM, llama.cpp server and more. Plain fetch, no SDK.
*/

interface ToolCallDelta {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string };
}

interface ChatChunk {
  choices?: { delta?: { content?: string | null; refusal?: string | null; tool_calls?: ToolCallDelta[] | null }; finish_reason?: string | null }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number } | null;
  error?: { message?: string };
}

function usageOf(u: ChatChunk['usage']): Usage | null {
  if (!u || u.prompt_tokens == null || u.completion_tokens == null) return null;
  return { input: u.prompt_tokens, output: u.completion_tokens };
}

/** Splits a server-sent-events body into the JSON payloads of its `data:` lines. */
export async function* sseData(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const dec = new TextDecoder();
  let buf = '';
  for await (const chunk of body) {
    buf += dec.decode(chunk, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).replace(/\r$/, '');
      buf = buf.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data && data !== '[DONE]') yield data;
    }
  }
  const rest = buf.trim();
  if (rest.startsWith('data:') && rest.slice(5).trim() !== '[DONE]') yield rest.slice(5).trim();
}

/** Pulls the first JSON object out of a reply that may wrap it in prose or a code fence. */
export function extractJSON(text: string): unknown {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const src = fenced ? fenced[1] : text;
  const start = src.indexOf('{');
  const end = src.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('no JSON object in reply');
  return JSON.parse(src.slice(start, end + 1));
}

export function toOpenAITools(tools: ToolSpec[]) {
  return tools.map((t) => ({ type: 'function' as const, function: { name: t.name, description: t.description, parameters: t.inputSchema } }));
}

/** The conversation in Chat Completions form: the prompt, then assistant tool calls and their results. */
export function toOpenAIMessages(prompt: string, turns: Turn[] = []): Record<string, unknown>[] {
  const messages: Record<string, unknown>[] = [{ role: 'user', content: prompt }];
  for (const t of turns) {
    if (t.role === 'assistant') {
      messages.push({
        role: 'assistant',
        content: t.text || null,
        ...(t.toolCalls.length
          ? { tool_calls: t.toolCalls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args) } })) }
          : {}),
      });
    } else {
      for (const r of t.results) messages.push({ role: 'tool', tool_call_id: r.id, content: r.isError ? `Error: ${r.content}` : r.content });
    }
  }
  return messages;
}

/** Tool calls arrive in pieces across chunks, keyed by index; this joins them back up. */
export class ToolCallAssembler {
  private parts = new Map<number, { id?: string; name: string; args: string }>();

  add(deltas: ToolCallDelta[]) {
    for (const [i, d] of deltas.entries()) {
      const index = d.index ?? i;
      const p = this.parts.get(index) ?? { name: '', args: '' };
      if (d.id) p.id = d.id;
      if (d.function?.name) p.name += d.function.name;
      if (d.function?.arguments) p.args += d.function.arguments;
      this.parts.set(index, p);
    }
  }

  calls(): ToolCall[] {
    return [...this.parts.entries()]
      .sort(([a], [b]) => a - b)
      .map(([index, p]) => {
        let args: Record<string, unknown> = {};
        try {
          const parsed = p.args.trim() ? JSON.parse(p.args) : {};
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed;
        } catch {
          // Leave args empty; the tool will report what's missing and the model can retry.
        }
        return { id: p.id ?? `call_${index}`, name: p.name, args };
      });
  }
}

export function openaiProvider(opts: { label: string; baseURL: string; apiKey?: string; apiKeyEnv?: string; cheaperInference?: boolean }): Provider {
  const base = opts.baseURL.replace(/\/+$/, '');
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (opts.apiKey) headers.authorization = `Bearer ${opts.apiKey}`;
  if (opts.cheaperInference) {
    // Keep both contestants and judges on the requested model during comparisons.
    headers['x-ci-model-lock'] = '1';
    headers['x-ci-techniques'] = 'off';
  }

  async function call(pathname: string, init: RequestInit): Promise<Response> {
    let res: Response;
    try {
      res = await fetch(base + pathname, { ...init, headers, ...(opts.cheaperInference ? { redirect: 'error' } : {}) });
    } catch (err) {
      if ((err as Error).name === 'AbortError' || (err as Error).name === 'TimeoutError') throw err;
      if (opts.cheaperInference) throw new ProviderError(`${opts.label}: could not reach the API.`);
      throw new ProviderError(`${opts.label}: could not reach ${base} (${(err as Error).message}). Is it running?`);
    }
    if (res.ok) return res;
    let detail = '';
    try {
      const j = (await res.json()) as { error?: { message?: string } | string; message?: string };
      detail = typeof j.error === 'string' ? j.error : (j.error?.message ?? j.message ?? '');
    } catch {
      /* body wasn't JSON */
    }
    const why =
      res.status === 401 ? `bad or missing API key${opts.apiKeyEnv ? ` (check ${opts.apiKeyEnv})` : ''}` :
      res.status === 403 ? 'this key does not have access to this model' :
      res.status === 404 ? 'model or endpoint not found' :
      res.status === 429 ? 'rate limited or out of credit' :
      `HTTP ${res.status}`;
    throw new ProviderError(`${opts.label}: ${why}${detail && !opts.cheaperInference ? `: ${detail.slice(0, 300)}` : ''}`);
  }

  return {
    async stream(req: StreamRequest, onText): Promise<CallResult> {
      const res = await call('/chat/completions', {
        method: 'POST',
        signal: req.signal,
        body: JSON.stringify({
          model: req.model,
          stream: true,
          stream_options: { include_usage: true },
          ...(req.effort ? { reasoning_effort: req.effort } : {}),
          ...(req.tools?.length ? { tools: toOpenAITools(req.tools) } : {}),
          messages: toOpenAIMessages(req.prompt, req.turns),
        }),
      });
      if (!res.body) throw new ProviderError(`${opts.label}: empty response`);
      let usage: Usage | null = null;
      let stopReason: string | null = null;
      let refusal = '';
      let text = '';
      const assembler = new ToolCallAssembler();
      for await (const data of sseData(res.body)) {
        let chunk: ChatChunk;
        try {
          chunk = JSON.parse(data) as ChatChunk;
        } catch {
          continue;
        }
        if (chunk.error) throw new ProviderError(`${opts.label}: ${opts.cheaperInference ? 'stream error' : chunk.error.message ?? 'stream error'}`);
        const choice = chunk.choices?.[0];
        if (choice?.delta?.content) {
          text += choice.delta.content;
          onText(choice.delta.content);
        }
        if (choice?.delta?.refusal) refusal += choice.delta.refusal;
        if (choice?.delta?.tool_calls) assembler.add(choice.delta.tool_calls);
        if (choice?.finish_reason) stopReason = choice.finish_reason;
        usage = usageOf(chunk.usage) ?? usage;
      }
      const toolCalls = assembler.calls().filter((c) => c.name);
      return {
        usage,
        stopReason,
        refusal: refusal || (stopReason === 'content_filter' ? 'Blocked by the provider\'s content filter.' : undefined),
        toolCalls,
        assistant: toolCalls.length ? { role: 'assistant', text, toolCalls } : undefined,
      };
    },

    async judge<T>(req: JudgeRequest<T>) {
      // Not every compatible server supports strict JSON-schema output, so the schema goes in the
      // prompt and the reply is validated here instead.
      const schema = JSON.stringify(z.toJSONSchema(req.schema));
      const res = await call('/chat/completions', {
        method: 'POST',
        signal: req.signal,
        body: JSON.stringify({
          model: req.model,
          messages: [
            { role: 'system', content: `${req.system}\n\nReply with only a JSON object matching this JSON Schema, no other text:\n${schema}` },
            { role: 'user', content: req.prompt },
          ],
        }),
      });
      let body: { choices?: { message?: { content?: string } }[]; usage?: ChatChunk['usage'] };
      let parsed;
      try {
        body = await res.json();
        parsed = req.schema.safeParse(extractJSON(body.choices?.[0]?.message?.content ?? ''));
      } catch (err) {
        if (opts.cheaperInference) throw new ProviderError(`${opts.label}: the judge's reply was not valid JSON.`);
        throw new ProviderError(`${opts.label}: the judge's reply was not valid JSON (${(err as Error).message}).`);
      }
      if (!parsed.success) throw new ProviderError(`${opts.label}: the judge's verdict did not match the expected shape.`);
      return { value: parsed.data, usage: usageOf(body.usage) };
    },

    async listModels(): Promise<DiscoveredModel[]> {
      const res = await call('/models', { signal: AbortSignal.timeout(5000) });
      const body = (await res.json()) as unknown;
      // Most servers return { data: [...] }; a few (Together) return a bare array.
      const list = (Array.isArray(body) ? body : ((body as { data?: unknown[] }).data ?? [])) as {
        id?: string;
        name?: string;
        display_name?: string;
        pricing?: { prompt?: string; completion?: string };
      }[];
      return list
        .filter((m) => typeof m.id === 'string')
        .map((m) => {
          // OpenRouter publishes USD per token; convert to per million.
          const pin = Number(m.pricing?.prompt);
          const pout = Number(m.pricing?.completion);
          const priced = m.pricing && Number.isFinite(pin) && Number.isFinite(pout) && pin >= 0 && pout >= 0;
          return {
            model: m.id!.replace(/^models\//, ''), // Gemini lists "models/gemini-..."
            label: m.name ?? m.display_name,
            ...(priced ? { input: pin * 1e6, output: pout * 1e6 } : {}),
          };
        });
    },
  };
}
