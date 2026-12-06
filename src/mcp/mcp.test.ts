import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseConfig } from '../config.ts';
import { calculate } from './demo-server.ts';
import { McpHub, expandEnv, resultText, toolName } from './hub.ts';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

test('calculate() follows precedence and rejects anything that is not arithmetic', () => {
  assert.equal(calculate('2 + 3 * 4'), 14);
  assert.equal(calculate('(2 + 3) * 4'), 20);
  assert.equal(calculate('2 ^ 3 ^ 2'), 512); // right-associative
  assert.equal(calculate('-(4 - 10) / 3'), 2);
  assert.equal(calculate('(17 * 23) ^ 2 / 4'), 38220.25);
  assert.throws(() => calculate('1 / 0'), /finite/);
  assert.throws(() => calculate('process.exit()'), /unexpected/);
  assert.throws(() => calculate('(1 + 2'), /expected "\)"/);
});

test('toolName() prefixes the server and keeps within API limits', () => {
  assert.equal(toolName('demo', 'calculator'), 'demo__calculator');
  assert.equal(toolName('gh', 'list.issues'), 'gh__list_issues');
  assert.equal(toolName('s', 'x'.repeat(100)).length, 64);
});

test('expandEnv() fills ${VAR} from the environment', () => {
  assert.equal(expandEnv('Bearer ${TOKEN}', { TOKEN: 'abc' }), 'Bearer abc');
  assert.equal(expandEnv('${MISSING}x', {}), 'x');
});

test('resultText() flattens content and truncates huge results', () => {
  assert.equal(resultText({ content: [{ type: 'text', text: 'a' }, { type: 'image', mimeType: 'image/png' }] }), 'a\n[image image/png]');
  assert.equal(resultText({ content: [], structuredContent: { n: 1 } }), '{"n":1}');
  assert.match(resultText({ content: [{ type: 'text', text: 'x'.repeat(30_000) }] }), /\[truncated: 30000 characters in total\]$/);
});

test('config requires each MCP server to have either a command or a url', () => {
  const base = { providers: [{ id: 'p' }] };
  assert.equal(parseConfig({ ...base, mcpServers: [{ id: 'a', command: 'node' }] }).mcpServers[0].enabled, true);
  assert.throws(() => parseConfig({ ...base, mcpServers: [{ id: 'a' }] }), /either "command"/);
  assert.throws(() => parseConfig({ ...base, mcpServers: [{ id: 'a', command: 'x', url: 'http://y' }] }), /either "command"/);
});

test('McpHub connects to the bundled demo server over stdio and calls its tools', async () => {
  const hub = new McpHub(parseConfig({ providers: [{ id: 'p' }], mcpServers: [{ id: 'demo', command: process.execPath, args: ['src/mcp/demo-server.ts'] }] }).mcpServers, { cwd: ROOT });
  try {
    await hub.start();
    assert.deepEqual(hub.status()[0].status, 'ready');
    assert.deepEqual(hub.tools().map((t) => t.name).sort(), ['demo__calculator', 'demo__current_time', 'demo__word_count']);
    const calc = hub.tools().find((t) => t.name === 'demo__calculator')!;
    assert.equal((calc.inputSchema as { type?: string }).type, 'object');

    assert.deepEqual(await hub.call('demo__calculator', { expression: '6 * 7' }), { content: '42', isError: false });
    const bad = await hub.call('demo__calculator', { expression: '1 +' });
    assert.equal(bad.isError, true);
    assert.equal((await hub.call('nope__tool', {})).isError, true);
    assert.match((await hub.call('demo__word_count', { text: 'One two. Three!' })).content, /"words":3/);
  } finally {
    await hub.close();
  }
});

test('McpHub reports a server that fails to start instead of throwing', async () => {
  const hub = new McpHub(parseConfig({ providers: [{ id: 'p' }], mcpServers: [{ id: 'broken', command: 'definitely-not-a-real-command-xyz' }] }).mcpServers, { cwd: ROOT });
  await hub.start();
  assert.equal(hub.status()[0].status, 'error');
  assert.equal(hub.tools().length, 0);
  await hub.close();
});
