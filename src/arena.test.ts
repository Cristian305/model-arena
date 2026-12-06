import { test } from 'node:test';
import assert from 'node:assert/strict';
import { blind, contestantResults, runRound, type Answer, type ArenaEvent } from './arena.ts';
import { contestantKey, costUSD, parseConfig, pinnedModel } from './config.ts';
import { mockProvider } from './mock.ts';

const answer = (slot: number, key: string, ok = true): Answer => ({ slot, key, text: `answer ${slot}`, ok });

test('blind() hides model names and drops failed answers', () => {
  const { labels, blocks } = blind([answer(0, 'anthropic/claude-opus-5-5#medium'), answer(1, 'openai/gpt-x', false), answer(2, 'ollama/llama3:8b')], () => 0.4);
  assert.equal(blocks.length, 2);
  assert.deepEqual(Object.keys(labels), ['A', 'B']);
  assert.deepEqual(new Set(Object.values(labels)), new Set(['anthropic/claude-opus-5-5#medium', 'ollama/llama3:8b']));
  for (const b of blocks) assert.doesNotMatch(b, /claude|llama|anthropic|ollama/);
});

test('costUSD() uses per-million prices, cache rates and long-prompt tiers', () => {
  const opus = { input: 4, output: 20 };
  assert.equal(costUSD(opus, { input: 1_000_000, output: 0 }), 4);
  assert.equal(costUSD(opus, { input: 0, output: 1_000_000 }), 20);
  assert.equal(costUSD(opus, { input: 0, output: 0, cacheRead: 1_000_000 }), 0.4);
  const haiku = { input: 0.1, output: 0.5, longPrompt: { over: 100_000, multiplier: 5 } };
  assert.equal(costUSD(haiku, { input: 200_000, output: 0 }), 0.1);
  assert.equal(costUSD(haiku, { input: 100_000, output: 0 }), 0.01);
});

test('costUSD() returns null rather than guessing when a price is unknown', () => {
  assert.equal(costUSD({ input: null, output: null }, { input: 5, output: 5 }), null);
  assert.equal(costUSD(undefined, { input: 5, output: 5 }), null);
  assert.equal(costUSD({ input: 0, output: 0 }, { input: 5, output: 5 }), 0);
});

test('contestantKey() keeps colons in local model names intact', () => {
  assert.equal(contestantKey('ollama/llama3:8b', null), 'ollama/llama3:8b');
  assert.equal(contestantKey('anthropic/claude-opus-5-5', 'high'), 'anthropic/claude-opus-5-5#high');
});

test('parseConfig() applies defaults and rejects bad configs with a readable message', () => {
  const c = parseConfig({ providers: [{ id: 'local', baseURL: 'http://localhost:1/v1' }] });
  assert.equal(c.providers[0].type, 'openai');
  assert.equal(c.providers[0].discover, false);
  assert.throws(() => parseConfig({ providers: [] }), /Invalid arena config/);
  assert.throws(() => parseConfig({ providers: [{ id: 'Bad Id' }] }), /providers\.0\.id/);
  assert.throws(() => parseConfig({ providers: [{ id: 'a' }, { id: 'a' }] }), /used twice/);
});

test('runRound() streams every contestant and gets a verdict naming a real contestant', async () => {
  const p = parseConfig({ providers: [{ id: 'demo', models: [{ model: 'one', input: 1, output: 1 }, { model: 'two' }] }] }).providers[0];
  const [one, two] = p.models.map((m) => pinnedModel(p, m));
  const events: ArenaEvent[] = [];
  const fast = { ...mockProvider, stream: (req: Parameters<typeof mockProvider.stream>[0], onText: (t: string) => void) => (onText(`hi from ${req.model}`), Promise.resolve({ usage: { input: 10, output: 5 }, stopReason: 'stop' })) };
  const result = await runRound(
    () => fast,
    { prompt: 'hello', contestants: [{ model: one, effort: null }, { model: two, effort: null }], judge: one, check: { type: 'contains', value: 'hi from one' } },
    (e) => events.push(e),
  );

  const done = events.filter((e) => e.type === 'done');
  assert.equal(done.length, 2);
  assert.equal(done.find((e) => e.slot === 0)?.costUSD, 15 / 1_000_000);
  assert.equal(done.find((e) => e.slot === 1)?.costUSD, null); // no price configured
  const verdict = events.find((e) => e.type === 'verdict');
  assert.ok(verdict && verdict.type === 'verdict');
  assert.ok(['demo/one', 'demo/two'].includes(verdict.verdict.labels[verdict.verdict.winner]));
  assert.equal(events.at(-1)?.type, 'end');

  // Rubric scores get a computed overall, and the automatic check runs on each answer.
  for (const sc of verdict.verdict.scores) assert.equal(typeof sc.overall, 'number');
  const checks = events.flatMap((e) => (e.type === 'check' ? [[e.slot, e.pass]] : []));
  assert.deepEqual(checks.sort(), [[0, true], [1, false]]);
  const saved = contestantResults(result);
  assert.deepEqual(saved.map((r) => r.check), [true, false]);
  assert.ok(saved.every((r) => typeof r.overall === 'number'));
});
