'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mixr-usage-recorded-'));
process.env.MIXR_DATA_DIR = root;
process.env.MIXR_CLAUDE_SETTINGS = path.join(root, 'settings.json');
process.env.MIXR_CODEX_CONFIG = path.join(root, 'config.toml');
process.env.MIXR_MAX_ATTEMPTS = '1';
process.env.MIXR_CONV_RETRIES = '1';
process.env.MIXR_RETRY_DELAY_MS = '0';
process.env.MIXR_SSE_KEEPALIVE_MS = '0';
process.env.MIXR_RESPONSE_ARCHIVE = 'off';

const routes = [
  ['anthropic', 'messages'], ['responses', 'responses'], ['chat', 'chat/completions'],
  ['responses', 'messages'], ['chat', 'messages'], ['chat', 'responses'],
  ['gemini', 'messages'], ['gemini', 'responses'], ['gemini', 'gemini'],
];
let upstream, proxy, consoleServer, app, scenario;
let retryPending = false;
const frame = value => `data: ${JSON.stringify(value)}\n\n`;
const usageFor = (wire, input, output) => wire === 'chat'
  ? { prompt_tokens: input, completion_tokens: output }
  : wire === 'gemini' ? { promptTokenCount: input, candidatesTokenCount: output }
    : { input_tokens: input, output_tokens: output };

function reply(res) {
  const { wire, streaming, usage, error, interrupted } = scenario;
  const usageField = usage === undefined ? {} : { [wire === 'gemini' ? 'usageMetadata' : 'usage']: usage };
  if (error) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: { message: 'fixture failure' } }));
  }
  const fakeUsage = '{"usage":{"input_tokens":0,"output_tokens":0}}';
  let value;
  if (wire === 'anthropic') value = {
    id: 'msg_fixture', type: 'message', role: 'assistant', model: 'fixture',
    content: [{ type: 'text', text: fakeUsage }], stop_reason: 'end_turn', ...usageField,
  };
  else if (wire === 'responses') value = {
    id: 'resp_fixture', object: 'response', status: 'completed', model: 'fixture',
    output: [{ type: 'message', id: 'msg_fixture', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: fakeUsage, annotations: [] }] }], ...usageField,
  };
  else if (wire === 'chat') value = {
    id: 'chat_fixture', object: 'chat.completion', model: 'fixture',
    choices: [{ index: 0, message: { role: 'assistant', content: fakeUsage }, finish_reason: 'stop' }], ...usageField,
  };
  else value = {
    candidates: [{ content: { role: 'model', parts: [{ text: fakeUsage }] }, finishReason: 'STOP' }], ...usageField,
  };
  res.writeHead(200, { 'Content-Type': streaming ? 'text/event-stream' : 'application/json' });
  if (!streaming) return res.end(JSON.stringify(value));
  if (wire === 'anthropic') {
    res.write(frame({ type: 'message_start', message: { ...value, content: [], stop_reason: null } }));
    res.write(frame({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }));
    res.write(frame({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: fakeUsage } }));
    if (!interrupted) {
      res.write(frame({ type: 'content_block_stop', index: 0 }));
      res.write(frame({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, ...usageField }));
      res.write(frame({ type: 'message_stop' }));
    }
  } else if (wire === 'responses') {
    res.write(frame({ type: 'response.created', response: { ...value, status: 'in_progress', output: [],
      usage: interrupted ? usage : null } }));
    res.write(frame({ type: 'response.output_text.delta', item_id: 'msg_fixture', delta: fakeUsage }));
    if (!interrupted) res.write(frame({ type: 'response.completed', response: value }));
  } else if (wire === 'chat') {
    res.write(frame({ choices: [{ index: 0, delta: { content: fakeUsage }, finish_reason: null }], ...usageField }));
    if (!interrupted) {
      res.write(frame({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }));
      res.write('data: [DONE]\n\n');
    }
  } else {
    if (interrupted) delete value.candidates[0].finishReason;
    res.write(frame(value));
  }
  res.end();
}

before(async () => {
  upstream = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (retryPending) {
        retryPending = false;
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(frame({ type: 'response.failed', response: {
          status: 'failed', output: [], usage: { input_tokens: 0, output_tokens: 12 },
          error: { code: 'server_error', message: 'temporary upstream error' },
        } }));
        return;
      }
      reply(res);
    });
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const store = { claude: [], codex: [] };
  for (const [wire, endpoint] of routes) {
    const group = ['messages', 'gemini'].includes(endpoint) ? 'claude' : 'codex';
    const id = `${wire}-${endpoint.replace('/', '-')}`;
    store[group].push({ id, name: id, enabled: true, model: id, models: [id],
      api_key: 'FAKE-KEY', wire_api: wire, base_url: `http://127.0.0.1:${upstream.address().port}` });
  }
  fs.writeFileSync(path.join(root, 'providers.json'), JSON.stringify({ version: 2, current: {}, ...store }));
  app = require('../mixrouter');
  proxy = await app.listen(0, app.proxyHandler);
  consoleServer = await app.listen(0, app.apiHandler);
});

after(async () => {
  await Promise.all([upstream, proxy, consoleServer].filter(Boolean).map(server => new Promise(resolve => {
    server.closeAllConnections();
    server.close(resolve);
  })));
  fs.rmSync(root, { recursive: true, force: true });
});

function request(server, route, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? '' : JSON.stringify(body);
    const req = http.request({ hostname: '127.0.0.1', port: server.address().port, path: route,
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
    }, res => {
      let text = '';
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, text }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(data);
  });
}

async function ask(wire, endpoint, streaming, options) {
  scenario = { wire, streaming, ...options };
  const clientStreaming = options.clientStreaming ?? streaming;
  const model = `${wire}-${endpoint.replace('/', '-')}`;
  let route = `/v1/${endpoint}`;
  let body = { model, max_tokens: 32, stream: clientStreaming, messages: [{ role: 'user', content: 'hi' }] };
  if (endpoint === 'responses') body = { model, stream: clientStreaming, input: 'hi' };
  if (endpoint === 'gemini') {
    route = `/v1beta/models/${model}:${streaming ? 'streamGenerateContent?alt=sse' : 'generateContent'}`;
    body = { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] };
  }
  const response = await request(proxy, route, body);
  const { logs } = JSON.parse((await request(consoleServer, '/api/logs?limit=1')).text);
  assert.equal(logs[0].model_in, model);
  return { response, log: logs[0] };
}

test('buffered upstream SSE and full cache hits preserve the raw usage marker', async () => {
  for (const [wire, endpoint] of routes.filter(([, endpoint]) => endpoint === 'messages' || endpoint === 'responses')) {
    const { log } = await ask(wire, endpoint, true, {
      usage: usageFor(wire, 0, 12), clientStreaming: false,
    });
    assert.equal(log.usage_recorded, true, `${wire} -> ${endpoint}`);
  }
  for (const wire of ['chat', 'responses', 'gemini']) {
    const usage = usageFor(wire, 10, 12);
    if (wire === 'chat') usage.prompt_tokens_details = { cached_tokens: 10 };
    else if (wire === 'responses') usage.input_tokens_details = { cached_tokens: 10 };
    else usage.cachedContentTokenCount = 10;
    const { log } = await ask(wire, 'messages', true, { usage });
    assert.equal(log.usage_recorded, true);
    assert.equal(log.in, 0, wire);
    assert.equal(log.cache_read, 10, wire);
  }
});

for (const [wire, endpoint] of routes) for (const streaming of [false, true]) {
  test(`${wire} -> ${endpoint}, stream=${streaming}: explicit zero is recorded, absent usage is not`, async () => {
    for (const [input, output] of [[0, 12], [10, 0], [0, 0]]) {
      const { response, log } = await ask(wire, endpoint, streaming, { usage: usageFor(wire, input, output) });
      assert.equal(response.status, 200, response.text);
      assert.equal(log.usage_recorded, true);
      assert.equal(log.in, input);
      assert.equal(log.out, output);
    }
    const { response, log } = await ask(wire, endpoint, streaming, {});
    assert.equal(response.status, 200, response.text);
    assert.equal(log.usage_recorded, false, 'response text and synthesized zero usage are not upstream usage');
  });
}

test('upstream errors and interrupted streams without usage remain unrecorded', async () => {
  for (const [wire, endpoint] of routes) {
    for (const options of [{ error: true }, { interrupted: true }]) {
      const { log } = await ask(wire, endpoint, true, options);
      assert.equal(log.usage_recorded, false, `${wire} -> ${endpoint}`);
    }
  }
});

test('an interrupted stream still records usage that was actually received', async () => {
  for (const [wire, endpoint] of routes) {
    const { log } = await ask(wire, endpoint, true, {
      interrupted: true, usage: usageFor(wire, 0, 12),
    });
    assert.equal(log.usage_recorded, true, `${wire} -> ${endpoint}`);
    assert.equal(log.in, 0);
    assert.equal(log.out, 12);
  }
});

test('invalid usage objects do not become observed usage after conversion', async () => {
  for (const wire of ['chat', 'responses', 'gemini']) {
    for (const streaming of [false, true]) {
      const { log } = await ask(wire, 'messages', streaming, { usage: {} });
      assert.equal(log.usage_recorded, false, `${wire}, stream=${streaming}`);
    }
  }
});

test('a retried request does not inherit the previous attempt usage marker', async () => {
  retryPending = true;
  const { response, log } = await ask('responses', 'responses', true, {});
  assert.equal(response.status, 200);
  assert.equal(log.attempts, 2);
  assert.equal(log.usage_recorded, false);
});

test('usage marker survives disk history and legacy rows keep their original fields and totals', async () => {
  const { log } = await ask('responses', 'responses', false, { usage: { input_tokens: 0, output_tokens: 12 } });
  const { logs } = JSON.parse((await request(consoleServer, '/api/logs?history=1&limit=1')).text);
  assert.equal(logs[0].usage_recorded, true);
  assert.equal(logs[0].in, 0);
  assert.equal(logs[0].out, 12);
  const { createRequestLog } = require('../lib/observability/request-log');
  const file = path.join(root, 'legacy.jsonl');
  const { usage_recorded, ...legacy } = log;
  fs.writeFileSync(file, `${JSON.stringify(legacy)}\n`);
  const store = createRequestLog({ file });
  const history = await store.listHistory({ limit: 10 });
  assert.equal(Object.hasOwn(history.logs[0], 'usage_recorded'), false);
  const summary = await store.summaryHistory({});
  assert.equal(summary.inTok, 0);
  assert.equal(summary.outTok, 12);
});
