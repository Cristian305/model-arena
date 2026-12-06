import { test } from 'node:test';
import assert from 'node:assert/strict';
import { blind, type Answer } from './arena.ts';
import { costUSD } from './models.ts';

const answer = (slot: number, model: string, ok = true): Answer => ({ slot, model, effort: 'medium', text: `answer ${slot}`, ok });

test('blind() hides model names and drops failed answers', () => {
  const { labels, blocks } = blind([answer(0, 'claude-opus-5-5'), answer(1, 'claude-haiku-5-5', false), answer(2, 'claude-sonnet-5-5')], () => 0.4);
  assert.equal(blocks.length, 2);
  assert.deepEqual(Object.keys(labels), ['A', 'B']);
  assert.deepEqual(new Set(Object.values(labels)), new Set(['claude-opus-5-5:medium', 'claude-sonnet-5-5:medium']));
  for (const b of blocks) assert.doesNotMatch(b, /claude/);
});

test('costUSD() uses per-million prices, cache rates and the Haiku long-prompt tier', () => {
  assert.equal(costUSD('claude-opus-5-5', { input_tokens: 1_000_000, output_tokens: 0 }), 4);
  assert.equal(costUSD('claude-sonnet-5-5', { input_tokens: 0, output_tokens: 1_000_000 }), 10);
  assert.equal(costUSD('claude-opus-5-5', { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 1_000_000 }), 0.4);
  assert.equal(costUSD('claude-haiku-5-5', { input_tokens: 200_000, output_tokens: 0 }), 0.1);
  assert.equal(costUSD('unknown', { input_tokens: 5, output_tokens: 5 }), 0);
});
