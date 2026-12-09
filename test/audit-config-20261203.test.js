'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setImmediate: nextTurn } = require('node:timers/promises');
const configLib = require('../lib/codex-config');
const { runtimeConfig } = require('../lib/runtime/config');
const { createRepository } = require('../lib/config/repository');
const { createClientManager } = require('../lib/clients/manager');
const { createSlotTable } = require('../lib/routing/slots');
const { createClientOnboarding } = require('../lib/client-onboarding');
const { createReadinessApi } = require('../lib/http/readiness-api');
const { createPiClient } = require('../lib/clients/pi');
const { restoreBackup, validateToml } = require('../lib/backup/restore');
const { writeFileAtomic, writeJsonAtomic, TMP_RE } = require('../lib/atomic-write');
const runtime = require('../lib/clients/codex-runtime');

// The HTTP handler keeps its real synchronization logic, with only daemon I/O replaced.
let connectForFixture;
const realSync = runtime.syncCodexModel;
runtime.syncCodexModel = options => realSync({ ...options, connect: connectForFixture });
const { createClientsApi } = require('../lib/http/clients-api');
runtime.syncCodexModel = realSync;

function temporary(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mixr-audit-config-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
function put(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value) + '\n', { mode: 0o600 });
  return file;
}
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const provider = (id, models = ['model-a', 'model-b', 'model-c']) => ({
  id, name: id, slug: id, models, model: models[0], enabled: true,
  base_url: 'http://127.0.0.1:2', api_key: 'FAKE_KEY', wire_api: 'responses',
});

async function api(handler, pathname, body = {}, method = 'POST') {
  let response;
  const send = (status, json) => { response = { status, json }; };
  try {
    assert.equal(await handler({
      req: { method, headers: { 'content-type': 'application/json' } },
      url: new URL(pathname, 'http://127.0.0.1:1'),
      readObject: async () => structuredClone(body), send,
      sendErr: (status, error) => send(status, { error }),
    }), true);
  } catch (error) { send(error.statusCode || 500, { error: error.message }); }
  assert.ok(response);
  return response;
}

function codexFixture(t, extra = {}) {
  const root = temporary(t), home = path.join(root, 'home');
  const env = { HOME: home, PATH: '', MIXR_DATA_DIR: path.join(root, 'data'),
    MIXR_IGNORE_DATA_DIR_POINTER: '1', MIXROUTER_PORT: '1', MIXUI_PORT: '0',
    MIXR_CODEX_CONFIG: path.join(home, '.codex', 'config.toml'),
    MIXR_CLAUDE_SETTINGS: path.join(home, '.claude', 'settings.json') };
  const config = runtimeConfig({ root, home, env });
  const state = { store: { claude: [], codex: [{ ...provider('c1'), ...extra }] },
    current: { claude: null, codex: null }, routes: { rules: [] }, slotMap: { claude: {}, codex: {} } };
  const refs = {
    getStore: () => state.store, getCurrent: () => state.current,
    setCurrent: value => { state.current = value; },
    getSlotMap: () => state.slotMap, setSlotMap: value => { state.slotMap = value; },
  };
  const findProvider = id => state.store.codex.find(p => p.id === id);
  const providerApp = id => findProvider(id) ? 'codex' : null;
  const slotTable = createSlotTable({ findProvider, providerApp, storeOf: app => state.store[app] });
  const slotsPublic = () => slotTable.slotsPublic(state.slotMap);
  let manager;
  const repository = createRepository({ files: config, state,
    syncCodex: (...args) => manager.withCodexSync(...args) });
  manager = createClientManager({ config, ...refs, findProvider, slotsPublic, slotTable,
    setStoreWarnings: repository.setStoreWarnings });
  const clients = createClientsApi({ ...config, ...refs, ...manager, ...repository,
    findProvider, providerApp, slotsPublic, clientSwitchMessage: (app, error) => error.message });
  const onboarding = createClientOnboarding({ env, home, root,
    routerURL: config.ROUTER_URL, routerToken: config.ROUTER_TOKEN,
    getStore: refs.getStore, getSlots: slotsPublic,
    applyRouter: (app, options) => repository.applyClientSwitch(app,
      () => manager.switchRouter(app, options), config.ROUTER_ID) });
  return { root, home, env, config, manager, clients, readiness: createReadinessApi({ onboarding }) };
}

test('F2: onboarding undo restores provider booleans and supports another apply/undo cycle', async t => {
  const f = codexFixture(t);
  put(f.config.CODEX_CONFIG, [
    'model = "model-a"', 'model_provider = "mixr-router"',
    '[model_providers.mixr-router]', 'name = "Existing"',
    'base_url = "http://127.0.0.1:2/v1"', 'wire_api = "responses"',
    'requires_openai_auth = true', 'experimental_bearer_token = "FAKE_OLD"',
    'request_max_retries = 7', '',
  ].join('\n'));
  for (let cycle = 0; cycle < 2; cycle++) {
    const preview = await api(f.readiness, '/api/onboarding/codex/preview');
    assert.equal(preview.status, 200);
    const applied = await api(f.readiness, '/api/onboarding/codex/apply',
      { token: preview.json.token, confirm: true });
    assert.equal(applied.status, 200, JSON.stringify(applied.json));
    assert.equal(configLib.read(f.config.CODEX_CONFIG).document
      .get('model_providers', 'mixr-router', 'requires_openai_auth'), false);
    const previewUndo = await api(f.readiness, '/api/onboarding/codex/undo-preview');
    assert.equal(previewUndo.json.can_undo, true);
    const undone = await api(f.readiness, '/api/onboarding/codex/undo',
      { token: previewUndo.json.token, confirm: true });
    assert.equal(undone.status, 200, JSON.stringify(undone.json));
    const restored = configLib.read(f.config.CODEX_CONFIG);
    assert.equal(restored.document.get('model_providers', 'mixr-router', 'requires_openai_auth'), true);
    assert.equal(restored.document.get('model_providers', 'mixr-router', 'request_max_retries'), 7);
    assert.match(restored.text, /^requires_openai_auth = true$/m);
  }
});

test('F4: direct switch keeps dotted features at the root while adding a provider', async t => {
  const f = codexFixture(t, { speed_tiers: ['fast', 'ultrafast'] });
  for (const eol of ['\n', '\r\n']) {
    put(f.config.CODEX_CONFIG, ['model = "old"', 'features.web_search_request = true',
      '[projects.fixture]', 'trust_level = "trusted"', ''].join(eol));
    const result = await api(f.clients, '/api/switch/c1', { mode: 'direct' });
    assert.equal(result.status, 200);
    const { text, document } = configLib.read(f.config.CODEX_CONFIG);
    for (const key of ['fast_mode', 'ultrafast_mode']) {
      assert.equal(document.get('features', key), true);
      assert.equal(document.get('model_providers', 'mixr-c1', 'features', key), undefined);
      assert.ok(text.indexOf(`features.${key} = true`) < text.indexOf('['));
    }
    assert.equal(document.get('features', 'web_search_request'), true);
    assert.equal(document.get('projects', 'fixture', 'trust_level'), 'trusted');
    assert.equal(document.get('service_tier'), 'ultrafast');
    if (eol === '\r\n') assert.doesNotMatch(text, /(?<!\r)\n/);
  }
});

test('F5: two valid API saves finish with the newest model on disk and in the daemon', {
  skip: typeof WebSocket === 'undefined', timeout: 5000,
}, async t => {
  const f = codexFixture(t);
  assert.equal((await api(f.clients, '/api/switch/c1', { mode: 'direct' })).status, 200);
  const home = path.dirname(f.config.CODEX_CONFIG);
  put(path.join(home, 'app-server-control', 'app-server-control.sock'), '');
  let release, reached;
  const barrier = new Promise(resolve => { release = resolve; });
  const waiting = new Promise(resolve => { reached = resolve; });
  t.after(() => release());
  const thread = { modelProvider: 'mixr-c1', model: 'model-a', source: 'cli' };
  const updates = [];
  connectForFixture = async () => ({
    home, close() {},
    request: async (method, params) => {
      if (method === 'thread/loaded/list') return { data: ['main'], nextCursor: null };
      if (method === 'thread/read') return { thread: { ...thread } };
      assert.equal(method, 'thread/settings/update');
      if (params.model === 'model-b') { reached(); await barrier; }
      updates.push(params.model);
      thread.model = params.model;
      return {};
    },
  });
  const first = api(f.clients, '/api/codex/config', {
    action: 'direct_models', model: 'model-b', revision: f.manager.liveState().codex.revision,
  });
  await waiting;
  const during = f.manager.liveState().codex;
  assert.equal(during.model, 'model-b');
  const second = api(f.clients, '/api/codex/config', {
    action: 'direct_models', model: 'model-c', revision: during.revision,
  });
  await nextTurn();
  assert.equal(f.manager.liveState().codex.model, 'model-c');
  release();
  const results = await Promise.all([first, second]);
  assert.deepEqual(results.map(result => result.status), [200, 200]);
  assert.equal(thread.model, 'model-c');
  assert.deepEqual(updates, ['model-b', 'model-c']);
  assert.deepEqual(results.map(result => result.json.runtime.status), ['applied', 'applied']);
});

test('F5: symlinked homes share ordering while independent homes remain usable', {
  skip: typeof WebSocket === 'undefined', timeout: 5000,
}, async t => {
  const root = temporary(t), home = path.join(root, 'home'), other = path.join(root, 'other');
  for (const dir of [home, other]) put(path.join(dir, 'app-server-control', 'app-server-control.sock'), '');
  const alias = path.join(root, 'alias');
  fs.symlinkSync(home, alias);
  let release, reached;
  const barrier = new Promise(resolve => { release = resolve; });
  const waiting = new Promise(resolve => { reached = resolve; });
  t.after(() => release());
  const thread = { modelProvider: 'same', model: 'a', source: 'cli' };
  const connect = async socket => ({
    home: path.dirname(path.dirname(socket)), close() {},
    request: async (method, params) => {
      if (method === 'thread/loaded/list') return { data: ['main'], nextCursor: null };
      if (method === 'thread/read') return { thread: { ...thread } };
      if (params.model === 'b') { reached(); await barrier; }
      thread.model = params.model;
      return {};
    },
  });
  const run = (dir, before, after) => realSync({ configFile: path.join(dir, 'config.toml'),
    before: { provider: 'same', model: before }, after: { provider: 'same', model: after }, connect });
  const first = run(home, 'a', 'b');
  await waiting;
  const second = run(alias, 'b', 'c');
  const independent = await realSync({ configFile: path.join(other, 'config.toml'),
    before: { provider: 'same', model: 'a' }, after: { provider: 'same', model: 'b' },
    connect: async () => ({ home: other, close() {},
      request: async () => ({ data: [], nextCursor: null }) }) });
  assert.equal(independent.status, 'no_matching_threads');
  release();
  await Promise.all([first, second]);
  assert.equal(thread.model, 'c');
});

const definition = (id, extra = {}) => ({ id, name: id, reasoning: false, input: ['text'],
  contextWindow: 32000, maxTokens: 2048, ...extra });
function piFixture(t, { slots = [], models = [], settings = {} } = {}) {
  const root = temporary(t), directory = path.join(root, 'pi');
  const modelsFile = put(path.join(directory, 'models.json'), {
    providers: { mixrouter: { api: 'anthropic-messages', baseUrl: 'http://127.0.0.1:1/pi',
      apiKey: 'FAKE_ROUTER_TOKEN', models } }, custom: true,
  });
  const settingsFile = put(path.join(directory, 'settings.json'), { custom: true, ...settings });
  const state = { providers: [provider('alpha'), provider('beta')], slots };
  const client = createPiClient({ env: { PI_CODING_AGENT_DIR: directory }, home: root,
    routerURL: 'http://127.0.0.1:1', routerToken: 'FAKE_ROUTER_TOKEN',
    getProviders: () => state.providers, getSlots: () => state.slots });
  const save = options => api(client.handler, '/api/pi/config',
    { revision: client.inspect().revision, ...options });
  return { root, modelsFile, settingsFile, state, client, save };
}
const aliasModel = f => readJson(f.modelsFile).providers.mixrouter.models.find(model => model.id === 'mixr-main');

for (const nextProvider of ['alpha', 'beta']) {
  test(`PB1: retargeted alias uses ${nextProvider}/model-b capabilities and archives the new identity`, async t => {
    const old = definition('alpha/model-a', { reasoning: true, contextWindow: 200000, maxTokens: 64000,
      thinkingLevelMap: { xhigh: 'xhigh', max: 'max' }, compat: { forceAdaptiveThinking: true } });
    const f = piFixture(t, {
      slots: [{ name: 'main', alias: 'mixr-main', provider: 'alpha', model: 'model-a' }],
      models: [{ ...old, id: 'mixr-main' }, old, definition(`${nextProvider}/model-b`)],
      settings: { defaultProvider: 'mixrouter', defaultModel: 'alpha/model-a' },
    });
    assert.equal((await f.save({ sync: true })).status, 200);
    assert.equal(aliasModel(f).maxTokens, 64000);
    f.state.slots[0] = { ...f.state.slots[0], provider: nextProvider, model: 'model-b' };
    assert.equal(f.client.inspect().selected, 'alpha/model-a', 'Claude slot changes cannot retarget Pi');
    const saved = await f.save({ model: `${nextProvider}/model-b` });
    assert.equal(saved.status, 200);
    assert.equal(saved.json.catalog_changed, false);
    const updated = aliasModel(f);
    assert.equal(updated.maxTokens, 2048);
    assert.equal(updated.contextWindow, 32000);
    assert.equal(updated.reasoning, false);
    assert.equal(updated.compat, undefined);
    assert.equal(updated.thinkingLevelMap, undefined);
    assert.deepEqual(saved.json.models.find(model => model.id === `${nextProvider}/model-b`).thinking_levels, ['off']);
    const archived = readJson(f.modelsFile).x_mixrouter.pi_catalog.find(row => row.slot === 'main');
    assert.equal(archived.provider, nextProvider);
    assert.equal(archived.model, 'model-b');
    assert.deepEqual(archived.definition, updated);
  });
}

test('PB1: same-target edits and disable/reenable survive; an unknown target inherits no old capabilities', async t => {
  const f = piFixture(t, {
    slots: [{ name: 'main', alias: 'mixr-main', provider: 'alpha', model: 'model-a' }],
    models: [definition('mixr-main', { reasoning: true, maxTokens: 64000 })],
    settings: { defaultProvider: 'mixrouter', defaultModel: 'mixr-main' },
  });
  assert.equal((await f.save({ sync: true })).status, 200);
  const models = readJson(f.modelsFile);
  models.providers.mixrouter.models.find(model => model.id === 'mixr-main').maxTokens = 1234;
  put(f.modelsFile, models);
  assert.equal((await f.save({ sync: true })).status, 200);
  assert.equal(aliasModel(f).maxTokens, 1234);
  f.state.providers[0].enabled = false;
  assert.equal((await f.save({ sync: true })).status, 200);
  assert.equal(aliasModel(f), undefined);
  f.state.providers[0].enabled = true;
  assert.equal((await f.save({ sync: true })).status, 200);
  assert.equal(aliasModel(f).maxTokens, 1234);
  f.state.providers[0].models.push('unknown');
  const result = await f.save({ model: 'alpha/unknown' });
  assert.equal(result.status, 200);
  assert.equal(aliasModel(f).maxTokens, undefined);
  assert.equal(aliasModel(f).reasoning, undefined);
  assert.deepEqual(result.json.models.find(model => model.id === 'alpha/unknown').thinking_levels, ['off']);
});

function linkPiFiles(f) {
  const targets = {};
  for (const key of ['modelsFile', 'settingsFile']) {
    const target = path.join(f.root, 'dotfiles', path.basename(f[key]));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.renameSync(f[key], target);
    fs.symlinkSync(path.relative(path.dirname(f[key]), target), f[key]);
    targets[key] = target;
  }
  return targets;
}

test('PB2: Pi save and catalog-only sync update symlink targets and preserve both links', async t => {
  const f = piFixture(t, { models: [definition('alpha/model-a')] });
  const targets = linkPiFiles(f);
  const originalModels = fs.readFileSync(targets.modelsFile, 'utf8');
  const originalSettings = fs.readFileSync(targets.settingsFile, 'utf8');
  assert.equal((await f.save({ sync: true })).status, 200);
  assert.equal(fs.readFileSync(targets.settingsFile, 'utf8'), originalSettings);
  const result = await f.save({ model: 'alpha/model-a' });
  assert.equal(result.status, 200);
  assert.equal(result.json.connected, true);
  for (const key of ['modelsFile', 'settingsFile']) {
    assert.equal(fs.lstatSync(f[key]).isSymbolicLink(), true);
    assert.equal(fs.readFileSync(f[key], 'utf8'), fs.readFileSync(targets[key], 'utf8'));
    assert.equal(readJson(targets[key]).custom, true);
  }
  assert.notEqual(fs.readFileSync(targets.modelsFile, 'utf8'), originalModels);
  assert.equal(readJson(targets.settingsFile).defaultModel, 'mixr-main');
  assert.equal(readJson(targets.modelsFile).x_mixrouter.pi_slots.main, 'alpha/model-a');
  assert.ok(fs.readdirSync(path.dirname(targets.modelsFile)).some(name => name.startsWith('models.json.bak-mixui-')));
});

test('PB2: failed settings write restores the original models target without replacing links', async t => {
  const f = piFixture(t, { models: [definition('alpha/model-a')] });
  const targets = linkPiFiles(f);
  const before = Object.fromEntries(Object.entries(targets).map(([key, file]) => [key, fs.readFileSync(file, 'utf8')]));
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (to === targets.settingsFile) throw Object.assign(new Error('injected settings failure'), { code: 'EACCES' });
    return rename(from, to);
  };
  let result;
  try { result = await f.save({ model: 'alpha/model-a' }); }
  finally { fs.renameSync = rename; }
  assert.equal(result.status, 500);
  for (const key of ['modelsFile', 'settingsFile']) {
    assert.equal(fs.lstatSync(f[key]).isSymbolicLink(), true);
    assert.equal(fs.readFileSync(targets[key], 'utf8'), before[key]);
  }
});

test('PB3: restore rejects surrogate escapes before any writes and accepts scalar or literal text', t => {
  const root = temporary(t), file = put(path.join(root, 'config.toml'), 'model = "working"\n');
  const backup = file + '.bak-mixui-20260101-120000-000-abcd';
  const options = { root, home: root, env: { MIXR_DATA_DIR: root,
    MIXR_CODEX_CONFIG: file, MIXR_CLAUDE_SETTINGS: path.join(root, 'settings.json') }, backup };
  for (const value of [String.raw`\uD83D\uDE00`, String.raw`\ud800`, String.raw`\uDFFF`]) {
    put(backup, `model = "fixture"\n[projects.fixture]\nnote = "${value}"\n`);
    const names = fs.readdirSync(root).sort();
    for (const yes of [false, true]) {
      assert.throws(() => restoreBackup({ ...options, yes }), { code: 'unsupported_toml' });
      assert.equal(fs.readFileSync(file, 'utf8'), 'model = "working"\n');
      assert.deepEqual(fs.readdirSync(root).sort(), names);
    }
  }
  for (const value of [String.raw`\uD7FF\uE000`, String.raw`\\uD83D\\uDE00`,
    String.raw`\u005CuD83D`, '\u{1F600}']) {
    assert.doesNotThrow(() => validateToml(`note = "${value}"\n`));
  }
  put(backup, `model = "fixture"\nnote = "${'\u{1F600}'}"\n`);
  const restored = restoreBackup({ ...options, yes: true });
  assert.equal(restored.restored, true);
  assert.equal(fs.readFileSync(file, 'utf8'), fs.readFileSync(backup, 'utf8'));
  assert.equal(fs.readFileSync(restored.safetyBackup, 'utf8'), 'model = "working"\n');
});

test('atomic: a generated temporary name and legacy 16-hex leftovers are cleaned on backup save', t => {
  const root = temporary(t), file = path.join(root, 'providers.json');
  const rename = fs.renameSync;
  let generated;
  fs.renameSync = (from, to) => {
    if (to === file) generated = from;
    return rename(from, to);
  };
  try { writeFileAtomic(file, '{"version":1}\n'); }
  finally { fs.renameSync = rename; }
  assert.ok(generated);
  put(generated, '{"partial":');
  const legacy = put(`${file}.1700000000000-${'ab'.repeat(8)}.tmp`, '{"partial":');
  const other = put(path.join(root, `routes.json.1700000000000-${'cd'.repeat(8)}.tmp`), 'other');
  const warnings = [];
  writeJsonAtomic(file, { version: 2 }, { backup: true, onWarn: message => warnings.push(message) });
  assert.equal(fs.existsSync(generated), false);
  assert.equal(fs.existsSync(legacy), false);
  assert.equal(fs.existsSync(other), true);
  assert.equal(TMP_RE.test(generated), true);
  assert.ok(warnings.some(message => message.includes('2')));
  assert.deepEqual(readJson(file), { version: 2 });
});
