import { runRound, type ArenaEvent, type ClientFor, type Contestant, type RoundSpec } from '../arena.ts';
import { contestantKey, type ArenaModel } from '../config.ts';
import type { CheckResult } from '../scoring.ts';
import { splitContestant, type Suite } from './suite.ts';

/*
  Runs an eval suite headlessly. Every case goes through the same runRound() the UI uses, so a
  model is scored the same way in both: automatic checks, the blind rubric judge and tool use.
*/

export interface HarnessDeps {
  find: (id: string) => Promise<ArenaModel | undefined>;
  clientFor: ClientFor;
  defaultJudge?: string;
  /** MCP tools, when the suite asks for them. */
  tools?: Pick<RoundSpec, 'tools' | 'callTool'>;
}

export interface CaseResult {
  caseId: string;
  /** 0-based repeat index. */
  run: number;
  key: string;
  ok: boolean;
  error?: string;
  text: string;
  check?: CheckResult;
  overall: number | null;
  correctness: number | null;
  issues: string[];
  /** The judge picked this answer as the best for this case and run. */
  won: boolean;
  ttftMs: number | null;
  totalMs: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  costUSD: number | null;
  toolCalls: number;
}

export interface ModelSummary {
  key: string;
  label: string;
  runs: number;
  errors: number;
  checks: number;
  checksPassed: number;
  /** Share of checked runs that passed, 0–1; null when no case has a check. */
  passRate: number | null;
  avgOverall: number | null;
  avgCorrectness: number | null;
  judged: number;
  wins: number;
  avgTotalMs: number | null;
  avgTtftMs: number | null;
  /** Sum over runs with a known cost; `costComplete` says whether every run's cost was known. */
  costUSD: number;
  costComplete: boolean;
  toolCalls: number;
}

export interface SuiteReport {
  suite: string;
  description?: string;
  startedAt: string;
  durationMs: number;
  judge: string | null;
  tools: boolean;
  repeat: number;
  models: string[];
  cases: number;
  results: CaseResult[];
  summary: ModelSummary[];
  judgeCostUSD: number;
}

export interface Progress {
  done: number;
  total: number;
  caseId: string;
  run: number;
  results: CaseResult[];
}

/** Turns the suite's model keys into contestants, with clear errors for unknown models or efforts. */
export async function resolveContestants(keys: string[], find: HarnessDeps['find']): Promise<Contestant[]> {
  const out: Contestant[] = [];
  const seen = new Set<string>();
  for (const key of keys) {
    const { id, effort } = splitContestant(key);
    const model = await find(id);
    if (!model) throw new Error(`Unknown or unavailable model "${id}". Check the id ("provider/model") and that the provider's API key is set.`);
    if (effort && model.efforts.length && !model.efforts.includes(effort)) {
      throw new Error(`"${id}" has no effort level "${effort}". It accepts: ${model.efforts.join(', ')}.`);
    }
    const c = { model, effort: effort ?? model.defaultEffort };
    const k = contestantKey(model.id, c.effort);
    if (seen.has(k)) throw new Error(`"${k}" is listed twice`);
    seen.add(k);
    out.push(c);
  }
  return out;
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const round1 = (x: number | null) => (x == null ? null : Math.round(x * 10) / 10);

export function summarize(results: CaseResult[], contestants: Contestant[]): ModelSummary[] {
  return contestants.map((c) => {
    const key = contestantKey(c.model.id, c.effort);
    const rs = results.filter((r) => r.key === key);
    const checked = rs.filter((r) => r.check);
    const passed = checked.filter((r) => r.check!.pass).length;
    const scored = rs.filter((r) => r.overall != null);
    const finished = rs.filter((r) => r.totalMs != null);
    const withTtft = rs.filter((r) => r.ttftMs != null);
    return {
      key,
      label: `${c.model.providerLabel} · ${c.model.label}${c.effort ? ` · ${c.effort}` : ''}`,
      runs: rs.length,
      errors: rs.filter((r) => r.error).length,
      checks: checked.length,
      checksPassed: passed,
      passRate: checked.length ? passed / checked.length : null,
      avgOverall: round1(mean(scored.map((r) => r.overall!))),
      avgCorrectness: round1(mean(scored.map((r) => r.correctness!))),
      judged: scored.length,
      wins: rs.filter((r) => r.won).length,
      avgTotalMs: finished.length ? Math.round(mean(finished.map((r) => r.totalMs!))!) : null,
      avgTtftMs: withTtft.length ? Math.round(mean(withTtft.map((r) => r.ttftMs!))!) : null,
      costUSD: rs.reduce((s, r) => s + (r.costUSD ?? 0), 0),
      costComplete: rs.every((r) => r.costUSD != null),
      toolCalls: rs.reduce((s, r) => s + r.toolCalls, 0),
    };
  });
}

/** Runs `fn` over `items` with at most `limit` in flight. */
async function pool<T>(items: T[], limit: number, fn: (item: T) => Promise<void>) {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await fn(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

export async function runSuite(suite: Suite, deps: HarnessDeps, onProgress?: (p: Progress) => void, signal?: AbortSignal): Promise<SuiteReport> {
  const started = Date.now();
  const contestants = await resolveContestants(suite.models, deps.find);
  const judgeId = suite.judge === undefined ? deps.defaultJudge : suite.judge;
  const judge = judgeId ? ((await deps.find(judgeId)) ?? null) : null;
  if (judgeId && !judge) throw new Error(`Unknown or unavailable judge model "${judgeId}".`);
  if (suite.tools && !deps.tools?.tools?.length) throw new Error('This suite uses tools, but no MCP tools are available. Check "mcpServers" in arena.config.json.');

  const jobs = suite.cases.flatMap((c) => Array.from({ length: suite.repeat }, (_, run) => ({ c, run })));
  const results: CaseResult[] = [];
  let judgeCost = 0;
  let done = 0;

  await pool(jobs, suite.concurrency, async ({ c, run }) => {
    if (signal?.aborted) return;
    const stats = new Map<number, Extract<ArenaEvent, { type: 'done' }>>();
    const errors = new Map<number, string>();
    const round = await runRound(
      deps.clientFor,
      { prompt: c.prompt, contestants, judge, reference: c.reference, check: c.check, ...(suite.tools ? deps.tools : {}) },
      (e) => {
        if (e.type === 'done') stats.set(e.slot, e);
        if (e.type === 'error' && e.slot >= 0) errors.set(e.slot, e.message);
        if (e.type === 'verdict') judgeCost += e.costUSD ?? 0;
      },
      signal,
    );
    const v = round.verdict;
    const scoreFor = (key: string) => v?.scores.find((s) => v.labels[s.label] === key);
    const winner = v ? v.labels[v.winner] : undefined;
    const caseResults = round.answers.map((a): CaseResult => {
      const d = stats.get(a.slot);
      const s = scoreFor(a.key);
      return {
        caseId: c.id,
        run,
        key: a.key,
        ok: a.ok,
        ...(errors.has(a.slot) ? { error: errors.get(a.slot) } : {}),
        text: a.text,
        ...(a.check ? { check: a.check } : {}),
        overall: s?.overall ?? null,
        correctness: s?.correctness ?? null,
        issues: s?.issues ?? [],
        won: winner === a.key,
        ttftMs: d?.ttftMs ?? null,
        totalMs: d?.totalMs ?? null,
        inputTokens: d?.inputTokens ?? null,
        outputTokens: d?.outputTokens ?? null,
        costUSD: d?.costUSD ?? null,
        toolCalls: a.toolCalls,
      };
    });
    results.push(...caseResults);
    onProgress?.({ done: ++done, total: jobs.length, caseId: c.id, run, results: caseResults });
  });

  // Keep the report in suite order regardless of which case finished first.
  const order = new Map(suite.cases.map((c, i) => [c.id, i]));
  const keyOrder = new Map(contestants.map((c, i) => [contestantKey(c.model.id, c.effort), i]));
  results.sort((a, b) => order.get(a.caseId)! - order.get(b.caseId)! || a.run - b.run || keyOrder.get(a.key)! - keyOrder.get(b.key)!);

  return {
    suite: suite.name,
    ...(suite.description ? { description: suite.description } : {}),
    startedAt: new Date(started).toISOString(),
    durationMs: Date.now() - started,
    judge: judge?.id ?? null,
    tools: suite.tools,
    repeat: suite.repeat,
    models: contestants.map((c) => contestantKey(c.model.id, c.effort)),
    cases: suite.cases.length,
    results,
    summary: summarize(results, contestants),
    judgeCostUSD: judgeCost,
  };
}

/** Models whose pass rate is below the threshold (models with no checked cases are not gated). */
export function belowThreshold(report: SuiteReport, minPass: number): ModelSummary[] {
  return report.summary.filter((s) => s.passRate != null && s.passRate < minPass);
}
