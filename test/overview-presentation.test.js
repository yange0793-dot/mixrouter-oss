'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const publicDir = path.join(__dirname, '../public');
const html = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');
const overview = html.slice(html.indexOf('<section id="view-overview"'), html.indexOf('<section id="view-usage"'));

function element() {
  const handlers = new Map(), attributes = new Map();
  return {
    dataset: {}, style: {}, classList: { toggle() {} }, textContent: '',
    setAttribute(name, value) { attributes.set(name, String(value)); },
    getAttribute(name) { return attributes.get(name); },
    addEventListener(name, listener) { handlers.set(name, listener); },
    emit(name, event = {}) { handlers.get(name)({ preventDefault() {}, ...event }); },
  };
}

function setup() {
  const nodes = new Map([...overview.matchAll(/\bid="([^"]+)"/g)].map(([, id]) => [id, element()]));
  const get = id => nodes.get(id) || null;
  const tabs = element(), context = vm.createContext({ document: {
    getElementById: get, querySelector: selector => selector === '.apptabs' ? tabs : null,
    querySelectorAll: () => [], addEventListener() {},
  } });
  for (const script of ['app.js', 'providers.js', 'overview.js']) {
    const filename = path.join(publicDir, 'js', script);
    vm.runInContext(fs.readFileSync(filename, 'utf8'), context, { filename });
  }
  return { get, nodes, run: code => vm.runInContext(code, context) };
}

test('overview route badges are configuration evidence, and offline uses the last snapshot', () => {
  const { get, nodes, run } = setup();
  run(`online = true;
    state = { proxy_port: 8791, ui_port: 8788, live: {
      claude: { base_url: 'https://example.test', provider: '<Alpha>', model: 'claude-model' }, codex: {}
    } }; renderOverviewPage();`);
  const routes = () => get('overview-clients').innerHTML;
  assert.match(routes(), /data-state="configured">已写入配置/);
  assert.match(routes(), /data-state="missing">尚未配置/);
  assert.match(routes(), /&lt;Alpha&gt;/);
  assert.doesNotMatch(routes(), /<Alpha>|上游可用|请求成功/);
  assert.equal(get('ov-gateway-state').textContent, '本机服务在线');
  assert.equal(get('ov-proxy-port').textContent, '8791');

  run(`state.live.codex.error = 'unreadable'; renderOverviewPage();`);
  assert.match(routes(), /data-state="error">配置读取失败/);
  run('online = false; renderOverviewPage();');
  assert.equal(get('ov-gateway-state').textContent, '本机服务离线');
  assert.equal([...routes().matchAll(/data-state="stale">离线 · 最后快照/g)].length, 2);
  assert.doesNotMatch(routes(), /已写入配置/);

  for (const id of ['ov-gateway-state', 'ov-proxy-port', 'overview-todo-panel']) nodes.delete(id);
  assert.doesNotThrow(() => run('renderOverviewPage()'), 'Partial UI fixtures omit optional presentation nodes');
});

test('overview hourly chart skips absent hours, aligns pointer values, and clamps the tooltip', () => {
  const { get, run } = setup();
  const plot = get('ov-req-trend');
  const cross = element(), dot = element(), tip = Object.assign(element(), { offsetWidth: 120 });
  plot.querySelector = selector => ({ '.ov-trend-crosshair': cross, '.ov-trend-dot': dot, '.ov-trend-tip': tip })[selector];
  plot.getBoundingClientRect = () => ({ left: 0, width: 220 });
  run(`renderOverviewTrend('ov-req-trend', [
    { t: '2026-11-06T08:00', reqs: 1 }, { t: '2026-11-06T09:00', reqs: 2 }, { t: '2026-11-06T14:00', reqs: 3 }
  ], 'reqs');`);
  const areas = [...plot.innerHTML.matchAll(/class="ov-trend-area" d="([^"]+)"/g)];
  assert.equal(areas.length, 1, 'Only consecutive hours have an area between them');
  assert.doesNotMatch(areas[0][1], /215\.00,6\.00/, 'The area stops before the gap');
  assert.match(plot.innerHTML, /class="ov-trend-break-dot" cx="215"/, 'The isolated 14:00 bucket stays visible');
  assert.match(plot.innerHTML, /class="ov-trend-baseline"/);
  assert.match(plot.getAttribute('aria-label'), /最近 14:00：3 请求/);

  plot.emit('pointermove', { clientX: 40 });
  assert.equal(tip.textContent, '09:00 · 2 次请求');
  assert.equal(cross.getAttribute('x1'), '40', 'One hour occupies one sixth of this timespan');
  assert.equal(tip.style.left, '8px', 'Near the left edge, the tooltip stays inside the plot');
  plot.emit('keydown', { key: 'ArrowRight' });
  assert.equal(tip.textContent, '14:00 · 3 次请求');
  assert.equal(tip.style.left, '92px', 'The right-edge tooltip retains an 8px inset too');
});

test('timezone-less civil hours remain distinct across browser daylight-saving transition', () => {
  const { get, run } = setup();
  const plot = get('ov-req-trend');
  const previousTZ = process.env.TZ;
  process.env.TZ = 'America/New_York';
  try {
    run(`renderOverviewTrend('ov-req-trend', [
      { t: '2026-03-08T00:00', reqs: 1 }, { t: '2026-03-08T01:00', reqs: 2 },
      { t: '2026-03-08T02:00', reqs: 3 }, { t: '2026-03-08T03:00', reqs: 4 }
    ], 'reqs');`);
    assert.deepEqual(Array.from(plot._points, point => point.time - plot._points[0].time), [0, 3600000, 7200000, 10800000]);
    assert.deepEqual(Array.from(plot._points, point => point.x), [5, 75, 145, 215]);
  } finally {
    if (previousTZ === undefined) delete process.env.TZ;
    else process.env.TZ = previousTZ;
  }
});

test('overview switches hourly series without fetching or changing the hourly detail', () => {
  const { get, run } = setup();
  run(`online = true; overviewUsageSync = new Date();
    overviewUsage = { totals: {reqs: 6, ok_rate: 50, tokens_in: 6, tokens_out: 2, cache_read: 2},
      series: [{t: '2026-11-06T09:00', reqs: 6, tokens_in: 6, tokens_out: 2, cache_read: 2}],
      dashboard: { outcomes: {succeeded: 3, failed: 3} } };
    renderOverviewUsage();`);
  assert.match(get('ov-peak').textContent, /09:00 · 6 次/);
  assert.equal(get('ov-success-note').textContent, '成功 3 · 失败 3');
  const table = get('ov-hourly-rows').innerHTML;
  get('ov-show-token').emit('click');
  assert.equal(get('ov-req-trend').hidden, true);
  assert.equal(get('ov-token-trend').hidden, false);
  assert.match(get('ov-token-trend').getAttribute('aria-label'), /10 Tokens/);
  assert.equal(get('ov-show-token').getAttribute('aria-pressed'), 'true');
  get('ov-show-req').emit('click');
  assert.equal(get('ov-req-trend').hidden, false);
  assert.equal(get('ov-show-token').getAttribute('aria-pressed'), 'false');
  assert.equal(get('ov-hourly-rows').innerHTML, table);
});

test('overview ranks channels against the full total and disambiguates equal names', () => {
  const { get, run } = setup();
  run(fs.readFileSync(path.join(publicDir, 'js', 'usage.js'), 'utf8'));
  run(`renderOverviewChannels({ totals: {reqs: 20}, dashboard: {by_channel: [
    {channel:'id:1', name:'Example', app:'claude', reqs:2}, {channel:'id:2', name:'Example', app:'codex', reqs:7},
    {channel:'id:3', name:'<A>', reqs:5}, {name:'four', reqs:3}, {name:'five', reqs:2}, {name:'six', reqs:1}
  ]} });`);
  const rows = get('ov-channels').innerHTML;
  assert.equal([...rows.matchAll(/class="ov-channel"/g)].length, 5);
  assert.match(rows, /Example · OpenAI.*35.0%.*&lt;A&gt;.*Example · Anthropic/);
  assert.doesNotMatch(rows, /six|<A>/);
  run(`renderOverviewChannels({totals:{reqs:0},dashboard:{by_channel:[]}})`);
  assert.equal(get('ov-channels').textContent, '今天还没有请求');
});

test('browser offline event immediately repaints overview status without clearing its snapshot', () => {
  const { get, run } = setup();
  run(`online = true;
    state = { proxy_port: 8791, ui_port: 8788, live: {
      claude: { base_url: 'https://example.test', provider: 'Alpha', model: 'claude-model' }, codex: {}
    } }; renderOverviewPage();
    globalThis.__windowEvents = {};
    globalThis.window = { addEventListener(name, listener) { __windowEvents[name] = listener; } };
    globalThis.setInterval = () => {};
    setConnection = connected => { online = connected; };
    renderProviders = () => {}; renderSlots = () => {}; refresh = () => {};`);
  run(fs.readFileSync(path.join(publicDir, 'js', 'bootstrap.js'), 'utf8'));
  run('__windowEvents.offline()');
  assert.equal(get('ov-gateway-state').textContent, '本机服务离线');
  assert.match(get('overview-clients').innerHTML, /data-state="stale">离线 · 最后快照/);
  assert.match(get('overview-todo').innerHTML, /离线 · 最后快照/);
  assert.match(get('overview-clients').innerHTML, /claude-model/, 'Offline repaint retains snapshot details without claiming a live-confirmed target');
});
