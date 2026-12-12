'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const path = require('node:path');
const { createApplication } = require('../lib/application');

async function setup(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mixr-agy-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = path.join(home, '.gemini/antigravity-cli/settings.json');
  const app = createApplication({ root: path.resolve(__dirname, '..'), home, version: 'test',
    env: { MIXR_DATA_DIR: home, MIXROUTER_PORT: '0', MIXUI_PORT: '0' } });
  const hits = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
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
  return { file, config, providers, send, hits, ui: base(ui), home };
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
