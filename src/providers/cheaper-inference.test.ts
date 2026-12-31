import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import { loadConfig, parseConfig, ROOT } from '../config.ts';
import { Registry } from './index.ts';

const id = 'cheaper-inference';
const model = 'gpt-4.1-mini';
const req = { model, prompt: 'hello', effort: null };
const judge = { ...req, system: 'score', schema: z.object({ winner: z.string() }) };
const original = process.env;
beforeEach(() => {
  process.env = { OPENAI_API_KEY: randomUUID(), CHEAPER_INFERENCE_API_KEY: randomUUID() };
});
afterEach(() => { process.env = original; });

function preset() {
  const provider = loadConfig(path.join(ROOT, 'arena.config.json')).providers.find((p) => p.id === id);
  assert.ok(provider);
  return provider;
}

test('Cheaper Inference requires both a config opt-in and its own key', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ data: [{ id: model }] }));
  const provider = preset();
  const config = parseConfig({
    judge: 'openai/' + model,
    providers: [
      { ...provider, enabled: false },
      { id: 'openai', apiKeyEnv: 'OPENAI_API_KEY', baseURL: 'https://api.openai.com/v1', discover: true },
    ],
  });
  const registry = new Registry(config);
  assert.equal(registry.defaultJudge, 'openai/' + model);
  assert.throws(() => registry.client(id), /Unknown provider/);
  assert.equal((await registry.models()).providers.some((p) => p.id === id), false);
  assert.ok(await registry.find(registry.defaultJudge!));
  const openai = fetch.mock.calls.find((c) => c.arguments[0] === 'https://api.openai.com/v1/models');
  assert.ok(openai);
  const headers = new Headers(openai.arguments[1]?.headers);
  assert.equal(headers.get('authorization'), 'Bearer ' + process.env.OPENAI_API_KEY);
  assert.equal(headers.has('x-ci-model-lock'), false);
  assert.equal(headers.has('x-ci-techniques'), false);

  delete process.env.CHEAPER_INFERENCE_API_KEY;
  const enabled = new Registry(parseConfig({ providers: [{ ...provider, enabled: true }] }));
  assert.equal((await enabled.models()).providers[0].status, 'no-key');
  assert.equal(await enabled.find(id + '/' + model), undefined);
  assert.throws(() => enabled.client(id), /CHEAPER_INFERENCE_API_KEY/);
  process.env.CHEAPER_INFERENCE_API_KEY = '   ';
  assert.equal((await enabled.models(true)).providers[0].status, 'no-key');
  assert.throws(() => enabled.client(id), /CHEAPER_INFERENCE_API_KEY/);
  assert.ok(fetch.mock.calls.every((c) => !String(c.arguments[0]).includes('cheaperinference')));
});

test('the pinned model uses model lock for both contestants and judges', async (t) => {
  const registry = new Registry(parseConfig({ providers: [{ ...preset(), enabled: true }] }));
  process.env.CHEAPER_INFERENCE_API_KEY = ' ' + process.env.CHEAPER_INFERENCE_API_KEY + ' ';
  const fetch = t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    if (!JSON.parse(String(init.body)).stream) return Response.json({ choices: [{ message: { content: '{"winner":"A"}' } }] });
    return new Response('data: {"choices":[{"delta":{"content":"hi"}}],"usage":{"prompt_tokens":3,"completion_tokens":1}}\n\ndata: [DONE]\n\n');
  });
  const pinned = await registry.find(id + '/' + model);
  assert.ok(pinned?.pinned);
  assert.equal(fetch.mock.callCount(), 0);
  const client = registry.client(pinned.provider);
  let text = '';
  const answer = await client.stream({ ...req, model: pinned.model }, (part) => (text += part));
  assert.equal(text, 'hi');
  assert.deepEqual(answer.usage, { input: 3, output: 1 });
  assert.deepEqual((await client.judge(judge)).value, { winner: 'A' });
  assert.equal(fetch.mock.callCount(), 2);
  for (const { arguments: [url, init] } of fetch.mock.calls) {
    assert.equal(url, 'https://api.cheaperinference.com/v1/chat/completions');
    assert.ok(init);
    assert.equal(init.method, 'POST');
    assert.equal(init.redirect, 'error');
    assert.equal(JSON.parse(String(init.body)).model, model);
    const headers = new Headers(init.headers);
    assert.equal(headers.get('authorization'), 'Bearer ' + process.env.CHEAPER_INFERENCE_API_KEY?.trim());
    assert.equal(headers.get('x-ci-model-lock'), '1');
    assert.equal(headers.get('x-ci-techniques'), 'off');
  }
});

test('the preset rejects conflicting credentials or destinations and keeps failures private', async (t) => {
  const enabled = { ...preset(), enabled: true };
  for (const override of [{ apiKeyEnv: 'OPENAI_API_KEY' }, { baseURL: 'https://example.org/v1' }]) {
    const registry = new Registry(parseConfig({ providers: [{ ...enabled, ...override }] }));
    assert.throws(() => registry.client(id), /CHEAPER_INFERENCE_API_KEY/);
  }
  const client = new Registry(parseConfig({ providers: [enabled] })).client(id);
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ error: { message: 'private' } }, { status: 401 }));
  await assert.rejects(client.judge(judge), { message: 'Cheaper Inference: bad or missing API key (check CHEAPER_INFERENCE_API_KEY)' });
  fetch.mock.mockImplementation(async () => new Response('data: {"error":{"message":"private"}}\n\n'));
  await assert.rejects(client.stream(req, () => {}), { message: 'Cheaper Inference: stream error' });
  fetch.mock.mockImplementation(async () => new Response('private'));
  await assert.rejects(client.judge(judge), { message: "Cheaper Inference: the judge's reply was not valid JSON." });
  fetch.mock.mockImplementation(async () => Response.redirect('https://example.org/', 307));
  await assert.rejects(client.stream(req, () => {}), /HTTP 307/);
  fetch.mock.mockImplementation(async () => { throw new TypeError('private'); });
  await assert.rejects(client.judge(judge), { message: 'Cheaper Inference: could not reach the API.' });
});
