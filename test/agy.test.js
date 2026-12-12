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
const models = ['p1/neon', 'p1/carbon', 'p2/neon', 'p2/carbon'];

test('agy configuration is scoped, read-only on GET, preserves other settings and rejects stale changes', async t => {
  const { file, config, home } = await setup(t);
  const first = await config();
  assert.equal(first.connected, false);
  assert.equal(fs.existsSync(file), false);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const original = { title: 'keep', model: 'old', customModelsConfig: { customModels: { own: { label: 'original' } } } };
  fs.writeFileSync(file, JSON.stringify(original));
  await config({ revision: first.revision, selected: models[2], models }, 409);
  const { revision } = await config();
  await config({ revision, selected: 'p1/not-found', models }, 400);
  await config({ revision, selected: models[1], models, thinking_level: 'fake' }, 400);
  const next = await config({ revision, selected: models[2], models, thinking_level:'high' });
  assert.equal(next.connected, true);
  assert.equal(next.selected, 'p2/neon');
  assert.equal(next.models.length, 4);
  assert.doesNotMatch(JSON.stringify(next), /fixture|api_key|original/);
  const doc = JSON.parse(fs.readFileSync(file));
  assert.equal(doc.title, 'keep');
  assert.equal(doc.modelProvider, 'gemini');
  assert.equal(doc.model, 'gateway2/neon');
  assert.equal(doc.customModelsConfig.customModels['mixr-agy-main'].modelName, 'gemini-api:///models/p2/neon');
  assert.deepEqual(doc.customModelsConfig.customModels.own, original.customModelsConfig.customModels.own);
  assert.doesNotMatch(JSON.stringify(doc), /fixture/);
  for (const loc of ['providers.json', '.pi', '.claude', '.codex', '.gemini/settings.json']) assert.equal(fs.existsSync(path.join(home, loc)), false);
  fs.writeFileSync(file, '{');
  await config({ revision:next.revision, models, selected: models[1] }, 400);
  assert.equal(fs.readFileSync(file,'utf8'), '{');
});

test('agy pins native Gemini per provider, logs attempts separately and never leaks to shared aliases', async t => {
  const { config, providers, send, hits, ui } = await setup(t);
  const before = structuredClone(providers);
  const { revision } = await config();
  const saved = await config({ revision, models, selected:'p2/neon' });
  const generationConfig = { thinkingConfig: { thinkingLevel: 'HIGH' } };
  for (const id of models) {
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
  for (const name of ['p1/neon', 'carbon']) assert.equal((await send(name)).status, 503);
  for (const name of ['p3/neon', 'mixr-main']) assert.equal((await send(name)).status, 400);
  assert.equal(hits.length, 6);
});

const ask = { contents: [{ role: 'user', parts: [{ text: 'Hi' }] }],
  generationConfig: { thinkingConfig: { thinkingLevel: 'XHIGH' } } };

test('agy shares the two libraries but never changes provider defaults, keys or the other models on a wire edit', async t => {
  const { file, config, providers, codex, send, home } = await setup(t);
  codex.push({ ...providers[0], id: 'c1', model: 'vendor/code:latest', wire_api: 'chat' });
  const original = structuredClone([providers, codex]);
  const first = await config();
  assert.deepEqual(first.providers.map(p => p.app), ['claude', 'claude', 'codex']);
  assert.ok(first.models.every(m => !m.synced));
  assert.equal((await send('c1/neon-cc-format')).status, 400);
  const main = 'p1/neon-cc-format', other = 'c1/neon-cc-format';
  const current = await config({ revision: first.revision, selected: main, auxiliary: 'p2/neon', thinking_level: 'xhigh' });
  assert.equal(current.catalog_changed, false);
  assert.ok(current.models.every(m => m.synced));
  assert.equal(current.models.find(m => m.id === other).label, 'codex-gateway1/neon-cc-format');
  assert.equal(current.models.find(m => m.id === main).wire, 'anthropic');
  await config({ revision: current.revision, wire_mode: 'fake' }, 400);
  await config({ revision: current.revision, wire_mode: 'chat', wire_target: 'c1/unknown' }, 400);
  const before = fs.readFileSync(file, 'utf8');
  const changed = await config({ revision: current.revision, wire_target: other, wire_mode: 'responses' });
  assert.equal(changed.selected, main);
  assert.equal(changed.auxiliary, 'p2/neon');
  assert.equal(changed.models.find(m => m.id === other).wire, 'responses');
  assert.equal(changed.models.find(m => m.id === main).wire, 'anthropic');
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  const auto = await config({ revision: changed.revision, wire_target: other, wire_mode: 'auto' });
  assert.equal(auto.models.find(m => m.id === other).wire, 'chat');
  const hidden = await config({ revision: auto.revision, remove: other });
  assert.equal(hidden.hidden_count, 1);
  assert.ok(!hidden.models.some(m => m.id === other));
  const restored = await config({ revision: hidden.revision, restore: true });
  assert.ok(restored.models.some(m => m.id === other && m.synced));
  assert.deepEqual([providers, codex], original);
  assert.doesNotMatch(JSON.stringify(restored) + before + fs.readFileSync(path.join(home, 'agy-catalog.json')), /fixture|api_key/);
  providers[0].models.push('updated');
  await config({ revision: restored.revision, sync: true }, 409);
  assert.equal((await config()).catalog_changed, true);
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

test('agy round trip: Anthropic, Codex Responses and Chat, explicit override, token counting and auxiliary routing', async t => {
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
  const saved = await config({ revision: (await config()).revision, selected: 'p1/neon-cc-format', auxiliary: 'c2/other' });
  const main = 'p1/neon-cc-format';
  const alias = Object.values(JSON.parse(fs.readFileSync(file)).customModelsConfig.customModels)
    .find(m => m.label.endsWith('/vendor/code:latest')).modelName.split('/').at(-1);
  assert.match(alias, /^mixr-agy-/);
  await config({ revision: saved.revision, wire_target: 'c2/other', wire_mode: 'chat' });
  for (const [name, wire, path, model] of [[main, 'anthropic', 'messages', 'neon-cc-format'],
    [alias, 'responses', 'responses', 'vendor/code:latest'], ['gemini-3.1-flash-lite', 'chat', 'chat/completions', 'other']]) {
    const count = await send(name, 'countTokens', ask);
    assert.ok((await count.json()).totalTokens > 0);
    for (const method of ['generateContent', 'streamGenerateContent']) {
      const r = await send('models/' + name, method, ask);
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
