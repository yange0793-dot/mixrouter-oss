'use strict';
const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const { createMockUpstream } = require('./mock-upstream');
const { COMPACT_RULES, CODEX_COMPACT_PREFIX } = require('../lib/routing/compact-signature');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mixr-history-forwarding-'));
Object.assign(process.env, {
  MIXR_DATA_DIR: tmp, MIXR_CODEX_CONFIG: path.join(tmp, 'codex.toml'),
  MIXR_CLAUDE_SETTINGS: path.join(tmp, 'claude.json'), MIXR_RETRY_DELAY_MS: '0',
  MIXR_MAX_ATTEMPTS: '1', MIXR_CONV_RETRIES: '0',
});
const router = require('../mixrouter');
const mock = createMockUpstream();
const originalHttpsRequest = https.request;
let proxy, session = 0;
const history = count => Array.from({ length: count }, (_, i) => [
  { role: 'user', content: `user-${i}` },
  { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `answer-${i}` }] },
]).flat().concat({ role: 'user', content: 'continue' });

async function send(input, kind = 'responses', extra = {}) {
  const body = { model: 'mixr-main', stream: true, ...extra };
  if (kind === 'responses') body.input = input;
  else { body.messages = input; body.max_tokens = 32000; }
  const response = await fetch(`http://127.0.0.1:${proxy.address().port}/v1/${kind}`, {
    method: 'POST', headers: {
      'content-type': 'application/json', 'user-agent': kind === 'messages'
        ? 'claude-cli/2.1.282' : 'codex_cli_rs/0.172.0',
      'session-id': `history-session-${session}`,
      'x-claude-code-session-id': `history-session-${session}`,
    }, body: JSON.stringify(body),
  });
  return { status: response.status, headers: response.headers, text: await response.text(), body };
}

before(async () => {
  await new Promise(resolve => mock.server.listen(0, '127.0.0.1', resolve));
  // Keep the actual provider URLs so host-scoped adapters are exercised offline.
  https.request = function(options, callback) {
    if (['ai.chatflowsai.com', 'omniai.cc'].includes(options.hostname)) {
      return http.request({ ...options, protocol: 'http:', hostname: '127.0.0.1',
        port: mock.server.address().port, agent: false }, callback);
    }
    return Reflect.apply(originalHttpsRequest, this, arguments);
  };
  proxy = await router.listen(0, router.proxyHandler);
});
beforeEach(() => {
  session++;
  router._state.store = Object.fromEntries(['claude', 'codex'].map(app => [app, [
    { id: 'main', name: 'chatflow', base_url: 'https://ai.chatflowsai.com/v1', enabled: true,
      wire_api: 'responses', models: ['main-model'], api_key: 'fixture-main' },
    { id: 'summary', name: 'Summary', base_url: `http://127.0.0.1:${mock.server.address().port}`,
      enabled: true, wire_api: 'responses', models: ['summary-model'], api_key: 'fixture-summary' },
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
  https.request = originalHttpsRequest;
  require('../lib/upstream-proxy').destroyAgents();
  await Promise.all([proxy, mock.server].map(server => new Promise(resolve => {
    server.closeAllConnections();
    server.close(resolve);
  })));
  fs.rmSync(tmp, { recursive: true, force: true });
});

for (const name of ['chatflow', 'Omniai']) {
  test(`${name}: histories crossing 100 rounds keep all input, session and cache identifiers`, async () => {
    Object.assign(router._state.store.codex[0], { name,
      base_url: name === 'Omniai' ? 'https://omniai.cc/v1' : 'https://ai.chatflowsai.com/v1' });
    for (const count of [97, 98, 99, 100, 105, 196]) {
      const input = history(count);
      const result = await send(input, 'responses', { prompt_cache_key: 'original-cache', reasoning: { effort: 'max' } });
      assert.equal(result.status, 200, result.text);
      assert.match(result.text, /response.completed/);
      assert.equal(result.headers.get('x-reasoning-included'), null);
      const sent = mock.requests.at(-1);
      assert.deepEqual(sent.body, { ...result.body, model: 'main-model' });
      assert.equal(sent.headers['session-id'], `history-session-${session}`);
    }
    assert.equal(mock.requests.length, 6);
    assert.ok(mock.requests.every(request => request.body.model === 'main-model'));
  });
}

test('Chatflow forwards deferred tool definitions and long tool history without rewriting them', async () => {
  const tools = [{ type: 'function', name: 'lookup', description: 'Fixture lookup',
    parameters: { type: 'object', properties: {} }, strict: false }];
  const input = [
    { type: 'tool_search_call', id: 'search', call_id: 'search-call', execution: 'client', arguments: '{}' },
    { type: 'tool_search_output', id: 'search-result', call_id: 'search-call',
      execution: 'client', status: 'completed', tools },
    ...Array.from({ length: 105 }, (_, i) => [
      { type: 'reasoning', summary: [], encrypted_content: `opaque-${i}` },
      { type: 'function_call', call_id: `call-${i}`, name: 'lookup', arguments: '{}' },
      { type: 'function_call_output', call_id: `call-${i}`, output: `result-${i}` },
    ]).flat(),
  ];
  const result = await send(input, 'responses', { prompt_cache_key: 'tool-history-cache' });
  assert.equal(result.status, 200, result.text);
  assert.equal(mock.requests.length, 1);
  assert.deepEqual(mock.requests[0].body, { ...result.body, model: 'main-model' });
});

for (const kind of ['messages', 'chat/completions']) {
  test(`${kind}: more than 100 rounds forwards without a summary request`, async () => {
    const app = kind === 'messages' ? 'claude' : 'codex';
    router._state.store[app][0].wire_api = kind === 'messages' ? 'anthropic' : 'chat';
    const input = history(105).map(item => ({ role: item.role,
      content: typeof item.content === 'string' ? item.content : item.content[0].text }));
    const result = await send(input, kind);
    assert.equal(result.status, 200, result.text);
    assert.equal(mock.requests.length, 1);
    assert.deepEqual(mock.requests[0].body.messages, input);
    assert.equal(mock.requests[0].body.model, 'main-model');
  });
}

test('long ordinary requests do not need a configured compaction route', async () => {
  router._state.routes.rules = [];
  const result = await send(history(105));
  assert.equal(result.status, 200, result.text);
  assert.equal(mock.requests.length, 1);
  assert.deepEqual(mock.requests[0].body.input, result.body.input);
});

test('client-initiated compaction still uses the configured route', async () => {
  const input = [...history(105), { role: 'user', content: CODEX_COMPACT_PREFIX }];
  const result = await send(input);
  assert.equal(result.status, 200, result.text);
  assert.equal(mock.requests.length, 1);
  assert.equal(mock.requests[0].body.model, 'summary-model');
  assert.deepEqual(mock.requests[0].body.input, input);
});
