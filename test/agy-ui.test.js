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
const second = 'claude/second';
const codex = 'codex/team/model';
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function setup() {
  const elements = new Map(), calls = [], renderedGroups = [];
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
  function model(id) {
    const slash = id.indexOf('/'), p = providers.find(p => p.id === id.slice(0, slash));
    return { id, label: id, provider_id: p.id, provider: p.name, app: p.app, model: id.slice(slash + 1),
      enabled: p.enabled, synced: true };
  }
  let snapshot = { revision: 'one', connected: true, config_path: '/home/fixture/agy.json', base_url: 'http://localhost/agy',
    selected: main, thinking_level: 'xhigh', levels: ['low', 'medium', 'high', 'xhigh', 'max'], subagent: '',
    catalog_changed: false, providers, models: [model(main), model(second), model(codex)] };
  const context = vm.createContext({ $, online: true, view: 'agy', curApp: 'claude', document: { hidden: false }, esc,
    renderProviders: () => renderedGroups.push(run('agyGroup')),
    api: async (url, options) => {
      const body = options && JSON.parse(options.body);
      calls.push({ url, body });
      assert.equal(url, configPath);
      if (!body) return structuredClone(snapshot);
      if (body.revision !== snapshot.revision) throw Object.assign(new Error('revision conflict'), { status: 409 });
      const next = { ...snapshot, revision: `${snapshot.revision}+`, catalog_changed: false };
      for (const key of ['selected', 'thinking_level', 'subagent']) if (Object.hasOwn(body, key)) next[key] = body[key];
      snapshot = next;
      return structuredClone(snapshot);
    } });
  function run(code) { return vm.runInContext(code, context); }
  vm.runInContext(source, context, { filename: 'public/js/agy.js' });
  return { $, run, calls, renderedGroups, posts: () => calls.filter(call => call.url === configPath && call.body).map(c => c.body),
    replace: fields => { snapshot = { ...snapshot, ...fields }; }, state: () => snapshot };
}

test('agy opens the shared library and its model settings contain exactly the main and subagent rows', async () => {
  const f = setup();
  const section = html.split('id="view-agy"')[1].split('id="view-compact"')[0];
  assert.equal((section.match(/class="rc-line codex-slot-line agy-slot-line"/g) || []).length, 2);
  assert.doesNotMatch(section, /模型目录|出站协议|Agent 设置|agy-(?:catalog|wire|show-agent)/);
  assert.match(section, /id="agy-new-provider"[^>]*onclick="openProvider\(\)"/);
  assert.equal(f.$('agy-library-host').hidden, false);
  assert.equal(f.$('agy-models-pane').hidden, true);
  await f.run('loadAgyConfig()');
  assert.equal(f.run('agyConnectionKnown()'), true);
  assert.equal(f.run('agyActiveProviderId()'), 'claude');
  assert.equal(f.$('agy-count-claude').textContent, 2);
  assert.equal(f.$('agy-count-codex').textContent, 2);
  f.run("setAgyGroup('codex')");
  assert.equal(f.run('curApp'), 'claude');
  assert.equal(f.renderedGroups.at(-1), 'codex');
  f.run("showAgyPane('models')");
  assert.equal(f.$('agy-library-host').hidden, true);
  assert.equal(f.$('agy-models-pane').hidden, false);
  assert.equal(f.$('agy-show-models').getAttribute('aria-pressed'), 'true');
  assert.equal(f.$('agy-thinking').value, 'xhigh');
  assert.match(f.$('agy-child-provider').innerHTML, /跟随主模型/);
});

test('agy saves one main and one subagent model with the chosen reasoning level', async () => {
  const f = setup();
  await f.run('loadAgyConfig()');
  assert.match(f.$('agy-provider').innerHTML, /value="claude"[^>]*>Shared · Claude \/ Pi/);
  assert.match(f.$('agy-provider').innerHTML, /value="codex">Shared · Codex/);
  assert.doesNotMatch(f.$('agy-provider').innerHTML, /value="off"/);
  f.run("chooseAgyProvider('main','empty')");
  assert.equal(f.$('agy-model').disabled, true);
  assert.equal(f.$('agy-save').disabled, true);
  f.run("chooseAgyProvider('main','codex'); chooseAgyProvider('subagent','claude'); setAgyThinking('high')");
  f.run(`chooseAgyModel('subagent', ${JSON.stringify(second)})`);
  assert.equal(f.$('agy-model').value, codex);
  assert.equal(f.$('agy-child-model').value, second);
  assert.equal(f.$('agy-current-model').textContent, 'main');
  assert.equal(await f.run('saveAgyConfig()'), true);
  assert.equal(f.$('agy-current-model').textContent, 'team/model');
  assert.equal(f.$('agy-current-subagent').textContent, '子代理 · second');
  assert.equal(f.$('agy-current-thinking').textContent, 'high');
  assert.equal(f.$('agy-save').disabled, true);
  f.run("chooseAgyProvider('subagent','')");
  await f.run('saveAgyConfig()');
  assert.deepEqual(f.posts(), [
    { revision: 'one', selected: codex, subagent: second, thinking_level: 'high' },
    { revision: 'one+', subagent: '' },
  ]);
  assert.equal(f.$('agy-child-model').disabled, true);
  assert.equal(f.$('agy-current-subagent').textContent, '子代理 · 跟随主模型');
});

test('agy keeps model drafts across a channel change and requires a readback if saved settings changed', async () => {
  const f = setup();
  await f.run('loadAgyConfig()');
  f.run("chooseAgyProvider('main','codex'); setAgyThinking('high')");
  f.replace({ revision: 'channel-edit' });
  await f.run('loadAgyConfig()');
  assert.equal(f.$('agy-model').value, codex);
  assert.equal(f.$('agy-save').disabled, false);
  f.replace({ revision: 'outside-settings', subagent: second });
  await f.run('loadAgyConfig()');
  assert.equal(f.$('agy-thinking').value, 'high');
  assert.equal(f.$('agy-child-model').value, second);
  assert.equal(f.$('agy-save').disabled, true);
  assert.match(f.$('agy-status').textContent, /配置已变化.*未保存的设置已保留/);
  await f.run('loadAgyConfig(true)');
  assert.equal(await f.run('saveAgyConfig()'), true);
  assert.deepEqual(f.posts(), [{ revision: 'outside-settings', selected: codex, thinking_level: 'high' }]);
  assert.equal(f.state().subagent, second);
});

test('agy preserves a child-model draft after the server rejects an outdated save', async () => {
  const f = setup();
  await f.run('loadAgyConfig()');
  f.run("chooseAgyProvider('subagent','codex')");
  f.replace({ revision: 'external' });
  assert.equal(await f.run('saveAgyConfig()'), false);
  assert.equal(f.$('agy-child-model').value, codex);
  assert.match(f.$('agy-status').textContent, /保存失败.*未保存的设置已保留/);
  await f.run('loadAgyConfig(true)');
  assert.equal(await f.run('saveAgyConfig()'), true);
  assert.deepEqual(f.posts(), [{ revision: 'one', subagent: codex }, { revision: 'external', subagent: codex }]);
});

test('agy channel cards apply only the main model and preserve any separate draft', async () => {
  const f = setup();
  await f.run('loadAgyConfig()');
  assert.equal(f.run("agyCanApplyProvider('empty')"), false);
  f.run(`chooseAgyModel('main', ${JSON.stringify(second)}); setAgyThinking('low')`);
  await f.run("applyAgyProvider('codex')");
  assert.equal(f.run('agyActiveProviderId()'), 'codex');
  assert.equal(f.$('agy-model').value, second);
  assert.equal(f.$('agy-thinking').value, 'low');
  assert.deepEqual(f.posts(), [{ revision: 'one', selected: codex }]);
  f.run('online = false; renderAgyConfig()');
  assert.equal(f.run('agyConnectionKnown()'), false);
  assert.equal(f.run("agyCanApplyProvider('codex')"), false);
});
