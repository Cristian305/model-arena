import Anthropic from '@anthropic-ai/sdk';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runRound, type ArenaEvent, type Contestant, type Verdict } from './arena.ts';
import { MODELS, modelInfo, type Effort } from './models.ts';
import { mockRound } from './mock.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(here, '..', 'public');
const RUNS = path.join(here, '..', 'data', 'runs.jsonl');
const PORT = Number(process.env.PORT ?? 5180);
const MOCK = process.env.MOCK === '1';

// Credentials come from the environment or an `ant auth login` profile; never from the browser.
const client = MOCK ? null : new Anthropic();

interface Run {
  at: string;
  prompt: string;
  contestants: Contestant[];
  winner: string | null; // "model:effort"
}

async function readRuns(): Promise<Run[]> {
  try {
    return (await readFile(RUNS, 'utf8'))
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Run);
  } catch {
    return [];
  }
}

/** Wins per model+effort across judged rounds. */
async function leaderboard() {
  const rows = new Map<string, { key: string; wins: number; rounds: number }>();
  for (const run of await readRuns()) {
    if (!run.winner) continue;
    for (const c of run.contestants) {
      const key = `${c.model}:${c.effort}`;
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

function parseRound(input: unknown): { prompt: string; contestants: Contestant[]; judge: boolean } {
  const o = input as { prompt?: unknown; contestants?: unknown; judge?: unknown };
  if (typeof o.prompt !== 'string' || !o.prompt.trim()) throw new Error('Write a prompt first.');
  if (!Array.isArray(o.contestants) || o.contestants.length < 1 || o.contestants.length > 4) throw new Error('Pick one to four models.');
  const contestants = o.contestants.map((c: { model?: unknown; effort?: unknown }) => {
    const info = typeof c.model === 'string' ? modelInfo(c.model) : undefined;
    if (!info) throw new Error(`Unknown model: ${String(c.model)}`);
    const effort = info.efforts.includes(c.effort as Effort) ? (c.effort as Effort) : info.defaultEffort;
    return { model: info.id, effort };
  });
  return { prompt: o.prompt.slice(0, 20_000), contestants, judge: o.judge !== false };
}

async function handleRound(req: IncomingMessage, res: ServerResponse) {
  let round;
  try {
    round = parseRound(await body(req));
  } catch (err) {
    res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: (err as Error).message }));
    return;
  }
  // Server-sent events: one JSON event per line as each model streams
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  let verdict: Verdict | null = null;
  const emit = (e: ArenaEvent) => {
    if (e.type === 'verdict') verdict = e.verdict;
    res.write(`data: ${JSON.stringify(e)}\n\n`);
  };
  if (MOCK || !client) await mockRound(round.prompt, round.contestants, round.judge, emit);
  else await runRound(client, round.prompt, round.contestants, round.judge, emit);
  res.end();

  const v = verdict as Verdict | null;
  const run: Run = { at: new Date().toISOString(), prompt: round.prompt, contestants: round.contestants, winner: v ? (v.labels[v.winner] ?? null) : null };
  await mkdir(path.dirname(RUNS), { recursive: true });
  await appendFile(RUNS, JSON.stringify(run) + '\n');
}

const server = createServer(async (req, res) => {
  try {
    if (req.method === 'POST' && req.url === '/api/round') return await handleRound(req, res);
    if (req.method === 'GET' && req.url === '/api/models') {
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ models: MODELS, mock: MOCK }));
    }
    if (req.method === 'GET' && req.url === '/api/leaderboard') {
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(await leaderboard()));
    }
    if (req.method === 'GET' && (req.url === '/' || req.url === '/index.html')) {
      return res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(await readFile(path.join(PUBLIC, 'index.html')));
    }
    res.writeHead(404).end('Not found');
  } catch (err) {
    console.error(err);
    if (!res.headersSent) res.writeHead(500).end('Server error');
    else res.end();
  }
});

// Local tool: listen on loopback only
server.listen(PORT, '127.0.0.1', () => {
  console.log(`Model Arena on http://localhost:${PORT}${MOCK ? ' (demo mode: no API calls)' : ''}`);
});
