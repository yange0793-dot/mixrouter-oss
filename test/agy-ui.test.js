'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../public/js/agy.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
const configPath = '/api/agy/config';
const main = 'claude/main';
const flash = 'claude/gemini-3.1-flash-lite';
const codex = 'codex/team/model';
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function setup() {
  const elements = new Map(), calls = [], renderedGroups = [], confirms = [], hidden = [];
  const $ = id => {
    if (!elements.has(id)) {
      const tag = html.match(new RegExp(`<[^>]+\\bid="${id}"[^>]*>`))?.[0];
      assert.ok(tag, `missing #${id} in index.html`);
      const attrs = new Map(), classes = new Set();
      elements.set(id, { dataset: {}, value: '', innerHTML: '', textContent: '', hidden: /\shidden\b/.test(tag),
        disabled: /\sdisabled\b/.test(tag), focus() {}, getAttribute: name => attrs.get(name),
        setAttribute: (name, value) => attrs.set(name, String(value)), classList: {
          toggle: (name, on) => on ? classes.add(name) : classes.delete(name), contains: name => classes.has(name),
        } });
    }
    return elements.get(id);
  };
  const providers = [
    { id: 'claude', name: 'Shared', enabled: true, app: 'claude', wire_api: 'anthropic' },
    { id: 'codex', name: 'Shared', enabled: true, app: 'codex', wire_api: 'responses' },
    { id: 'empty', name: 'Empty', enabled: true, app: 'codex', wire_api: 'chat' },
    { id: 'off', name: 'Off', enabled: false, app: 'claude', wire_api: 'gemini' },
  ];
  function model(id, wireMode = 'auto', registered = true) {
    const slash = id.indexOf('/'), p = providers.find(p => p.id === id.slice(0, slash));
    return { id, label: id, provider_id: p.id, provider: p.name, app: p.app, model: id.slice(slash + 1),
      enabled: p.enabled, registered, synced: true, wire_mode: wireMode, wire: wireMode === 'auto' ? p.wire_api : wireMode };
  }
  let snapshot = { revision: 'one', connected: true, config_path: '/home/fixture/agy.json', base_url: 'http://localhost/agy',
    selected: main, thinking_level: 'xhigh', levels: ['low', 'medium', 'high', 'xhigh', 'max'], auxiliary: '',
    catalog_changed: false, hidden_count: 0, wires: ['gemini', 'anthropic', 'responses', 'chat'],
    providers, models: [model(main), model(flash, 'gemini'), model(codex)] };
  const context = vm.createContext({ $, online: true, view: 'agy', curApp: 'claude', document: { hidden: false }, esc,
    handlerArg: id => esc(JSON.stringify(id)), renderProviders: () => renderedGroups.push(run('agyGroup')), toast() {},
    askConfirm: async (...args) => { confirms.push(args); return true; },
    api: async (url, options) => {
      const body = options && JSON.parse(options.body);
      calls.push({ url, body });
      if (url.endsWith('/models/test')) return { results: [{ ok: true, ms: 18 }] };
      assert.equal(url, configPath);
      if (!body) return structuredClone(snapshot);
      if (body.revision !== snapshot.revision) throw Object.assign(new Error('revision conflict'), { status: 409 });
      const next = { ...snapshot, revision: `${snapshot.revision}+`, catalog_changed: false };
      for (const key of ['selected', 'thinking_level', 'auxiliary']) if (Object.hasOwn(body, key)) next[key] = body[key];
      if (body.wire_mode) {
        const id = body.wire_target ?? next.selected;
        next.models = next.models.map(m => m.id === id ? model(id, body.wire_mode, m.registered) : m);
      }
      if (body.add) next.models = [...next.models, model(body.add, body.add_wire, false)];
      if (body.remove) {
        const removed = next.models.find(m => m.id === body.remove);
        if (removed.registered) hidden.push(removed);
        next.models = next.models.filter(m => m !== removed);
      }
      if (body.restore) next.models = [...next.models, ...hidden.splice(0)];
      if (body.sync) next.models = next.models.map(m => ({ ...m, synced: true }));
      next.hidden_count = hidden.length;
      snapshot = next;
      return structuredClone(snapshot);
    } });
  function run(code) { return vm.runInContext(code, context); }
  vm.runInContext(source, context, { filename: 'public/js/agy.js' });
  return { $, run, calls, renderedGroups, confirms, posts: () => calls.filter(call => call.url === configPath && call.body).map(c => c.body),
    replace: fields => { snapshot = { ...snapshot, ...fields }; }, state: () => snapshot };
}

function change(f, id, value, handler) {
  f.$(id).value = value;
  return f.run(`${handler}(${JSON.stringify(value)})`);
}

test('agy opens its own library and selects a source without switching the Claude/Codex client', async () => {
  const f = setup();
  assert.equal(f.$('agy-library-host').hidden, false);
  assert.equal(f.$('agy-models-pane').hidden, true);
  assert.equal(f.$('agy-agent-pane').hidden, true);
  assert.match(html, /id="agy-new-provider"[^>]*onclick="openProvider\(\)"/);
  await f.run('loadAgyConfig()');
  assert.equal(f.run('agyConnectionKnown()'), true);
  assert.equal(f.run('agyActiveProviderId()'), 'claude');
  assert.equal(f.$('agy-count-claude').textContent, 2);
  assert.equal(f.$('agy-count-codex').textContent, 2);
  f.run("setAgyGroup('codex')");
  assert.equal(f.run('curApp'), 'claude');
  assert.equal(f.renderedGroups.at(-1), 'codex');
  assert.equal(f.$('agy-group-codex').getAttribute('aria-pressed'), 'true');
  assert.equal(f.$('agy-group-claude').getAttribute('aria-pressed'), 'false');
  f.run("showAgyPane('agent')");
  assert.equal(f.$('agy-library-host').hidden, true);
  assert.equal(f.$('agy-agent-pane').hidden, false);
  assert.equal(f.$('agy-show-agent').getAttribute('aria-pressed'), 'true');
  assert.equal(f.$('agy-thinking').value, 'xhigh');
  assert.equal(f.$('agy-auxiliary').value, '');
});

test('agy models and agent settings save independently with both shared sources available', async () => {
  const f = setup();
  await f.run('loadAgyConfig()');
  assert.match(f.$('agy-provider').innerHTML, /value="claude">Shared · Claude \/ Pi/);
  assert.match(f.$('agy-provider').innerHTML, /value="codex">Shared · Codex/);
  assert.match(f.$('agy-provider').innerHTML, /value="empty">Empty · Codex/);
  assert.doesNotMatch(f.$('agy-provider').innerHTML, /value="off"/);
  f.run("showAgyPane('models'); chooseAgyProvider('empty')");
  assert.equal(f.$('agy-model').disabled, true);
  f.run("chooseAgyProvider('codex')");
  assert.equal(f.$('agy-model').value, codex);
  assert.match(f.$('agy-wire-effective').textContent, /OpenAI Responses/);
  change(f, 'agy-wire', 'chat', 'setAgyWire');
  assert.match(f.$('agy-wire-effective').textContent, /OpenAI Chat Completions.*保存后/);
  assert.match(f.$('agy-current-wire').textContent, /Anthropic Messages/);
  f.run(`showAgyPane('agent'); setAgyAgent('auxiliary', ${JSON.stringify(flash)}); setAgyAgent('thinking_level','high')`);
  await f.run('saveAgyAgent()');
  assert.equal(f.$('ov-agy-model').textContent, 'main');
  assert.equal(f.$('agy-model').value, codex);
  assert.equal(f.$('agy-wire').value, 'chat');
  await f.run("showAgyPane('models'); saveAgyConfig()");
  assert.match(f.$('agy-current-wire').textContent, /OpenAI Chat Completions/);
  await f.run("setAgyWire('auto'); saveAgyConfig()");
  await f.run("setAgyAgent('auxiliary',''); saveAgyAgent()");
  assert.deepEqual(f.posts(), [
    { revision: 'one', auxiliary: flash, thinking_level: 'high' },
    { revision: 'one+', selected: codex, wire_mode: 'chat' },
    { revision: 'one++', wire_mode: 'auto' },
    { revision: 'one+++', auxiliary: '' },
  ]);
  assert.equal(f.state().thinking_level, 'high');
  assert.match(f.$('agy-current-wire').textContent, /OpenAI Responses/);
});

test('agy model rows save only the targeted mode and test the saved effective wire', async () => {
  const f = setup();
  await f.run('loadAgyConfig()');
  for (const mode of ['auto', 'gemini', 'anthropic', 'responses', 'chat']) {
    const option = new RegExp(`<option value="${mode}"(?: selected)?>`);
    assert.match(f.$('agy-wire').innerHTML, option);
    assert.match(f.$('agy-catalog').innerHTML, option);
  }
  const testModel = () => f.run(`testAgyRow(${JSON.stringify(codex)})`);
  await testModel();
  assert.deepEqual(f.calls.at(-1), { url: '/api/providers/codex/models/test', body: { wire: 'responses', models: ['team/model'] } });
  assert.match(f.$('agy-catalog').innerHTML, /通过 · 18 ms/);
  await f.run(`setAgyRowWire(${JSON.stringify(codex)}, 'chat')`);
  assert.deepEqual(f.posts(), [{ revision: 'one', wire_target: codex, wire_mode: 'chat' }]);
  assert.equal(f.state().selected, main);
  assert.doesNotMatch(f.$('agy-catalog').innerHTML, /通过 · 18 ms/);
  await testModel();
  assert.deepEqual(f.calls.at(-1).body, { wire: 'chat', models: ['team/model'] });
});

test('agy can add, hide, remove and restore without rewriting saved selections', async () => {
  const f = setup();
  f.replace({ auxiliary: flash });
  await f.run('loadAgyConfig();');
  f.run('toggleAgyAdd(true)');
  f.$('agy-source').value = 'codex';
  f.$('agy-id').value = '  vendor/custom:model  ';
  f.$('agy-add-wire').value = 'gemini';
  await f.run('loadAgyConfig(true)');
  assert.equal(f.$('agy-source').value, 'codex');
  assert.equal(f.$('agy-id').value, '  vendor/custom:model  ');
  assert.equal(f.$('agy-add-wire').value, 'gemini');
  await f.run('addAgyModel()');
  assert.equal(f.$('agy-add').hidden, true);
  assert.equal(f.$('agy-id').value, '');
  assert.match(f.$('agy-catalog').innerHTML, /vendor\/custom:model/);
  for (const id of [main, flash, codex, 'codex/vendor/custom:model']) await f.run(`removeAgyRow(${JSON.stringify(id)})`);
  assert.equal(f.confirms.length, 2);
  assert.equal(f.confirms[0].at(-1), '隐藏');
  assert.equal(f.confirms[1].at(-1), '移除');
  assert.equal(f.$('agy-restore').disabled, false);
  await f.run('restoreAgyModels()');
  assert.equal(f.$('agy-restore').disabled, true);
  assert.equal(f.state().models.some(m => m.id === codex), true);
  assert.equal(f.state().models.some(m => m.id === 'codex/vendor/custom:model'), false);
  assert.deepEqual(f.posts(), [
    { revision: 'one', add: 'codex/vendor/custom:model', add_wire: 'gemini' },
    { revision: 'one+', remove: codex }, { revision: 'one++', remove: 'codex/vendor/custom:model' },
    { revision: 'one+++', restore: true },
  ]);
});

test('agy polling preserves drafts on conflict, and manual reload keeps them for review', async () => {
  const f = setup();
  await f.run('loadAgyConfig()');
  f.run("chooseAgyProvider('codex'); setAgyWire('chat'); setAgyAgent('thinking_level','high')");
  f.replace({ revision: 'external', auxiliary: flash });
  await f.run('loadAgyConfig(false)');
  assert.equal(f.$('agy-model').value, codex);
  assert.equal(f.$('agy-thinking').value, 'high');
  assert.equal(f.$('agy-auxiliary').value, flash);
  assert.equal(f.$('agy-save').disabled, true);
  assert.match(f.$('agy-status').textContent, /配置已变化.*未保存的设置已保留/);
  await f.run('saveAgyConfig()');
  assert.equal(f.posts().length, 0);
  await f.run('loadAgyConfig(true)');
  assert.equal(f.$('agy-save').disabled, false);
  assert.match(f.$('agy-status').textContent, /草稿已保留/);
  await f.run('saveAgyConfig()');
  await f.run('saveAgyAgent()');
  assert.deepEqual(f.posts(), [
    { revision: 'external', selected: codex, wire_mode: 'chat' },
    { revision: 'external+', thinking_level: 'high' },
  ]);
  assert.equal(f.state().auxiliary, flash);
});

test('agy preserves an explicit wire draft when the server rejects an outdated save', async () => {
  const f = setup();
  await f.run('loadAgyConfig()');
  f.run("setAgyWire('gemini')");
  f.replace({ revision: 'external' });
  assert.equal(await f.run('saveAgyConfig()'), false);
  assert.equal(f.$('agy-wire').value, 'gemini');
  assert.match(f.$('agy-current-wire').textContent, /Anthropic Messages/);
  assert.match(f.$('agy-status').textContent, /保存失败.*未保存的设置已保留/);
  await f.run('loadAgyConfig(true)');
  assert.equal(await f.run('saveAgyConfig()'), true);
  assert.deepEqual(f.posts(), [{ revision: 'one', wire_mode: 'gemini' }, { revision: 'external', wire_mode: 'gemini' }]);
});

test('agy provider adapter applies only agy selection and can sync a refreshed catalog with drafts pending', async () => {
  const f = setup();
  await f.run('loadAgyConfig()');
  assert.equal(f.run("agyCanApplyProvider('empty')"), false);
  f.run(`editAgyDraft(${JSON.stringify(flash)}); setAgyAgent('thinking_level','low')`);
  await f.run("applyAgyProvider('codex')");
  assert.equal(f.run('agyActiveProviderId()'), 'codex');
  assert.equal(f.$('agy-model').value, flash);
  assert.equal(f.$('agy-thinking').value, 'low');
  f.replace({ revision: 'channel-edit', catalog_changed: true });
  assert.equal(await f.run('syncAgyCatalog(true)'), true);
  assert.deepEqual(f.posts(), [{ revision: 'one', selected: codex }, { revision: 'channel-edit', sync: true }]);
  assert.equal(f.$('agy-model').value, flash);
  assert.equal(f.$('agy-save').disabled, false);
  f.replace({ revision: 'outside-agent-edit', thinking_level: 'medium', catalog_changed: true });
  await f.run('syncAgyCatalog(true)');
  assert.equal(f.$('agy-thinking').value, 'low');
  assert.equal(f.$('agy-save').disabled, true);
  assert.match(f.$('agy-status').textContent, /配置已变化/);
  f.run('online = false; renderAgyConfig()');
  assert.equal(f.run('agyConnectionKnown()'), false);
  assert.equal(f.run("agyCanApplyProvider('codex')"), false);
});
