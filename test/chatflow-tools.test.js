'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeChatflowTools } = require('../lib/chatflow-tools');

const provider = { base_url: 'https://ai.chatflowsai.com/v1' };
const tool = name => ({ type: 'namespace', name: 'project', tools: [{
  type: 'function', name, defer_loading: true,
  parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
}] });
const discovery = name => [
  { type: 'tool_search_call', execution: 'client', call_id: 'call_' + name, arguments: { query: name }, status: 'completed' },
  { type: 'tool_search_output', id: 'tso_' + name, execution: 'client', call_id: 'call_' + name,
    status: 'completed', tools: [tool(name)], internal_chat_message_metadata_passthrough: { turn_id: 'turn-1' } },
];
const request = input => ({ model: 'gpt-6-astra', tools: [{ type: 'tool_search', execution: 'client' }],
  prompt_cache_key: 'stable-key', reasoning: { effort: 'max' }, input });

test('newly discovered definitions retain their history position and preserve earlier request prefix', () => {
  const first = request([{ role: 'developer', content: 'stable instructions' }, ...discovery('alpha')]);
  const before = structuredClone(first);
  const normalized = normalizeChatflowTools(first, provider);
  assert.deepEqual(first, before);
  assert.equal(normalized.input[1], first.input[1]);
  assert.deepEqual(normalized.input[2], { ...first.input[2], tools: [] });
  assert.deepEqual(normalized.input[3], { type: 'additional_tools', role: 'developer', tools: [tool('alpha')] });
  assert.deepEqual({ ...normalized, input: null }, { ...first, input: null });
  const next = normalizeChatflowTools(request([...first.input, { role: 'assistant', content: 'continue' }, ...discovery('beta')]), provider);
  assert.deepEqual(next.input.slice(0, normalized.input.length), normalized.input);
  assert.deepEqual(next.input.at(-1).tools, [tool('beta')]);
  assert.equal(normalizeChatflowTools(normalized, provider), normalized);
});

test('tool call IDs, namespaces, encrypted reasoning and returned results remain intact', () => {
  const history = [...discovery('alpha'),
    { type: 'reasoning', encrypted_content: 'opaque-reasoning' },
    { type: 'function_call', namespace: 'project', name: 'alpha', call_id: 'use_alpha', arguments: '{"value":"ok"}' },
    { type: 'function_call_output', call_id: 'use_alpha', output: 'verified' }];
  const normalized = normalizeChatflowTools(request(history), provider);
  assert.deepEqual(normalized.input.slice(-3), history.slice(-3));
  assert.equal(normalized.input[1].call_id, history[0].call_id);
});

test('other origins and unsupported discovery records pass through unchanged', () => {
  const body = request(discovery('alpha'));
  for (const base_url of ['https://api.openai.com/v1', 'https://ai.chatflowsai.com.evil.invalid/v1',
    'http://ai.chatflowsai.com/v1', 'not a URL']) {
    assert.equal(normalizeChatflowTools(body, { name: 'chatflow', base_url }), body);
  }
  for (const item of [
    { ...body.input[1], execution: 'server' }, { ...body.input[1], status: 'in_progress' },
    { ...body.input[1], tools: [] }, { ...body.input[1], tools: null },
    { type: 'function_call_output', output: 'ordinary output' },
  ]) {
    const unchanged = request([item]);
    assert.equal(normalizeChatflowTools(unchanged, provider), unchanged);
  }
  assert.equal(normalizeChatflowTools(null, provider), null);
});
