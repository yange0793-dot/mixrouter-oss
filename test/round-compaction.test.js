'use strict';
const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createMockUpstream } = require('./mock-upstream');
const { COMPACT_RULES, CODEX_COMPACT_PREFIX } = require('../lib/routing/compact-signature');
const { limitedProvider, assistantGroups, runSummary } = require('../lib/proxy/round-compaction');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mixr-round-compact-'));
process.env.MIXR_DATA_DIR = tmp;
process.env.MIXR_CODEX_CONFIG = path.join(tmp, 'codex.toml');
process.env.MIXR_CLAUDE_SETTINGS = path.join(tmp, 'claude.json');
process.env.MIXR_RETRY_DELAY_MS = '0';
process.env.MIXR_MAX_ATTEMPTS = '1';
process.env.MIXR_CONV_RETRIES = '0';
const router = require('../mixrouter');
const mock = createMockUpstream();
let proxy, ui, base, session = 0;

const textHistory = count => Array.from({ length: count }, (_, i) => [
  { role: 'user', content: `user-${i}` },
  { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `answer-${i}` }] },
]).flat().concat({ role: 'user', content: 'continue' });
// Text/tool histories now use lossless folding. Keep exercising the fallback
// with native-only content that the folder cannot encode as plain text.
const history = count => textHistory(count).map((item, i) => i === count * 2 ? item : {
  ...item, content: item.role === 'user'
    ? [{ type: 'input_file', file_id: `file-${i}` }]
    : [{ type: 'refusal', refusal: `answer-${i}` }],
});
const summaryRequests = () => mock.requests.filter(request => request.body.model === 'summary-model');
const mainRequests = () => mock.requests.filter(request => request.body.model === 'main-model');
const send = async (input, kind = 'responses', extra = {}, headers = {}) => {
  const body = { model: 'mixr-main', stream: false, ...extra };
  if (kind === 'responses') body.input = input;
  else { body.messages = input; body.max_tokens = 32000; }
  const res = await fetch(`http://127.0.0.1:${proxy.address().port}/v1/${kind}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': kind === 'messages'
      ? 'claude-cli/2.1.282' : 'codex_cli_rs/0.172.0',
    'session-id': `round-session-${session}`, 'x-claude-code-session-id': `round-session-${session}`, ...headers },
    body: JSON.stringify(body),
  });
  return { status: res.status, headers: res.headers, text: await res.text() };
};
const state = async () => (await fetch(`http://127.0.0.1:${ui.address().port}/api/state`)).json();

before(async () => {
  await new Promise(resolve => mock.server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${mock.server.address().port}`;
  proxy = await router.listen(0, router.proxyHandler);
  ui = await router.listen(0, router.apiHandler);
});
beforeEach(() => {
  session++;
  router._state.store = Object.fromEntries(['claude', 'codex'].map(app => [app, [
    { id: 'main', name: 'Omniai', base_url: base, enabled: true, wire_api: 'responses',
      models: ['main-model'], api_key: 'fixture-main' },
    { id: 'summary', name: 'Summary', base_url: base, enabled: true, wire_api: 'responses',
      models: ['summary-model'], api_key: 'fixture-summary-active', active_key: 'active',
      keys: [{ id: 'active', key: 'fixture-summary-active' }, { id: 'fixed', key: 'fixture-summary-fixed' }] },
  ]]));
  router._state.slotMap = Object.fromEntries(['claude', 'codex'].map(app =>
    [app, { main: { provider: 'main', model: 'main-model' } }]));
  router._state.routes = { rules: ['claude', 'codex'].map(app => ({
    id: `${app}-compact`, app, provider_app: app, enabled: true, priority: 90,
    when: { body: COMPACT_RULES[0].body }, provider: 'summary', model: 'summary-model', pool: [],
  })) };
  router._state.sessions.clear();
  router._state.resetPools();
  mock.requests.length = 0;
});
after(async () => {
  await Promise.all([ui, proxy, mock.server].map(server => new Promise(resolve => {
    server.closeAllConnections();
    server.close(resolve);
  })));
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('provider names and exact domain suffixes identify only the two limited services', () => {
  for (const provider of [
    { name: 'Omniai' }, { name: 'chatflow' }, { name: 'Chatflowsai' },
    { name: 'renamed', base_url: 'https://sub.omniai.cc/v1' },
    { name: 'renamed', base_url: 'https://ai.chatflowsai.com/v1' },
  ]) assert.equal(limitedProvider(provider), true);
  for (const provider of [
    { name: 'Other' }, { base_url: 'https://omniai.cc.example.org' },
    { base_url: 'https://fakechatflowsai.com' },
  ]) assert.equal(limitedProvider(provider), false);
});

for (const name of ['Omniai', 'chatflow']) {
  test(`${name}: native-only fallback passes round 98 and uses configured compaction on round 99`, async () => {
    router._state.store.codex[0].name = name;
    const before = await send(history(97));
    assert.equal(before.status, 200);
    assert.equal(before.headers.get('x-reasoning-included'), null);
    assert.equal(summaryRequests().length, 0);
    const original = history(98);
    const snapshot = structuredClone(original);
    const result = await send(original, 'responses', { stream: true, reasoning: { effort: 'max' },
      prompt_cache_key: 'client-cache', tools: [{ type: 'function', name: 'test_tool', parameters: { type: 'object' } }] });
    assert.equal(result.status, 200, result.text);
    assert.equal(result.headers.get('x-reasoning-included'), 'true');
    assert.match(result.text, /response.completed/);
    assert.match(result.text, /mock-echo:main-model/);
    assert.deepEqual(mock.requests.slice(-2).map(request => request.body.model), ['summary-model', 'main-model']);
    const compact = summaryRequests()[0], main = mainRequests().at(-1);
    assert.ok(compact.body.input[0].content.startsWith(CODEX_COMPACT_PREFIX));
    assert.equal(compact.body.reasoning.effort, 'max');
    assert.equal(compact.body.tools, undefined);
    assert.match(main.body.input[0].content[0].text, /mock-echo:summary-model/);
    assert.equal(main.body.input.at(-1).content, 'continue');
    assert.equal(main.body.tools[0].name, 'test_tool');
    assert.equal(main.body.reasoning.effort, 'max');
    assert.notEqual(main.body.prompt_cache_key, 'client-cache');
    assert.equal(main.headers['session-id'], main.body.prompt_cache_key);
    assert.notEqual(main.headers['session-id'], `round-session-${session}`);
    assert.deepEqual(original, snapshot);
    assert.equal((await state()).active_requests, 0);
  });
}

test('summary cache resets counting and supports another complete cycle in the same conversation', async () => {
  const first = await send(history(98));
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('x-reasoning-included'), 'true');
  const firstSession = mainRequests().at(-1).headers['session-id'];
  const cached = await send(history(195));
  assert.equal(cached.status, 200);
  assert.equal(cached.headers.get('x-reasoning-included'), 'true');
  assert.equal(summaryRequests().length, 1);
  assert.equal(mainRequests().at(-1).headers['session-id'], firstSession);
  assert.equal(assistantGroups(mainRequests().at(-1).body.input, true).length, 97);
  const nextCycle = await send(history(196));
  assert.equal(nextCycle.status, 200);
  assert.equal(nextCycle.headers.get('x-reasoning-included'), 'true');
  assert.equal(summaryRequests().length, 2);
  assert.notEqual(mainRequests().at(-1).headers['session-id'], firstSession);
  assert.equal(assistantGroups(mainRequests().at(-1).body.input, true).length, 0);
  assert.match(summaryRequests()[1].body.input[0].content, /mock-echo:summary-model/);
});

test('tool continuations count once per model response and keep the final call/result pair', async () => {
  const input = history(97).slice(0, -1);
  input.push({ role: 'user', content: 'run a tool' },
    { type: 'reasoning', summary: [], encrypted_content: 'old-ciphertext' },
    { type: 'function_call', call_id: 'last-call', name: 'test_tool', arguments: '{}' },
    { type: 'function_call_output', call_id: 'last-call', output: 'tool result must survive' });
  assert.equal(assistantGroups(input, true).length, 98);
  assert.equal((await send(input)).status, 200);
  const main = mainRequests().at(-1).body.input;
  assert.equal(summaryRequests().length, 1);
  assert.deepEqual(main.slice(-3), input.slice(-3));
  assert.equal(assistantGroups(main, true).length, 1);
});

test('Claude uses its own compact route and fixed key, preserving normal slot and account settings', async () => {
  const input = textHistory(98).map(item => ({ role: item.role, content: typeof item.content === 'string'
    ? item.content : item.content.map(part => ({ type: 'text', text: part.text })) }));
  router._state.routes.rules[0].key_id = 'fixed';
  const slots = structuredClone(router._state.slotMap);
  const store = structuredClone(router._state.store);
  const result = await send(input, 'messages', { output_config: { effort: 'max' } });
  assert.equal(result.status, 200, result.text);
  assert.equal(result.headers.get('x-reasoning-included'), null);
  assert.equal(summaryRequests()[0].headers.authorization, 'Bearer fixture-summary-fixed');
  assert.match(mainRequests().at(-1).body.input[0].content[0].text, /mock-echo:summary-model/);
  assert.deepEqual(router._state.slotMap, slots);
  assert.deepEqual(router._state.store, store);
  const logs = await (await fetch(`http://127.0.0.1:${ui.address().port}/api/logs?limit=2`)).json();
  assert.deepEqual(logs.logs.map(log => [log.rule, log.model_out, log.status]), [
    ['slot:claude/main', 'main-model', 200], ['claude-compact', 'summary-model', 200],
  ]);
});

test('a Chat client still compacts via the Codex Responses route before resuming Chat', async () => {
  router._state.store.codex[0].wire_api = 'chat';
  const input = textHistory(98).map(item => ({ role: item.role, content: typeof item.content === 'string'
    ? item.content : item.content[0].text }));
  const result = await send(input, 'chat/completions');
  assert.equal(result.status, 200, result.text);
  assert.equal(result.headers.get('x-reasoning-included'), null);
  assert.equal(summaryRequests()[0].url, '/v1/responses');
  assert.equal(mainRequests()[0].url, '/v1/chat/completions');
  assert.match(mainRequests()[0].body.messages[0].content, /mock-echo:summary-model/);
});

test('Responses translated to Chat retain summarized-context accounting and original usage', async () => {
  router._state.store.codex[0].wire_api = 'chat';
  const result = await send(textHistory(98), 'responses', { stream: true });
  assert.equal(result.status, 200, result.text);
  assert.equal(result.headers.get('x-reasoning-included'), 'true');
  assert.equal(mainRequests()[0].url, '/v1/chat/completions');
  const events = result.text.split('\n').filter(line => line.startsWith('data: {'))
    .map(line => JSON.parse(line.slice(6)));
  const completed = events.find(event => event.type === 'response.completed');
  assert.equal(completed.response.usage.input_tokens, 21);
  assert.equal(completed.response.usage.output_tokens, 13);
});

test('other providers with the same model and long history remain unchanged', async () => {
  router._state.store.codex[0].name = 'Unrestricted';
  const input = history(105);
  const result = await send(input);
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('x-reasoning-included'), null);
  assert.equal(summaryRequests().length, 0);
  assert.deepEqual(mainRequests()[0].body.input, input);
});

test('missing compact configuration blocks the long request without using the main model as a summarizer', async () => {
  router._state.routes.rules = [];
  const result = await send(history(98));
  assert.equal(result.status, 503, result.text);
  assert.equal(JSON.parse(result.text).error.code, 'forced_compaction_error');
  assert.equal(mock.requests.length, 0);
  assert.equal((await state()).active_requests, 0);
});

test('an unavailable pinned compact key never falls back to an active key or the main model', async () => {
  router._state.routes.rules[1].key_id = 'fixed';
  router._state.store.codex[1].keys[1].enabled = false;
  const result = await send(history(98));
  assert.equal(result.status, 503, result.text);
  assert.equal(mock.requests.length, 0);
  assert.equal((await state()).active_requests, 0);
});

test('failed compaction preserves the original history and a subsequent request can retry it', async () => {
  mock.setSseWrappedError(400, 'summary rejected', 1);
  const input = history(98);
  const snapshot = structuredClone(input);
  const failed = await send(input);
  assert.equal(failed.status, 400, failed.text);
  assert.equal(mainRequests().length, 0);
  assert.deepEqual(input, snapshot);
  assert.equal((await send(input)).status, 200);
  assert.equal(summaryRequests().length, 2);
  assert.equal(mainRequests().length, 1);
});

test('history edits invalidate a checkpoint; different sessions cannot reuse each other summaries', async () => {
  const input = history(98);
  assert.equal((await send(input)).status, 200);
  assert.equal((await send(input)).status, 200);
  assert.equal(summaryRequests().length, 1);
  input[0].content = 'edited task';
  assert.equal((await send(input)).status, 200);
  assert.equal(summaryRequests().length, 2);
  session++;
  assert.equal((await send(input)).status, 200);
  assert.equal(summaryRequests().length, 3);
});

test('long client-initiated compact requests bypass the round guard even on a limited compact provider', async () => {
  router._state.store.codex[1].name = 'chatflow';
  const input = history(120);
  input.push({ role: 'user', content: CODEX_COMPACT_PREFIX });
  const result = await send(input);
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('x-reasoning-included'), null);
  assert.equal(summaryRequests().length, 1);
  assert.deepEqual(summaryRequests()[0].body.input, input);
  assert.equal(mainRequests().length, 0);
});

test('client history reset stops advertising usage for an earlier summarized context', async () => {
  assert.equal((await send(history(98))).headers.get('x-reasoning-included'), 'true');
  const reset = history(0);
  const result = await send(reset);
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('x-reasoning-included'), null);
  assert.deepEqual(mainRequests().at(-1).body.input, reset);
});

test('system instructions and opaque native compaction survive replacement of readable history', async () => {
  const preserved = [{ role: 'developer', content: 'keep this exact instruction' },
    { type: 'compaction', encrypted_content: 'opaque-existing-state' }];
  assert.equal((await send([...preserved, ...history(98)])).status, 200);
  assert.deepEqual(mainRequests().at(-1).body.input.slice(0, 2), preserved);
  assert.ok(!summaryRequests()[0].body.input[0].content.includes('opaque-existing-state'));
});

test('incomplete, empty and tool-producing summaries are never accepted as compaction', async () => {
  for (const output of [
    { status: 'incomplete', output: [{ type: 'message', content: [{ type: 'output_text', text: 'truncated' }] }] },
    { status: 'completed', output: [] },
    { status: 'completed', output: [{ type: 'function_call', name: 'tool' },
      { type: 'message', content: [{ type: 'output_text', text: 'not a summary' }] }] },
  ]) {
    const parent = { res: new EventEmitter(), deadlineAt: Date.now() + 1000 };
    await assert.rejects(runSummary((req, res) => {
      req.resume();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(output));
    }, { kind: 'responses', req: { headers: {} } }, {}, parent), /压缩/);
    assert.equal(parent.res.listenerCount('close'), 0);
  }
});

test('client cancellation destroys the internal request and leaves no close listener behind', async () => {
  const parent = { res: new EventEmitter(), deadlineAt: Date.now() + 1000 };
  let internal;
  const pending = runSummary((req, res) => { internal = { req, res }; },
    { kind: 'responses', req: { headers: {} } }, {}, parent);
  parent.res.emit('close');
  await assert.rejects(pending, /取消/);
  assert.equal(internal.req.destroyed, true);
  assert.equal(internal.res.destroyed, true);
  assert.equal(parent.res.listenerCount('close'), 0);
});
