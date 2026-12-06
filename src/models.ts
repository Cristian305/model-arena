/** Models the arena can run, with list prices in USD per million tokens (Claude API, first-party). */
export interface ModelInfo {
  id: string;
  label: string;
  input: number;
  output: number;
  efforts: Effort[];
  defaultEffort: Effort;
}

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
const ALL: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

export const MODELS: ModelInfo[] = [
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', input: 4, output: 20, efforts: ALL, defaultEffort: 'medium' },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', input: 2, output: 10, efforts: ALL, defaultEffort: 'high' },
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', input: 0.1, output: 0.5, efforts: ALL, defaultEffort: 'medium' },
  { id: 'claude-fable-5-2', label: 'Claude Fable 5.2', input: 8, output: 40, efforts: ALL, defaultEffort: 'high' },
];

export const JUDGE_MODEL = 'claude-opus-5-5';

export function modelInfo(id: string): ModelInfo | undefined {
  return MODELS.find((m) => m.id === id);
}

export interface Usage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
}

/**
 * Cost of one call. Cache reads bill at 10% of the input rate and cache writes at 125%.
 * Haiku 5.5's listed price applies to prompts up to 100K tokens; beyond that it is 5x.
 */
export function costUSD(id: string, u: Usage): number {
  const m = modelInfo(id);
  if (!m) return 0;
  const read = u.cache_read_input_tokens ?? 0;
  const write = u.cache_creation_input_tokens ?? 0;
  const promptTokens = u.input_tokens + read + write;
  const scale = id === 'claude-haiku-5-5' && promptTokens > 100_000 ? 5 : 1;
  const input = (u.input_tokens + read * 0.1 + write * 1.25) * m.input * scale;
  return (input + u.output_tokens * m.output * scale) / 1_000_000;
}
