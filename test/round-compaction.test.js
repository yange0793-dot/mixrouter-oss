'use strict';
// Keep this filename as the regression boundary for the removed round summarizer.
const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createMockUpstream } = require('./mock-upstream');
const { waitFor } = require('./wait-for');
const { PREFIX } = require('../lib/proxy/round-history');
const { COMPACT_RULES, CODEX_COMPACT_PREFIX, FIXED_PREFIX } = require('../lib/routing/compact-signature');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mixr-no-round-summary-'));
Object.assign(process.env, {
  MIXR_DATA_DIR: tmp, MIXR_CODEX_CONFIG: path.join(tmp, 'codex.toml'),
  MIXR_CLAUDE_SETTINGS: path.join(tmp, 'claude.json'), MIXR_UPSTREAM_PROXY: '',
  MIXR_RESPONSE_ARCHIVE: 'off', MIXR_RETRY_DELAY_MS: '0', MIXR_MAX_ATTEMPTS: '2',
  MIXR_CONV_RETRIES: '0', MIXR_SSE_KEEPALIVE_MS: '0',
});
const router = require('../mixrouter');
const mock = createMockUpstream();
const MAIN = 'main-model';
const SUMMARY = 'summary-model';
const variants = [
  ['responses', 'responses'], ['responses', 'chat'], ['messages', 'anthropic'],
  ['messages', 'responses'], ['messages', 'chat'], ['chat/completions', 'chat'],
];
const appOf = kind => kind.startsWith('messages') ? 'claude' : 'codex';
const fieldOf = kind => kind.startsWith('responses') ? 'input' : 'messages';
const secret = (app, target, key = 'active') => `fixture-${app}-${target}-${key}`;
let proxy, ui, base, session = 0;
const sessionId = () => `no-summary-${session}`;
const sessionKey = app => `${app === 'claude' ? 'cc' : 'cx'}:${sessionId()}`;
const mainProvider = app => router._state.store[app][0];
const summaryProvider = app => router._state.store[app][1];
const settings = () => structuredClone({ store: router._state.store, slots: router._state.slotMap, routes: router._state.routes });

function history(count, kind = 'responses') {
  return Array.from({ length: count }, (_, i) => [
    { role: 'user', content: `user-${i}` },
    kind === 'responses'
      ? { type: 'message', role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text: `answer-${i}` }] }
      : { role: 'assistant', content: [{ type: 'text', text: `answer-${i}` }] },
  ]).flat().concat({ role: 'user', content: 'continue' });
}

function configure(kind, wire) {
  const app = appOf(kind);
  mainProvider(app).wire_api = wire;
  summaryProvider(app).wire_api = wire;
}

function payload(input, kind, extra) {
  return { model: 'mixr-main', stream: false,
    ...(kind === 'messages' ? { max_tokens: 32000 } : {}), ...extra, [fieldOf(kind)]: input };
}

function open(input, kind = 'responses', extra = {}, signal = AbortSignal.timeout(8000)) {
  return fetch(`http://127.0.0.1:${proxy.address().port}/v1/${kind}`, {
    method: 'POST', headers: { 'content-type': 'application/json',
      'user-agent': appOf(kind) === 'claude' ? 'claude-cli/2.1.282' : 'codex_cli_rs/0.172.0',
      'session-id': sessionId(), 'x-claude-code-session-id': sessionId() },
    body: JSON.stringify(payload(input, kind, extra)), signal,
  });
}

async function send(input, kind = 'responses', extra = {}) {
  const offset = mock.requests.length;
  const response = await open(input, kind, extra);
  const text = await response.text();
  let data;
  try { data = JSON.parse(text); } catch {}
  return { status: response.status, headers: response.headers, text, data, hits: mock.requests.slice(offset) };
}

async function api(route, method = 'GET', body) {
  const response = await fetch(`http://127.0.0.1:${ui.address().port}${route}`, {
    method, headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(5000),
  });
  const text = await response.text();
  return { status: response.status, text, data: JSON.parse(text) };
}

function textOf(content) {
  return typeof content === 'string' ? content : (Array.isArray(content) ? content : [])
    .filter(part => ['text', 'input_text', 'output_text'].includes(part.type)).map(part => part.text).join('');
}
const outgoingHistory = hit => hit.body.input || hit.body.messages;
const archiveMessages = input => input.filter(item => textOf(item.content).startsWith(PREFIX));
const recordOf = item => JSON.parse(textOf(item.content).slice(PREFIX.length));

function unfold(input) {
  const archives = archiveMessages(input);
  assert.equal(archives.length, 1);
  const record = recordOf(archives[0]);
  const native = input.filter(item => item !== archives[0]);
  const restored = Array(record.original_items);
  for (const { index, item } of record.items) restored[index] = item;
  record.retained_indexes.forEach((index, i) => { restored[index] = native[i]; });
  return restored.concat(native.slice(record.retained_indexes.length));
}

function assertRequest(result, app = 'codex', target = 'main', key = 'active') {
  assert.equal(result.status, 200, result.text);
  assert.equal(result.hits.length, 1, 'one upstream inference; no internal summary');
  assert.equal(result.headers.get('x-reasoning-included'), null);
  const hit = result.hits[0];
  assert.equal(hit.body.model, target === 'main' ? MAIN : SUMMARY);
  assert.equal(hit.headers.authorization, `Bearer ${secret(app, target, key)}`);
  return hit;
}

function compactInput(kind, count = 105) {
  const input = history(count, kind === 'responses/compact' ? 'responses' : kind);
  input.at(-1).content = kind.startsWith('responses') ? CODEX_COMPACT_PREFIX
    : FIXED_PREFIX + 'Your task is to create a detailed summary of the conversation so far.';
  return input;
}

before(async () => {
  await new Promise(resolve => mock.server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${mock.server.address().port}`;
  proxy = await router.listen(0, router.proxyHandler);
  ui = await router.listen(0, router.apiHandler);
});
beforeEach(() => {
  session++;
  router._state.store = Object.fromEntries(['claude', 'codex'].map(app => [app, ['main', 'summary'].map(target => ({
    id: `${app}-${target}`, name: target === 'main' ? 'Omniai' : 'Summary', enabled: true, base_url: base,
    wire_api: app === 'claude' ? 'anthropic' : 'responses', model: target === 'main' ? MAIN : SUMMARY,
    models: [target === 'main' ? MAIN : SUMMARY], api_key: secret(app, target), active_key: 'active',
    keys: [{ id: 'active', key: secret(app, target) }, { id: 'fixed', key: secret(app, target, 'fixed') }],
  }))]));
  router._state.slotMap = Object.fromEntries(['claude', 'codex'].map(app =>
    [app, { main: { provider: `${app}-main`, model: MAIN } }]));
  router._state.routes = { rules: ['claude', 'codex'].map(app => ({
    id: `${app}-compact`, app, provider_app: app, enabled: true, priority: 90,
    when: { body: COMPACT_RULES[0].body }, provider: `${app}-summary`, model: SUMMARY, pool: [], key_id: 'fixed',
  })) };
  router._state.sessions.clear();
  router._state.resetPools();
  mock.requests.length = 0;
  mock.setSseWrappedError(400, 'unused fixture', 0);
});
after(async () => {
  await api('/api/sessions', 'DELETE');
  require('../lib/upstream-proxy').destroyAgents();
  await Promise.all([ui, proxy, mock.server].map(server => new Promise(resolve => {
    server.closeAllConnections();
    server.close(resolve);
  })));
  fs.rmSync(tmp, { recursive: true, force: true });
});

for (const [kind, wire] of variants) {
  for (const configured of [true, false]) {
    test(`${kind} -> ${wire}: round history folds without a summarizer (${configured ? 'configured' : 'no'} compact route)`, async () => {
      configure(kind, wire);
      if (!configured) router._state.routes.rules = [];
      const before = settings();
      for (const round of [98, 99, 100, 101, 199, 200]) {
        const input = history(round - 1, kind), original = structuredClone(input);
        const result = await send(input, kind);
        const hit = assertRequest(result, appOf(kind));
        assert.equal(hit.url, `/v1/${wire === 'anthropic' ? 'messages' : wire === 'chat' ? 'chat/completions' : 'responses'}`);
        const archives = archiveMessages(outgoingHistory(hit));
        assert.equal(archives.length, round >= 99 ? 1 : 0);
        assert.equal(!!result.headers.get('x-mixrouter-history-fold'), round >= 99);
        if (archives.length) {
          const record = recordOf(archives[0]);
          assert.ok(record.items.length > 0);
          for (const { index, item } of record.items) assert.deepEqual(item, original[index]);
          const native = (kind === 'responses' && wire === 'responses')
            || (kind === 'messages' && wire === 'anthropic') || kind === 'chat/completions';
          if (native) assert.deepEqual(unfold(outgoingHistory(hit)), original);
        }
        assert.equal(textOf(outgoingHistory(hit).at(-1).content), 'continue');
        assert.deepEqual(input, original);
      }
      assert.deepEqual(settings(), before);
      assert.equal(mock.requests.filter(hit => hit.body.model === SUMMARY).length, 0);
    });
  }
}

test('Chatflowsai and chatflow use the same one-request fold without changing cache or inference parameters', async () => {
  for (const name of ['Chatflowsai', 'chatflow']) {
    mainProvider('codex').name = name;
    const input = [{ role: 'developer', content: 'keep instruction' }, ...history(100)];
    const extra = { stream: true, reasoning: { effort: 'max', summary: 'detailed' },
      include: ['reasoning.encrypted_content'], store: false, prompt_cache_key: 'client-cache',
      prompt_cache_retention: '24h', metadata: { task: 'fixture' },
      tools: [{ type: 'function', name: 'test_tool', parameters: { type: 'object' } }] };
    const result = await send(input, 'responses', extra);
    const hit = assertRequest(result);
    assert.equal(hit.headers['session-id'], sessionId());
    assert.deepEqual({ ...hit.body, input }, { model: MAIN, ...extra, input });
    assert.deepEqual(unfold(hit.body.input), input);
    assert.match(result.text, /response.completed/);
  }
});

test('Messages translated to Responses keep the normal conversion cache across the fold boundary', async () => {
  configure('messages', 'responses');
  const extra = { output_config: { effort: 'max' }, tools: [{ name: 'test_tool', input_schema: { type: 'object' } }] };
  const before = assertRequest(await send(history(97, 'messages'), 'messages', extra), 'claude');
  const after = assertRequest(await send(history(100, 'messages'), 'messages', extra), 'claude');
  assert.equal(after.body.prompt_cache_key, before.body.prompt_cache_key);
  assert.equal(after.headers['session-id'], before.headers['session-id']);
  assert.equal(after.body.reasoning.effort, 'max');
  assert.deepEqual(after.body.tools, before.body.tools);
  assert.equal(archiveMessages(after.body.input).length, 1);
});

for (const [kind, wire] of [['responses', 'responses'], ['messages', 'anthropic'], ['chat/completions', 'chat']]) {
  test(`${kind}: opaque history passes through with the original upstream error and no hidden summary`, async () => {
    configure(kind, wire);
    const input = Array.from({ length: 105 }, (_, n) => [
      { role: 'user', content: kind === 'responses' ? [{ type: 'input_file', file_id: `file-${n}` }]
        : kind === 'messages' ? [{ type: 'document', source: { type: 'text', media_type: 'text/plain', data: `file-${n}` } }]
          : [{ type: 'image_url', image_url: { url: `https://fixture.invalid/${n}.png` } }] },
      { role: 'assistant', content: kind === 'responses' ? [{ type: 'refusal', refusal: `refusal-${n}` }]
        : kind === 'messages' ? [{ type: 'redacted_thinking', data: `opaque-${n}` }] : null,
      ...(kind === 'chat/completions' ? { audio: { id: `audio-${n}` } } : {}) },
    ]).flat().concat({ role: 'user', content: 'continue' });
    const original = structuredClone(input);
    mock.setSseWrappedError(400, 'session_turn_limit_exceeded');
    const failed = await send(input, kind);
    assert.equal(failed.status, 400, failed.text);
    assert.match(failed.text, /session_turn_limit_exceeded/);
    assert.equal(failed.hits.length, 1);
    assert.equal(failed.hits[0].body.model, MAIN);
    assert.deepEqual(outgoingHistory(failed.hits[0]), original);
    assert.equal(failed.headers.get('x-mixrouter-history-fold'), null);
    assert.equal(failed.headers.get('x-reasoning-included'), null);
    const retried = assertRequest(await send(input, kind), appOf(kind));
    assert.deepEqual(outgoingHistory(retried), original);
    assert.deepEqual(input, original);
    assert.equal(mock.requests.length, 2);
    assert.equal((await api('/api/state')).data.active_requests, 0);
  });
}

for (const [name, extra, append] of [
  ['previous_response_id', { previous_response_id: 'private-response' }],
  ['conversation', { conversation: 'private-conversation' }],
  ['item_reference', {}, { type: 'item_reference', id: 'private-item' }],
  ['unpaired tool result', {}, { type: 'function_call_output', call_id: 'unknown', output: 'keep result' }],
]) {
  test(`${name} is forwarded unchanged instead of calling the old summarizer`, async () => {
    const input = history(105);
    if (append) input.push(append);
    const result = await send(input, 'responses', extra);
    assert.deepEqual(assertRequest(result).body, { model: MAIN, stream: false, ...extra, input });
    assert.equal(result.headers.get('x-mixrouter-history-fold'), null);
  });
}

for (const [kind, wire] of variants) {
  test(`${kind} -> ${wire}: normal token compression keeps its own model and fixed key`, async () => {
    configure(kind, wire);
    const app = appOf(kind);
    summaryProvider(app).name = 'chatflow';
    const before = settings();
    const input = compactInput(kind);
    const result = await send(input, kind);
    const hit = assertRequest(result, app, 'summary', 'fixed');
    assert.equal(result.headers.get('x-mixrouter-history-fold'), null);
    assert.equal(archiveMessages(outgoingHistory(hit)).length, 0);
    assert.equal(textOf(outgoingHistory(hit).at(-1).content), input.at(-1).content);
    assert.deepEqual(settings(), before);
    summaryProvider(app).keys[1].enabled = false;
    const disabled = settings();
    const rejected = await send(input, kind);
    assert.equal(rejected.status, 503, rejected.text);
    assert.equal(rejected.data.error[app === 'claude' ? 'type' : 'code'], 'provider_key_unavailable_error');
    assert.equal(rejected.hits.length, 0, 'never fall back to the active key or main model');
    assert.deepEqual(settings(), disabled);
  });

  test(`${kind} -> ${wire}: recognized token compression bypasses folding without a dedicated route`, async () => {
    configure(kind, wire);
    router._state.routes.rules = [];
    const input = compactInput(kind);
    const result = await send(input, kind);
    const hit = assertRequest(result, appOf(kind));
    assert.equal(result.headers.get('x-mixrouter-history-fold'), null);
    assert.equal(archiveMessages(outgoingHistory(hit)).length, 0);
    assert.equal(textOf(outgoingHistory(hit).at(-1).content), input.at(-1).content);
  });
}

test('native responses/compact preserves its endpoint, full body and fixed compression key', async () => {
  const input = history(105);
  const extra = { prompt_cache_key: 'compact-cache', store: false };
  const result = await send(input, 'responses/compact', extra);
  const hit = assertRequest(result, 'codex', 'summary', 'fixed');
  assert.equal(hit.url, '/v1/responses/compact');
  assert.deepEqual(hit.body, { model: SUMMARY, stream: false, ...extra, input });
  assert.equal(result.headers.get('x-mixrouter-history-fold'), null);
});

for (const wire of ['anthropic', 'responses']) {
  test(`${wire}: count_tokens retains its existing upstream/local behavior without folding`, async () => {
    configure('messages', wire);
    const input = history(105, 'messages');
    const result = await send(input, 'messages/count_tokens');
    assert.equal(result.status, 200, result.text);
    assert.equal(result.headers.get('x-mixrouter-history-fold'), null);
    assert.equal(result.headers.get('x-reasoning-included'), null);
    if (wire === 'anthropic') {
      const hit = assertRequest(result, 'claude');
      assert.equal(hit.url, '/v1/messages/count_tokens');
      assert.deepEqual(hit.body.messages, input);
      assert.equal(result.data.input_tokens, 42);
    } else {
      assert.equal(result.hits.length, 0);
      assert.ok(result.data.input_tokens > 0);
    }
  });
}

for (const kind of ['responses', 'messages']) {
  test(`${kind}: session-bound keys and configuration remain unchanged after folding`, async () => {
    const app = appOf(kind);
    assertRequest(await send(history(0, kind), kind), app);
    const binding = { provider: `${app}-main`, key_id: 'fixed' };
    const saved = await api(`/api/sessions/${encodeURIComponent(sessionKey(app))}/binding`, 'PUT', { binding });
    assert.equal(saved.status, 200, saved.text);
    const before = settings();
    const result = await send(history(100, kind), kind);
    assertRequest(result, app, 'main', 'fixed');
    assert.ok(result.headers.get('x-mixrouter-history-fold'));
    const row = (await api('/api/sessions')).data.sessions.find(item => item.key === sessionKey(app));
    assert.deepEqual(row.session_binding, binding);
    assert.deepEqual([row.actual.provider, row.actual.key_id, row.actual.key_source],
      [`${app}-main`, 'fixed', 'session_binding']);
    assert.deepEqual(settings(), before);
    const reset = await send(history(0, kind), kind);
    assertRequest(reset, app, 'main', 'fixed');
    assert.equal(reset.headers.get('x-mixrouter-history-fold'), null);
    assert.deepEqual(outgoingHistory(reset.hits[0]), history(0, kind));
  });
}

test('folded retries use the same history, session and cache rather than a cached summary', async () => {
  const input = history(105), original = structuredClone(input);
  const extra = { prompt_cache_key: 'client-cache', reasoning: { effort: 'max' } };
  mock.setSseWrappedError(503, 'retry fixture', 1);
  const result = await send(input, 'responses', extra);
  assert.equal(result.status, 200, result.text);
  assert.equal(result.hits.length, 2);
  assert.equal(result.headers.get('x-reasoning-included'), null);
  assert.deepEqual(result.hits[0].body, result.hits[1].body);
  for (const hit of result.hits) {
    assert.equal(hit.body.model, MAIN);
    assert.equal(hit.body.prompt_cache_key, 'client-cache');
    assert.equal(hit.headers['session-id'], sessionId());
    assert.deepEqual(unfold(hit.body.input), original);
  }
  input[0].content = 'edited history';
  const edited = assertRequest(await send(input));
  assert.deepEqual(unfold(edited.body.input), input);
  assert.equal(mock.requests.filter(hit => hit.body.model === SUMMARY).length, 0);
});

test('other providers keep long histories intact', async () => {
  mainProvider('codex').name = 'Other';
  const input = history(200);
  const result = await send(input);
  assert.deepEqual(assertRequest(result).body.input, input);
  assert.equal(result.headers.get('x-mixrouter-history-fold'), null);
});

test('client cancellation after folding makes no summary request and leaves no active request', async t => {
  const original = mock.server.listeners('request');
  let closed = false;
  mock.server.removeAllListeners('request');
  mock.server.on('request', (req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      mock.requests.push({ url: req.url, headers: req.headers, body: JSON.parse(Buffer.concat(chunks)) });
      res.once('close', () => { closed = true; });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"type":"response.output_text.delta","delta":"started"}\n\n');
    });
  });
  t.after(() => {
    mock.server.removeAllListeners('request');
    for (const listener of original) mock.server.on('request', listener);
  });
  const response = await open(history(100), 'responses', { stream: true });
  const reader = response.body.getReader();
  try {
    assert.equal(response.status, 200);
    assert.ok(response.headers.get('x-mixrouter-history-fold'));
    assert.equal((await reader.read()).done, false);
  } finally { await reader.cancel(); }
  await waitFor(() => closed, { label: 'folded upstream stream closed after cancellation' });
  assert.equal(mock.requests.length, 1);
  assert.equal(mock.requests[0].body.model, MAIN);
  assert.equal((await api('/api/state')).data.active_requests, 0);
});
