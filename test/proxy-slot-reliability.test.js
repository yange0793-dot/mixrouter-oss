'use strict';
// 只走本用例的两个环回上游。用实际收到的请求核对代理响应、阶段时间与唯一终态。
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { createApplication } = require('../lib/application');
const { destroyAgents } = require('../lib/upstream-proxy');
const { waitFor } = require('./wait-for');

const model = 'fixture-shared';
const frame = event => `data: ${JSON.stringify(event)}\n\n`;
const usage = { input_tokens: 7, output_tokens: 2 };
const clients = {
  codex: { endpoint: '/v1/responses', wire: 'responses',
    headers: { 'user-agent': 'codex_cli_rs/0.154.0', 'session-id': 'slot-test' },
    body: { input: 'fixture', store: false, reasoning: { effort: 'high' } },
    delta: frame({ type: 'response.output_text.delta', delta: 'partial' }),
    end: frame({ type: 'response.completed', response: { status: 'completed', model, usage } }) },
  claude: { endpoint: '/v1/messages', wire: 'anthropic',
    headers: { 'user-agent': 'claude-cli/2.1.219', 'x-claude-code-session-id': 'slot-test', 'anthropic-version': '2023-06-01' },
    body: { messages: [{ role: 'user', content: 'fixture' }], max_tokens: 8 },
    delta: frame({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial' } }),
    end: frame({ type: 'message_delta', usage }) + frame({ type: 'message_stop' }) },
};
after(destroyAgents);

function fail(res, status) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: { message: `fixture-${status}` } }));
}

async function fixture(t, group, reply, { cap = 4, wire = clients[group].wire, primary = 'enabled',
  attempts = 3, delay = 20, deadline = 4000 } = {}) {
  const client = clients[group];
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mixr-slot-retry-'));
  const servers = [], seen = [];
  t.after(() => Promise.all(servers.map(server => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }))));
  const providers = [];
  for (const id of ['main', 'backup']) {
    if (id === 'main' && primary === 'deleted') continue;
    const upstream = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks));
        seen.push({ id, at: Date.now(), path: req.url, model: body.model, stream: body.stream });
        reply(res, seen.length);
      });
    });
    await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
    servers.push(upstream);
    providers.push({ id, name: id, base_url: `http://127.0.0.1:${upstream.address().port}`,
      enabled: id !== 'main' || primary !== 'disabled', wire_api: wire, model: `${id}-default`, models: [`${id}-default`, model],
      api_key: `fixture-${id}-key`, active_key: id, keys: [{ id, key: `fixture-${id}-key` }] });
  }
  const slots = { main: { provider: 'main', model, strategy: 'priority', pool: [{ provider: 'backup' }] } };
  const current = { [group]: 'main' };
  const config = { 'providers.json': JSON.stringify({ version: 2, current, [group]: providers }),
    'slots.json': JSON.stringify({ version: 1, [group]: slots }) };
  for (const [name, value] of Object.entries(config)) fs.writeFileSync(path.join(home, name), value);
  const app = createApplication({ root: path.resolve(__dirname, '..'), version: 'test', home,
    env: { MIXR_DATA_DIR: home, MIXROUTER_PORT: '0', MIXUI_PORT: '0', MIXR_SSE_KEEPALIVE_MS: '0',
      MIXR_MAX_ATTEMPTS: String(attempts), MIXR_CONV_RETRIES: '1', MIXR_MAX_UPSTREAM_CALLS: String(cap),
      MIXR_RETRY_DELAY_MS: String(delay), MIXR_TOTAL_DEADLINE_MS: String(deadline) } });
  const proxy = await app.listen(0, app.proxyHandler), api = await app.listen(0, app.apiHandler);
  servers.push(proxy, api);
  const logPath = path.join(home, 'logs', 'requests.jsonl');
  const logs = () => fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  function request(server, url, body, onData) {
    return new Promise((resolve, reject) => {
      const req = http.request({ hostname: '127.0.0.1', port: server.address().port, path: url, agent: false,
        method: body ? 'POST' : 'GET', headers: body ? { 'content-type': 'application/json', ...client.headers } : {} }, res => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { text += chunk; if (onData) onData(text, res); });
        res.once('error', reject);
        res.once('close', () => resolve({ status: res.statusCode, text, headers: res.headers, complete: res.complete }));
      });
      req.setTimeout(6000, () => req.destroy(new Error('fixture timeout')));
      req.once('error', reject);
      req.end(body && JSON.stringify(body));
    });
  }
  const ask = (onData, stream = true) => request(proxy, client.endpoint, { model: 'mixr-main', stream, ...client.body }, onData);
  async function traceFor(log) {
    const { requests } = JSON.parse((await request(api, '/api/attempts')).text);
    const trace = requests.find(r => r.id === log.request_id);
    assert.ok(trace?.terminal);
    assert.deepEqual([trace.status, trace.code], [log.status, log.err_class]);
    return trace.events;
  }
  function unchanged() {
    assert.deepEqual(app._state.slotMap[group], slots);
    assert.deepEqual(app._state.store[group], providers);
    assert.equal(app._state.current[group], 'main');
    for (const [name, value] of Object.entries(config)) assert.equal(fs.readFileSync(path.join(home, name), 'utf8'), value);
  }
  return { app, seen, logs, ask, traceFor, unchanged };
}

for (const [group, client] of Object.entries(clients)) {
  for (const status of [429, 503]) test(`${group} 主渠道 ${status} 后同模型转备用，同会话下一条仍先选主渠道`, async t => {
    const f = await fixture(t, group, (res, n) => {
      if (n === 1) return fail(res, status);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(client.delta + client.end);
    });
    const response = await f.ask();
    assert.equal(response.status, 200);
    assert.equal(response.text, client.delta + client.end);
    assert.deepEqual([response.headers['x-mixrouter-provider'], response.headers['x-mixrouter-model']], ['backup', model]);
    assert.deepEqual(f.seen.map(s => [s.id, s.path, s.model, s.stream]),
      ['main', 'backup'].map(id => [id, client.endpoint, model, true]));
    const [log] = f.logs();
    assert.deepEqual([log.status, log.err_class, log.attempts, log.failover], [200, '', 2, true]);
    assert.deepEqual([log.provider_app, log.provider_id, log.key_id, log.model_out, log.slot], [group, 'backup', 'backup', model, 'main']);
    const events = await f.traceFor(log);
    const attempts = events.filter(e => e.phase === 'attempt');
    const headers = events.filter(e => e.phase === 'response');
    assert.deepEqual(attempts.map(e => [e.attempt, e.provider_id, e.model]), [[1, 'main', model], [2, 'backup', model]]);
    assert.deepEqual(headers.map(e => [e.attempt, e.status, e.code]), [[1, status, status === 429 ? 'rate_limit' : 'upstream_server'], [2, 200, '']]);
    // 失败尝试到 retry_wait 为止，成功尝试到 finished 为止。ttfb_ms 另含等待时间。
    const ends = events.filter(e => e.phase === 'retry_wait' || e.phase === 'finished');
    assert.deepEqual(ends.map(e => e.phase), ['retry_wait', 'finished']);
    for (const [i, hit] of f.seen.entries()) {
      const start = Date.parse(attempts[i].ts), header = Date.parse(headers[i].ts), end = Date.parse(ends[i].ts);
      assert.ok(start <= hit.at && hit.at <= header && header <= end);
      t.diagnostic(`${group} ${hit.id} HTTP ${headers[i].status} 收到响应头 ${header - start}ms，尝试耗时 ${end - start}ms`);
    }
    assert.equal(ends[0].wait_ms, 20);
    assert.ok(Date.parse(attempts[1].ts) - Date.parse(ends[0].ts) >= ends[0].wait_ms);
    assert.ok(log.ttfb_ms >= 20 && log.ms >= log.ttfb_ms);
    const { actual, bound } = f.app.sessionList()[0];
    assert.deepEqual([actual.provider, actual.model, actual.status, actual.in, actual.out, actual.ms], ['backup', model, 200, 7, 2, log.ms]);
    assert.equal(bound.provider, '');
    assert.equal((await f.ask()).headers['x-mixrouter-provider'], 'main');
    assert.deepEqual(f.seen.map(s => s.id), ['main', 'backup', 'main']);
    assert.deepEqual(f.logs().map(e => [e.provider_id, e.attempts, e.failover]), [['backup', 2, true], ['main', 1, false]]);
    f.unchanged();
  });

  for (const cap of [1, 2]) test(`${group} 总调用上限 ${cap} 时保留末次 HTTP 错误，不等待不存在的下一发`, async t => {
    const f = await fixture(t, group, (res, n) => fail(res, n === 1 ? 429 : 503), { cap });
    const response = await f.ask();
    const status = cap === 1 ? 429 : 503;
    const ids = ['main', 'backup'].slice(0, cap);
    assert.deepEqual(f.seen.map(s => s.id), ids);
    assert.equal(response.status, status, response.text);
    assert.match(response.text, new RegExp(`fixture-${status}`));
    const [log] = f.logs();
    assert.deepEqual([log.status, log.err_class, log.attempts, log.provider_id, log.failover],
      [status, cap === 1 ? 'rate_limit' : 'upstream_server', cap, ids.at(-1), cap === 2]);
    const events = await f.traceFor(log);
    assert.equal(events.filter(e => e.phase === 'retry_wait').length, cap - 1);
    assert.equal(f.app.sessionList()[0].actual.provider, ids.at(-1));
  });

  test(`${group} 备用响应头到达前断开，不沿用主渠道首响应时间`, async t => {
    const f = await fixture(t, group, (res, n) => n === 1 ? fail(res, 503) : res.destroy(), { cap: 2 });
    const result = await f.ask();
    assert.equal(result.status, 502);
    assert.deepEqual(f.seen.map(s => s.id), ['main', 'backup']);
    const [log] = f.logs();
    assert.ok(Date.parse(log.ts) + log.ttfb_ms >= f.seen[1].at, '末次无头，首响应耗时应记到收尾');
    assert.equal(log.provider_id, 'backup');
    assert.match(log.err_class, /^(econnreset|network_error)$/);
    const events = await f.traceFor(log);
    assert.equal(events.filter(e => e.phase === 'retry_wait').length, 1);
    assert.equal(f.app.sessionList()[0].actual.provider, 'backup');
  });

  test(`${group} 已删除的主渠道不能让别名静默转备用，预览与转发一致`, async t => {
    const f = await fixture(t, group, res => fail(res, 400), { primary: 'deleted' });
    const response = await f.ask();
    assert.deepEqual(f.seen, []);
    assert.equal(response.status, 503);
    assert.match(response.text, /no_route_error/);
    assert.equal(f.app.explainRoute({ app: group, model: 'mixr-main' }).error.code, 'no_route_error');
  });

  test(`${group} 主渠道仅停用时仍可选择已配置的同模型备用`, async t => {
    const f = await fixture(t, group, res => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(client.delta + client.end);
    }, { primary: 'disabled' });
    assert.equal((await f.ask()).headers['x-mixrouter-provider'], 'backup');
    assert.deepEqual(f.seen.map(s => s.id), ['backup']);
    f.unchanged();
  });

  for (const cancel of [false, true]) test(`${group} 正文后${cancel ? '客户端取消' : '上游断流'}，只结算一次且不重放`, async t => {
    let active, closed = false;
    const f = await fixture(t, group, (res, n) => {
      if (n > 1) return fail(res, 400);
      active = res;
      res.once('close', () => { closed = true; });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(client.delta);
    });
    // 等到客户端确认收到正文再从指定的一侧断开，不依赖两端网络事件的先后猜测。
    const response = await f.ask((text, res) => {
      if (text.includes('partial')) (cancel ? res : active).destroy();
    });
    await waitFor(() => closed && f.logs().length, { label: '上游关闭且请求已结算' });
    assert.deepEqual([response.status, response.text, response.complete], [200, client.delta, !cancel]);
    assert.deepEqual(f.seen.map(s => s.id), ['main']);
    const logs = f.logs();
    assert.equal(logs.length, 1);
    const [log] = logs;
    assert.deepEqual([log.attempts, log.failover, log.provider_id], [1, false, 'main']);
    assert.equal(log.status, cancel ? 499 : 502);
    if (cancel) assert.equal(log.err_class, 'cancelled');
    else assert.match(log.err_class, /^(econnreset|network_error)$/);
    const events = await f.traceFor(log);
    assert.equal(events.some(e => e.phase === 'retry_wait'), false);
    assert.equal(f.app.sessionList()[0].actual.status, log.status);
  });
}

test('等待备用期间总时限到期，只记实际发出的主渠道尝试', async t => {
  const f = await fixture(t, 'codex', res => fail(res, 429), { delay: 1000, deadline: 300 });
  assert.equal((await f.ask()).status, 504);
  assert.deepEqual(f.seen.map(s => s.id), ['main']);
  const [log] = f.logs();
  assert.deepEqual([log.status, log.err_class, log.provider_id, log.attempts, log.failover], [504, 'timeout', 'main', 1, false]);
  assert.equal((await f.traceFor(log)).filter(e => e.phase === 'retry_wait').length, 1);
});

test('备用预检失败不能把未使用的账号记到主渠道', async t => {
  const f = await fixture(t, 'claude', res => fail(res, 503), { attempts: 2 });
  f.app._state.store.claude[1].base_url = 'invalid';
  assert.equal((await f.ask()).status, 502);
  assert.deepEqual(f.seen.map(s => s.id), ['main']);
  const [log] = f.logs();
  assert.deepEqual([log.provider_id, log.key_id, log.attempts, log.failover], ['main', 'main', 1, false]);
  const { actual } = f.app.sessionList()[0];
  assert.deepEqual([actual.provider, actual.key_id], ['main', 'main']);
});

test('Claude 转 Responses 共用一份额外配额，用完才换备用', async t => {
  const f = await fixture(t, 'claude', (res, n) => fail(res, n === 1 ? 429 : 503), { wire: 'responses' });
  const result = await f.ask();
  assert.equal(result.status, 503);
  assert.deepEqual(f.seen.map(s => s.id), ['main', 'main', 'backup', 'main']);
  const [log] = f.logs();
  assert.deepEqual([log.attempts, log.provider_id, log.failover], [4, 'main', true]);
});

test('Claude 转 Responses 的输出前断流受总调用上限约束，不给错误体挂 200', async t => {
  const f = await fixture(t, 'claude', res => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(': empty\n\n');
  }, { wire: 'responses', cap: 1 });
  const result = await f.ask(null, false);
  assert.equal(result.status, 502, result.text);
  assert.deepEqual(f.seen.map(s => s.id), ['main']);
  const [log] = f.logs();
  assert.deepEqual([log.attempts, log.status, log.err_class], [1, 502, 'stream_aborted']);
  assert.equal((await f.traceFor(log)).some(e => e.phase === 'retry_wait'), false);
});
