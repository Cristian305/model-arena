import { contestantKey, costUSD, type ArenaModel, type Usage } from './config.ts';
import type { CallResult, Provider, ToolResult, ToolSpec, Turn } from './providers/types.ts';
import { VerdictSchema, judgeSystemPrompt, overall, runCheck, type Check, type CheckResult, type JudgeVerdict, type ScoredAnswer } from './scoring.ts';

export interface Contestant {
  model: ArenaModel;
  effort: string | null;
}

/** Events streamed to the browser while a round runs. */
export type ArenaEvent =
  | { type: 'start'; slot: number; key: string }
  | { type: 'delta'; slot: number; text: string }
  | {
      type: 'done';
      slot: number;
      ttftMs: number | null;
      totalMs: number;
      inputTokens: number | null;
      outputTokens: number | null;
      costUSD: number | null;
      stopReason: string | null;
      toolCalls: number;
      toolErrors: number;
    }
  | { type: 'tool_call'; slot: number; id: string; name: string; args: Record<string, unknown> }
  | { type: 'tool_result'; slot: number; id: string; name: string; ok: boolean; ms: number; preview: string }
  | { type: 'check'; slot: number; pass: boolean; detail: string }
  | { type: 'error'; slot: number; message: string }
  | { type: 'judging'; judge: string }
  | { type: 'verdict'; verdict: Verdict; costUSD: number | null }
  | { type: 'end' };

export interface Answer {
  slot: number;
  key: string;
  text: string;
  ok: boolean;
  check?: CheckResult;
  toolCalls: number;
}

export type Verdict = Omit<JudgeVerdict, 'scores'> & { scores: ScoredAnswer[]; labels: Record<string, string> };

export interface RoundSpec {
  prompt: string;
  contestants: Contestant[];
  judge: ArenaModel | null;
  /** A known-good answer the judge scores correctness against. */
  reference?: string;
  /** An automatic pass/fail check run on every answer. */
  check?: Check;
  /** Tools (from MCP servers) every contestant may call, and how to run them. */
  tools?: ToolSpec[];
  callTool?: (name: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<{ content: string; isError: boolean }>;
}

export interface RoundResult {
  answers: Answer[];
  verdict: Verdict | null;
}

export type ClientFor = (providerId: string) => Provider;

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Most tool rounds a model gets before it must answer. Stops runaway loops from burning credit. */
export const MAX_TOOL_STEPS = 8;

function addUsage(a: Usage | null, b: Usage | null): Usage | null {
  if (!a || !b) return a ?? b;
  return { input: a.input + b.input, output: a.output + b.output, cacheRead: (a.cacheRead ?? 0) + (b.cacheRead ?? 0), cacheWrite: (a.cacheWrite ?? 0) + (b.cacheWrite ?? 0) };
}

const preview = (s: string, n = 300) => (s.length > n ? `${s.slice(0, n)}…` : s);

/**
 * Runs one contestant, streaming text out as it arrives and timing the first answer token. With
 * tools, the model can call them over several steps; each call and result is streamed as an event.
 */
async function runOne(clientFor: ClientFor, spec: RoundSpec, c: Contestant, slot: number, emit: (e: ArenaEvent) => void, signal?: AbortSignal): Promise<Answer> {
  const key = contestantKey(c.model.id, c.effort);
  emit({ type: 'start', slot, key });
  const started = performance.now();
  let ttft: number | null = null;
  let text = '';
  let usage: Usage | null = null;
  let usageKnown = true;
  let toolCalls = 0;
  let toolErrors = 0;
  const tools = spec.callTool ? spec.tools : undefined;
  const turns: Turn[] = [];
  try {
    let result: CallResult;
    for (let step = 0; ; step++) {
      if (step > 0 && text && !text.endsWith('\n')) {
        text += '\n\n';
        emit({ type: 'delta', slot, text: '\n\n' });
      }
      result = await clientFor(c.model.provider).stream({ model: c.model.model, prompt: spec.prompt, effort: c.effort, turns, tools, signal }, (t) => {
        ttft ??= performance.now() - started;
        text += t;
        emit({ type: 'delta', slot, text: t });
      });
      usage = addUsage(usage, result.usage);
      if (!result.usage) usageKnown = false;
      const calls = result.toolCalls ?? [];
      if (!calls.length || !spec.callTool || !result.assistant || signal?.aborted) break;
      if (step >= MAX_TOOL_STEPS) {
        const note = `[Stopped: still calling tools after ${MAX_TOOL_STEPS} rounds]`;
        text += `\n\n${note}`;
        emit({ type: 'delta', slot, text: `\n\n${note}` });
        break;
      }
      turns.push(result.assistant);
      // Run this step's calls in parallel; the model asked for them together.
      const results = await Promise.all(
        calls.map(async (call): Promise<ToolResult> => {
          emit({ type: 'tool_call', slot, id: call.id, name: call.name, args: call.args });
          const t0 = performance.now();
          const out = await spec.callTool!(call.name, call.args, signal);
          toolCalls++;
          if (out.isError) toolErrors++;
          emit({ type: 'tool_result', slot, id: call.id, name: call.name, ok: !out.isError, ms: Math.round(performance.now() - t0), preview: preview(out.content) });
          return { id: call.id, name: call.name, content: out.content, isError: out.isError };
        }),
      );
      turns.push({ role: 'tool', results });
    }
    if (result.refusal) emit({ type: 'delta', slot, text: `\n\n[Declined: ${result.refusal}]` });
    const reported = usageKnown ? usage : null;
    emit({
      type: 'done',
      slot,
      ttftMs: ttft === null ? null : Math.round(ttft),
      totalMs: Math.round(performance.now() - started),
      inputTokens: reported?.input ?? null,
      outputTokens: reported?.output ?? null,
      costUSD: reported ? costUSD(c.model, reported) : null,
      stopReason: result.stopReason,
      toolCalls,
      toolErrors,
    });
    const answer: Answer = { slot, key, text, ok: !result.refusal && text.trim().length > 0, toolCalls };
    if (spec.check) {
      answer.check = answer.ok ? runCheck(spec.check, text) : { pass: false, detail: 'no answer' };
      emit({ type: 'check', slot, ...answer.check });
    }
    return answer;
  } catch (err) {
    emit({ type: 'error', slot, message: message(err) });
    const answer: Answer = { slot, key, text, ok: false, toolCalls };
    if (spec.check) answer.check = { pass: false, detail: 'no answer' };
    return answer;
  }
}

/** Shuffles answers under anonymous labels so the judge can't favour a model by name or position. */
export function blind(answers: Answer[], rand: () => number = Math.random) {
  const pool = answers.filter((a) => a.ok);
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  const labels: Record<string, string> = {};
  const blocks = pool.map((a, i) => {
    const label = String.fromCharCode(65 + i);
    labels[label] = a.key;
    return `<answer label="${label}">\n${a.text}\n</answer>`;
  });
  return { labels, blocks };
}

/** The judge needs two answers to compare, or one when there's a reference answer to score it against. */
async function judge(clientFor: ClientFor, spec: RoundSpec & { judge: ArenaModel }, answers: Answer[], emit: (e: ArenaEvent) => void, signal?: AbortSignal): Promise<Verdict | null> {
  const { labels, blocks } = blind(answers);
  if (blocks.length < (spec.reference ? 1 : 2)) return null;
  emit({ type: 'judging', judge: spec.judge.id });
  try {
    const reference = spec.reference ? `\n\n<reference_answer>\n${spec.reference}\n</reference_answer>` : '';
    const { value, usage } = await clientFor(spec.judge.provider).judge({
      model: spec.judge.model,
      system: judgeSystemPrompt(Boolean(spec.reference)),
      prompt: `<prompt>\n${spec.prompt}\n</prompt>${reference}\n\n${blocks.join('\n\n')}`,
      schema: VerdictSchema,
      signal,
    });
    if (!labels[value.winner]) throw new Error(`the judge named an answer that doesn't exist ("${value.winner}")`);
    const scores = value.scores.filter((s) => labels[s.label]).map((s) => ({ ...s, overall: overall(s) }));
    const verdict: Verdict = { ...value, scores, labels };
    emit({ type: 'verdict', verdict, costUSD: usage ? costUSD(spec.judge, usage) : null });
    return verdict;
  } catch (err) {
    emit({ type: 'error', slot: -1, message: `Judge: ${message(err)}` });
    return null;
  }
}

/** One round: every contestant in parallel, then the automatic checks and an optional blind judgement. */
export async function runRound(clientFor: ClientFor, spec: RoundSpec, emit: (e: ArenaEvent) => void, signal?: AbortSignal): Promise<RoundResult> {
  const answers = await Promise.all(spec.contestants.map((c, i) => runOne(clientFor, spec, c, i, emit, signal)));
  const verdict = spec.judge && !signal?.aborted ? await judge(clientFor, { ...spec, judge: spec.judge }, answers, emit, signal) : null;
  emit({ type: 'end' });
  return { answers, verdict };
}

/** What gets saved per contestant: rubric scores from the verdict and the check result. */
export function contestantResults(result: RoundResult) {
  const byKey = new Map<string, ScoredAnswer>();
  if (result.verdict) for (const s of result.verdict.scores) byKey.set(result.verdict.labels[s.label], s);
  return result.answers.map((a) => {
    const s = byKey.get(a.key);
    return { key: a.key, overall: s?.overall ?? null, correctness: s?.correctness ?? null, check: a.check ? a.check.pass : null, toolCalls: a.toolCalls };
  });
}
