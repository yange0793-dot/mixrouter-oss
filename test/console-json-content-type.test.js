'use strict';
const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { testEnv } = require('../scripts/run-tests');
const { createConsoleClient } = require('../lib/cli/console-client');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mixr-console-json-'));
Object.assign(process.env, testEnv(process.env, root), { MIXR_RESPONSE_ARCHIVE: 'off' });
for (const dir of ['home/.claude', 'home/.codex', 'data', 'tmp']) {
  fs.mkdirSync(path.join(root, dir), { recursive: true });
}
const mod = require('../mixrouter');
let server, upstream, upstreamHits = 0;

function request(route, method = 'POST', body, contentType, chunked = false) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body);
    const headers = chunked ? { 'transfer-encoding': 'chunked' } : { 'content-length': Buffer.byteLength(data) };
    if (contentType !== undefined) headers['content-type'] = contentType;
    const req = http.request({ hostname: '127.0.0.1', port: server.address().port, path: route, method, headers }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        resolve({ status: res.statusCode, body: JSON.parse(text) });
      });
    });
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error('fixture request timeout')));
    req.end(data);
  });
}

const json = (route, body, method = 'POST') => request(route, method, body, 'application/json');
function diskSnapshot() {
  const files = {};
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else files[path.relative(root, file)] = fs.readFileSync(file).toString('base64');
    }
  }
  walk(root);
  return files;
}
const stateSnapshot = () => structuredClone({
  store: mod._state.store, current: mod._state.current, routes: mod._state.routes,
  slots: mod._state.slotMap, sessions: [...mod._state.sessions], cooldowns: mod._state.cooldowns,
});

before(async () => {
  upstream = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      upstreamHits++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(req.url.endsWith('/models')
        ? { data: [{ id: 'fixture-model' }] }
        : { id: 'fixture', type: 'message', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' }));
    });
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  server = await mod.listen(0, mod.apiHandler);
});
beforeEach(() => {
  const provider = { id: 'pa', name: 'Fixture', enabled: true, api_key: 'fixture-key',
    base_url: `http://127.0.0.1:${upstream.address().port}`, models: ['fixture-model'], wire_api: 'chat' };
  mod._state.store = { claude: [provider], codex: [{ ...provider, id: 'cx', wire_api: 'responses', model: 'fixture-codex' }] };
  mod._state.current = { claude: null, codex: null };
  mod._state.routes = { rules: [] };
  mod._state.slotMap = { claude: {}, codex: {} };
  mod._state.sessions = new Map([['cc:fixture', { app: 'claude', lastUsed: Date.now() }]]);
  mod._state.cooldowns = {};
  mod._state.resetPools();
  fs.writeFileSync(process.env.MIXR_CLAUDE_SETTINGS, '{"keep":true}\n');
  fs.writeFileSync(process.env.MIXR_CODEX_CONFIG, 'model = "before"\n');
  upstreamHits = 0;
});
after(async () => {
  for (const srv of [server, upstream]) {
    srv.closeAllConnections();
    await new Promise(resolve => srv.close(resolve));
  }
  fs.rmSync(root, { recursive: true, force: true });
});

const requiredRoutes = [
  ['POST', '/api/routing/preview', { app: 'claude', model: 'fixture-model' }],
  ['POST', '/api/providers', { name: 'Created', base_url: 'http://127.0.0.1:9', api_key: 'fixture-key' }],
  ['POST', '/api/providers/models', { provider_id: 'pa' }],
  ['PUT', '/api/providers/pa', { name: 'Changed' }],
  ['POST', '/api/providers/pa/claude-speed', { mode: 'fast' }],
  ['POST', '/api/providers/cx/speed', { mode: 'fast' }],
  ['PUT', '/api/sessions/cc%3Afixture/binding', { binding: { provider: 'pa' } }],
  ['POST', '/api/compact/window', { scope: 'global', value: '500k', expected_revision: 'fixture' }],
  ['POST', '/api/compact', { provider: 'pa', model: 'fixture-model' }],
  ['POST', '/api/claude/split', { main: 'pa', subagent: 'pa' }],
  ['PUT', '/api/slots', { claude: { main: { provider: 'pa', model: 'fixture-model' } } }],
  ['POST', '/api/providers/import/preview', { input: { claude: [] } }],
  ['POST', '/api/providers/import/apply', { token: 'fixture', confirm: true }],
  ['POST', '/api/providers/pa/compatibility', { model: 'fixture-model', confirm_run: true }],
  ...['claude', 'codex'].flatMap(app => ['apply', 'undo'].map(action =>
    ['POST', `/api/onboarding/${app}/${action}`, { token: 'fixture', confirm: true }])),
];
const optionalRoutes = [
  ['POST', '/api/providers/pa/models/test', { models: ['fixture-model'] }],
  ...['claude', 'codex'].flatMap(app => ['preview', 'undo-preview'].map(action =>
    ['POST', `/api/onboarding/${app}/${action}`, {}])),
];

for (const [method, route, body] of [...requiredRoutes, ...optionalRoutes]) {
  test(`${method} ${route}: non-JSON bodies return 415 without state, disk or upstream effects`, async () => {
    const disk = diskSnapshot(), state = stateSnapshot();
    for (const type of [undefined, 'text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=fixture', 'application/jsonp']) {
      const response = await request(route, method, body, type);
      assert.equal(response.status, 415, `${type}: ${JSON.stringify(response)}`);
      assert.equal(response.body.error, 'Content-Type 必须是 application/json');
      assert.deepEqual(stateSnapshot(), state);
      assert.deepEqual(diskSnapshot(), disk);
      assert.equal(upstreamHits, 0);
    }
  });
}

test('required object routes still require JSON type when the body is empty', async () => {
  for (const [method, route] of requiredRoutes) {
    assert.equal((await request(route, method)).status, 415, route);
  }
});

test('optional object routes reject non-JSON chunked bodies before any effect', async () => {
  const disk = diskSnapshot(), state = stateSnapshot();
  for (const [method, route, body] of optionalRoutes) {
    assert.equal((await request(route, method, body, 'text/plain', true)).status, 415, route);
  }
  assert.deepEqual(stateSnapshot(), state);
  assert.deepEqual(diskSnapshot(), disk);
  assert.equal(upstreamHits, 0);
});

test('JSON media type accepts case and charset; JSON syntax and object validation remain 400', async () => {
  const route = '/api/providers/pa';
  const accepted = await request(route, 'PUT', { name: 'Accepted' }, 'Application/JSON; charset=utf-8');
  assert.equal(accepted.status, 200);
  assert.equal(mod._state.store.claude[0].name, 'Accepted');
  const state = stateSnapshot(), disk = diskSnapshot();
  for (const body of ['not-json', '[]', 'null', '"string"']) {
    assert.equal((await request(route, 'PUT', body, 'application/json')).status, 400);
  }
  assert.deepEqual(stateSnapshot(), state);
  assert.deepEqual(diskSnapshot(), disk);
});

test('bodyless provider tests, model tests and sync keep working without a content type', async () => {
  for (const route of ['/api/providers/pa/test', '/api/providers/pa/models/test']) {
    const response = await request(route);
    assert.equal(response.status, 200, JSON.stringify(response));
    assert.equal(response.body.ok, true);
  }
  assert.equal(upstreamHits, 2);
  const synced = await request('/api/providers/pa/sync');
  assert.equal(synced.status, 200, JSON.stringify(synced));
  assert.equal(synced.body.ok, true);
});

for (const app of ['claude', 'codex']) {
  test(`${app} onboarding preserves bodyless previews and rejected writes do not consume valid tokens`, async () => {
    const route = `/api/onboarding/${app}`;
    const preview = await request(`${route}/preview`);
    assert.equal(preview.status, 200, JSON.stringify(preview));
    const body = { token: preview.body.token, confirm: true };
    const disk = diskSnapshot(), state = stateSnapshot();
    assert.equal((await request(`${route}/apply`, 'POST', body, 'text/plain')).status, 415);
    assert.deepEqual(stateSnapshot(), state);
    assert.deepEqual(diskSnapshot(), disk);
    assert.equal((await json(`${route}/apply`, body)).status, 200);
    const undoPreview = await request(`${route}/undo-preview`);
    assert.equal(undoPreview.status, 200, JSON.stringify(undoPreview));
    assert.equal(undoPreview.body.can_undo, true);
    const undo = { token: undoPreview.body.token, confirm: true };
    const appliedDisk = diskSnapshot(), appliedState = stateSnapshot();
    assert.equal((await request(`${route}/undo`, 'POST', undo, 'text/plain')).status, 415);
    assert.deepEqual(stateSnapshot(), appliedState);
    assert.deepEqual(diskSnapshot(), appliedDisk);
    assert.equal((await json(`${route}/undo`, undo)).status, 200);
  });
}

test('rejected import apply leaves its valid preview token reusable by a JSON request', async () => {
  const preview = await json('/api/providers/import/preview', { input: { claude: [
    { id: 'imported', name: 'Imported', base_url: 'http://127.0.0.1:9', api_key: 'fixture-import', models: ['imported-model'] },
  ] } });
  assert.equal(preview.status, 200);
  assert.ok(preview.body.token, JSON.stringify(preview));
  const body = { token: preview.body.token, confirm: true };
  const disk = diskSnapshot(), state = stateSnapshot();
  assert.equal((await request('/api/providers/import/apply', 'POST', body, 'text/plain')).status, 415);
  assert.deepEqual(stateSnapshot(), state);
  assert.deepEqual(diskSnapshot(), disk);
  assert.equal((await json('/api/providers/import/apply', body)).status, 200);
  assert.ok(mod._state.store.claude.some(provider => provider.name === 'Imported'));
});

test('mixctl transport retains JSON writes and headerless action requests against the real console', async () => {
  const client = createConsoleClient(server.address().port);
  const preview = await client.apiPost('/api/routing/preview', { app: 'claude', model: 'fixture-model' });
  assert.equal(preview.ok, true);
  const edited = await client.request('PUT', '/api/providers/pa', { name: 'CLI edit' });
  assert.equal(edited.status, 200);
  assert.equal(mod._state.store.claude[0].name, 'CLI edit');
  assert.equal((await client.request('POST', '/api/providers/pa/models/test')).status, 200);
});

test('bodyless GET, DELETE and the retired routes API keep their existing contracts', async () => {
  assert.equal((await request('/api/slots', 'GET')).status, 200);
  assert.equal((await request('/api/providers/cx/speed', 'GET')).status, 200);
  assert.equal((await request('/api/sessions/cc%3Afixture', 'DELETE')).status, 200);
  assert.equal((await request('/api/sessions', 'DELETE')).status, 200);
  assert.equal((await request('/api/providers/pa', 'DELETE')).status, 200);
  assert.equal((await request('/api/routes', 'PUT')).status, 410);
  assert.equal((await request('/api/providers/not-a-route/unknown')).status, 404);
});
