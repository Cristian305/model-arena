import type { ArenaEvent, Contestant } from './arena.ts';
import { costUSD } from './models.ts';

/*
  Demo mode (MOCK=1): streams placeholder answers with realistic timing so the UI can be tried
  and tested without credentials or spend. Nothing here pretends to be a real model output:
  every answer is labelled as a demo.
*/

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const SPEED: Record<string, { ttft: number; tps: number }> = {
  'claude-haiku-5-5': { ttft: 350, tps: 220 },
  'claude-sonnet-5-5': { ttft: 900, tps: 120 },
  'claude-opus-5-5': { ttft: 1600, tps: 80 },
  'claude-fable-5-2': { ttft: 2600, tps: 60 },
};

export async function mockRound(prompt: string, contestants: Contestant[], judge: boolean, emit: (e: ArenaEvent) => void) {
  await Promise.all(
    contestants.map(async (c, slot) => {
      emit({ type: 'start', slot, model: c.model, effort: c.effort });
      const s = SPEED[c.model] ?? { ttft: 800, tps: 100 };
      const started = Date.now();
      await sleep(s.ttft);
      const words = `Demo answer from ${c.model} at ${c.effort} effort. In demo mode no API call is made, so this text only shows how answers stream in side by side. Run without MOCK=1 to send "${prompt.slice(0, 60)}" to the real model.`.split(' ');
      for (const w of words) {
        emit({ type: 'delta', slot, text: w + ' ' });
        await sleep(1000 / (s.tps / 4));
      }
      const usage = { input_tokens: Math.ceil(prompt.length / 4), output_tokens: words.length * 2 };
      emit({ type: 'done', slot, ttftMs: s.ttft, totalMs: Date.now() - started, inputTokens: usage.input_tokens, outputTokens: usage.output_tokens, costUSD: costUSD(c.model, usage), stopReason: 'end_turn' });
    }),
  );
  if (judge && contestants.length > 1) {
    emit({ type: 'judging' });
    await sleep(800);
    const labels = Object.fromEntries(contestants.map((c, i) => [String.fromCharCode(65 + i), `${c.model}:${c.effort}`]));
    emit({
      type: 'verdict',
      costUSD: 0,
      verdict: {
        labels,
        winner: 'A',
        summary: 'Demo verdict: in demo mode the judge is not called.',
        scores: contestants.map((_, i) => ({ label: String.fromCharCode(65 + i), score: 7 - i, reason: 'Demo score.' })),
      },
    });
  }
  emit({ type: 'end' });
}
