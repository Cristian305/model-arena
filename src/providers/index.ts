import { apiKey, pinnedModel, type ArenaModel, type Config, type ProviderConfig } from '../config.ts';
import { anthropicProvider } from './anthropic.ts';
import { openaiProvider } from './openai.ts';
import { ProviderError, type Provider } from './types.ts';

export interface ProviderStatus {
  id: string;
  label: string;
  /** ready: usable. no-key: its API key variable isn't set. unreachable: model discovery failed. */
  status: 'ready' | 'no-key' | 'unreachable';
  apiKeyEnv?: string;
  note?: string;
}

export interface Catalog {
  providers: ProviderStatus[];
  models: ArenaModel[];
}

const DISCOVERY_TTL_MS = 10 * 60 * 1000;

export class Registry {
  private clients = new Map<string, Provider>();
  private catalog: Catalog | null = null;
  private loadedAt = 0;
  private loading: Promise<Catalog> | null = null;

  /** With `mock` set, every provider is the demo provider and only pinned models are offered. */
  private config: Config;
  private mock: Provider | null;

  constructor(config: Config, mock: Provider | null = null) {
    this.config = { ...config, providers: config.providers.filter((p) => p.enabled !== false) };
    this.mock = mock;
  }

  private label(p: ProviderConfig) {
    return p.label ?? p.id;
  }

  /** Cloud providers need their key; Anthropic may also use an `ant auth login` profile; local servers need none. */
  private hasCredentials(p: ProviderConfig) {
    if (p.id === 'cheaper-inference') return Boolean(this.mock || apiKey(p)?.trim());
    return Boolean(this.mock) || !p.apiKeyEnv || Boolean(apiKey(p)) || p.type === 'anthropic';
  }

  client(providerId: string): Provider {
    const cached = this.clients.get(providerId);
    if (cached) return cached;
    const p = this.config.providers.find((x) => x.id === providerId);
    if (!p) throw new Error(`Unknown provider: ${providerId}`);
    if (this.mock) return this.mock;
    const common = { label: this.label(p), apiKey: apiKey(p), apiKeyEnv: p.apiKeyEnv };
    const cheaperInference = p.id === 'cheaper-inference';
    if (cheaperInference) {
      common.apiKey = common.apiKey?.trim();
      if (p.type !== 'openai' || p.baseURL !== 'https://api.cheaperinference.com/v1' ||
          p.apiKeyEnv !== 'CHEAPER_INFERENCE_API_KEY' || !common.apiKey) {
        throw new ProviderError('Cheaper Inference: check the preset URL and CHEAPER_INFERENCE_API_KEY.');
      }
    }
    let client: Provider;
    if (p.type === 'anthropic') client = anthropicProvider({ ...common, baseURL: p.baseURL });
    else {
      if (!p.baseURL) throw new Error(`Provider "${p.id}" needs a baseURL`);
      client = openaiProvider({ ...common, baseURL: p.baseURL, cheaperInference });
    }
    this.clients.set(providerId, client);
    return client;
  }

  /** Pinned models plus, for providers with `discover: true`, whatever their /models endpoint lists. */
  async models(refresh = false): Promise<Catalog> {
    if (!refresh && this.catalog && Date.now() - this.loadedAt < DISCOVERY_TTL_MS) return this.catalog;
    this.loading ??= this.build().finally(() => (this.loading = null));
    return this.loading;
  }

  private async build(): Promise<Catalog> {
    const results = await Promise.all(this.config.providers.map((p) => this.buildProvider(p)));
    this.catalog = { providers: results.map((r) => r.status), models: results.flatMap((r) => r.models) };
    this.loadedAt = Date.now();
    return this.catalog;
  }

  private async buildProvider(p: ProviderConfig): Promise<{ status: ProviderStatus; models: ArenaModel[] }> {
    const base = { id: p.id, label: this.label(p), apiKeyEnv: p.apiKeyEnv };
    if (!this.hasCredentials(p)) return { status: { ...base, status: 'no-key', note: `Set ${p.apiKeyEnv} to enable` }, models: [] };

    const models = p.models.map((m) => pinnedModel(p, m));
    if (!p.discover || this.mock) {
      // In demo mode, give discover-only providers one sample model so they can be tried too.
      if (this.mock && !models.length) models.push(pinnedModel(p, { model: `${p.id}-demo-model`, label: `${this.label(p)} demo model`, input: 0, output: 0 }));
      return { status: { ...base, status: 'ready' }, models };
    }

    const client = this.client(p.id);
    try {
      const found = (await client.listModels?.()) ?? [];
      const include = p.include ? new RegExp(p.include, 'i') : null;
      const exclude = p.exclude ? new RegExp(p.exclude, 'i') : null;
      const seen = new Set(models.map((m) => m.model));
      for (const d of found.sort((a, b) => a.model.localeCompare(b.model))) {
        if (seen.has(d.model) || (include && !include.test(d.model)) || (exclude && exclude.test(d.model))) continue;
        seen.add(d.model);
        models.push({
          id: `${p.id}/${d.model}`,
          provider: p.id,
          providerLabel: this.label(p),
          model: d.model,
          label: d.label ?? d.model,
          input: d.input ?? p.defaultPrice?.input ?? null,
          output: d.output ?? p.defaultPrice?.output ?? null,
          efforts: [],
          defaultEffort: null,
          pinned: false,
        });
      }
      return { status: { ...base, status: 'ready' }, models };
    } catch (err) {
      const note = (err as Error).message;
      // A provider with pinned models is still usable when its model list can't be fetched.
      return { status: { ...base, status: models.length ? 'ready' : 'unreachable', note }, models };
    }
  }

  async find(id: string): Promise<ArenaModel | undefined> {
    return (await this.models()).models.find((m) => m.id === id);
  }

  get defaultJudge() {
    return this.config.judge;
  }
}
