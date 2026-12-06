import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { runRound, type ArenaEvent, type Contestant, type Verdict } from './arena.ts';
import { ROOT, contestantKey, loadConfig, type ArenaModel } from './config.ts';
import { mockProvider } from './mock.ts';
import { Registry } from './providers/index.ts';

const PUBLIC = path.join(ROOT, 'public');
const RUNS = path.join(ROOT, 'data', 'runs.jsonl');
const PORT = Number(process.env.PORT ?? 5180);
const HOST = process.env.HOST ?? '127.0.0.1';
const MOCK = process.env.MOCK === '1';
const MAX_CONTESTANTS = 4;

// API keys come from the environment (or .env); never from the browser.
const registry = new Registry(loadConfig(), MOCK ? mockProvider : null);

interface Run {
  at: string;
  prompt: string;
  contestants: string[]; // contestant keys: "provider/model" or "provider/model#effort"
  judge: string | null;
  winner: string | null;
}

async function readRuns(): Promise<Run[]> {
  try {
    return (await readFile(RUNS, 'utf8'))
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Run)
      .filter((r) => Array.isArray(r.contestants) && r.contestants.every((c) => typeof c === 'string'));
  } catch {
    return [];
  }
}

/** Wins per contestant across judged rounds. */
async function leaderboard() {
  const rows = new Map<string, { key: string; wins: number; rounds: number }>();
  for (const run of await readRuns()) {
    if (!run.winner) continue;
    for (const key of new Set(run.contestants)) {
      const row = rows.get(key) ?? { key, wins: 0, rounds: 0 };
      row.rounds++;
      if (run.winner === key) row.wins++;
      rows.set(key, row);
    }
  }
  return [...rows.values()].sort((a, b) => b.wins / b.rounds - a.wins / a.rounds || b.rounds - a.rounds);
}

async function body(req: IncomingMessage): Promise<unknown> {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 200_000) throw new Error('Request too large');
  }
  return JSON.parse(raw);
}

async function parseRound(input: unknown): Promise<{ prompt: string; contestants: Contestant[]; judge: ArenaModel | null }> {
  const o = input as { prompt?: unknown; contestants?: unknown; judge?: unknown };
  if (typeof o.prompt !== 'string' || !o.prompt.trim()) throw new Error('Write a prompt first.');
  if (!Array.isArray(o.contestants) || o.contestants.length < 1 || o.contestants.length > MAX_CONTESTANTS) {
    throw new Error(`Pick one to ${MAX_CONTESTANTS} models.`);
  }
  const contestants: Contestant[] = [];
  for (const c of o.contestants as { model?: unknown; effort?: unknown }[]) {
    const model = typeof c.model === 'string' ? await registry.find(c.model) : undefined;
    if (!model) throw new Error(`Unknown or unavailable model: ${String(c.model)}`);
    const effort = model.efforts.includes(c.effort as string) ? (c.effort as string) : model.defaultEffort;
    contestants.push({ model, effort });
  }
  let judge: ArenaModel | null = null;
  if (typeof o.judge === 'string' && o.judge) {
    judge = (await registry.find(o.judge)) ?? null;
    if (!judge) throw new Error(`Unknown or unavailable judge model: ${o.judge}`);
  }
  return { prompt: o.prompt.slice(0, 20_000), contestants, judge };
}

async function handleRound(req: IncomingMessage, res: ServerResponse) {
  let round;
  try {
    round = await parseRound(await body(req));
  } catch (err) {
    res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: (err as Error).message }));
    return;
  }
  // Stop paying for answers nobody will see when the browser goes away mid-round.
  const abort = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) abort.abort();
  });

  // Server-sent events: one JSON event per message as each model streams
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  let verdict: Verdict | null = null;
  const emit = (e: ArenaEvent) => {
    if (e.type === 'verdict') verdict = e.verdict;
    if (!res.writableEnded) res.write(`data: ${JSON.stringify(e)}\n\n`);
  };
  await runRound((id) => registry.client(id), round.prompt, round.contestants, round.judge, emit, abort.signal);
  res.end();
  if (abort.signal.aborted) return;

  const v = verdict as Verdict | null;
  const run: Run = {
    at: new Date().toISOString(),
    prompt: round.prompt,
    contestants: round.contestants.map((c) => contestantKey(c.model.id, c.effort)),
    judge: round.judge?.id ?? null,
    winner: v ? (v.labels[v.winner] ?? null) : null,
  };
  await mkdir(path.dirname(RUNS), { recursive: true });
  await appendFile(RUNS, JSON.stringify(run) + '\n');
}

const json = (res: ServerResponse, data: unknown) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(data));

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (req.method === 'POST' && url.pathname === '/api/round') return await handleRound(req, res);
    if (req.method === 'GET' && url.pathname === '/api/models') {
      const catalog = await registry.models(url.searchParams.has('refresh'));
      return json(res, { ...catalog, judge: registry.defaultJudge ?? null, mock: MOCK, maxContestants: MAX_CONTESTANTS });
    }
    if (req.method === 'GET' && url.pathname === '/api/leaderboard') return json(res, await leaderboard());
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      return res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(await readFile(path.join(PUBLIC, 'index.html')));
    }
    res.writeHead(404).end('Not found');
  } catch (err) {
    console.error(err);
    if (!res.headersSent) res.writeHead(500).end('Server error');
    else res.end();
  }
});

// There's no login: anyone who can reach the server can spend your API credit. Keep it on
// loopback unless you put it behind your own auth.
server.listen(PORT, HOST, async () => {
  console.log(`Model Arena on http://localhost:${PORT}${MOCK ? ' (demo mode: no API calls)' : ''}`);
  const { providers, models } = await registry.models();
  for (const p of providers) {
    const count = models.filter((m) => m.provider === p.id).length;
    console.log(`  ${p.status === 'ready' ? '✓' : '·'} ${p.label.padEnd(22)} ${p.status === 'ready' ? `${count} model${count === 1 ? "" : "s"}` : p.status}${p.note ? `  (${p.note})` : ''}`);
  }
});
