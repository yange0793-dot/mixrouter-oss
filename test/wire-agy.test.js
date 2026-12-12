'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');
const { toMessages, dispatchAgyResponse } = require('../lib/wire-agy');
const { geminiError } = require('../lib/http/proto-error');

const frame = value => `data: ${typeof value === 'string' ? value : JSON.stringify(value)}\n\n`;
const tick = () => new Promise(resolve => setImmediate(resolve));
const declarations = [{ functionDeclarations: [
  { name: 'Read', description: 'Read an asset', parameters: { type: 'OBJECT', required: ['type'],
    properties: { type: { type: 'STRING', enum: ['UPPER'] }, items: { type: 'ARRAY', items: { type: 'INTEGER', nullable: true } } },
    propertyOrdering: ['type', 'items'] } },
  { name: 'List', parametersJsonSchema: { type: 'object', properties: {} } },
  { name: 'Edit' },
] }];

function setup(wire, { stream = true, sse = true, status = 200, retries = 0, tools } = {}) {
  const upstream = new PassThrough();
  upstream.statusCode = status;
  upstream.headers = {};
  const chunks = [];
  const res = {
    headersSent: false, writableEnded: false, destroyed: false,
    writeHead(code, headers) { this.status = code; this.headers = headers; this.headersSent = true; },
    write(value) { assert.ok(this.headersSent); chunks.push(String(value)); return true; },
    end(value) { if (value) this.write(value); this.writableEnded = true; },
  };
  let closes = 0, keepAlive = 0;
  const retry = [];
  const rotate = () => {};
  const entry = { status };
  const a = { ep: { client: 'agy', kind: 'messages' }, wire, cres: upstream, res, isSse: sse,
    body: { stream, tools }, entry, model: 'selected', outHeaders: { 'x-mixrouter-app': 'agy' }, provider: {},
    finishEntry(usage) { closes++; entry.usage = usage; }, sendErr: (...args) => geminiError(res, ...args),
    startKeepAlive: () => keepAlive++, retrySame: (...args) => retry.push(args),
    rotateConvCacheGen: rotate, convRetriesLeft: retries,
  };
  const mode = dispatchAgyResponse(a).mode;
  return { a, res, upstream, entry, mode, retry, rotate,
    text: () => chunks.join(''), events: () => chunks.join('').split('\n\n').filter(Boolean).map(line => JSON.parse(line.slice(6))),
    closes: () => closes, keepAlive: () => keepAlive };
}
const partsOf = events => events.flatMap(event => event.candidates?.[0]?.content?.parts || []);
const anthropicStart = { type: 'message_start', message: { type: 'message', id: 'msg_anthropic', model: 'actual',
  content: [], usage: { input_tokens: 8, cache_read_input_tokens: 3, cache_creation_input_tokens: 2, output_tokens: 1 } } };
const msgStop = { type: 'message_stop' };
const chatUsage = { prompt_tokens: 10, prompt_tokens_details: { cached_tokens: 4 }, completion_tokens: 7,
  completion_tokens_details: { reasoning_tokens: 3 }, total_tokens: 17 };
const responsesUsage = { input_tokens: 10, input_tokens_details: { cached_tokens: 4 }, output_tokens: 7,
  output_tokens_details: { reasoning_tokens: 3 }, total_tokens: 17 };
const openAIUsage = { promptTokenCount: 10, candidatesTokenCount: 4, totalTokenCount: 17, cachedContentTokenCount: 4, thoughtsTokenCount: 3 };

test('maps AGY GenerateContent fields, images and tool declarations to Messages', () => {
  const request = {
    model: 'routed/client-model', systemInstruction: { parts: [{ text: 'First' }, { text: 'Second' }] },
    contents: [{ role: 'user', parts: [{ text: 'Summarize' }, { inlineData: { mimeType: 'image/webp', data: 'YWJj' } },
      { fileData: { mimeType: 'image/jpeg', fileUri: 'https://example.test/a.jpg' } }] }],
    tools: declarations, toolConfig: { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['Read'] } },
    generationConfig: { temperature: 0, topP: 0.8, topK: 20, maxOutputTokens: 2345, stopSequences: ['END'],
      thinkingConfig: { thinkingLevel: 'XHIGH', includeThoughts: true }, responseMimeType: 'application/json',
      responseSchema: { type: 'OBJECT', properties: { detail: { type: 'STRING' } }, required: ['detail'] } },
  };
  const before = structuredClone(request);
  const result = toMessages(request, { wire: 'anthropic', stream: true });
  assert.deepEqual(result, {
    model: 'routed/client-model', stream: true, system: 'First\n\nSecond', max_tokens: 2345,
    temperature: 0, top_p: 0.8, top_k: 20, stop_sequences: ['END'],
    output_config: { effort: 'xhigh', format: { type: 'json_schema', schema: {
      type: 'object', properties: { detail: { type: 'string' } }, required: ['detail'], additionalProperties: false,
    } } },
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Summarize' },
      { type: 'image', source: { type: 'base64', media_type: 'image/webp', data: 'YWJj' } },
      { type: 'image', source: { type: 'url', url: 'https://example.test/a.jpg' } }] }],
    tools: [{ name: 'Read', description: 'Read an asset', input_schema: { type: 'object', required: ['type'],
      properties: { type: { type: 'string', enum: ['UPPER'] }, items: { type: 'array', items: { type: ['integer', 'null'] } } } } }],
    tool_choice: { type: 'tool', name: 'Read' },
  });
  assert.deepEqual(request, before);
});

test('pairs parallel calls by ID, handles missing IDs by name and preserves structured tool results', () => {
  const contents = [{ role: 'user', parts: [{ text: 'read both' }] }, { role: 'model', parts: [
    { text: 'deciding', thought: true }, { functionCall: { id: 'call_first', name: 'Read', args: { file: 1 } } },
    { functionCall: { id: 'call_second', name: 'Read', args: { file: 2 } } }, { functionCall: { name: 'List' } },
  ] }, { role: 'user', parts: [{ text: 'continue' },
    { functionResponse: { id: 'call_second', name: 'Read', response: { output: 'two' },
      parts: [{ inlineData: { mimeType: 'image/png', data: 'YQ==' } }] } },
    { functionResponse: { id: 'call_first', name: 'Read', response: { error: { status: 404 }, file: 1 } } },
  ] }, { role: 'function', parts: [{ functionResponse: { name: 'List', response: { result: ['item'] } } }] }];
  const body = { contents, tools: declarations, tool_config: { function_calling_config: {
    mode: 'VALIDATED', allowed_function_names: ['Read', 'List'],
  } }, generation_config: { thinking_config: { thinking_level: 'xhigh' }, response_json_schema: { type: 'array', items: { type: 'string' } } } };
  const result = toMessages(body, { wire: 'responses', stream: false });
  assert.equal(result.stream, false);
  assert.deepEqual(result.output_config, { effort: 'xhigh', format: { type: 'json_schema', schema: { type: 'array', items: { type: 'string' } } } });
  assert.deepEqual(result.tool_choice, { type: 'auto' });
  assert.deepEqual(result.tools.map(tool => tool.name), ['Read', 'List']);
  const [thought, first, second, list] = result.messages[1].content;
  assert.deepEqual(thought, { type: 'thinking', thinking: 'deciding', signature: '' });
  assert.deepEqual([first.id, second.id], ['call_first', 'call_second']);
  assert.deepEqual(result.messages[2].content, [
    { type: 'tool_result', tool_use_id: 'call_second', content: [{ type: 'text', text: 'two' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'YQ==' } }] },
    { type: 'tool_result', tool_use_id: 'call_first', content: '{"error":{"status":404},"file":1}', is_error: true },
    { type: 'tool_result', tool_use_id: list.id, content: '["item"]' }, { type: 'text', text: 'continue' },
  ]);
  assert.equal(list.id, toMessages(body, { wire: 'chat' }).messages[1].content[3].id);
  const any = toMessages({ tools: declarations, toolConfig: { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['List', 'Edit'] } } });
  assert.deepEqual(any.tools.map(tool => tool.name), ['List', 'Edit']);
  assert.deepEqual(any.tool_choice, { type: 'any' });
  assert.deepEqual(toMessages({ tools: declarations, toolConfig: { functionCallingConfig: { mode: 'NONE' } } }).tool_choice, { type: 'none' });
  assert.throws(() => toMessages({ contents: [...contents, { role: 'user', parts: [{ functionResponse: { id: 'unmatched', name: 'Read' } }] }] }), /找不到对应/);
});

test('Chat relays UTF-8 text before EOF, assembles parallel calls by index and forwards final usage', async () => {
  const f = setup('chat', { tools: [{ name: 'Read', input_schema: { type: 'object', required: ['a'] } }] });
  const chunk = value => frame({ model: 'actual', choices: [{ index: 0, ...value }] });
  const encoded = Buffer.from(chunk({ delta: { content: '先等' }, finish_reason: null }));
  const split = encoded.indexOf(Buffer.from('等')) + 1;
  f.upstream.write(encoded.subarray(0, split));
  f.upstream.write(encoded.subarray(split));
  assert.equal(f.mode, 'agy/sse');
  assert.equal(f.res.status, 200);
  assert.equal(f.res.headers['Content-Type'], 'text/event-stream');
  assert.deepEqual(partsOf(f.events()), [{ text: '先等' }]);
  assert.equal(f.res.writableEnded, false);
  f.upstream.write(chunk({ delta: { tool_calls: [
    { index: 1, id: 'call_b', function: { name: 'Read', arguments: '{"b":' } },
    { index: 0, id: 'call_a', function: { name: 'Read', arguments: '{"a":' } },
  ] } }));
  f.upstream.write(chunk({ delta: { tool_calls: [
    { index: 0, function: { arguments: '1,"empty":""}' } }, { index: 1, function: { arguments: '2}' } },
  ] }, finish_reason: 'tool_calls' }));
  f.upstream.write(frame({ choices: [], usage: chatUsage }));
  f.upstream.end('data: [DONE]');
  await tick();
  const events = f.events();
  assert.deepEqual(partsOf(events).slice(1), [
    { functionCall: { id: 'call_a', name: 'Read', args: { a: 1, empty: '' } } }, { functionCall: { id: 'call_b', name: 'Read', args: { b: 2 } } },
  ]);
  assert.equal(events.at(-1).candidates[0].finishReason, 'STOP');
  assert.deepEqual(events.at(-1).usageMetadata, openAIUsage);
  assert.deepEqual(f.entry.usage, { in: 6, out: 7, cache_read: 4, cache_write: 0 });
  assert.equal(f.entry.upstream_model, 'actual');
  assert.equal(f.entry.usage_recorded, true);
  assert.equal(f.keepAlive(), 1);
  assert.equal(f.closes(), 1);
});

test('Responses streams text and tool input before its terminal frame and preserves truncation', async () => {
  const f = setup('responses');
  const write = (type, fields = {}) => f.upstream.write(frame({ type, ...fields }));
  write('response.created', { response: { id: 'rsp', model: 'actual' } });
  assert.equal(f.res.headersSent, false);
  write('response.output_text.delta', { output_index: 0, delta: 'hello' });
  assert.deepEqual(partsOf(f.events()), [{ text: 'hello' }]);
  write('response.output_item.added', { output_index: 1, item: { type: 'function_call', id: 'fc_item', call_id: 'call_main', name: 'Read' } });
  write('response.function_call_arguments.delta', { item_id: 'fc_item', delta: '{"page":' });
  write('response.function_call_arguments.delta', { item_id: 'fc_item', delta: '3}' });
  write('response.output_item.done', { output_index: 1, item: { type: 'function_call', id: 'fc_item', call_id: 'call_main', name: 'Read' } });
  assert.deepEqual(partsOf(f.events()).at(-1), { functionCall: { id: 'call_main', name: 'Read', args: { page: 3 } } });
  assert.equal(f.res.writableEnded, false);
  f.upstream.end(frame({ type: 'response.incomplete', response: { status: 'incomplete', model: 'actual',
    incomplete_details: { reason: 'max_output_tokens' }, usage: responsesUsage } }).trimEnd());
  await tick();
  assert.equal(f.events().at(-1).candidates[0].finishReason, 'MAX_TOKENS');
  assert.deepEqual(f.events().at(-1).usageMetadata, openAIUsage);
  assert.equal(f.closes(), 1);
});

test('Anthropic SSE is incremental, buffers one tool input and merges both usage frames', async () => {
  const f = setup('anthropic');
  f.upstream.write(frame(anthropicStart).replaceAll('\n', '\r\n'));
  f.upstream.write(frame({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'early ' } }));
  f.upstream.write(frame({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'text' } }));
  assert.deepEqual(partsOf(f.events()), [{ text: 'early ' }, { text: 'text' }]);
  f.upstream.write(frame({ type: 'content_block_stop', index: 0 }));
  f.upstream.write(frame({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', name: 'Read', id: 'toolu_actual', input: {} } }));
  f.upstream.write(frame({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"target":' } }));
  assert.equal(partsOf(f.events()).length, 2);
  f.upstream.write(frame({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '"a"}' } }));
  f.upstream.write(frame({ type: 'content_block_stop', index: 1 }));
  const call = partsOf(f.events()).at(-1);
  assert.deepEqual(call, { functionCall: { id: 'toolu_actual', name: 'Read', args: { target: 'a' } } });
  f.upstream.write(frame({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } }));
  f.upstream.end(frame(msgStop).trimEnd());
  await tick();
  assert.deepEqual(f.events().at(-1), { responseId: 'msg_anthropic', modelVersion: 'actual', candidates: [{ index: 0, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 13, cachedContentTokenCount: 3, candidatesTokenCount: 5, totalTokenCount: 18 } });
  assert.equal(f.entry.usage_recorded, true);
  assert.deepEqual(f.entry.usage, { in: 8, out: 5, cache_read: 3, cache_write: 2 });
  const followUp = toMessages({ contents: [{ role: 'model', parts: [call] }, { role: 'user', parts: [
    { functionResponse: { id: call.functionCall.id, name: 'Read', response: { output: 'found' } } },
  ] }] }, { wire: 'anthropic' });
  assert.equal(followUp.messages[1].content[0].tool_use_id, 'toolu_actual');
});

test('all three whole JSON formats support plain JSON and Gemini SSE downstream', async () => {
  const text = 'text from upstream';
  const fixtures = {
    chat: { id: 'chat', model: 'actual', choices: [{ finish_reason: 'tool_calls', message: { content: text,
      tool_calls: [{ id: 'call_1', function: { name: 'Read', arguments: '{"a":1}' } }] } }], usage: chatUsage },
    responses: { id: 'responses', model: 'actual', status: 'completed', output: [
      { type: 'message', content: [{ type: 'output_text', text }] },
      { type: 'function_call', id: 'item_1', call_id: 'call_1', name: 'Read', arguments: '{"a":1}' },
    ], usage: responsesUsage },
    anthropic: { ...anthropicStart.message, stop_reason: 'tool_use', content: [
      { type: 'text', text }, { type: 'tool_use', id: 'call_1', name: 'Read', input: { a: 1 } },
    ] },
  };
  for (const [wire, payload] of Object.entries(fixtures)) {
    for (const stream of [false, true]) {
      const f = setup(wire, { sse: false, stream });
      f.upstream.end(JSON.stringify(payload));
      await tick();
      const events = stream ? f.events() : [JSON.parse(f.text())];
      assert.equal(f.res.headers['Content-Type'], stream ? 'text/event-stream' : 'application/json');
      assert.deepEqual(partsOf(events), [{ text }, { functionCall: { id: 'call_1', name: 'Read', args: { a: 1 } } }]);
      assert.equal(events.at(-1).candidates[0].finishReason, 'STOP');
      assert.equal(f.closes(), 1);
      assert.equal(f.entry.upstream_model, 'actual');
      assert.equal(f.entry.usage_recorded, true);
    }
  }
});

test('Responses terminal payload and Anthropic streamed input are available to a nonstreaming caller', async () => {
  const f = setup('responses', { stream: false });
  f.upstream.end(frame({ type: 'response.completed', response: { id: 'rsp', status: 'completed', model: 'actual', output: [
    { type: 'function_call', id: 'item_1', call_id: 'call_1', name: 'List', arguments: '{}' },
  ], usage: responsesUsage } }));
  await tick();
  assert.deepEqual(partsOf([JSON.parse(f.text())]), [{ functionCall: { name: 'List', id: 'call_1', args: {} } }]);
  assert.equal(f.keepAlive(), 0);

  const g = setup('anthropic', { stream: false });
  g.upstream.write(frame(anthropicStart) + frame({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'one' } }));
  assert.equal(g.res.headersSent, false);
  g.upstream.end(frame({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: ' two' } })
    + frame({ type: 'content_block_stop', index: 0 }) + frame({ type: 'message_delta', delta: { stop_reason: 'end_turn' } }) + frame(msgStop));
  await tick();
  assert.deepEqual(partsOf([JSON.parse(g.text())]), [{ text: 'one two' }]);
  assert.equal(g.keepAlive(), 0);
});

test('Responses terminal snapshot supplies the final call ID and arguments after streamed text', async () => {
  const f = setup('responses');
  const write = (type, fields = {}) => f.upstream.write(frame({ type, ...fields }));
  const message = { type: 'message', id: 'msg_out', content: [{ type: 'output_text', text: 'working' }] };
  const tool = { type: 'function_call', id: 'item_out', name: 'Edit' };
  write('response.output_text.delta', { output_index: 0, item_id: message.id, delta: 'working' });
  write('response.output_item.added', { output_index: 1, item: tool });
  write('response.function_call_arguments.delta', { item_id: tool.id, delta: '{"path":' });
  assert.deepEqual(partsOf(f.events()), [{ text: 'working' }]);
  write('response.completed', { response: { status: 'completed', usage: responsesUsage, output: [
    message, { ...tool, call_id: 'call_final', arguments: '{"path":"a","value":""}' },
  ] } });
  await tick();
  assert.deepEqual(partsOf(f.events()), [{ text: 'working' }, { functionCall: { id: 'call_final', name: 'Edit', args: { path: 'a', value: '' } } }]);
  assert.equal(f.events().at(-1).candidates[0].finishReason, 'STOP');
  assert.equal(f.upstream.destroyed, true);
});

test('only complete tool arguments are returned when a response runs out of tokens', async () => {
  for (const [wire, json] of Object.entries({
    chat: { choices: [{ finish_reason: 'length', message: { content: 'partial', tool_calls: [
      { id: 'call_bad', function: { name: 'Edit', arguments: '{"value":' } },
    ] } }], usage: chatUsage },
    responses: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, usage: responsesUsage, output: [
      { type: 'message', content: [{ type: 'output_text', text: 'partial' }] },
      { type: 'function_call', call_id: 'call_bad', name: 'Edit', arguments: '{"value":' },
    ] },
  })) {
    const f = setup(wire, { stream: false, sse: false });
    f.upstream.end(JSON.stringify(json));
    await tick();
    const result = JSON.parse(f.text());
    assert.equal(result.candidates[0].finishReason, 'MAX_TOKENS');
    assert.deepEqual(partsOf([result]), [{ text: 'partial' }]);
  }
  const f = setup('responses');
  const tool = { type: 'function_call', id: 'item', call_id: 'call_bad', name: 'Edit', arguments: '' };
  f.upstream.write(frame({ type: 'response.output_item.added', output_index: 0, item: tool }));
  f.upstream.end(frame({ type: 'response.incomplete', response: { status: 'incomplete', usage: responsesUsage,
    output: [tool], incomplete_details: { reason: 'max_output_tokens' } } }));
  await tick();
  assert.equal(f.events().at(-1).candidates[0].finishReason, 'MAX_TOKENS');
  assert.deepEqual(partsOf(f.events()), []);
});

test('a signed Anthropic thought survives a Gemini history round trip', async () => {
  const f = setup('anthropic');
  f.upstream.end(frame(anthropicStart)
    + frame({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } })
    + frame({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'considering' } })
    + frame({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'native-signature+/=' } })
    + frame({ type: 'content_block_stop', index: 0 })
    + frame({ type: 'message_delta', delta: { stop_reason: 'end_turn' } }) + frame(msgStop));
  await tick();
  const parts = partsOf(f.events());
  assert.equal(parts[0].thought, true);
  assert.match(parts[0].thoughtSignature, /^[A-Za-z0-9+/]+={0,2}$/);
  const messages = toMessages({ contents: [{ role: 'model', parts }] }, { wire: 'anthropic' }).messages;
  assert.deepEqual(messages[0].content, [{ type: 'thinking', thinking: 'considering', signature: 'native-signature+/=' }]);
});

test('empty or truncated streams fail without an artificial Gemini finish reason', async () => {
  for (const [wire, empty] of [
    ['chat', frame('[DONE]')],
    ['responses', frame({ type: 'response.completed', response: { status: 'completed', output: [] } })],
    ['anthropic', frame(anthropicStart) + frame({ type: 'message_delta', delta: { stop_reason: 'end_turn' } }) + frame(msgStop)],
  ]) {
    const f = setup(wire);
    f.upstream.end(empty);
    await tick();
    assert.equal(f.res.status, 502);
    assert.equal(JSON.parse(f.text()).error.status, 'UNAVAILABLE');
    assert.equal(f.entry.err_class, 'stream_aborted');
    assert.equal(f.keepAlive(), 0);
    assert.equal(f.closes(), 1);
  }
  const f = setup('chat');
  f.upstream.write(frame({ choices: [{ delta: { content: 'partial' } }] }));
  f.upstream.destroy(new Error('socket disconnected'));
  await tick();
  assert.equal(f.res.status, 200);
  assert.deepEqual(partsOf(f.events()), [{ text: 'partial' }]);
  assert.match(f.events().at(-1).error.message, /socket disconnected/);
  assert.ok(f.events().every(event => !event.candidates?.[0]?.finishReason));
  assert.equal(f.entry.err_class, 'stream_aborted');
  assert.equal(f.closes(), 1);
});

test('preserves pre-output retry, cancel, timeout and HTTP/stream error shape', async () => {
  const f = setup('responses', { retries: 1 });
  f.upstream.end(frame({ type: 'response.created', response: { model: 'first' } }));
  await tick();
  assert.equal(f.retry[0][1], f.rotate);
  assert.equal(f.res.headersSent, false);
  assert.equal(f.closes(), 0);

  const cancelled = setup('chat', { retries: 1 });
  cancelled.a.clientClosed = true;
  cancelled.upstream.destroy();
  await tick();
  assert.equal(cancelled.retry.length, 0);
  assert.equal(cancelled.res.headersSent, false);
  assert.equal(cancelled.closes(), 0);

  const timeout = setup('chat', { retries: 1 });
  timeout.a.deadlineHit = true;
  timeout.entry.err = 'deadline expired';
  timeout.entry.err_class = 'timeout';
  timeout.upstream.destroy(new Error('total deadline reached'));
  await tick();
  assert.equal(timeout.retry.length, 0);
  assert.equal(timeout.res.status, 504);
  assert.deepEqual(JSON.parse(timeout.text()).error, { code: 504, status: 'DEADLINE_EXCEEDED', message: 'deadline expired' });
  assert.equal(timeout.closes(), 1);

  const httpError = setup('responses', { status: 429 });
  httpError.upstream.end(frame({ type: 'error', error: { message: 'capacity unavailable' } }));
  await tick();
  assert.equal(httpError.res.status, 429);
  assert.match(JSON.parse(httpError.text()).error.message, /capacity unavailable/);
  assert.equal(JSON.parse(httpError.text()).error.status, 'RESOURCE_EXHAUSTED');

  const streamError = setup('anthropic');
  streamError.upstream.write(frame(anthropicStart));
  streamError.upstream.end(frame({ type: 'error', error: { type: 'overloaded_error', message: 'try again' } }));
  await tick();
  assert.deepEqual(JSON.parse(streamError.text()).error, { code: 502, status: 'UNAVAILABLE', message: 'try again' });
});

test('cc-format signature-only thinking survives the agy tool continuation for SSE and JSON', async () => {
  const signed = { type: 'thinking', thinking: '', signature: 'signed-empty-block' };
  const call = { type: 'tool_use', id: 'call_12', name: 'read_file', input: { Path: 'demo' } };
  for (const sse of [true, false]) {
    const f = setup('anthropic', { sse });
    if (sse) f.upstream.end([anthropicStart,
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: signed.signature } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: call },
      { type: 'content_block_stop', index: 1 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' } }, msgStop].map(frame).join(''));
    else f.upstream.end(JSON.stringify({ ...anthropicStart.message, content: [signed, call], stop_reason: 'tool_use' }));
    await tick();
    const parts = partsOf(f.events());
    assert.equal(parts.length, 1);
    assert.ok(parts[0].thoughtSignature);
    const input = { contents: [{ role: 'model', parts }, { role: 'model', parts: [
      { functionResponse: { id: call.id, name: call.name, response: { output: 'ok' } } }] }] };
    const { messages } = toMessages(input, { wire: 'anthropic' });
    assert.deepEqual(messages[0].content, [signed, call]);
    assert.equal(messages[1].content[0].tool_use_id, call.id);
    assert.deepEqual(toMessages(input, { wire: 'chat' }).messages[0].content, [call]);
    // The CLI also moves signatures off non-empty thoughts onto the next call.
    input.contents[0].parts.unshift({ text: 'first\nsecond ', thought: true });
    assert.deepEqual(toMessages(input, { wire: 'anthropic' }).messages[0].content,
      [{ ...signed, thinking: 'first\nsecond ' }, call]);
  }
});

test('agy distinguishes embedded upstream throttling from a truncated stream', async () => {
  const f = setup('anthropic');
  f.upstream.end(frame({ type: 'error', error: { type: 'api_error', message: 'Upstream HTTP 429: resource exhausted' } }));
  await tick();
  assert.equal(f.res.status, 429);
  assert.equal(f.entry.err_class, 'rate_limit');
  assert.equal(JSON.parse(f.text()).error.status, 'RESOURCE_EXHAUSTED');
});
