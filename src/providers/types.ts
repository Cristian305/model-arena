import type { z } from 'zod';
import type { Usage } from '../config.ts';

/** A tool the model may call, described by a JSON Schema for its arguments. */
export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface ToolResult {
  id: string;
  name: string;
  content: string;
  isError: boolean;
}

/**
 * The turns after the first user prompt in a tool-using conversation, in a provider-neutral form.
 * `raw` carries the provider's own copy of an assistant turn (e.g. Anthropic thinking blocks) so it
 * can be sent back unchanged.
 */
export type Turn =
  | { role: 'assistant'; text: string; toolCalls: ToolCall[]; raw?: unknown }
  | { role: 'tool'; results: ToolResult[] };

export interface CallResult {
  /** null when the provider didn't report token usage. */
  usage: Usage | null;
  stopReason: string | null;
  /** Set when the model declined to answer. */
  refusal?: string;
  /** Tools the model wants to call before it can finish. */
  toolCalls?: ToolCall[];
  /** The assistant turn to append to the conversation when continuing after tool calls. */
  assistant?: Extract<Turn, { role: 'assistant' }>;
}

export interface StreamRequest {
  model: string;
  prompt: string;
  effort: string | null;
  /** Earlier assistant and tool turns, when continuing a tool-using conversation. */
  turns?: Turn[];
  tools?: ToolSpec[];
  signal?: AbortSignal;
}

export interface JudgeRequest<T> {
  model: string;
  system: string;
  prompt: string;
  schema: z.ZodType<T>;
  signal?: AbortSignal;
}

/** What the arena needs from a provider. Add a new API style by implementing this. */
export interface Provider {
  /** Streams the answer, calling onText for each piece of visible answer text. */
  stream(req: StreamRequest, onText: (text: string) => void): Promise<CallResult>;
  /** Returns a value matching the schema, used by the blind judge. */
  judge<T>(req: JudgeRequest<T>): Promise<{ value: T; usage: Usage | null }>;
  /** Model names the provider offers, for providers with `discover: true`. */
  listModels?(): Promise<DiscoveredModel[]>;
}

export interface DiscoveredModel {
  model: string;
  label?: string;
  /** USD per million tokens, when the provider publishes it (OpenRouter does). */
  input?: number;
  output?: number;
}

/** An error with a message that is safe and useful to show in the UI. */
export class ProviderError extends Error {}
