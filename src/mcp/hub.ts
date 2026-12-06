import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { McpServerConfig } from '../config.ts';
import type { ToolSpec } from '../providers/types.ts';

/*
  Connects to the MCP servers in arena.config.json and turns their tools into ToolSpecs that any
  provider can offer to a model. Tool names are prefixed with the server id ("demo__calculator")
  so two servers can't collide, and kept within the 64-character limit most APIs enforce.
*/

export interface McpTool extends ToolSpec {
  server: string;
  tool: string;
}

export interface McpStatus {
  id: string;
  label: string;
  status: 'ready' | 'error';
  tools: string[];
  error?: string;
}

export interface ToolOutcome {
  content: string;
  isError: boolean;
}

const MAX_RESULT_CHARS = 20_000;

/** Replaces ${VAR} with the environment variable's value, so secrets stay out of the config file. */
export function expandEnv(value: string, env: NodeJS.ProcessEnv = process.env): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name: string) => env[name] ?? '');
}

export function toolName(server: string, tool: string): string {
  return `${server}__${tool}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
}

interface ContentItem {
  type: string;
  text?: string;
  mimeType?: string;
  resource?: { uri?: string; text?: string };
}

/** A tool result: current servers send `content`; very old ones send `toolResult`. */
type ToolCallResult = { content?: unknown; structuredContent?: unknown; toolResult?: unknown };

/** Flattens an MCP tool result into text a model can read. */
export function resultText(result: ToolCallResult): string {
  if (result.content === undefined && result.toolResult !== undefined) return JSON.stringify(result.toolResult);
  const items = Array.isArray(result.content) ? (result.content as ContentItem[]) : [];
  const parts = items.map((c) => {
    if (c.type === 'text') return c.text ?? '';
    if (c.type === 'image' || c.type === 'audio') return `[${c.type} ${c.mimeType ?? ''}]`.trim();
    if (c.type === 'resource') return c.resource?.text ?? `[resource ${c.resource?.uri ?? ''}]`;
    return JSON.stringify(c);
  });
  let text = parts.join('\n');
  if (!text && result.structuredContent !== undefined) text = JSON.stringify(result.structuredContent);
  return text.length > MAX_RESULT_CHARS ? `${text.slice(0, MAX_RESULT_CHARS)}\n[truncated: ${text.length} characters in total]` : text;
}

interface Connection {
  config: McpServerConfig;
  client: Client | null;
  status: McpStatus;
}

export class McpHub {
  private connections: Connection[] = [];
  private toolIndex = new Map<string, McpTool>();
  private starting: Promise<void> | null = null;
  private servers: McpServerConfig[];
  private cwd: string;
  private callTimeoutMs: number;

  constructor(servers: McpServerConfig[], opts: { cwd: string; callTimeoutMs?: number }) {
    this.servers = servers.filter((s) => s.enabled);
    this.cwd = opts.cwd;
    this.callTimeoutMs = opts.callTimeoutMs ?? 60_000;
  }

  /** Connects to every server once. Safe to call repeatedly; a server that fails is reported, not thrown. */
  start(): Promise<void> {
    this.starting ??= Promise.all(this.servers.map((s) => this.connect(s))).then((conns) => {
      this.connections = conns;
    });
    return this.starting;
  }

  private async connect(config: McpServerConfig): Promise<Connection> {
    const label = config.label ?? config.id;
    const client = new Client({ name: 'model-arena', version: '1.0.0' });
    let stderr = '';
    try {
      if (config.url) {
        const headers = Object.fromEntries(Object.entries(config.headers ?? {}).map(([k, v]) => [k, expandEnv(v)]));
        await client.connect(new StreamableHTTPClientTransport(new URL(expandEnv(config.url)), { requestInit: { headers } }));
      } else {
        const transport = new StdioClientTransport({
          command: expandEnv(config.command!),
          args: config.args.map((a) => expandEnv(a)),
          // Only a safe default environment (PATH, HOME…) plus what the config passes explicitly:
          // API keys for model providers are not handed to tool servers.
          env: { ...getDefaultEnvironment(), ...Object.fromEntries(Object.entries(config.env ?? {}).map(([k, v]) => [k, expandEnv(v)])) },
          cwd: this.cwd,
          stderr: 'pipe',
        });
        transport.stderr?.on('data', (d: Buffer) => (stderr = (stderr + d.toString()).slice(-2000)));
        await client.connect(transport);
      }
      const tools: McpTool[] = [];
      let cursor: string | undefined;
      do {
        const page = await client.listTools(cursor ? { cursor } : undefined);
        for (const t of page.tools) {
          tools.push({
            name: toolName(config.id, t.name),
            server: config.id,
            tool: t.name,
            description: t.description ?? t.title ?? t.name,
            inputSchema: (t.inputSchema ?? { type: 'object', properties: {} }) as Record<string, unknown>,
          });
        }
        cursor = page.nextCursor;
      } while (cursor);
      for (const t of tools) this.toolIndex.set(t.name, t);
      return { config, client, status: { id: config.id, label, status: 'ready', tools: tools.map((t) => t.tool) } };
    } catch (err) {
      await client.close().catch(() => {});
      const detail = stderr.trim().split('\n').slice(-3).join(' ');
      return { config, client: null, status: { id: config.id, label, status: 'error', tools: [], error: `${(err as Error).message}${detail ? ` (${detail})` : ''}` } };
    }
  }

  status(): McpStatus[] {
    return this.connections.map((c) => c.status);
  }

  tools(): McpTool[] {
    return [...this.toolIndex.values()];
  }

  /** Calls a tool by its prefixed name. Errors come back as an error result so the model can react. */
  async call(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolOutcome> {
    const tool = this.toolIndex.get(name);
    const conn = tool && this.connections.find((c) => c.config.id === tool.server);
    if (!tool || !conn?.client) return { content: `Error: unknown tool "${name}"`, isError: true };
    try {
      const result = await conn.client.callTool({ name: tool.tool, arguments: args }, undefined, { signal, timeout: this.callTimeoutMs });
      return { content: resultText(result as ToolCallResult), isError: Boolean(result.isError) };
    } catch (err) {
      return { content: `Error: ${(err as Error).message}`, isError: true };
    }
  }

  async close(): Promise<void> {
    await Promise.all(this.connections.map((c) => c.client?.close().catch(() => {})));
  }
}
