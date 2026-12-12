'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const source = name => fs.readFileSync(path.join(__dirname, '../public/js', name + '.js'), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));

function harness({ hooks = true } = {}) {
  const nodes = new Map(), observers = new Map(), events = [];
  class Element {
    constructor(tag = 'div', id = '') {
      this.id = id;
      this.tagName = tag.toUpperCase();
      this.style = {}; this.dataset = {}; this.attrs = {}; this.children = []; this.listeners = {};
      this.value = ''; this.innerHTML = ''; this.hidden = false; this.isConnected = true;
      this.classList = { add() {}, remove() {}, toggle() {} };
    }
    setAttribute(key, value) { this.attrs[key] = String(value); }
    getAttribute(key) { return this.attrs[key] ?? null; }
    addEventListener(key, fn) { this.listeners[key] = fn; }
    reportValidity() { return true; }
    focus() { document.activeElement = this; }
    contains(node) { return node === this || !!node?.parentElement && this.contains(node.parentElement); }
    querySelectorAll() { return []; }
    querySelector(selector) { return selector.startsWith('#') && this.innerHTML.includes(`id="${selector.slice(1)}"`) ? get(selector.slice(1)) : null; }
    get parentNode() { return this.parentElement; }
    get options() { return this.children; }
    replaceChildren() { this.children = []; }
    appendChild(node) { this.insertBefore(node, null); }
    insertBefore(node, before) {
      const previous = node.parentElement;
      if (previous) previous.children.splice(previous.children.indexOf(node), 1);
      const index = before ? this.children.indexOf(before) : this.children.length;
      this.children.splice(index, 0, node); node.parentElement = this;
    }
    insertAdjacentElement(position, node) {
      assert.equal(position, 'afterend');
      const parent = this.parentElement;
      parent.insertBefore(node, parent.children[parent.children.indexOf(this) + 1] || null);
      nodes.set(node.id, node);
    }
  }
  const get = id => {
    if (!nodes.has(id)) nodes.set(id, new Element('div', id));
    return nodes.get(id);
  };
  const body = new Element('body');
  const document = { body, activeElement: body, readyState: 'complete', getElementById: get,
    createElement: tag => new Element(tag), querySelectorAll: () => [],
    querySelector: selector => selector === '.apptabs' ? get('tab-list') : null, addEventListener() {} };
  const library = get('provider-library-pane');
  get('agent-panel').appendChild(library);
  get('agent-panel').appendChild(get('provider-models-pane'));
  library.appendChild(get('prov-grid'));
  library.appendChild(get('prov-empty'));
  get('provider-show-library').setAttribute('aria-pressed', 'false');
  library.hidden = true;
  const channel = (id, wire_api, extra) => ({ id, name: id, wire_api, base_url: 'https://upstream.invalid', enabled: true, ...extra });
  const initialState = {
    providers: {
      claude: [channel('p1', 'gemini', { models: ['gemini-one'] })],
      codex: [channel('c1', 'chat', { model: 'primary', models: ['primary', 'secondary'], active_key: 'first',
        keys: [{ id: 'first', label: 'First' }, { id: 'second', label: 'Second' }] }), channel('c2', 'responses', { model: 'other' })],
    },
    current: { claude: 'p1', codex: 'c2' }, live: { claude: { match: true }, codex: { connection_mode: 'direct', direct_provider_id: 'c2' } },
  };
  const context = vm.createContext({ document, initialState, URL, AbortController, console,
    window: { addEventListener() {} }, requestAnimationFrame: fn => fn(),
    MutationObserver: class { constructor(fn) { this.fn = fn; } observe(node) { observers.set(node, this.fn); } },
    setTimeout() { return 1; }, clearTimeout() {}, setInterval() { return 1; }, clearInterval() {},
    fetch: async (url, opt = {}) => {
      const method = opt.method || 'GET', body = opt.body && JSON.parse(opt.body);
      events.push({ url, method, body });
      const reply = url === '/api/agy/config' ? context.serveAgy(body)
        : url === '/api/providers/models' ? { models: ['discovered'] }
        : url.endsWith('/models/test') ? { results: [{ model: 'secondary', ok: true }] }
        : url.endsWith('/speed') ? { mode: 'fast', declared: ['fast'] } : { ok: true, status: 200, ms: 10 };
      return { ok: true, json: async () => reply };
    },
    refreshFixture: async () => { events.push('refresh'); },
    syncPiCatalog: async () => { events.push('sync Pi'); },
  });
  const run = code => vm.runInContext(code, context);
  for (const file of ['app', 'providers']) run(source(file));
  run('state = initialState; online = true; refresh = refreshFixture; ensureHealth = () => {}; curApp = "codex";');
  if (hooks) {
    context.applyAgyProvider = id => events.push(`apply agy ${id}`);
    context.agyCanApplyProvider = id => id === 'p1' || id === 'c1';
    context.agyActiveProviderId = () => 'c1';
    context.agyConnectionKnown = () => true;
    context.syncAgyCatalog = async afterMutation => { events.push(`sync agy ${afterMutation}`); await context.catalogSync; };
    run("let agyGroup = 'claude';");
  }
  return { get, run, context, events, observers, cards: () => get('prov-grid').innerHTML };
}

test('agy 切换共享库并通过自身入口应用，状态与模型来自对应渠道', async () => {
  const h = harness({ hooks: false });
  const config = {
    revision: 'fixture', connected: true, selected: 'c1/primary',
    providers: [{ id: 'p1', name: 'p1', app: 'claude', enabled: true, wire_api: 'gemini' },
      { id: 'c1', name: 'c1', app: 'codex', enabled: true, wire_api: 'chat' }],
    models: [{ id: 'c1/primary', model: 'primary', provider_id: 'c1', provider: 'c1', app: 'codex', enabled: true, wire: 'chat' }],
  };
  h.context.serveAgy = body => ({ ...config, ...body });
  h.run(source('agy'));
  h.run("showView('agy')");
  await h.run('loadAgyConfig()');
  assert.equal(h.get('provider-library-pane').parentElement, h.get('agy-library-host'));
  assert.equal(h.get('provider-library-pane').getAttribute('aria-labelledby'), 'agy-show-library');
  assert.equal(h.get('provider-library-pane').hidden, false);
  assert.equal(h.run('providerGroup()'), 'claude');
  assert.match(h.cards(), /wire-tag">gemini<.*gemini-one/);
  assert.doesNotMatch(h.cards(), /转换|secondary|switchProvider/);

  h.run("setAgyGroup('codex')");
  assert.equal(h.run('providerGroup()'), 'codex');
  assert.equal(h.run('curApp'), 'codex');
  assert.match(h.cards(), /card\s+cur\s*" data-provider="c1"/);
  assert.doesNotMatch(h.cards(), /card\s+cur\s*" data-provider="c2"|codex-mode-tag|switchProvider|applyPiProvider/);
  assert.match(h.cards(), /wire-tag">chat<.*primary.*secondary/);
  assert.equal([...h.cards().matchAll(/model-tag" title="primary"/g)].length, 1);
  assert.match(h.cards(), /data-action="apply-agy" data-provider="c2"[^>]* disabled/);
  const handler = h.cards().match(/data-action="apply-agy" data-provider="c1" onclick="([^"]+)"/)[1];
  await h.run(handler.replaceAll('&quot;', '"'));
  await h.run("Promise.all([switchProvider('c1', 'direct'), switchRouterMode()])");
  assert.deepEqual(h.events.filter(event => event.method && event.method !== 'GET'),
    [{ url: '/api/agy/config', method: 'POST', body: { revision: 'fixture', selected: 'c1/primary' } }]);

  h.run('online = false');
  h.get('provider-search').value = 'secondary'; h.run('renderProviders()');
  assert.match(h.cards(), /最后快照 · 待确认/);
  assert.doesNotMatch(h.cards(), /data-provider="c2"/);
  h.run("showView('providers')");
  assert.equal(h.get('provider-library-pane').parentElement, h.get('agent-panel'));
  assert.equal(h.get('provider-library-pane').hidden, true);
  assert.equal(h.get('provider-search').value, 'secondary');
});

test('agy 新建支持多 Key 和发现，编辑、启停和删除等待 agy 同步', async () => {
  const h = harness();
  h.run("showView('agy'); agyGroup = 'codex'; openProvider()");
  assert.match(h.get('m-title').textContent, /Codex.*共享渠道/);
  assert.equal(h.get('m-keys-wrap').style.display, '');
  h.get('m-name').value = 'Shared'; h.get('m-base').value = 'https://new.invalid';
  h.get('m-wire').value = 'gemini'; h.run('syncCodexModeDraft()');
  h.get('m-key').value = 'fixture-first'; h.run("addKeyDraft(); keyDraft[1].key = 'fixture-second'; renderFetchKeySelect(); selectFetchKey('draft:1')");
  await h.run('fetchProviderModels()');
  assert.deepEqual(h.events.at(-1), { url: '/api/providers/models', method: 'POST', body: {
    base_url: 'https://new.invalid', wire_api: 'gemini', direct: false, api_key: 'fixture-second',
  } });
  h.get('m-model').value = 'manual-default';
  h.run('toggleDiscoveryModel(0, true); applyDiscoverySelection()');
  let releaseCatalog;
  h.context.catalogSync = new Promise(resolve => { releaseCatalog = resolve; });
  const create = h.run('saveProvider()');
  await tick();
  assert.equal(h.events.at(-1), 'sync agy true');
  const request = h.events.at(-2);
  assert.equal(request.url, '/api/providers');
  assert.equal(request.body.app, 'codex');
  assert.equal(request.body.model, 'manual-default');
  assert.deepEqual(request.body.models, ['discovered']);
  assert.deepEqual(request.body.keys.map(key => key.key), ['fixture-first', 'fixture-second']);
  releaseCatalog();
  await create;
  assert.equal(h.events.at(-1), 'refresh');

  h.run("agyGroup = 'claude'; openProvider('p1'); view = 'pi'");
  assert.match(h.get('m-description').textContent, /共享渠道库/);
  h.get('m-name').value = 'Updated';
  await h.run('saveProvider()');
  h.run("view = 'agy'; agyGroup = 'codex'");
  for (const operation of ["toggleProvider('c1')", "delProvider('c1')"]) {
    const pending = h.run(operation);
    h.run('finishConfirm(true)');
    await pending;
  }
  assert.deepEqual(h.events.filter(event => typeof event === 'string' && event.startsWith('sync')),
    Array(4).fill('sync agy true'));
  assert.deepEqual(h.events.filter(event => event.method === 'PUT' || event.method === 'DELETE').map(event => [event.method, event.url, event.body?.app]),
    [['PUT', '/api/providers/p1', 'claude'], ['PUT', '/api/providers/c1', 'codex'], ['DELETE', '/api/providers/c1', undefined]]);
});

test('agy 复用测活、速度、当前 Key 及随源库切换的自动备用', async () => {
  const h = harness();
  h.run("showView('agy'); agyGroup = 'codex'; renderProviders()");
  h.run(source('key-fallback'));
  await tick();
  const select = h.get('kf-provider'), toggle = h.get('kf-toggle');
  assert.deepEqual(select.options.map(option => option.value), ['c1', 'c2']);
  assert.equal(h.get('kf-health').parentElement, h.get('provider-library-pane'));
  await h.run("Promise.all([probeModels('c1'), testProvider('c1'), declareProviderSpeed('c1', 'fast'), setActiveKey('c1', 'second')])");
  await tick();
  assert.match(h.cards(), /1 个模型 · 1 通过/);
  assert.match(h.cards(), /路由器检测通过/);
  assert.match(h.cards(), /data-action="speed-fast"[^>]*aria-pressed="true"/);
  assert.match(h.get('toast').textContent, /共享渠道的生效 Key/);
  h.run("agyGroup = 'claude'; renderProviders()");
  await toggle.listeners.click();
  assert.equal(h.events.some(event => event.body?.key_fallback), false);
  h.observers.get(h.get('prov-grid'))();
  assert.deepEqual(select.options.map(option => option.value), ['p1']);
  await toggle.listeners.click();
  assert.deepEqual(h.events.find(event => event.body?.key_fallback),
    { url: '/api/providers/p1', method: 'PUT', body: { key_fallback: true } });
});

test('缺少 agy 脚本时仍显示默认共享库，停用应用按钮并照常保存渠道', async () => {
  const h = harness({ hooks: false });
  h.run("showView('agy')");
  assert.equal(h.run('providerGroup()'), 'claude');
  assert.match(h.cards(), /data-action="apply-agy"[^>]* disabled/);
  h.run("openProvider('p1')");
  h.get('m-name').value = 'Shared';
  await h.run('saveProvider()');
  assert.ok(h.events.some(event => event.url === '/api/providers/p1' && event.method === 'PUT'));
  assert.equal(h.events.includes('sync Pi'), false);
});
