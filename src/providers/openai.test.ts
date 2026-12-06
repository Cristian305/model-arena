import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { z } from 'zod';
import { ToolCallAssembler, extractJSON, openaiProvider, toOpenAIMessages } from './openai.ts';
import { ProviderError } from './types.ts';

// A tiny stand-in for an OpenAI-compatible server.
let server: Server;
let baseURL = '';
let lastBody: Record<string, unknown> = {};
let lastAuth: string | undefined;

before(async () => {
  server = createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    lastBody = raw ? JSON.parse(raw) : {};
    lastAuth = req.headers.authorization;
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'models/gemini-x' }, { id: 'priced', pricing: { prompt: '0.000002', completion: '0.00001' } }] }));
    }
    if (lastBody.model === 'missing') {
      res.writeHead(404, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: 'no such model' } }));
    }
    if (lastBody.stream && lastBody.model === 'tooler') {
      // A tool call split across chunks, the way real servers stream it.
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunk = (tool_calls: unknown, finish: string | null = null) => `data: ${JSON.stringify({ choices: [{ delta: { tool_calls }, finish_reason: finish }] })}\n\n`;
      res.write(chunk([{ index: 0, id: 'call_a', function: { name: 'demo__calc', arguments: '{"expr' } }]));
      res.write(chunk([{ index: 0, function: { arguments: 'ession":"6*7"}' } }]));
      res.write(chunk([{ index: 1, id: 'call_b', function: { name: 'demo__time', arguments: '' } }], 'tool_calls'));
      return res.end('data: [DONE]\n\n');
    }
    if (lastBody.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      // Split one event across two writes to check buffering.
      res.write('data: {"choices":[{"delta":{"content":"Hel"}}]}\n\nda');
      res.write('ta: {"choices":[{"delta":{"content":"lo"},"finish_reason":"stop"}]}\r\n\r\n');
      res.write(': keep-alive comment\n\n');
      res.write('data: {"choices":[],"usage":{"prompt_tokens":7,"completion_tokens":2}}\n\n');
      return res.end('data: [DONE]\n\n');
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'Sure:\n```json\n{"winner":"A"}\n```' } }], usage: { prompt_tokens: 3, completion_tokens: 4 } }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/`;
});

after(() => server.close());

test('stream() joins split SSE events, reports usage and sends the key and effort', async () => {
  const p = openaiProvider({ label: 'Test', baseURL, apiKey: 'sk-test' });
  let text = '';
  const r = await p.stream({ model: 'm', prompt: 'hi', effort: 'high' }, (t) => (text += t));
  assert.equal(text, 'Hello');
  assert.deepEqual(r.usage, { input: 7, output: 2 });
  assert.equal(r.stopReason, 'stop');
  assert.equal(lastAuth, 'Bearer sk-test');
  assert.equal(lastBody.reasoning_effort, 'high');
});

test('stream() omits reasoning_effort when no effort is chosen', async () => {
  await openaiProvider({ label: 'Test', baseURL }).stream({ model: 'm', prompt: 'hi', effort: null }, () => {});
  assert.equal('reasoning_effort' in lastBody, false);
});

test('HTTP errors become readable ProviderErrors', async () => {
  const p = openaiProvider({ label: 'Test', baseURL });
  await assert.rejects(p.stream({ model: 'missing', prompt: 'hi', effort: null }, () => {}), (e: Error) => e instanceof ProviderError && /Test: model or endpoint not found: no such model/.test(e.message));
});

test('unreachable servers give a hint instead of a stack trace', async () => {
  const p = openaiProvider({ label: 'Local', baseURL: 'http://127.0.0.1:9/v1' });
  await assert.rejects(p.stream({ model: 'm', prompt: 'hi', effort: null }, () => {}), /Local: could not reach .* Is it running\?/);
});

test('judge() validates the JSON in the reply against the schema', async () => {
  const p = openaiProvider({ label: 'Test', baseURL });
  const r = await p.judge({ model: 'm', system: 's', prompt: 'p', schema: z.object({ winner: z.string() }) });
  assert.deepEqual(r.value, { winner: 'A' });
  await assert.rejects(p.judge({ model: 'm', system: 's', prompt: 'p', schema: z.object({ scores: z.array(z.number()) }) }), /did not match/);
});

test('listModels() strips Gemini prefixes and converts per-token prices', async () => {
  const models = await openaiProvider({ label: 'Test', baseURL }).listModels!();
  assert.deepEqual(models[0], { model: 'gemini-x', label: undefined });
  assert.equal(models[1].input, 2);
  assert.equal(models[1].output, 10);
});

test('stream() assembles tool calls streamed in pieces and sends tools in function format', async () => {
  const p = openaiProvider({ label: 'Test', baseURL });
  const tools = [{ name: 'demo__calc', description: 'calc', inputSchema: { type: 'object', properties: { expression: { type: 'string' } } } }];
  const r = await p.stream({ model: 'tooler', prompt: 'hi', effort: null, tools }, () => {});
  assert.deepEqual(r.toolCalls, [
    { id: 'call_a', name: 'demo__calc', args: { expression: '6*7' } },
    { id: 'call_b', name: 'demo__time', args: {} },
  ]);
  assert.equal(r.stopReason, 'tool_calls');
  assert.equal(r.assistant?.toolCalls.length, 2);
  assert.deepEqual(lastBody.tools, [{ type: 'function', function: { name: 'demo__calc', description: 'calc', parameters: tools[0].inputSchema } }]);
});

test('toOpenAIMessages() replays tool calls and results in Chat Completions form', () => {
  const msgs = toOpenAIMessages('q', [
    { role: 'assistant', text: '', toolCalls: [{ id: 'c1', name: 't', args: { a: 1 } }] },
    { role: 'tool', results: [{ id: 'c1', name: 't', content: 'out', isError: false }, { id: 'c2', name: 't', content: 'bad', isError: true }] },
  ]);
  assert.deepEqual(msgs, [
    { role: 'user', content: 'q' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 't', arguments: '{"a":1}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'out' },
    { role: 'tool', tool_call_id: 'c2', content: 'Error: bad' },
  ]);
});

test('ToolCallAssembler survives malformed arguments and missing ids', () => {
  const a = new ToolCallAssembler();
  a.add([{ function: { name: 'x', arguments: '{not json' } }]);
  assert.deepEqual(a.calls(), [{ id: 'call_0', name: 'x', args: {} }]);
});

test('extractJSON() finds the object inside prose or fences', () => {
  assert.deepEqual(extractJSON('{"a":1}'), { a: 1 });
  assert.deepEqual(extractJSON('Here you go: {"a":{"b":2}} hope that helps'), { a: { b: 2 } });
  assert.throws(() => extractJSON('no json here'));
});
