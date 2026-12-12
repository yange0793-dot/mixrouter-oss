'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const path = require('node:path');
const { createApplication } = require('../lib/application');

async function setup(t, reply) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mixr-agy-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = path.join(home, '.gemini/antigravity-cli/settings.json');
  const app = createApplication({ root: path.resolve(__dirname, '..'), home, version: 'test',
    env: { MIXR_DATA_DIR: home, MIXROUTER_PORT: '0', MIXUI_PORT: '0' } });
  const hits = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    if (reply) {
      const hit = { url: req.url, headers: req.headers, body: JSON.parse(body) };
      hits.push(hit);
      return reply(hit, res);
    }
    hits.push({ url: req.url, key: req.headers['x-goog-api-key'], body: JSON.parse(body) });
    const payload = JSON.stringify({ candidates: [{ content: { parts: [{ text: 'yes' }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 4, cachedContentTokenCount: 3 } });
    const sse = req.url.includes('streamGenerateContent');
    res.setHeader('content-type', sse ? 'text/event-stream' : 'application/json');
    res.end(sse ? `data: ${payload}\n\n` : payload);
  });
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  const ui = await app.listen(0, app.apiHandler), proxy = await app.listen(0, app.proxyHandler);
  t.after(() => { for (const s of [ui, proxy, server]) { s.closeAllConnections(); s.close(); } });
  const providers = ['p1','p2'].map((id, i) => ({ id, name: 'Gateway ' + (i + 1),
    base_url: `http://127.0.0.1:${server.address().port}/${id}`, enabled: true,
    models: i ? ['neon','carbon'] : ['neon-cc-format'], api_key: id + '-fixture', wire_api: i ? 'gemini' : 'anthropic' }));
  app._state.store = { claude: providers, codex: [] };
  const base = s => `http://127.0.0.1:${s.address().port}`;
  const config = async (input, status = 200) => {
    const r = await fetch(base(ui) + '/api/agy/config', input ? { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) } : {});
    const data = await r.json();
    assert.equal(r.status, status, data.error);
    return data;
  };
  const send = (name, method = 'streamGenerateContent', body = {}, prefix = '/agy') =>
    fetch(`${base(proxy)}${prefix}/v1beta/models/${name}:${method}?alt=sse&key=local`, { method:'POST',
      headers:{'content-type':'application/json','x-goog-api-key':'client'}, body:JSON.stringify(body) });
  return { file, config, providers, codex: app._state.store.codex, send, hits, ui: base(ui), home };
}
test('agy configuration is scoped, read-only on GET, preserves other settings and rejects stale changes', async t => {
  const { file, config, home } = await setup(t);
  const first = await config();
  assert.equal(first.connected, false);
  assert.equal(fs.existsSync(file), false);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const original = { title: 'keep', model: 'old', customModelsConfig: { customModels: { own: { label: 'original' } } } };
  fs.writeFileSync(file, JSON.stringify(original));
  await config({ revision: first.revision, selected: 'p2/neon' }, 409);
  const { revision } = await config();
  await config({ revision, selected: 'p1/not-found' }, 400);
  await config({ revision, selected: 'p2/carbon', thinking_level: 'fake' }, 400);
  const next = await config({ revision, selected: 'p2/neon', thinking_level: 'high' });
  assert.equal(next.connected, true);
  assert.equal(next.selected, 'p2/neon');
  assert.equal(next.models.length, 3);
  assert.doesNotMatch(JSON.stringify(next), /fixture|api_key|original/);
  const doc = JSON.parse(fs.readFileSync(file));
  assert.equal(doc.title, 'keep');
  assert.equal(doc.modelProvider, 'gemini');
  assert.equal(doc.model, 'gateway2/neon');
  assert.equal(doc.customModelsConfig.customModels['mixr-agy-main'].modelName, 'gemini-api:///models/p2/neon');
  assert.equal(doc.customModelsConfig.customModels['mixr-agy-main'].thinkingLevel, 'high');
  assert.deepEqual(doc.customModelsConfig.customModels.own, original.customModelsConfig.customModels.own);
  assert.doesNotMatch(JSON.stringify(doc), /fixture/);
  for (const loc of ['providers.json', '.pi', '.claude', '.codex', '.gemini/settings.json']) assert.equal(fs.existsSync(path.join(home, loc)), false);
  fs.writeFileSync(file, '{');
  await config({ revision: next.revision, selected: 'p2/carbon' }, 400);
  assert.equal(fs.readFileSync(file,'utf8'), '{');
});

test('agy pins native Gemini per provider, logs attempts separately and never leaks to shared aliases', async t => {
  const { config, providers, send, hits, ui } = await setup(t);
  providers[0].wire_api = 'gemini';
  providers[0].models = ['neon-p1', 'carbon'];
  const before = structuredClone(providers);
  const { revision } = await config();
  const saved = await config({ revision, selected: 'p2/neon' });
  const generationConfig = { thinkingConfig: { thinkingLevel: 'HIGH' } };
  for (const { id } of saved.models) {
    const [pid, model] = id.split('/');
    const r = await send(`models/${id}`, 'streamGenerateContent', { generationConfig, model: 'p1/unrelated' });
    assert.equal(r.headers.get('x-mixrouter-app'), 'agy');
    assert.match(await r.text(), /yes/);
    assert.deepEqual(hits.at(-1), { url: `/${pid}/v1beta/models/${model}:streamGenerateContent?alt=sse`,
      key: pid + '-fixture', body: { generationConfig } });
  }
  const logs = await (await fetch(ui + '/api/logs?app=agy')).json();
  const rows = Array.isArray(logs) ? logs : logs.logs;
  assert.equal(rows.length, 4);
  assert.ok(rows.every(e => e.app === 'agy' && e.wire === 'gemini' && e.effort === 'high' && e.provider_app === 'claude'));
  const stats = await (await fetch(ui + '/api/usage?range=today&app=agy')).json();
  assert.equal(stats.totals.tokens_in, 32);
  await config({ revision:saved.revision, selected:'p1/carbon' });
  assert.equal((await send('carbon', 'countTokens')).status, 200);
  assert.match(hits.at(-1).url, /^\/p1\/v1beta\/models\/carbon:countTokens/);
  assert.equal((await send('neon', 'generateContent', {}, '')).status, 200);
  assert.match(hits.at(-1).url, /^\/p2\/v1beta\/models\/neon:generateContent/);
  assert.deepEqual(providers, before);
  providers[0].enabled = false;
  assert.equal((await config()).connected, false);
  for (const name of ['p1/neon-p1', 'carbon']) assert.equal((await send(name)).status, 503);
  for (const name of ['p3/neon', 'mixr-main']) assert.equal((await send(name)).status, 400);
  assert.equal(hits.length, 6);
});

const ask = { contents: [{ role: 'user', parts: [{ text: 'Hi' }] }],
  generationConfig: { thinkingConfig: { thinkingLevel: 'XHIGH' } } };

test('agy derives models and protocols from the shared channel, including after a provider edit', async t => {
  const { file, config, providers, codex, send, home, ui } = await setup(t);
  codex.push({ ...providers[0], id: 'c1', model: 'vendor/code:latest', wire_api: 'chat', codex_mode: 'router' });
  const first = await config();
  assert.deepEqual(first.providers.map(p => p.app), ['claude', 'claude', 'codex']);
  assert.ok(first.models.every(m => !m.synced));
  assert.equal((await send('c1/neon-cc-format')).status, 400);
  const main = 'p1/neon-cc-format', other = 'c1/neon-cc-format';
  const baseline = structuredClone([providers, codex]);
  const current = await config({ revision: first.revision, selected: main, subagent: other });
  assert.equal(current.catalog_changed, false);
  assert.deepEqual([providers, codex], baseline);
  assert.equal(current.models.find(m => m.id === other).label, 'codex-gateway1/neon-cc-format');
  for (const patch of [{ wire_mode: 'responses' }, { add: 'p1/private-model' }, { remove: other }, { auxiliary: other }, { sync: true }]) {
    await config({ revision: current.revision, ...patch }, 400);
  }

  const fileMeta = path.join(home, 'agy-catalog.json');
  const meta = JSON.parse(fs.readFileSync(fileMeta, 'utf8'));
  fs.writeFileSync(fileMeta, JSON.stringify({ ...meta, manual: ['p1/private-model'], hidden: [other], overrides: { [other]: 'gemini' } }));
  const upgraded = await config();
  assert.equal(upgraded.models.find(m => m.id === other).wire, 'chat');
  assert.ok(!upgraded.models.some(m => m.id === 'p1/private-model'));
  assert.equal(upgraded.selected, main);
  assert.equal(upgraded.subagent, other);

  const edit = async (provider, body) => {
    const response = await fetch(`${ui}/api/providers/${provider}`, { method: 'PUT',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.deepEqual(await response.json(), { ok: true });
    assert.equal(response.status, 200);
  };
  await edit('c1', { wire_api: 'responses', models: ['neon-cc-format', 'updated'] });
  const edited = await config();
  assert.equal(edited.models.find(m => m.id === other).wire, 'responses');
  assert.equal(edited.models.find(m => m.id === 'c1/updated').synced, true);
  assert.equal(edited.catalog_changed, false);
  assert.equal(edited.selected, main);
  assert.equal(edited.subagent, other);
  assert.equal(codex[0].model, baseline[1][0].model);
  assert.equal(codex[0].api_key, baseline[1][0].api_key);
  assert.doesNotMatch(JSON.stringify(edited) + fs.readFileSync(file) + fs.readFileSync(fileMeta), /fixture|api_key/);
  await config({ revision: upgraded.revision, thinking_level: 'low' }, 409);

  await edit('p1', { enabled: false });
  await edit('c1', { models: ['updated', 'new'] });
  const disabled = await config();
  assert.equal(disabled.connected, false);
  assert.equal(disabled.selected, main);
  assert.equal(disabled.subagent, other);
  assert.equal(disabled.models.find(m => m.id === 'c1/new').synced, true);
  assert.equal(disabled.models.find(m => m.id === other).enabled, false);
  assert.equal(disabled.models.find(m => m.id === other).synced, false);
  assert.equal((await send('mixr-agy-main')).status, 503);
  await edit('p1', { enabled: true, wire_api: 'gemini' });
  assert.equal((await config()).connected, true);
  const recovered = await send('mixr-agy-main');
  assert.equal(recovered.status, 200);
  assert.equal(recovered.headers.get('x-mixrouter-wire'), 'gemini');
});

test('agy rolls back the exact CLI document when the catalog cannot be replaced', async t => {
  const { file, config, home } = await setup(t);
  const first = await config({ revision: (await config()).revision, selected: 'p2/neon' });
  const original = fs.readFileSync(file);
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === path.join(home, 'agy-catalog.json')) throw new Error('catalog write failed');
    return rename(from, to);
  });
  await config({ revision: first.revision, selected: 'p2/carbon' }, 500);
  assert.deepEqual(fs.readFileSync(file), original);
  assert.equal((await config()).revision, first.revision);
});

test('agy never commits a Gemini 200 for empty SSE, heartbeats, an empty STOP, or empty JSON', async t => {
  const replies = ['', ': ping\n\n', 'data: {"candidates":[{"finishReason":"STOP"}]}\n\n', '{}'];
  const { config, send, hits, ui } = await setup(t, (hit, res) => {
    res.setHeader('content-type', replies.length > 1 ? 'text/event-stream' : 'application/json');
    res.end(replies.shift());
  });
  await config({ revision: (await config()).revision, selected: 'p2/neon' });
  for (const method of ['streamGenerateContent', 'streamGenerateContent', 'streamGenerateContent', 'generateContent']) {
    const r = await send('p2/neon', method, ask);
    assert.equal(r.status, 502);
    assert.equal((await r.json()).error.code, 502);
  }
  assert.equal(hits.length, 4);
  const { logs } = await (await fetch(ui + '/api/logs?app=agy')).json();
  assert.ok(logs.every(row => row.status === 502 && row.err_class && !row.out));
});

test('agy round trip: Anthropic, Codex Responses and Chat, token counting and separate subagent routing', async t => {
  const { config, codex, send, providers, hits, ui, file } = await setup(t, ({ url, body }, res) => {
    const usage = { input_tokens: 9, output_tokens: 2 };
    const response = url.endsWith('/messages')
      ? { type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: 'answer' }], stop_reason: 'end_turn', usage }
      : url.endsWith('/responses') ? { object: 'response', model: body.model, status: 'completed', usage,
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'answer' }] }] }
      : { model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: 'answer' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 9, completion_tokens: 2 } };
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(response));
  });
  codex.push({ ...providers[1], id: 'c2', api_key: 'second-fixture', model: 'vendor/code:latest', models: ['other'],
    wire_api: 'responses', speed_tiers: ['fast'] });
  codex.push({ ...providers[1], id: 'c3', api_key: 'second-fixture', model: 'other', models: [],
    wire_api: 'chat', speed_tiers: ['fast'] });
  const main = 'p1/neon-cc-format';
  const saved = await config({ revision: (await config()).revision, selected: main, subagent: 'c3/other' });
  const alias = Object.values(JSON.parse(fs.readFileSync(file)).customModelsConfig.customModels)
    .find(m => m.label.endsWith('/vendor/code:latest')).modelName.split('/').at(-1);
  assert.match(alias, /^mixr-agy-/);
  const delegated = { ...ask, systemInstruction: { parts: [{ text:
    '<subagent_reminder>\nYou are running as a subagent, invoked by a caller agent (name: "parent").\n</subagent_reminder>' }] } };
  for (const [name, wire, path, model, body = ask] of [[main, 'anthropic', 'messages', 'neon-cc-format'],
    [alias, 'responses', 'responses', 'vendor/code:latest'], [main, 'chat', 'chat/completions', 'other', delegated]]) {
    const count = await send(name, 'countTokens', body);
    assert.ok((await count.json()).totalTokens > 0);
    for (const method of ['generateContent', 'streamGenerateContent']) {
      const r = await send('models/' + name, method, body);
      const reply = await r.text();
      assert.equal(r.status, 200, reply);
      assert.equal(r.headers.get('x-mixrouter-wire'), wire);
      assert.equal(r.headers.get('x-mixrouter-app'), 'agy');
      if (method === 'generateContent') assert.equal(JSON.parse(reply).candidates[0].finishReason, 'STOP');
      else assert.match(reply, /data: .*"finishReason":"STOP"/);
      assert.match(reply, /answer/);
      const hit = hits.at(-1);
      assert.equal(hit.url, `/${wire === 'anthropic' ? 'p1' : 'p2'}/v1/${path}`);
      assert.equal(hit.body.model, model);
      assert.equal(hit.headers['x-goog-api-key'], undefined);
      assert.equal(hit.headers.authorization, wire === 'anthropic' ? 'Bearer p1-fixture' : 'Bearer second-fixture');
      assert.equal(hit.body.output_config?.effort || hit.body.reasoning?.effort || hit.body.reasoning_effort, 'xhigh');
      if (wire !== 'anthropic') assert.equal(hit.body.service_tier, 'priority');
    }
  }
  assert.equal(hits.length, 6);
  const { logs } = await (await fetch(ui + '/api/logs?app=agy')).json();
  const real = logs.filter(row => row.attempts);
  assert.equal(real.length, 6);
  assert.ok(real.every(row => row.in === 9 && row.out === 2 && row.effort === 'xhigh' && !row.err_class));
  assert.equal(real.filter(row => row.provider_app === 'codex').length, 4);
  const title = await send('gemini-3.1-flash-lite', 'generateContent', ask);
  assert.equal(title.headers.get('x-mixrouter-wire'), 'anthropic');
  assert.match(await title.text(), /answer/);
  const follow = await config({ revision: saved.revision, subagent: '' });
  assert.equal(follow.subagent, '');
  const inherited = await send('gemini-4-argon', 'generateContent', delegated);
  assert.equal(inherited.headers.get('x-mixrouter-wire'), 'anthropic');
  assert.match(await inherited.text(), /answer/);
});

test('native agy uses role=model for both read_file and its result, even with the same call ID', () => {
  const { toMessages } = require('../lib/wire-agy');
  const call = { id: 'call_123', name: 'read_file', args: { Path: 'sample.txt' } };
  const result = { id: call.id, name: call.name, response: { result: 'value' } };
  const contents = [...ask.contents, { role: 'model', parts: [{ functionCall: call }] },
    { role: 'model', parts: [{ functionResponse: result }] }];
  for (const wire of ['anthropic', 'chat', 'responses']) {
    const converted = toMessages({ contents }, { wire });
    assert.deepEqual(converted.messages.map(m => m.role), ['user', 'assistant', 'user']);
    assert.deepEqual(converted.messages[2].content, [{ type: 'tool_result', tool_use_id: call.id, content: 'value' }]);
  }
  result.id = 'other';
  assert.throws(() => toMessages({ contents }, { wire: 'anthropic' }), /找不到对应/);
});
