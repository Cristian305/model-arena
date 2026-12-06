import { z } from 'zod';
import type { Usage } from '../config.ts';
import { ProviderError, type CallResult, type DiscoveredModel, type JudgeRequest, type Provider, type StreamRequest } from './types.ts';

/*
  Any OpenAI-compatible Chat Completions API: OpenAI, Google Gemini, xAI, Mistral, DeepSeek, Groq,
  OpenRouter, Together, Ollama, LM Studio, vLLM, llama.cpp server and more. Plain fetch, no SDK.
*/

interface ChatChunk {
  choices?: { delta?: { content?: string | null; refusal?: string | null }; finish_reason?: string | null }[];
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

export function openaiProvider(opts: { label: string; baseURL: string; apiKey?: string; apiKeyEnv?: string }): Provider {
  const base = opts.baseURL.replace(/\/+$/, '');
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (opts.apiKey) headers.authorization = `Bearer ${opts.apiKey}`;

  async function call(pathname: string, init: RequestInit): Promise<Response> {
    let res: Response;
    try {
      res = await fetch(base + pathname, { ...init, headers });
    } catch (err) {
      if ((err as Error).name === 'AbortError' || (err as Error).name === 'TimeoutError') throw err;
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
    throw new ProviderError(`${opts.label}: ${why}${detail ? `: ${detail.slice(0, 300)}` : ''}`);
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
          messages: [{ role: 'user', content: req.prompt }],
        }),
      });
      if (!res.body) throw new ProviderError(`${opts.label}: empty response`);
      let usage: Usage | null = null;
      let stopReason: string | null = null;
      let refusal = '';
      for await (const data of sseData(res.body)) {
        let chunk: ChatChunk;
        try {
          chunk = JSON.parse(data) as ChatChunk;
        } catch {
          continue;
        }
        if (chunk.error) throw new ProviderError(`${opts.label}: ${chunk.error.message ?? 'stream error'}`);
        const choice = chunk.choices?.[0];
        if (choice?.delta?.content) onText(choice.delta.content);
        if (choice?.delta?.refusal) refusal += choice.delta.refusal;
        if (choice?.finish_reason) stopReason = choice.finish_reason;
        usage = usageOf(chunk.usage) ?? usage;
      }
      return { usage, stopReason, refusal: refusal || (stopReason === 'content_filter' ? 'Blocked by the provider\'s content filter.' : undefined) };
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
      const body = (await res.json()) as { choices?: { message?: { content?: string } }[]; usage?: ChatChunk['usage'] };
      const text = body.choices?.[0]?.message?.content ?? '';
      let parsed;
      try {
        parsed = req.schema.safeParse(extractJSON(text));
      } catch (err) {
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
