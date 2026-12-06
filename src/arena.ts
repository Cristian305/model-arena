import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { z } from 'zod';
import { JUDGE_MODEL, costUSD, modelInfo, type Effort } from './models.ts';

export interface Contestant {
  model: string;
  effort: Effort;
}

/** Events streamed to the browser while a round runs. */
export type ArenaEvent =
  | { type: 'start'; slot: number; model: string; effort: Effort }
  | { type: 'delta'; slot: number; text: string }
  | {
      type: 'done';
      slot: number;
      ttftMs: number | null;
      totalMs: number;
      inputTokens: number;
      outputTokens: number;
      costUSD: number;
      stopReason: string | null;
    }
  | { type: 'error'; slot: number; message: string }
  | { type: 'judging' }
  | { type: 'verdict'; verdict: Verdict; costUSD: number }
  | { type: 'end' };

export interface Answer {
  slot: number;
  model: string;
  effort: Effort;
  text: string;
  ok: boolean;
}

const VerdictSchema = z.object({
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

/** Typed SDK errors into a short, readable message. */
function describeError(err: unknown): string {
  if (err instanceof Anthropic.AuthenticationError) return 'Not signed in: run `ant auth login` or set ANTHROPIC_API_KEY.';
  if (err instanceof Anthropic.PermissionDeniedError) return 'This account does not have access to this model.';
  if (err instanceof Anthropic.NotFoundError) return 'Model not found for this account.';
  if (err instanceof Anthropic.RateLimitError) return 'Rate limited. Try again in a moment.';
  if (err instanceof Anthropic.BadRequestError) return `Bad request: ${err.message}`;
  if (err instanceof Anthropic.APIError) return `API error ${err.status ?? ''}: ${err.message}`;
  return err instanceof Error ? err.message : String(err);
}

/** Runs one contestant, streaming text out as it arrives and timing the first answer token. */
async function runOne(client: Anthropic, prompt: string, c: Contestant, slot: number, emit: (e: ArenaEvent) => void): Promise<Answer> {
  emit({ type: 'start', slot, model: c.model, effort: c.effort });
  const started = performance.now();
  let ttft: number | null = null;
  let text = '';
  try {
    // No refusal fallback here on purpose: a fallback would silently answer with a different model,
    // which defeats a side-by-side comparison. A refusal is shown as that model's result instead.
    const stream = client.messages.stream({
      model: c.model,
      max_tokens: 64000,
      output_config: { effort: c.effort },
      messages: [{ role: 'user', content: prompt }],
    });
    for await (const event of stream) {
      if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
        ttft ??= performance.now() - started;
        text += event.delta.text;
        emit({ type: 'delta', slot, text: event.delta.text });
      }
    }
    const final = await stream.finalMessage();
    if (final.stop_reason === 'refusal') {
      const why = final.stop_details?.explanation ?? 'The model declined this prompt.';
      emit({ type: 'delta', slot, text: `\n\n[Declined: ${why}]` });
    }
    emit({
      type: 'done',
      slot,
      ttftMs: ttft === null ? null : Math.round(ttft),
      totalMs: Math.round(performance.now() - started),
      inputTokens: final.usage.input_tokens,
      outputTokens: final.usage.output_tokens,
      costUSD: costUSD(c.model, final.usage),
      stopReason: final.stop_reason,
    });
    return { slot, model: c.model, effort: c.effort, text, ok: final.stop_reason !== 'refusal' && text.length > 0 };
  } catch (err) {
    emit({ type: 'error', slot, message: describeError(err) });
    return { slot, model: c.model, effort: c.effort, text, ok: false };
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
    labels[label] = `${a.model}:${a.effort}`;
    return `<answer label="${label}">\n${a.text}\n</answer>`;
  });
  return { labels, blocks };
}

async function judge(client: Anthropic, prompt: string, answers: Answer[], emit: (e: ArenaEvent) => void) {
  const { labels, blocks } = blind(answers);
  if (blocks.length < 2) return;
  emit({ type: 'judging' });
  try {
    const res = await client.messages.parse({
      model: JUDGE_MODEL,
      max_tokens: 16000,
      output_config: { effort: 'medium', format: zodOutputFormat(VerdictSchema) },
      system:
        'You judge answers to the same prompt written by different AI models. The answers are anonymous. ' +
        'Score each on correctness first, then how well it serves the person who asked, then clarity. ' +
        'Length is not a virtue: a short answer that fully solves the problem beats a long one that does not.',
      messages: [{ role: 'user', content: `<prompt>\n${prompt}\n</prompt>\n\n${blocks.join('\n\n')}` }],
    });
    if (!res.parsed_output) throw new Error('The judge returned no verdict.');
    emit({ type: 'verdict', verdict: { ...res.parsed_output, labels }, costUSD: costUSD(JUDGE_MODEL, res.usage) });
  } catch (err) {
    emit({ type: 'error', slot: -1, message: `Judge: ${describeError(err)}` });
  }
}

/** One round: every contestant in parallel, then an optional blind judgement. */
export async function runRound(client: Anthropic, prompt: string, contestants: Contestant[], withJudge: boolean, emit: (e: ArenaEvent) => void) {
  const valid = contestants.filter((c) => modelInfo(c.model));
  const answers = await Promise.all(valid.map((c, i) => runOne(client, prompt, c, i, emit)));
  if (withJudge) await judge(client, prompt, answers, emit);
  emit({ type: 'end' });
  return answers;
}
