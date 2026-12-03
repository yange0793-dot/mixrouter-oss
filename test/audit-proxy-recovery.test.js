'use strict';

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createApplication } = require('../lib/application');
const { destroyAgents } = require('../lib/upstream-proxy');
const { waitFor } = require('./wait-for');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mixr-audit-proxy-'));
const frame = value => `data: ${JSON.stringify(value)}\n\n`;
const delta = frame({ type: 'response.output_text.delta', delta: 'fixture-start' });
const terminal = frame({ type: 'response.completed', response: {
  id: 'complete', object: 'response', status: 'completed', output: [],
  usage: { input_tokens: 8, output_tokens: 3 },
} });
let app, proxy, upstream, reply, provider, hits = 0;
const pending = new Set();

before(async () => {
  upstream = http.createServer((req, res) => {
    pending.add(res);
    res.once('close', () => pending.delete(res));
    req.resume();
    req.once('end', () => { hits++; reply(req, res); });
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  app = createApplication({ root: path.resolve(__dirname, '..'), version: 'test', home: root,
    env: { ...process.env, MIXR_DATA_DIR: root, MIXR_CLAUDE_SETTINGS: path.join(root, 'settings.json'),
      MIXR_CODEX_CONFIG: path.join(root, 'config.toml'), PI_CODING_AGENT_DIR: path.join(root, 'pi'),
      MIXR_RESPONSE_ARCHIVE: 'off', MIXR_UPSTREAM_PROXY: '', MIXR_MAX_ATTEMPTS: '2',
      MIXR_CONV_RETRIES: '1', MIXR_RETRY_DELAY_MS: '0', MIXR_TOTAL_DEADLINE_MS: '5000',
      MIXR_SSE_KEEPALIVE_MS: '5' } });
  proxy = await app.listen(0, app.proxyHandler);
});
beforeEach(() => {
  hits = 0;
  provider = { id: 'fixture', name: 'fixture', enabled: true, api_key: 'fixture-key',
    wire_api: 'responses', base_url: `http://127.0.0.1:${upstream.address().port}`, models: ['fixture-model'] };
  app._state.store = { claude: [], codex: [provider] };
  app._state.routes = { rules: [] };
  app._state.slotMap = { claude: {}, codex: {} };
});
after(async () => {
  for (const res of pending) res.destroy();
  destroyAgents();
  for (const server of [proxy, upstream]) {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
  await app.stopApplication();
  fs.rmSync(root, { recursive: true, force: true });
});

function ask({ stream = true, endpoint = '/v1/responses', onData } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port: proxy.address().port, path: endpoint,
      method: 'POST', agent: false, headers: { 'Content-Type': 'application/json', Connection: 'close' } }, res => {
      const chunks = [];
      let bytes = 0;
      res.on('data', chunk => {
        chunks.push(chunk);
        bytes += chunk.length;
        if (onData) onData(bytes, chunk);
      });
      res.once('error', reject);
      res.once('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.once('error', reject);
    req.setTimeout(7000, () => req.destroy(new Error('fixture timeout')));
    req.end(JSON.stringify({ model: 'fixture-model', stream, input: 'fixture',
      messages: [{ role: 'user', content: 'fixture' }] }));
  });
}

for (const size of [8192, 4 * 1024 * 1024 + 1]) {
  test(`heartbeat stays outside a partial SSE event of ${size} bytes`, async () => {
    const opening = 'data: {"type":"response.output_text.delta","delta":"';
    const prefix = opening + 'x'.repeat(size - opening.length);
    const suffix = '"}\r\n\r\n';
    let active, released = false, timer, received = '';
    reply = (_req, res) => {
      active = res;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(delta + prefix);
    };
    try {
      const result = await ask({ onData(bytes, chunk) {
        received += chunk.toString('utf8');
        if (!released && bytes >= Buffer.byteLength(delta + prefix)) {
          released = true;
          timer = setTimeout(() => {
            active.write(suffix.slice(0, -1));
            timer = setTimeout(() => active.write(suffix.slice(-1)), 20);
          }, 35);
        }
        if (received.includes('\r\n\r\n: keep-alive\n\n') && !active.writableEnded) active.end(terminal);
      } });
      assert.equal(result.status, 200);
      assert.doesNotMatch(result.text, /x: keep-alive/);
      assert.equal(result.text.replace(/: keep-alive\n\n/g, ''), delta + prefix + suffix + terminal);
      assert.equal(hits, 1);
    } finally { clearTimeout(timer); }
  });
}

for (const variant of ['native-http', 'translated-http', 'key-fallback']) {
  test(`${variant}: retry closes an unfinished failed upstream response`, async () => {
    let oldResponse;
    let closed = false;
    if (variant === 'translated-http') {
      app._state.store = { claude: [provider], codex: [] };
    }
    if (variant === 'key-fallback') {
      provider.key_fallback = true;
      provider.active_key = 'a';
      provider.keys = [{ id: 'a', key: 'fixture-key' }, { id: 'b', key: 'fixture-backup' }];
    }
    reply = (_req, res) => {
      if (hits === 1) {
        oldResponse = res;
        res.once('close', () => { closed = true; });
        res.writeHead(variant === 'key-fallback' ? 401 : 500, { 'Content-Type': 'application/json' });
        res.write('{"error":{"message":"unfinished');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(delta + terminal);
    };
    const result = await ask(variant === 'translated-http' ? { endpoint: '/v1/messages' } : {});
    assert.equal(result.status, 200);
    assert.equal(hits, 2);
    await waitFor(() => closed, { label: 'abandoned HTTP response closed' });
    assert.equal(oldResponse.destroyed, true);
  });
}

for (const [label, suffix] of [
  ['finish reason only', '\n\n'],
  ['DONE at EOF', '\n\ndata: [DONE]'],
  ['complete DONE', '\n\ndata: [DONE]\n\n'],
]) {
  test(`buffered Chat ${label} returns its first complete answer`, async () => {
    provider.wire_api = 'chat';
    reply = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end('data: ' + JSON.stringify({ id: 'chat', choices: [{
        index: 0, delta: { role: 'assistant', content: 'complete-answer' }, finish_reason: 'stop',
      }], usage: { prompt_tokens: 8, completion_tokens: 3 } }) + suffix);
    };
    const result = await ask({ stream: false });
    assert.equal(result.status, 200);
    assert.equal(hits, 1);
    assert.equal(JSON.parse(result.text).output[0].content[0].text, 'complete-answer');
  });
}

test('buffered Chat without a finish reason still retries and discards partial output', async () => {
  provider.wire_api = 'chat';
  reply = (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(frame({ choices: [{ delta: { content: hits === 1 ? 'discard-me' : 'complete-answer' },
      finish_reason: hits === 1 ? null : 'stop' }] }));
  };
  const result = await ask({ stream: false });
  assert.equal(result.status, 200);
  assert.equal(hits, 2);
  assert.doesNotMatch(result.text, /discard-me/);
  assert.equal(JSON.parse(result.text).output[0].content[0].text, 'complete-answer');
});

for (const wire of ['chat', 'responses']) {
  test(`${wire}: HTML success body becomes an Anthropic protocol error`, async () => {
    provider.wire_api = wire;
    app._state.store = { claude: [provider], codex: [] };
    reply = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html>gateway error</html>');
    };
    const result = await ask({ endpoint: '/v1/messages' });
    assert.equal(result.status, 502);
    assert.equal(JSON.parse(result.text).type, 'error');
    assert.doesNotMatch(result.text, /<html>/);
    assert.equal(hits, 1);
  });
}
