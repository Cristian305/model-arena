import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CRITERIA, judgeSystemPrompt, lastNumber, leaderboard, overall, runCheck } from './scoring.ts';

test('criteria weights add up to 1 and correctness weighs most', () => {
  assert.equal(Math.round(CRITERIA.reduce((s, c) => s + c.weight, 0) * 1000) / 1000, 1);
  assert.equal([...CRITERIA].sort((a, b) => b.weight - a.weight)[0].key, 'correctness');
});

test('overall() is the weighted mean, rounded to one decimal', () => {
  assert.equal(overall({ correctness: 10, completeness: 10, instructions: 10, clarity: 10 }), 10);
  assert.equal(overall({ correctness: 2, completeness: 10, instructions: 10, clarity: 10 }), 6.8);
});

test('the judge prompt mentions the reference answer only when there is one', () => {
  assert.match(judgeSystemPrompt(true), /reference answer/);
  assert.doesNotMatch(judgeSystemPrompt(false), /reference answer/);
});

test('contains and exact checks ignore case, spacing and trailing punctuation', () => {
  assert.equal(runCheck({ type: 'contains', value: 'Paris' }, 'The capital is  paris.').pass, true);
  assert.equal(runCheck({ type: 'contains', value: 'Lyon' }, 'The capital is Paris.').pass, false);
  assert.equal(runCheck({ type: 'exact', value: 'Paris' }, ' paris. ').pass, true);
  assert.equal(runCheck({ type: 'exact', value: 'Paris' }, 'It is Paris').pass, false);
});

test('regex checks report an invalid pattern instead of throwing', () => {
  assert.equal(runCheck({ type: 'regex', value: '^\\d{3}$' }, '123').pass, true);
  const bad = runCheck({ type: 'regex', value: '(' }, 'x');
  assert.equal(bad.pass, false);
  assert.match(bad.detail, /invalid regex/);
});

test('number checks read the final number, with separators and tolerance', () => {
  assert.equal(lastNumber('Step 1: 12 apples. Answer: 1,234.5'), 1234.5);
  assert.equal(lastNumber('no digits'), null);
  assert.equal(runCheck({ type: 'number', value: '42' }, 'So the answer is 42.').pass, true);
  assert.equal(runCheck({ type: 'number', value: '42' }, '41 or 43').pass, false);
  assert.equal(runCheck({ type: 'number', value: '3.14', tolerance: 0.01 }, 'about 3.1416').pass, true);
  assert.equal(runCheck({ type: 'number', value: 'abc' }, '1').pass, false);
});

test('leaderboard() averages scores and counts wins and checks per contestant', () => {
  const rows = leaderboard([
    { contestants: ['a', 'b'], winner: 'a', results: [{ key: 'a', overall: 9, correctness: 10, check: true }, { key: 'b', overall: 5, correctness: 4, check: false }] },
    { contestants: ['a', 'b'], winner: 'b', results: [{ key: 'a', overall: 6, correctness: 6, check: true }, { key: 'b', overall: 8, correctness: 9, check: true }] },
    { contestants: ['a', 'c'], winner: null }, // unjudged and unchecked: counts as a round only
  ]);
  assert.deepEqual(rows.map((r) => r.key), ['a', 'b']);
  const a = rows[0];
  assert.equal(a.avgOverall, 7.5);
  assert.equal(a.avgCorrectness, 8);
  assert.deepEqual([a.wins, a.judged, a.rounds, a.checksPassed, a.checks], [1, 2, 3, 2, 2]);
  assert.equal(rows[1].checksPassed, 1);
});

test('leaderboard() still reads rounds saved before scores existed', () => {
  const rows = leaderboard([{ contestants: ['a', 'b'], winner: 'a' }]);
  assert.equal(rows[0].key, 'a');
  assert.equal(rows[0].avgOverall, null);
});
