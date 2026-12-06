import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toAnthropicMessages, toAnthropicTools } from './anthropic.ts';

test('toAnthropicTools() always gives an object input schema', () => {
  const [tool] = toAnthropicTools([{ name: 'demo__calc', description: 'calc', inputSchema: { properties: { x: { type: 'number' } } } }]);
  assert.deepEqual(tool, { name: 'demo__calc', description: 'calc', input_schema: { properties: { x: { type: 'number' } }, type: 'object' } });
});

test('toAnthropicMessages() sends tool results back as a user turn of tool_result blocks', () => {
  const msgs = toAnthropicMessages('q', [
    { role: 'assistant', text: 'Let me check.', toolCalls: [{ id: 'tu_1', name: 't', args: { a: 1 } }] },
    { role: 'tool', results: [{ id: 'tu_1', name: 't', content: 'out', isError: false }] },
  ]);
  assert.deepEqual(msgs, [
    { role: 'user', content: 'q' },
    { role: 'assistant', content: [{ type: 'text', text: 'Let me check.' }, { type: 'tool_use', id: 'tu_1', name: 't', input: { a: 1 } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'out', is_error: false }] },
  ]);
});

test('toAnthropicMessages() replays the raw assistant content, keeping thinking blocks', () => {
  const raw = [{ type: 'thinking', thinking: 'hmm', signature: 'sig' }, { type: 'tool_use', id: 'tu_1', name: 't', input: {} }];
  const msgs = toAnthropicMessages('q', [{ role: 'assistant', text: '', toolCalls: [{ id: 'tu_1', name: 't', args: {} }], raw }]);
  assert.deepEqual(msgs[1], { role: 'assistant', content: raw });
});
