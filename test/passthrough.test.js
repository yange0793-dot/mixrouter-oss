'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const https = require('node:https');
const { spawnSync } = require('node:child_process');
const { scanImages } = require('../lib/image-slim');
const { PREFIX } = require('../lib/proxy/round-history');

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
const destinations = [];
const httpsRequest = https.request;
const limitedHosts = ['ai.chatflowsai.com', 'sub.omniai.cc'];
const interceptedHosts = new Set([...limitedHosts, 'other.example.test',
  'ai.chatflowsai.com.evil.test', 'notchatflowsai.com']);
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
  // Keep production URL classification intact; only the test transport reaches the local mock.
  https.request = (url, options, callback) => {
    const destination = new URL(url);
    assert.ok(interceptedHosts.has(destination.hostname), `Unexpected HTTPS destination: ${destination.hostname}`);
    destinations.push(destination.href);
    return http.request(new URL(destination.pathname + destination.search, target), {
      ...options, agent: undefined, headers: { ...options.headers, host: destination.host },
    }, callback);
  };
  app = require('../lib/application').createApplication({
    root: path.resolve(__dirname, '..'), version: 'passthrough-test', home: tmp,
  });
  proxy = await app.listen(0, app.proxyHandler);
});

after(async () => {
  https.request = httpsRequest;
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

function historyBody(wire, completed = 99) {
  const messages = [];
  for (let n = 0; n < completed; n++) {
    messages.push({ role: 'user', content: `private-history-user-${n}\n"quoted" \\escaped` });
    if (n === 7) {
      const output = 'private-tool-result\n{"original":"untouched"}';
      if (wire === 'responses') messages.push(
        { type: 'reasoning', id: 'reason-7', encrypted_content: 'opaque-reasoning', summary: [] },
        { type: 'function_call', id: 'fc-7', call_id: 'call-7', name: 'read', arguments: '{"path":"old.txt"}' },
        { type: 'function_call_output', call_id: 'call-7', output });
      else if (wire === 'chat') messages.push(
        { role: 'assistant', content: null, tool_calls: [
          { id: 'call-7', type: 'function', function: { name: 'read', arguments: '{"path":"old.txt"}' } },
        ] },
        { role: 'tool', tool_call_id: 'call-7', content: output });
      else messages.push(
        { role: 'assistant', content: [{ type: 'tool_use', id: 'call-7', name: 'read', input: { path: 'old.txt' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call-7', content: output }] });
    } else messages.push(wire === 'responses'
      ? { type: 'message', id: `msg-${n}`, role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text: `private-answer-${n}` }] }
      : { role: 'assistant', content: `private-answer-${n}` });
  }
  messages.push({ role: 'user', content: 'current request unchanged' });
  return {
    model: 'client-model-max', reasoning: { effort: 'max' }, reasoning_effort: 'max',
    output_config: { effort: 'max' }, service_tier: 'priority', stream: true,
    prompt_cache_key: 'client-cache-key', metadata: { owner: 'client' },
    tools: wire === 'responses' ? [{ type: 'function', name: 'read', parameters: { type: 'object' } }]
      : wire === 'chat' ? [{ type: 'function', function: { name: 'read', parameters: { type: 'object' } } }]
        : [{ name: 'read', input_schema: { type: 'object' } }],
    [wire === 'responses' ? 'input' : 'messages']: messages,
  };
}

function restoreHistory(body, wire) {
  const key = wire === 'responses' ? 'input' : 'messages';
  const text = item => typeof item.content === 'string' ? item.content
    : item.content?.find(part => ['text', 'input_text'].includes(part.type))?.text || '';
  const archives = body[key].filter(item => text(item).startsWith(PREFIX));
  assert.equal(archives.length, 1, 'exactly one history envelope');
  const record = JSON.parse(text(archives[0]).slice(PREFIX.length));
  const native = body[key].filter(item => item !== archives[0]);
  const history = Array(record.original_items);
  for (const { index, item } of record.items) history[index] = item;
  record.retained_indexes.forEach((index, n) => { history[index] = native[n]; });
  return { body: { ...body, [key]: history.concat(native.slice(record.retained_indexes.length)) }, record };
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
  assert.equal(response.headers.get('x-mixrouter-history-fold'), null);
  const log = JSON.parse(fs.readFileSync(path.join(tmp, 'logs/requests.jsonl'), 'utf8').trim().split('\n').at(-1));
  assert.equal(log.strategy, 'passthrough');
  for (const field of ['history_archived_items', 'history_retained_native_items',
    'history_original_rounds', 'history_outbound_rounds']) assert.equal(log[field], undefined);
});

for (const host of limitedHosts) for (const [wire, endpoint] of [
  ['responses', '/v1/responses'], ['chat', '/v1/chat/completions'], ['anthropic', '/v1/messages'],
]) test(`${host} ${wire}: fold history once without routing, summarization or changing client parameters`, async () => {
  const body = historyBody(wire), before = structuredClone(body), count = calls.length;
  const url = `https://${host}${endpoint}?tenant=tenant-query-secret&mode=original`;
  const response = await send(url, body, {
    'session-id': 'client-session-id', 'x-client-extra': 'unchanged', 'openai-beta': 'responses=v1',
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-provider-receipt'), 'unchanged');
  assert.equal(await response.text(), frames);
  assert.equal(calls.length, count + 1, 'only the original upstream call');
  assert.equal(destinations.at(-1), url);
  const received = calls.at(-1), outbound = JSON.parse(received.raw);
  const restored = restoreHistory(outbound, wire);
  assert.deepEqual(restored.body, body, 'all historical text, tool records and native items survive');
  assert.deepEqual(body, before, 'client history is untouched');
  assert.equal(response.headers.get('x-mixrouter-history-fold'), String(restored.record.items.length));
  assert.equal(received.url, endpoint + '?tenant=tenant-query-secret&mode=original');
  assert.equal(received.headers.host, host);
  assert.equal(received.headers.authorization, 'Bearer client-owned');
  assert.equal(received.headers['x-api-key'], 'client-owned-anthropic');
  assert.equal(received.headers['anthropic-version'], '2023-06-01');
  assert.equal(received.headers['user-agent'], 'IexaFixture/1');
  assert.equal(received.headers['session-id'], 'client-session-id');
  assert.equal(received.headers['x-client-extra'], 'unchanged');
  assert.equal(received.headers['openai-beta'], 'responses=v1');
  assert.equal(received.headers['x-mixrouter-upstream'], undefined);
  assert.equal(Number(received.headers['content-length']), Buffer.byteLength(received.raw));
  const logText = fs.readFileSync(path.join(tmp, 'logs/requests.jsonl'), 'utf8');
  const log = JSON.parse(logText.trim().split('\n').at(-1));
  assert.equal(log.rule, 'passthrough');
  assert.equal(log.attempts, 1);
  assert.equal(log.provider, host);
  assert.equal(log.key_source, 'client');
  assert.equal(log.model_in, body.model);
  assert.equal(log.model_out, body.model);
  assert.equal(log.effort, 'max');
  assert.equal(log.service_tier, 'priority');
  assert.equal(log.strategy, 'passthrough');
  assert.equal(log.history_archived_items, restored.record.items.length);
  assert.equal(log.history_retained_native_items, restored.record.retained_indexes.length);
  assert.equal(log.history_original_rounds, 100);
  assert.ok(Number.isInteger(log.history_outbound_rounds));
  assert.ok(log.history_outbound_rounds > 0 && log.history_outbound_rounds < 99);
  for (const secret of ['private-history-user', 'private-tool-result', 'opaque-reasoning',
    'client-owned', 'tenant-query-secret', 'client-cache-key', 'client-session-id'])
    assert.ok(!logText.includes(secret), `${secret} is absent from logs`);
});

test('short histories, server-side references and already folded bodies retain raw serialization', async () => {
  const url = 'https://ai.chatflowsai.com/v1/responses';
  for (const body of [historyBody('responses', 96),
    { ...historyBody('responses'), previous_response_id: 'server-owned' },
    { ...historyBody('responses'), conversation: 'server-owned' }]) {
    const raw = JSON.stringify(body, null, 2) + '\n';
    const count = calls.length;
    const response = await send(url, raw);
    assert.equal(response.status, 200);
    await response.text();
    assert.equal(response.headers.get('x-mixrouter-history-fold'), null);
    assert.equal(calls.length, count + 1);
    assert.equal(calls.at(-1).raw, raw);
  }
  const first = await send(url, historyBody('responses'));
  await first.text();
  assert.ok(Number(first.headers.get('x-mixrouter-history-fold')) > 0);
  const foldedRaw = JSON.stringify(JSON.parse(calls.at(-1).raw), null, 2) + '\n';
  const count = calls.length;
  const second = await send(url, foldedRaw);
  assert.equal(second.status, 200);
  await second.text();
  assert.equal(second.headers.get('x-mixrouter-history-fold'), null);
  assert.equal(calls.length, count + 1);
  assert.equal(calls.at(-1).raw, foldedRaw, 'no nested history envelope or unnecessary reserialization');
});

test('compact, count_tokens, Gemini, unknown endpoints and other domains bypass history folding', async () => {
  const body = { ...historyBody('responses'), provider: 'Chatflow', provider_name: 'Omniai' };
  const raw = JSON.stringify(body, null, 2) + '\n';
  for (const url of [
    'https://ai.chatflowsai.com/v1/responses/compact?original=query',
    'https://sub.omniai.cc/v1/messages/count_tokens',
    'https://ai.chatflowsai.com/v1beta/models/owned:generateContent',
    'https://sub.omniai.cc/v1/other',
    'https://other.example.test/v1/responses?provider=Chatflow',
    'https://ai.chatflowsai.com.evil.test/v1/responses',
    'https://notchatflowsai.com/v1/responses',
    target + '/v1/responses',
  ]) {
    const count = calls.length;
    const response = await send(url, raw, { 'x-provider-name': 'Chatflow' });
    assert.equal(response.status, 200, url);
    assert.equal(await response.text(), frames);
    assert.equal(response.headers.get('x-mixrouter-history-fold'), null, url);
    assert.equal(calls.length, count + 1);
    assert.equal(calls.at(-1).raw, raw, url);
  }
});

test('folded requests preserve upstream errors without an extra retry or body conversion', async () => {
  const count = calls.length;
  const error = '{ "error": { "code": "session_turn_limit_exceeded", "message": "original error" } }';
  onResponse = (_req, res) => {
    res.writeHead(400, { 'content-type': 'application/json', 'x-provider-receipt': 'original-error' });
    res.end(error);
  };
  try {
    const response = await send('https://sub.omniai.cc/v1/responses', historyBody('responses'));
    assert.equal(response.status, 400);
    assert.equal(response.headers.get('x-provider-receipt'), 'original-error');
    assert.ok(Number(response.headers.get('x-mixrouter-history-fold')) > 0);
    assert.equal(await response.text(), error);
    assert.equal(calls.length, count + 1);
  } finally { onResponse = undefined; }
});

test('history folding consumes the image-retained and recompressed body', {
  skip: !pillow && 'Pillow not installed',
}, async () => {
  const image = spawnSync(python, ['-I', '-c',
    'from PIL import Image; import sys; Image.new("RGB",(900,600),"steelblue").save(sys.stdout.buffer,"PNG",compress_level=0)'],
  { maxBuffer: 4 * 1024 * 1024 });
  assert.equal(image.status, 0);
  const body = historyBody('responses');
  const imageURL = 'data:image/png;base64,' + image.stdout.toString('base64');
  for (const at of [0, body.input.length - 3, body.input.length - 1]) {
    body.input[at].content = [{ type: 'input_text', text: body.input[at].content },
      { type: 'input_image', image_url: imageURL, detail: 'high' }];
  }
  const original = JSON.stringify(body), count = calls.length;
  const imageOnly = await send(target + '/v1/responses', body);
  assert.equal(imageOnly.status, 200);
  await imageOnly.text();
  const expected = JSON.parse(calls.at(-1).raw);
  const response = await send('https://ai.chatflowsai.com/v1/responses', body);
  assert.equal(response.status, 200);
  await response.text();
  assert.equal(calls.length, count + 2, 'one request per input, with no summary call');
  assert.equal(response.headers.get('x-mixrouter-images-removed'), '1');
  assert.equal(response.headers.get('x-mixrouter-images-recompressed'), '2');
  assert.ok(Number(response.headers.get('x-mixrouter-history-fold')) > 0);
  const received = JSON.parse(calls.at(-1).raw);
  assert.deepEqual(restoreHistory(received, 'responses').body, expected,
    'folding retains image placeholders and the encoder result instead of the pre-compression body');
  const images = scanImages(received, 'responses').images;
  assert.equal(images.length, 2);
  for (const item of images) assert.ok(Buffer.from(item.inline.data, 'base64').length < image.stdout.length / 4);
  assert.equal(JSON.stringify(body), original);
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
