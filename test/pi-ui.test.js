'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const { describeSettings } = require('../lib/clients/pi-settings');

function setup() {
  const elements = new Map(), requests = [];
  const $ = id => {
    if (!elements.has(id)) elements.set(id, { id, dataset: {}, innerHTML: '', value: '', checked: false,
      disabled: false, hidden: false, setAttribute() {}, reportValidity: () => true });
    return elements.get(id);
  };
  let state = { status: 'ready', connected: true, config_path: '/fixture/models.json', base_url: 'http://localhost/pi',
    revision: 'v1', selected: 'channel/a', subagent: 'other/b', thinking_level: 'xhigh',
    subagent_thinking_level: 'medium', subagent_configured: true, catalog_changed: false,
    models: [{ id: 'channel/a', name: 'Channel · a', provider_id: 'channel', thinking_levels: ['high', 'xhigh'] },
      { id: 'other/b', name: 'Other · b', provider_id: 'other', thinking_levels: ['medium', 'high'] }],
    agent_settings: describeSettings({}), resources: { tools: ['read'], packages: [], extensions: [], skills: [] } };
  const ctx = vm.createContext({ $, online: true, view: 'pi', document: { activeElement: null },
    esc: value => String(value), providers: () => [], renderProviders() {}, toast() {},
    api: async (url, options) => {
      if (!options) return structuredClone(state);
      const body = JSON.parse(options.body);
      requests.push(body);
      if (body.revision !== state.revision) throw Object.assign(new Error('conflict'), { status: 409 });
      state = { ...state, revision: state.revision + 'n' };
      if (body.model) { state.selected = body.model; state.connected = true; state.subagent_configured = true; }
      if (body.subagent) state.subagent = body.subagent;
      if (body.thinking_level) state.thinking_level = body.thinking_level;
      if (body.subagent_thinking_level) state.subagent_thinking_level = body.subagent_thinking_level;
      if (body.agent_settings) state.agent_settings = state.agent_settings.map(field =>
        Object.hasOwn(body.agent_settings, field.key) ? { ...field, value: body.agent_settings[field.key], inherited: false } : field);
      return structuredClone(state);
    } });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../public/js/pi.js'), 'utf8'), ctx);
  return { $, ctx, requests, run: source => vm.runInContext(source, ctx),
    change: patch => { state = { ...state, ...patch }; } };
}

test('Pi child provider and effort edits save independently of main effort', async () => {
  const f = setup();
  await f.run('loadPiConfig()');
  f.run("setPiSubagentProvider('channel'); setPiSubagentThinking('high')");
  await f.run('savePiConfig()');
  assert.equal(f.requests[0].subagent, 'channel/a');
  assert.equal(f.requests[0].subagent_thinking_level, 'high');
  assert.equal(f.requests[0].thinking_level, undefined);
  assert.equal(f.$('pi-subagent-thinking').value, 'high');
});

test('Pi overview reflects disk state, preserves drafts and distinguishes offline and unavailable', async () => {
  const f = setup();
  f.run("view='overview'");
  await f.run('loadPiConfig(false)');
  assert.equal(f.$('ov-pi-status').dataset.state, 'configured');
  assert.equal(f.$('ov-pi-provider').textContent, 'Channel');
  f.run("setPiModel('other/b')");
  await f.run('loadPiConfig(false)');
  assert.equal(f.run('piDraft.model'), 'other/b');
  assert.equal(f.$('ov-pi-model').textContent, 'Channel · a');
  f.run('online=false; renderPiConfig()');
  assert.equal(f.$('ov-pi-status').dataset.state, 'stale');
  assert.equal(f.$('ov-pi-model').textContent, 'Channel · a');
  f.change({status:'unavailable',connected:false});
  f.run('online=true');
  await f.run('loadPiConfig(false)');
  assert.equal(f.$('ov-pi-status').textContent, '配置不可用');
  assert.equal(f.$('ov-pi-path-mode').dataset.connected, 'false');
  assert.equal(f.requests.length, 0);
});

test('Pi settings and model drafts survive separate saves and polling', async () => {
  const f = setup();
  await f.run('loadPiConfig()');
  f.run("setPiModel('other/b')");
  const input = f.$('pi-agent-retry-maxRetries');
  input.dataset.piSetting = 'retry.maxRetries'; input.value = '7';
  f.ctx.editedInput = input;
  f.run('setPiAgentSetting(editedInput)');
  await f.run('loadPiConfig(false)');
  await f.run('savePiAgent()');
  assert.deepEqual(f.requests[0].agent_settings, { 'retry.maxRetries': 7 });
  assert.equal(f.requests[0].model, undefined);
  assert.equal(f.run('piDraft.model'), 'other/b');
  assert.equal(f.run('piDraft.dirty'), true);
  await f.run('savePiConfig()');
  assert.equal(f.requests[1].model, 'other/b');
  assert.equal(f.requests[1].revision, 'v1n');
});

test('Pi does not rebase a draft across a concurrent child-setting edit during sync', async () => {
  const f = setup();
  await f.run('loadPiConfig()');
  f.run("setPiThinking('high')");
  f.change({ revision: 'concurrent', subagent_thinking_level: 'high' });
  await f.run('syncPiCatalog(true)');
  assert.equal(f.run('piHasConflict()'), true);
  assert.equal(f.run('piDraft.thinking_level'), 'high');
  assert.equal(f.$('pi-save').disabled, true);
});

test('Pi provider-card apply preserves unrelated model and child drafts', async () => {
  const f = setup();
  await f.run('loadPiConfig()');
  f.run("setPiSubagent('channel/a'); setPiSubagentThinking('high')");
  await f.run("applyPiProvider('other')");
  assert.equal(f.requests[0].model, 'other/b');
  assert.equal(f.requests[0].subagent, 'other/b');
  assert.equal(f.requests[0].subagent_thinking_level, undefined);
  assert.equal(f.run('piDraft.subagent'), 'channel/a');
  assert.equal(f.run('piDraft.subagent_thinking_level'), 'high');
});

test('Pi provider apply can initialize both slots for a new client', async () => {
  const f = setup();
  f.change({ selected: '', subagent: '', connected: false });
  await f.run('loadPiConfig()');
  await f.run("applyPiProvider('channel')");
  assert.equal(f.requests[0].model, 'channel/a');
  assert.equal(f.requests[0].subagent, 'channel/a');
  assert.equal(f.run('piMessageKind'), 'ok');
});

test('Pi preserves a focused settings input and its revision across polling', async () => {
  const f = setup();
  await f.run('loadPiConfig()');
  const input = f.$('pi-agent-retry-maxRetries');
  input.dataset.piSetting = 'retry.maxRetries';
  input.value = '9';
  f.ctx.document.activeElement = input;
  f.change({ revision: 'external-change' });
  await f.run('loadPiConfig(false)');
  assert.equal(input.value, '9');
  assert.equal(f.run('piDraft.revision'), 'v1');
  assert.equal(f.run('piHasConflict()'), true);
});
