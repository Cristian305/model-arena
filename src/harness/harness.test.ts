import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseConfig, pinnedModel, type ArenaModel } from '../config.ts';
import { mockProvider } from '../mock.ts';
import type { Provider } from '../providers/types.ts';
import { terminalTable, toMarkdown } from './report.ts';
import { belowThreshold, resolveContestants, runSuite } from './run.ts';
import { parseSuite, splitContestant } from './suite.ts';

const provider = parseConfig({
  providers: [{ id: 'fake', models: [{ model: 'smart', input: 1, output: 1, efforts: ['low', 'high'], defaultEffort: 'low' }, { model: 'dumb' }, { model: 'judge' }] }],
}).providers[0];
const models = new Map<string, ArenaModel>(provider.models.map((m) => [`fake/${m.model}`, pinnedModel(provider, m)]));
const find = async (id: string) => models.get(id);

/** "smart" answers correctly, "dumb" always says 0; the judge is the demo judge. */
const fake: Provider = {
  ...mockProvider,
  async stream(req, onText) {
    const answer = req.model === 'smart' ? (req.prompt.includes('2+2') ? 'It is 4' : 'Canberra') : '0';
    onText(answer);
    return { usage: { input: 10, output: 2 }, stopReason: 'stop' };
  },
};

const suite = parseSuite({
  name: 'Unit',
  models: ['fake/smart#high', 'fake/dumb'],
  judge: 'fake/judge',
  repeat: 2,
  concurrency: 3,
  cases: [
    { id: 'add', prompt: 'What is 2+2?', check: { type: 'number', value: '4' } },
    { id: 'capital', prompt: 'Capital of Australia?', check: { type: 'contains', value: 'canberra' } },
    { id: 'open', prompt: 'Say something' },
  ],
});

test('parseSuite() fills defaults and rejects duplicate case ids', () => {
  const s = parseSuite({ name: 'x', models: ['a/b'], cases: [{ id: 'c', prompt: 'p' }] });
  assert.deepEqual([s.repeat, s.concurrency, s.tools, s.cases[0].tags], [1, 2, false, []]);
  assert.throws(() => parseSuite({ name: 'x', models: ['a/b'], cases: [{ id: 'c', prompt: 'p' }, { id: 'c', prompt: 'q' }] }), /used twice/);
  assert.throws(() => parseSuite({ name: 'x', models: [], cases: [] }), /Invalid eval suite/);
});

test('splitContestant() separates the effort and keeps colons in model names', () => {
  assert.deepEqual(splitContestant('ollama/llama3:8b'), { id: 'ollama/llama3:8b', effort: null });
  assert.deepEqual(splitContestant('anthropic/claude-opus-5-5#high'), { id: 'anthropic/claude-opus-5-5', effort: 'high' });
});

test('resolveContestants() explains unknown models, bad efforts and duplicates', async () => {
  const [c] = await resolveContestants(['fake/smart'], find);
  assert.equal(c.effort, 'low'); // the model's default effort
  await assert.rejects(resolveContestants(['fake/missing'], find), /Unknown or unavailable model "fake\/missing"/);
  await assert.rejects(resolveContestants(['fake/smart#max'], find), /accepts: low, high/);
  await assert.rejects(resolveContestants(['fake/smart#low', 'fake/smart'], find), /listed twice/);
});

test('runSuite() runs every case × model × repeat and summarises pass rate, scores and cost', async () => {
  const progress: number[] = [];
  const report = await runSuite(suite, { find, clientFor: () => fake }, (p) => progress.push(p.done));

  assert.equal(report.results.length, 3 * 2 * 2);
  assert.deepEqual(progress, [1, 2, 3, 4, 5, 6]);
  // Results come back in suite order: case, then run, then model.
  assert.deepEqual(report.results.slice(0, 4).map((r) => `${r.caseId}:${r.run}:${r.key}`), ['add:0:fake/smart#high', 'add:0:fake/dumb', 'add:1:fake/smart#high', 'add:1:fake/dumb']);

  const [smart, dumb] = report.summary;
  assert.equal(smart.key, 'fake/smart#high');
  assert.deepEqual([smart.checksPassed, smart.checks, smart.passRate], [4, 4, 1]);
  assert.deepEqual([dumb.checksPassed, dumb.checks, dumb.passRate], [0, 4, 0]);
  assert.equal(smart.judged, 6);
  assert.equal(smart.wins + dumb.wins, 6); // one judge pick per case per run
  assert.equal(smart.costUSD, (6 * 12) / 1_000_000);
  assert.equal(smart.costComplete, true);
  assert.equal(dumb.costComplete, false); // "dumb" has no price
  assert.equal(report.judge, 'fake/judge');

  assert.deepEqual(belowThreshold(report, 0.5).map((s) => s.key), ['fake/dumb']);
  assert.deepEqual(belowThreshold(report, 0), []);
});

test('runSuite() can run checks only, and refuses tools when none are available', async () => {
  const report = await runSuite({ ...suite, judge: null, repeat: 1 }, { find, clientFor: () => fake });
  assert.equal(report.judge, null);
  assert.ok(report.results.every((r) => r.overall === null && !r.won));
  await assert.rejects(runSuite({ ...suite, tools: true }, { find, clientFor: () => fake }), /no MCP tools are available/);
  await assert.rejects(runSuite({ ...suite, judge: 'fake/nope' }, { find, clientFor: () => fake }), /judge model "fake\/nope"/);
});

test('a provider error is recorded against that model and the rest of the suite still runs', async () => {
  const flaky: Provider = {
    ...fake,
    async stream(req, onText) {
      if (req.model === 'dumb') throw new Error('rate limited');
      return fake.stream(req, onText);
    },
  };
  const report = await runSuite({ ...suite, judge: null, repeat: 1 }, { find, clientFor: () => flaky });
  const dumb = report.summary.find((s) => s.key === 'fake/dumb')!;
  assert.equal(dumb.errors, 3);
  assert.equal(report.summary[0].passRate, 1);
});

test('reports render a summary table and a per-case grid', async () => {
  const report = await runSuite(suite, { find, clientFor: () => fake });
  const md = toMarkdown(report);
  assert.match(md, /^# Eval: Unit/);
  assert.match(md, /\| fake · smart · high \| 100% \(4\/4\)/);
  assert.match(md, /\| add \| ✅/);
  assert.match(md, /## Failures and issues/);
  const table = terminalTable(report);
  assert.equal(table.split('\n').length, 4); // header, rule, two models
  assert.match(table.split('\n')[2], /^fake · smart · high/); // best pass rate first
});
