import type { Provider } from './providers/types.ts';

/*
  Demo mode (MOCK=1): a fake provider that streams placeholder answers with made-up timing, so the
  UI and the arena logic can be tried without API keys or spend. Every answer says it is a demo.
*/

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => (clearTimeout(t), resolve()), { once: true });
  });

/** Stable pseudo-random speed per model name, so the same model always "feels" the same. */
function speed(model: string) {
  let h = 0;
  for (const ch of model) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return { ttft: 300 + (h % 2000), tps: 50 + (h % 180) };
}

export const mockProvider: Provider = {
  async stream(req, onText) {
    const s = speed(req.model);
    await sleep(s.ttft, req.signal);
    // With tools and nothing called yet, make one call so demo mode shows tool use too.
    const tool = req.tools?.find((t) => t.name.endsWith('calculator')) ?? req.tools?.[0];
    if (tool && !req.turns?.length) {
      const intro = 'Demo: checking with a tool first.';
      onText(intro);
      const call = { id: 'demo_call_1', name: tool.name, args: tool.name.endsWith('calculator') ? { expression: '(17 * 23) ^ 2 / 4' } : {} };
      return { usage: { input: Math.ceil(req.prompt.length / 4), output: 12 }, stopReason: 'tool_use', toolCalls: [call], assistant: { role: 'assistant', text: intro, toolCalls: [call] } };
    }
    const lastTool = req.turns?.at(-1);
    if (lastTool?.role === 'tool') onText(`The tool returned ${lastTool.results.map((r) => r.content).join(', ')}. `);
    const words = `Demo answer from ${req.model}${req.effort ? ` at ${req.effort} effort` : ''}. In demo mode no API call is made, so this text only shows how answers stream in side by side. Run without MOCK=1 to send "${req.prompt.slice(0, 60)}" to the real model.`.split(' ');
    for (const w of words) {
      if (req.signal?.aborted) break;
      onText(w + ' ');
      await sleep(1000 / (s.tps / 4), req.signal);
    }
    return { usage: { input: Math.ceil(req.prompt.length / 4), output: words.length * 2 }, stopReason: 'end_turn' };
  },

  async judge(req) {
    await sleep(800, req.signal);
    const labels = [...req.prompt.matchAll(/<answer label="([A-Z])">/g)].map((m) => m[1]);
    const value = {
      winner: labels[0],
      summary: 'Demo verdict: in demo mode the judge is not called.',
      scores: labels.map((label, i) => ({
        label,
        correctness: 8 - i,
        completeness: 7 - i,
        instructions: 9 - i,
        clarity: 7,
        issues: i === 0 ? [] : ['Demo issue: in demo mode nothing is really checked.'],
        reason: 'Demo score.',
      })),
    };
    return { value: req.schema.parse(value), usage: { input: 0, output: 0 } };
  },
};
