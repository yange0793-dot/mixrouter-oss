'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { spawnSync } = require('node:child_process');
const { scanImages } = require('../lib/image-slim');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mixr-passthrough-'));
const python = process.env.MIXR_IMAGE_PYTHON || 'python3';
const pillow = spawnSync(python, ['-I', '-c', 'from PIL import Image']).status === 0;
Object.assign(process.env, {
  MIXR_DATA_DIR: tmp, MIXR_CLAUDE_SETTINGS: path.join(tmp, 'settings.json'),
  MIXR_CODEX_CONFIG: path.join(tmp, 'config.toml'), MIXR_RESPONSE_ARCHIVE: 'off',
  MIXR_UPSTREAM_PROXY: '', MIXROUTER_PORT: '0', MIXUI_PORT: '0',
});
fs.writeFileSync(path.join(tmp, 'image-slim.json'), JSON.stringify({
  enabled: true, compress: true, keep_last: 0, keep_last_turns: 1, min_bytes: 0, attachments: true,
}));

const calls = [];
let app, proxy, upstream, target, onResponse;
const frames = 'event: response.output_text.delta\ndata: {"delta":"unchanged"}\n\n'
  + 'data: {"type":"response.completed","response":{"status":"completed"}}\n\n';

before(async () => {
  upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      calls.push({ url: req.url, headers: req.headers, raw: Buffer.concat(chunks).toString() });
      if (onResponse) return onResponse(req, res);
      res.writeHead(200, { 'content-type': 'text/event-stream', 'x-provider-receipt': 'unchanged' });
      res.write(frames.slice(0, 35));
      res.end(frames.slice(35));
    });
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  target = `http://127.0.0.1:${upstream.address().port}`;
  app = require('../lib/application').createApplication({
    root: path.resolve(__dirname, '..'), version: 'passthrough-test', home: tmp,
  });
  proxy = await app.listen(0, app.proxyHandler);
});

after(async () => {
  require('../lib/upstream-proxy').destroyAgents();
  await Promise.all([proxy, upstream].filter(Boolean).map(server => new Promise(resolve => {
    server.closeAllConnections();
    server.close(resolve);
  })));
  fs.rmSync(tmp, { recursive: true, force: true });
});

function send(url, body, extra = {}) {
  return fetch(`http://127.0.0.1:${proxy.address().port}/v1/passthrough`, {
    method: 'POST', headers: {
      'content-type': 'application/json', 'x-mixrouter-upstream': url, 'x-mixrouter-client': 'iexa',
      authorization: 'Bearer client-owned', 'x-api-key': 'client-owned-anthropic',
      'user-agent': 'IexaFixture/1', 'anthropic-version': '2023-06-01', ...extra,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  });
}

test('actual runtime forwards without any configured routes and preserves raw text, headers and SSE', async () => {
  const raw = '{ "model": "client-model-max", "reasoning": {"effort":"max"},'
    + ' "service_tier":"priority", "input": "keep all text", "stream":true }';
  const response = await send(target + '/v1/responses?tenant=original', raw);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-provider-receipt'), 'unchanged');
  assert.equal(await response.text(), frames);
  const received = calls.at(-1);
  assert.equal(received.raw, raw);
  assert.equal(received.url, '/v1/responses?tenant=original');
  assert.equal(received.headers.authorization, 'Bearer client-owned');
  assert.equal(received.headers['x-api-key'], 'client-owned-anthropic');
  assert.equal(received.headers['user-agent'], 'IexaFixture/1');
  assert.equal(received.headers['anthropic-version'], '2023-06-01');
  assert.equal(received.headers['x-mixrouter-upstream'], undefined);
  assert.equal(received.headers['x-mixrouter-client'], undefined);
  assert.equal(Number(received.headers['content-length']), Buffer.byteLength(raw));
  assert.equal(response.headers.get('x-mixrouter-images-recompressed'), '0');
});

test('all four protocols compress protected images without resizing or changing model settings', {
  skip: !pillow && 'Pillow not installed',
}, async () => {
  const image = spawnSync(python, ['-I', '-c',
    'from PIL import Image; import sys; Image.new("RGB",(900,600),"steelblue").save(sys.stdout.buffer,"PNG",compress_level=0)'],
  { maxBuffer: 4 * 1024 * 1024 });
  assert.equal(image.status, 0);
  const data = image.stdout.toString('base64'), url = 'data:image/png;base64,' + data;
  const fixtures = [
    ['responses', '/v1/responses', { input: [
      { role: 'user', content: [{ type: 'input_image', image_url: url, detail: 'high' }] },
      { role: 'assistant', content: [{ type: 'output_text', text: 'old reply' }] },
      { role: 'user', content: [{ type: 'input_text', text: 'compare the old image' }] },
    ] }],
    ['chat', '/v1/chat/completions', { messages: [{ role: 'user', content: [
      { type: 'text', text: 'keep' }, { type: 'image_url', image_url: { url, detail: 'high' } },
    ] }] }],
    ['anthropic', '/v1/messages', { messages: [{ role: 'user', content: [{
      type: 'tool_result', tool_use_id: 'call-keep', content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data } },
      ],
    }] }] }],
    ['gemini', '/v1beta/models/client-model:streamGenerateContent?alt=sse&key=query-secret', {
      contents: [{ role: 'user', parts: [{ inlineData: { mimeType: 'image/png', data } }] }],
    }],
  ];
  for (const [wire, endpoint, content] of fixtures) {
    const body = { ...content, ...(wire === 'gemini' ? {} : { model: 'client-model' }),
      reasoning: { effort: 'max' }, service_tier: 'priority', stream: true, tools: [{ name: 'keep-tool' }] };
    const response = await send(target + endpoint, body);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), frames);
    assert.equal(response.headers.get('x-mixrouter-images-recompressed'), '1', wire);
    const received = JSON.parse(calls.at(-1).raw);
    const outgoing = scanImages(received, wire).images;
    assert.equal(outgoing.length, 1, 'current and previous turn images are protected');
    const bytes = Buffer.from(outgoing[0].inline.data, 'base64');
    assert.ok(bytes.length < image.stdout.length / 4);
    const metadata = spawnSync(python, ['-I', '-c',
      'from PIL import Image; import io,sys,json; im=Image.open(io.BytesIO(sys.stdin.buffer.read())); print(json.dumps([im.width,im.height]))'],
    { input: bytes });
    assert.deepEqual(JSON.parse(metadata.stdout), [900, 600]);
    outgoing[0].content[outgoing[0].at] = scanImages(body, wire).images[0].content[scanImages(body, wire).images[0].at];
    assert.deepEqual(received, body, wire + ' only the image encoding changes');
    assert.equal(calls.at(-1).url, endpoint);
  }
  const logs = fs.readFileSync(path.join(tmp, 'logs/requests.jsonl'), 'utf8');
  assert.ok(logs.includes('"rule":"passthrough"'));
  assert.ok(logs.includes('"images_recompressed":1'));
  assert.ok(!logs.includes('query-secret'));
  assert.ok(!logs.includes('client-owned'));
});

test('old images become placeholders while the last two user turns keep compressed images', {
  skip: !pillow && 'Pillow not installed',
}, async () => {
  const source = spawnSync(python, ['-I', '-c',
    'from PIL import Image; import sys; Image.new("RGB",(900,600),"steelblue").save(sys.stdout.buffer,"PNG",compress_level=0)'],
  { maxBuffer: 4 * 1024 * 1024 }).stdout.toString('base64');
  for (const [wire, endpoint] of [
    ['responses', '/v1/responses'], ['chat', '/v1/chat/completions'], ['anthropic', '/v1/messages'],
  ]) {
    const image = () => wire === 'anthropic'
      ? { type: 'image', source: { type: 'base64', media_type: 'image/png', data: source } }
      : wire === 'chat' ? { type: 'image_url', image_url: { url: 'data:image/png;base64,' + source } }
        : { type: 'input_image', image_url: 'data:image/png;base64,' + source };
    const messages = Array.from({ length: 4 }, (_, index) => ({ role: 'user', content: [
      { type: wire === 'responses' ? 'input_text' : 'text', text: `turn-${index}` }, image(),
    ] }));
    const body = { model: 'owned-model', reasoning: { effort: 'max' }, service_tier: 'priority',
      [wire === 'responses' ? 'input' : 'messages']: messages };
    const original = JSON.stringify(body);
    const response = await send(target + endpoint, body);
    assert.equal(response.status, 200);
    await response.text();
    assert.equal(response.headers.get('x-mixrouter-images-removed'), '2');
    assert.equal(response.headers.get('x-mixrouter-images-recompressed'), '2');
    const received = JSON.parse(calls.at(-1).raw);
    const history = received.input || received.messages;
    assert.equal(history.length, 4);
    for (let index = 0; index < 4; index++) assert.equal(history[index].content[0].text, `turn-${index}`);
    for (const item of history.slice(0, 2)) assert.match(item.content[1].text, /Historical image omitted/);
    assert.equal(scanImages(received, wire).images.length, 2);
    assert.equal(received.model, 'owned-model');
    assert.equal(received.reasoning.effort, 'max');
    assert.equal(received.service_tier, 'priority');
    assert.equal(JSON.stringify(body), original, 'client history is untouched');
  }
});

test('upstream errors keep their status and body and are never retried by the relay', async () => {
  const count = calls.length;
  onResponse = (_req, res) => {
    res.writeHead(503, { 'content-type': 'application/json', 'retry-after': '9' });
    res.end('{"error":{"message":"provider error exactly"}}');
  };
  try {
    const response = await send(target + '/v1/responses', { model: 'unknown', input: 'keep' });
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('retry-after'), '9');
    assert.equal(await response.text(), '{"error":{"message":"provider error exactly"}}');
    assert.equal(calls.length, count + 1);
  } finally { onResponse = undefined; }
});

test('client cancellation closes the upstream stream', async () => {
  let closed;
  const upstreamClosed = new Promise(resolve => { closed = resolve; });
  onResponse = (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"delta":"started"}\n\n');
    res.once('close', closed);
  };
  try {
    const response = await send(target + '/v1/responses', { model: 'client-model', stream: true });
    const reader = response.body.getReader();
    await reader.read();
    await reader.cancel();
    await Promise.race([upstreamClosed, new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error('upstream was not cancelled')), 2000);
      timer.unref();
    })]);
  } finally { onResponse = undefined; }
});

test('cross-site and recursive requests fail before contacting an upstream', async () => {
  const count = calls.length;
  const crossSite = await send(target + '/v1/responses', {}, { origin: 'https://other.invalid' });
  assert.equal(crossSite.status, 403);
  await crossSite.text();
  const recursive = await send(`http://127.0.0.1:${proxy.address().port}/v1/responses`, {});
  assert.equal(recursive.status, 400);
  await recursive.text();
  assert.equal(calls.length, count);
});
