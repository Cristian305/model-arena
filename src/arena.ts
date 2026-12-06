import { z } from 'zod';
import { contestantKey, costUSD, type ArenaModel } from './config.ts';
import type { Provider } from './providers/types.ts';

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
    }
  | { type: 'error'; slot: number; message: string }
  | { type: 'judging'; judge: string }
  | { type: 'verdict'; verdict: Verdict; costUSD: number | null }
  | { type: 'end' };

export interface Answer {
  slot: number;
  key: string;
  text: string;
  ok: boolean;
}

export const VerdictSchema = z.object({
  scores: z.array(
    z.object({
      label: z.string().describe('The anonymous label of the answer, e.g. "A"'),
      score: z.number().describe('Overall quality from 1 to 10'),
      reason: z.string().describe('One or two sentences on what made this answer better or worse'),
    }),
  ),
  winner: z.string().describe('Label of the best answer'),
  summary: z.string().describe('One sentence comparing the answers'),
});
export type Verdict = z.infer<typeof VerdictSchema> & { labels: Record<string, string> };

const JUDGE_SYSTEM =
  'You judge answers to the same prompt written by different AI models. The answers are anonymous. ' +
  'Score each on correctness first, then how well it serves the person who asked, then clarity. ' +
  'Length is not a virtue: a short answer that fully solves the problem beats a long one that does not.';

export type ClientFor = (providerId: string) => Provider;

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Runs one contestant, streaming text out as it arrives and timing the first answer token. */
async function runOne(clientFor: ClientFor, prompt: string, c: Contestant, slot: number, emit: (e: ArenaEvent) => void, signal?: AbortSignal): Promise<Answer> {
  const key = contestantKey(c.model.id, c.effort);
  emit({ type: 'start', slot, key });
  const started = performance.now();
  let ttft: number | null = null;
  let text = '';
  try {
    const result = await clientFor(c.model.provider).stream({ model: c.model.model, prompt, effort: c.effort, signal }, (t) => {
      ttft ??= performance.now() - started;
      text += t;
      emit({ type: 'delta', slot, text: t });
    });
    if (result.refusal) emit({ type: 'delta', slot, text: `\n\n[Declined: ${result.refusal}]` });
    emit({
      type: 'done',
      slot,
      ttftMs: ttft === null ? null : Math.round(ttft),
      totalMs: Math.round(performance.now() - started),
      inputTokens: result.usage?.input ?? null,
      outputTokens: result.usage?.output ?? null,
      costUSD: result.usage ? costUSD(c.model, result.usage) : null,
      stopReason: result.stopReason,
    });
    return { slot, key, text, ok: !result.refusal && text.length > 0 };
  } catch (err) {
    emit({ type: 'error', slot, message: message(err) });
    return { slot, key, text, ok: false };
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

async function judge(clientFor: ClientFor, judgeModel: ArenaModel, prompt: string, answers: Answer[], emit: (e: ArenaEvent) => void, signal?: AbortSignal) {
  const { labels, blocks } = blind(answers);
  if (blocks.length < 2) return;
  emit({ type: 'judging', judge: judgeModel.id });
  try {
    const { value, usage } = await clientFor(judgeModel.provider).judge({
      model: judgeModel.model,
      system: JUDGE_SYSTEM,
      prompt: `<prompt>\n${prompt}\n</prompt>\n\n${blocks.join('\n\n')}`,
      schema: VerdictSchema,
      signal,
    });
    if (!labels[value.winner]) throw new Error(`the judge named an answer that doesn't exist ("${value.winner}")`);
    emit({ type: 'verdict', verdict: { ...value, labels }, costUSD: usage ? costUSD(judgeModel, usage) : null });
  } catch (err) {
    emit({ type: 'error', slot: -1, message: `Judge: ${message(err)}` });
  }
}

/** One round: every contestant in parallel, then an optional blind judgement. */
export async function runRound(
  clientFor: ClientFor,
  prompt: string,
  contestants: Contestant[],
  judgeModel: ArenaModel | null,
  emit: (e: ArenaEvent) => void,
  signal?: AbortSignal,
) {
  const answers = await Promise.all(contestants.map((c, i) => runOne(clientFor, prompt, c, i, emit, signal)));
  if (judgeModel && !signal?.aborted) await judge(clientFor, judgeModel, prompt, answers, emit, signal);
  emit({ type: 'end' });
  return answers;
}
