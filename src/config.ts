import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

/*
  Everything provider-specific lives in arena.config.json (or the file named by ARENA_CONFIG).
  API keys never go in that file: each provider names the environment variable that holds its key.
*/

const Price = z.number().nonnegative();

const ModelSchema = z.object({
  /** The model name the provider's API expects, e.g. "claude-opus-5-5" or "llama3.2:3b". */
  model: z.string().min(1),
  label: z.string().optional(),
  /** USD per million tokens. Leave out if unknown: cost then shows as unknown instead of a guess. */
  input: Price.optional(),
  output: Price.optional(),
  /** Reasoning-effort levels the model accepts (Anthropic `effort`, OpenAI-style `reasoning_effort`). */
  efforts: z.array(z.string()).optional(),
  defaultEffort: z.string().optional(),
  /** Some models bill more per token above a prompt size, e.g. { "over": 100000, "multiplier": 5 }. */
  longPrompt: z.object({ over: z.number(), multiplier: z.number() }).optional(),
});

const ProviderSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/, 'provider ids are lowercase letters, digits and dashes'),
  enabled: z.boolean().optional(),
  label: z.string().optional(),
  /** "anthropic" uses the Anthropic SDK; "openai" is any OpenAI-compatible Chat Completions API. */
  type: z.enum(['anthropic', 'openai']).default('openai'),
  baseURL: z.string().url().optional(),
  /** Name of the environment variable holding the API key. Omit for local servers that need none. */
  apiKeyEnv: z.string().optional(),
  /** Ask the provider's /models endpoint which models exist, and offer them alongside the pinned ones. */
  discover: z.boolean().default(false),
  /** Regular expressions over model names, applied to discovered models only. */
  include: z.string().optional(),
  exclude: z.string().optional(),
  /** Price used for models without their own, e.g. 0 for local models. */
  defaultPrice: z.object({ input: Price, output: Price }).optional(),
  models: z.array(ModelSchema).default([]),
});

/** An MCP server whose tools models can use: a local command (stdio) or a remote URL (streamable HTTP). */
const McpServerSchema = z
  .object({
    id: z.string().regex(/^[a-zA-Z0-9_-]+$/, 'MCP server ids are letters, digits, dashes and underscores'),
    label: z.string().optional(),
    command: z.string().optional(),
    args: z.array(z.string()).default([]),
    /** Extra environment for a local server. Values may use ${VAR} to read from your environment. */
    env: z.record(z.string(), z.string()).optional(),
    url: z.string().optional(),
    /** HTTP headers for a remote server, e.g. { "Authorization": "Bearer ${MY_TOKEN}" }. */
    headers: z.record(z.string(), z.string()).optional(),
    enabled: z.boolean().default(true),
  })
  .refine((s) => Boolean(s.command) !== Boolean(s.url), { message: 'give either "command" (local server) or "url" (remote server)' });

const ConfigSchema = z.object({
  /** Default judge, as "provider/model". The UI can pick another. */
  judge: z.string().optional(),
  providers: z.array(ProviderSchema).min(1),
  mcpServers: z.array(McpServerSchema).default([]),
});

export type ProviderConfig = z.infer<typeof ProviderSchema>;
export type McpServerConfig = z.infer<typeof McpServerSchema>;
export type Config = z.infer<typeof ConfigSchema>;

/** A model the arena can run, after merging config and discovery. `id` is "provider/model". */
export interface ArenaModel {
  id: string;
  provider: string;
  providerLabel: string;
  model: string;
  label: string;
  input: number | null;
  output: number | null;
  efforts: string[];
  defaultEffort: string | null;
  longPrompt?: { over: number; multiplier: number };
  pinned: boolean;
}

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.join(here, '..');

export function parseConfig(raw: unknown): Config {
  const res = ConfigSchema.safeParse(raw);
  if (!res.success) {
    const issues = res.error.issues.map((i) => `  ${i.path.join('.') || '(root)'}: ${i.message}`).join('\n');
    throw new Error(`Invalid arena config:\n${issues}`);
  }
  const ids = new Set<string>();
  for (const p of res.data.providers) {
    if (ids.has(p.id)) throw new Error(`Invalid arena config: provider id "${p.id}" is used twice`);
    ids.add(p.id);
  }
  return res.data;
}

export function loadConfig(file = process.env.ARENA_CONFIG ?? path.join(ROOT, 'arena.config.json')): Config {
  return parseConfig(JSON.parse(readFileSync(file, 'utf8')));
}

export function apiKey(p: ProviderConfig): string | undefined {
  return p.apiKeyEnv ? process.env[p.apiKeyEnv] || undefined : undefined;
}

export function pinnedModel(p: ProviderConfig, m: ProviderConfig['models'][number]): ArenaModel {
  return {
    id: `${p.id}/${m.model}`,
    provider: p.id,
    providerLabel: p.label ?? p.id,
    model: m.model,
    label: m.label ?? m.model,
    input: m.input ?? p.defaultPrice?.input ?? null,
    output: m.output ?? p.defaultPrice?.output ?? null,
    efforts: m.efforts ?? [],
    defaultEffort: m.defaultEffort ?? m.efforts?.[0] ?? null,
    longPrompt: m.longPrompt,
    pinned: true,
  };
}

/** A contestant is a model plus an optional effort; this key identifies it in verdicts and the leaderboard. */
export function contestantKey(id: string, effort: string | null): string {
  return effort ? `${id}#${effort}` : id;
}

export interface Usage {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
}

/**
 * Cost of one call in USD, or null when the model's price isn't known.
 * Cache reads bill at 10% of the input rate and cache writes at 125% (Anthropic's rates; other
 * providers fold cached tokens into `input`).
 */
export function costUSD(m: Pick<ArenaModel, 'input' | 'output' | 'longPrompt'> | undefined, u: Usage): number | null {
  if (!m || m.input == null || m.output == null) return null;
  const read = u.cacheRead ?? 0;
  const write = u.cacheWrite ?? 0;
  const scale = m.longPrompt && u.input + read + write > m.longPrompt.over ? m.longPrompt.multiplier : 1;
  const input = (u.input + read * 0.1 + write * 1.25) * m.input * scale;
  return (input + u.output * m.output * scale) / 1_000_000;
}
