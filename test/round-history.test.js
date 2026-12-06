'use strict';
const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createMockUpstream } = require('./mock-upstream');
const { prepareRoundHistory, responseGroups, isHistoryArchive, PREFIX } = require('../lib/proxy/round-history');
const { CODEX_COMPACT_PREFIX } = require('../lib/routing/compact-signature');

const provider = { name: 'Omniai', wire_api: 'responses' };
const history = (count, offset = 0) => Array.from({ length: count }, (_, index) => {
  const n = index + offset;
  return [{ role: 'user', content: `user-${n}` },
    { type: 'message', id: `msg-${n}`, role: 'assistant', status: 'completed', phase: 'final_answer',
      content: [{ type: 'output_text', text: `answer-${n}\n"quoted" \\escaped`, annotations: [{ type: 'url_citation', url: 'https://example.test' }] }] }];
}).flat().concat({ role: 'user', content: 'continue' });
const plan = (input, body = {}, extra = {}) => ({ app: 'codex', kind: 'responses', resolved: {},
  body: { model: 'main-model', input, ...body }, ...extra });
const fold = input => prepareRoundHistory(plan(input), provider);
const recordOf = item => JSON.parse(item.content[0].text.slice(PREFIX.length));

// Restore exactly one projection without interpreting its historical content.
function unfold(input, archiveMessage) {
  const at = input.indexOf(archiveMessage);
  assert.ok(at >= 0);
  const record = recordOf(archiveMessage);
  assert.equal(record.format, 'mixrouter.responses-history');
  assert.equal(record.version, 1);
  const native = input.filter((_, i) => i !== at);
  const restored = Array(record.original_items);
  for (const { index, item } of record.items) restored[index] = item;
  record.retained_indexes.forEach((index, i) => { restored[index] = native[i]; });
  return restored.concat(native.slice(record.retained_indexes.length));
}

for (const round of [1, 97, 98, 99, 100, 101, 175, 176, 177, 199, 200, 201, 400]) {
  test(`Responses round ${round}: reversible projection without mutating any input field`, () => {
    const request = plan(history(round - 1), { instructions: 'unchanged', store: false,
      reasoning: { effort: 'max' }, include: ['reasoning.encrypted_content'], prompt_cache_key: 'same-cache',
      tools: [{ type: 'function', name: 'read', parameters: { type: 'object' } }] });
    const original = structuredClone(request);
    const result = prepareRoundHistory(request, provider);
    if (round < 99) assert.equal(result, null);
    else {
      assert.ok(result);
      assert.ok(responseGroups(result.body.input).length + 1 < 99);
      const archive = result.body.input.find(isHistoryArchive);
      assert.deepEqual(unfold(result.body.input, archive), request.body.input);
      assert.deepEqual({ ...result.body, input: original.body.input }, original.body);
      assert.equal(result.sessionId, '');
      assert.deepEqual(prepareRoundHistory(request, provider), result);
      assert.equal(fold(result.body.input), null, 'Retrying an already folded body does not wrap it again');
    }
    assert.deepEqual(request, original);
  });
}

test('archive batches keep the same prefix across successive client requests', () => {
  const first = fold(history(98)).body.input.find(isHistoryArchive);
  for (const completed of [99, 100, 101, 150, 175]) {
    assert.deepEqual(fold(history(completed)).body.input.find(isHistoryArchive), first);
  }
  assert.notDeepEqual(fold(history(176)).body.input.find(isHistoryArchive), first);
});

test('repeated folds keep previous envelopes verbatim and grow linearly', () => {
  let input = history(100), archives = [], total = JSON.stringify(input).length;
  for (let cycle = 0; cycle < 8; cycle++) {
    const result = fold(input);
    assert.ok(result);
    const next = result.body.input.filter(isHistoryArchive);
    assert.equal(next.length, archives.length + 1);
    for (const old of archives) assert.ok(next.includes(old));
    const added = next.find(item => !archives.includes(item));
    assert.ok(recordOf(added).items.every(({ item }) => !isHistoryArchive(item)));
    assert.deepEqual(unfold(result.body.input, added), input);
    const suffix = history(80, 100 + cycle * 80);
    archives = next;
    input = result.body.input.concat(suffix);
    total += JSON.stringify(suffix).length;
    assert.ok(JSON.stringify(input).length < total * 2 + 10000);
  }
});

test('encrypted reasoning, native compaction, developer instructions and images stay native and reversible', () => {
  const input = history(105);
  const native = [
    { role: 'system', content: 'system policy' },
    { role: 'developer', content: 'current developer instructions' },
    { type: 'compaction', id: 'opaque', encrypted_content: 'compacted-state' },
    { type: 'additional_tools', id: 'tools', role: 'developer', tools: [] },
    { role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,AAAA', detail: 'high' }] },
  ];
  input.unshift(...native);
  for (let n = 0; n < 105; n++) input.splice(native.length + 3 * n + 1, 0,
    { type: 'reasoning', id: `reason-${n}`, encrypted_content: `encrypted-${n}`, summary: [], status: 'completed' });
  const result = fold(input);
  assert.ok(result);
  for (const item of native) assert.ok(result.body.input.includes(item));
  assert.deepEqual(result.body.input.filter(item => item.type === 'reasoning'), input.filter(item => item.type === 'reasoning'));
  assert.deepEqual(unfold(result.body.input, result.body.input.find(isHistoryArchive)), input);
});

function tools(count, custom = false) {
  return [{ role: 'user', content: 'use tools' }, ...Array.from({ length: count }, (_, n) => [
    { type: 'reasoning', summary: [], encrypted_content: `cipher-${n}` },
    { type: custom ? 'custom_tool_call' : 'function_call', id: `fc-${n}`, call_id: `call-${n}`,
      name: 'read', [custom ? 'input' : 'arguments']: `{"n":${n}}`, status: 'completed' },
    { type: custom ? 'custom_tool_call_output' : 'function_call_output', id: `out-${n}`, call_id: `call-${n}`,
      output: [{ type: 'input_text', text: `result-${n}` }] },
  ]).flat()];
}

for (const custom of [false, true]) test(`${custom ? 'custom' : 'function'} tool history archives completed pairs together`, () => {
  const input = tools(100, custom);
  const result = fold(input);
  assert.ok(result);
  const record = recordOf(result.body.input.find(isHistoryArchive));
  const calls = record.items.filter(({ item }) => item.type?.endsWith('_call'));
  assert.equal(calls.length, 80);
  for (const { item } of calls) assert.ok(record.items.some(({ item: output }) =>
    output.type === item.type + '_output' && output.call_id === item.call_id));
  assert.deepEqual(result.body.input.slice(-3), input.slice(-3));
  assert.deepEqual(unfold(result.body.input, result.body.input.find(isHistoryArchive)), input);
});

test('pending, parallel, cross-boundary and multimodal calls are never separated from their results', () => {
  const input = tools(110);
  const pending = { type: 'function_call', call_id: 'pending', name: 'read', arguments: '{}' };
  input.push(pending);
  const parallel = { type: 'function_call', call_id: 'parallel', name: 'read', arguments: '{}' };
  input.splice(3, 0, parallel);
  const parallelOutput = { type: 'function_call_output', call_id: 'parallel', output: 'completed late' };
  input.splice(7, 0, parallelOutput);
  input.find(item => item.type === 'function_call_output' && item.call_id === 'call-20').output = [
    { type: 'input_image', image_url: 'data:image/png;base64,AAAA' },
  ];
  const crossing = { type: 'function_call', call_id: 'crossing', name: 'read', arguments: '{}' };
  input.splice(200, 0, crossing);
  input.push({ type: 'function_call_output', call_id: 'crossing', output: 'late result' });
  const result = fold(input);
  assert.ok(result);
  for (const id of ['pending', 'crossing', 'call-20']) {
    assert.deepEqual(result.body.input.filter(item => item.call_id === id), input.filter(item => item.call_id === id));
  }
  assert.deepEqual(unfold(result.body.input, result.body.input.find(isHistoryArchive)), input);
});

test('server history references, broken pairs and native-only histories remain unchanged without a summarizer', () => {
  for (const body of [{ previous_response_id: 'resp_old' }, { conversation: 'conv_old' }]) {
    assert.equal(prepareRoundHistory(plan(history(105), body), provider), null);
  }
  for (const extra of [{ type: 'item_reference', id: 'ref' }, null,
    { type: 'function_call_output', call_id: 'absent', output: 'unknown' }]) {
    assert.equal(fold([...history(105), extra]), null);
  }
  const duplicate = tools(105);
  duplicate.push({ type: 'function_call', call_id: 'call-0', name: 'read', arguments: '{}' });
  assert.equal(fold(duplicate), null);
  const opaque = Array.from({ length: 105 }, () => [
    { role: 'user', content: [{ type: 'input_file', file_id: 'file' }] },
    { type: 'reasoning', summary: [], encrypted_content: 'cipher' },
  ]).flat();
  assert.equal(fold(opaque), null);
});

test('compaction, non-history endpoints and other providers are excluded', () => {
  for (const extra of [{ compactPin: true }, { resolved: { content: true } }, { resolved: { stage: 'compact' } }])
    assert.equal(prepareRoundHistory(plan(history(105), {}, extra), provider), null);
  assert.equal(fold([...history(105), { role: 'user', content: CODEX_COMPACT_PREFIX }]), null);
  for (const kind of ['responses/compact', 'count_tokens', 'messages', 'chat/completions'])
    assert.equal(prepareRoundHistory(plan(history(105), {}, { kind }), provider), null);
  assert.equal(prepareRoundHistory(plan(history(105)), { ...provider, name: 'Other' }), null);
  const translated = prepareRoundHistory(plan(history(105)), { ...provider, wire_api: 'chat' });
  assert.deepEqual(unfold(translated.body.input, translated.body.input.find(isHistoryArchive)), history(105));
});

test('nested cross-boundary calls retain all affected pairs', () => {
  const input = tools(110);
  input.splice(150, 0, { type: 'function_call', call_id: 'outer', name: 'read', arguments: '{}' });
  input.splice(200, 0, { type: 'function_call', call_id: 'inner', name: 'read', arguments: '{}' });
  input.splice(220, 0, { type: 'function_call_output', call_id: 'outer', output: 'outer-result' });
  input.push({ type: 'function_call_output', call_id: 'inner', output: 'inner-result' });
  const result = fold(input);
  assert.ok(result);
  for (const id of ['outer', 'inner']) assert.deepEqual(result.body.input.filter(item => item.call_id === id),
    input.filter(item => item.call_id === id));
  assert.deepEqual(unfold(result.body.input, result.body.input.find(isHistoryArchive)), input);
});

for (const kind of ['messages', 'chat/completions']) {
  const request = messages => ({ kind, app: kind === 'messages' ? 'claude' : 'codex', resolved: {},
    body: { model: 'same-model', messages, system: 'keep instructions', reasoning: { effort: 'max' }, service_tier: 'priority' } });
  const messageHistory = count => Array.from({ length: count }, (_, n) => kind === 'messages' ? [
    { role: 'assistant', content: [{ type: 'text', text: `step-${n}` },
      { type: 'tool_use', id: `call-${n}`, name: 'read', input: { n } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: `call-${n}`, content: `result-${n}` }] },
  ] : [
    { role: 'assistant', content: `step-${n}`, tool_calls: [{ id: `call-${n}`, type: 'function',
      function: { name: 'read', arguments: JSON.stringify({ n }) } }] },
    { role: 'tool', tool_call_id: `call-${n}`, content: `result-${n}` },
  ]).flat();
  const restored = projected => {
    const archive = projected.find(isHistoryArchive);
    const text = typeof archive.content === 'string' ? archive.content : archive.content[0].text;
    const record = JSON.parse(text.slice(PREFIX.length));
    const native = projected.filter(item => item !== archive);
    const items = Array(record.original_items);
    for (const entry of record.items) items[entry.index] = entry.item;
    record.retained_indexes.forEach((index, i) => { items[index] = native[i]; });
    return items.concat(native.slice(record.retained_indexes.length));
  };
  for (const round of [99, 101, 201]) test(`${kind}: round ${round} preserves every text/tool field and request setting`, () => {
    const original = request(messageHistory(round - 1));
    const snapshot = structuredClone(original);
    const result = prepareRoundHistory(original, provider);
    assert.ok(result);
    assert.ok(result.historyFold.outboundRounds < 99);
    assert.deepEqual(restored(result.body.messages), original.body.messages);
    assert.deepEqual({ ...result.body, messages: original.body.messages }, original.body);
    assert.deepEqual(original, snapshot);
    assert.equal(prepareRoundHistory(request(result.body.messages), provider), null);
  });
  test(`${kind}: images and signed reasoning keep their entire parallel tool group native`, () => {
    const input = messageHistory(110);
    if (kind === 'messages') {
      input[2].content.push({ type: 'thinking', thinking: 'signed', signature: 'keep-signature' });
      input[2].content.push({ type: 'tool_use', id: 'parallel', name: 'read', input: {} });
      input[3].content.push({ type: 'tool_result', tool_use_id: 'parallel', content: 'parallel-result' });
      input[5].content[0].content = [{ type: 'image', source: { type: 'base64', data: 'AAAA', media_type: 'image/png' } }];
    } else {
      input[2].reasoning_content = 'keep-reasoning';
      input[2].tool_calls.push({ id: 'parallel', type: 'function', function: { name: 'read', arguments: '{}' } });
      input.splice(4, 0, { role: 'tool', tool_call_id: 'parallel', content: 'parallel-result' });
      input[6].content = [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }];
    }
    const snapshot = structuredClone(input);
    const result = prepareRoundHistory(request(input), provider);
    assert.ok(result);
    assert.deepEqual(restored(result.body.messages), input);
    for (const item of input.slice(2, kind === 'messages' ? 6 : 7)) assert.ok(result.body.messages.includes(item));
    assert.deepEqual(input, snapshot);
  });
  test(`${kind}: missing results and invalid tool pairs never create an archive`, () => {
    const input = messageHistory(110);
    if (kind === 'messages') input[1].content[0].tool_use_id = 'unknown';
    else input[1].tool_call_id = 'unknown';
    assert.equal(prepareRoundHistory(request(input), provider), null);
    const pending = messageHistory(110);
    pending.splice(1, 1);
    assert.equal(prepareRoundHistory(request(pending), provider), null);
  });
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mixr-round-history-'));
Object.assign(process.env, { MIXR_DATA_DIR: tmp, MIXR_CODEX_CONFIG: path.join(tmp, 'codex.toml'),
  MIXR_CLAUDE_SETTINGS: path.join(tmp, 'claude.json'), MIXR_RETRY_DELAY_MS: '0',
  MIXR_MAX_ATTEMPTS: '2', MIXR_CONV_RETRIES: '0', MIXR_RESPONSE_ARCHIVE: 'off' });
const router = require('../mixrouter');
const mock = createMockUpstream();
let proxy, ui, session = 0;
const send = async (input, extra = {}, headers = {}, endpoint = 'responses') => {
  const response = await fetch(`http://127.0.0.1:${proxy.address().port}/v1/${endpoint}`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': 'codex_cli_rs/0.172.0',
      authorization: 'Bearer mixrouter-local', 'session-id': `archive-${session}`, ...headers },
    body: JSON.stringify({ model: 'mixr-main', input, stream: false, ...extra }),
  });
  return { status: response.status, headers: response.headers, text: await response.text() };
};
const state = async () => (await fetch(`http://127.0.0.1:${ui.address().port}/api/state`)).json();
before(async () => {
  await new Promise(resolve => mock.server.listen(0, '127.0.0.1', resolve));
  proxy = await router.listen(0, router.proxyHandler);
  ui = await router.listen(0, router.apiHandler);
});
beforeEach(() => {
  session++;
  router._state.store = { claude: [], codex: [{ id: 'main', name: 'Omniai', enabled: true,
    wire_api: 'responses', base_url: `http://127.0.0.1:${mock.server.address().port}`, models: ['main-model'],
    active_key: 'one', api_key: 'fixture-one', keys: [{ id: 'one', key: 'fixture-one' }, { id: 'two', key: 'fixture-two' }] }] };
  router._state.slotMap = { claude: {}, codex: { main: { provider: 'main', model: 'main-model' } } };
  router._state.routes = { rules: [] };
  router._state.sessions.clear();
  router._state.resetPools();
  mock.requests.length = 0;
});
after(async () => {
  await Promise.all([proxy, ui, mock.server].map(server => new Promise(resolve => {
    server.closeAllConnections(); server.close(resolve);
  })));
  fs.rmSync(tmp, { recursive: true, force: true });
});

for (const name of ['Omniai', 'Chatflowsai']) test(`${name}: real proxy path uses one unchanged route and no summarizer`, async () => {
  router._state.store.codex[0].name = name;
  const before = structuredClone([router._state.store, router._state.slotMap, router._state.routes]);
  for (const round of [98, 99, 100, 101, 199, 200, 201]) {
    const input = history(round - 1);
    const response = await send(input, { stream: true, prompt_cache_key: 'client-cache', reasoning: { effort: 'max' } });
    assert.equal(response.status, 200, response.text);
    assert.equal(response.headers.get('x-reasoning-included'), null);
    assert.equal(!!response.headers.get('x-mixrouter-history-fold'), round >= 99);
    assert.equal(response.headers.get('x-mixrouter-provider'), name);
    const request = mock.requests.at(-1);
    assert.equal(request.headers.authorization, 'Bearer fixture-one');
    assert.equal(request.headers['session-id'], `archive-${session}`);
    assert.equal(request.body.prompt_cache_key, 'client-cache');
    assert.equal(request.body.reasoning.effort, 'max');
    assert.equal(request.body.model, 'main-model');
    assert.deepEqual(round >= 99 ? unfold(request.body.input, request.body.input.find(isHistoryArchive)) : request.body.input, input);
  }
  assert.equal(mock.requests.length, 7);
  assert.deepEqual([router._state.store, router._state.slotMap, router._state.routes], before);
  assert.equal((await state()).active_requests, 0);
});

test('HTTP retry is deterministic; edits, sessions and keys cannot reuse another history', async () => {
  const input = history(100);
  mock.setSseWrappedError(503, 'retry this once');
  assert.equal((await send(input)).status, 200);
  assert.equal(mock.requests.length, 2);
  assert.deepEqual(mock.requests[0].body, mock.requests[1].body);
  const changed = structuredClone(input);
  changed[0].content = 'new session only';
  session++;
  router._state.store.codex[0].active_key = 'two';
  router._state.store.codex[0].api_key = 'fixture-two';
  assert.equal((await send(changed)).status, 200);
  const request = mock.requests.at(-1);
  assert.equal(request.headers.authorization, 'Bearer fixture-two');
  assert.deepEqual(unfold(request.body.input, request.body.input.find(isHistoryArchive)), changed);
  assert.equal((await send(history(0))).headers.get('x-mixrouter-history-fold'), null);
});

test('explicit session/key binding still wins and a disabled bound key fails without fallback', async () => {
  assert.equal((await send(history(0))).status, 200);
  const binding = { provider: 'main', key_id: 'two' };
  const response = await fetch(`http://127.0.0.1:${ui.address().port}/api/sessions/${encodeURIComponent(`cx:archive-${session}`)}/binding`, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ binding }),
  });
  assert.equal(response.status, 200, await response.text());
  assert.equal((await send(history(100))).status, 200);
  assert.equal(mock.requests.at(-1).headers.authorization, 'Bearer fixture-two');
  router._state.store.codex[0].keys[1].enabled = false;
  const count = mock.requests.length;
  assert.equal((await send(history(101))).status, 503);
  assert.equal(mock.requests.length, count);
});

test('normal token compaction and fixed compact keys bypass folding', async () => {
  const input = [...history(105), { role: 'user', content: CODEX_COMPACT_PREFIX }];
  router._state.routes.rules = [{ id: 'compact', app: 'codex', enabled: true, priority: 90,
    when: { body: 'your task is to create a detailed summary of' }, provider: 'main', model: 'summary-model', key_id: 'two' }];
  for (const endpoint of ['responses', 'responses/compact']) {
    const response = await send(input, {}, {}, endpoint);
    assert.equal(response.status, 200, response.text);
    assert.equal(response.headers.get('x-mixrouter-history-fold'), null);
    assert.deepEqual(mock.requests.at(-1).body.input, input);
    assert.equal(mock.requests.at(-1).body.model, 'summary-model');
    assert.equal(mock.requests.at(-1).headers.authorization, 'Bearer fixture-two');
  }
});

test('passthrough preserves a long history and never enters the round guard', async () => {
  const input = history(105);
  const response = await send(input, { model: 'client-model' }, {
    'x-mixrouter-client': 'iexa', 'x-mixrouter-upstream': `http://127.0.0.1:${mock.server.address().port}/v1/responses`,
    authorization: 'Bearer client-key',
  }, 'passthrough');
  assert.equal(response.status, 200, response.text);
  assert.equal(response.headers.get('x-mixrouter-history-fold'), null);
  assert.deepEqual(mock.requests[0].body.input, input);
  assert.equal(mock.requests[0].headers.authorization, 'Bearer client-key');
});

test('count_tokens remains a local estimate without folding or any upstream request', async () => {
  router._state.store.claude = router._state.store.codex;
  router._state.slotMap.claude = router._state.slotMap.codex;
  const response = await send(undefined, { messages: history(105) }, {}, 'messages/count_tokens');
  assert.equal(response.status, 200, response.text);
  assert.ok(JSON.parse(response.text).input_tokens > 0);
  assert.equal(response.headers.get('x-mixrouter-history-fold'), null);
  assert.equal(mock.requests.length, 0);
});

test('client cancellation after folding does not trigger a summary or leave an active request', async () => {
  let reached;
  const pending = new Promise(resolve => { reached = resolve; });
  const hanging = http.createServer((req, res) => { req.resume(); req.on('end', () => reached(res)); });
  await new Promise(resolve => hanging.listen(0, '127.0.0.1', resolve));
  router._state.store.codex[0].base_url = `http://127.0.0.1:${hanging.address().port}`;
  const controller = new AbortController();
  const request = fetch(`http://127.0.0.1:${proxy.address().port}/v1/responses`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, signal: controller.signal,
    body: JSON.stringify({ model: 'mixr-main', input: history(100), stream: true }),
  }).catch(error => error);
  try {
    await pending;
    controller.abort();
    assert.equal((await request).name, 'AbortError');
    for (let n = 0; n < 100 && (await state()).active_requests; n++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal((await state()).active_requests, 0);
    assert.equal(mock.requests.length, 0);
  } finally {
    controller.abort();
    hanging.closeAllConnections();
    await new Promise(resolve => hanging.close(resolve));
  }
});
