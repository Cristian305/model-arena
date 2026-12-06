import type { z } from 'zod';
import type { Usage } from '../config.ts';

export interface CallResult {
  /** null when the provider didn't report token usage. */
  usage: Usage | null;
  stopReason: string | null;
  /** Set when the model declined to answer. */
  refusal?: string;
}

export interface StreamRequest {
  model: string;
  prompt: string;
  effort: string | null;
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
