'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');

test('request conversion forwards output_config.effort as thinkingConfig.thinkingLevel and records stats.effort', () => {
  for (const [effort, expected] of [['low', 'low'], ['medium', 'medium'], ['high', 'high'], ['xhigh', 'xhigh'], ['max', 'xhigh']]) {
    const stats = {};
    const out = anthropicToGemini({ output_config: { effort }, messages: [{ role: 'user', content: 'hi' }] }, { stats });
    assert.deepEqual(out.generationConfig.thinkingConfig, { thinkingLevel: expected, includeThoughts: true });
    assert.equal(stats.effort, expected);
  }
  const untouched = anthropicToGemini({ output_config: { effort: 'bogus' }, messages: [] });
  assert.equal(untouched.generationConfig, undefined);
});

test('signature-only thought frames stay buffered until content or a terminal arrives', async () => {
  const part = { text: '', thoughtSignature: 'thought-signature' };
  const partial = { candidates: [{ content: { role: 'model', parts: [part] } }] };
  const interrupted = Readable.from([Buffer.from(`data: ${JSON.stringify(partial)}\n\n`)]);
  interrupted.statusCode = 200;
  const retrySink = memorySink();
  const retry = await relayGeminiStream(interrupted, retrySink.res, 'gemini-4-neon', { mayRetry: true });
  assert.equal(retry.retryable, true);
  assert.equal(retrySink.text(), '');
  const complete = { candidates: [{ content: { role: 'model', parts: [part] }, finishReason: 'STOP' }] };
  const finished = Readable.from([Buffer.from(`data: ${JSON.stringify(complete)}\n\n`)]);
  finished.statusCode = 200;
  const finishSink = memorySink();
  const result = await relayGeminiStream(finished, finishSink.res, 'gemini-4-neon');
  assert.equal(result.aborted, false);
  const message = collectAnthropicMessage(finishSink.text());
  assert.equal(message.content[0].type, 'thinking');
  assert.match(message.content[0].signature, /^mixr_gemini_/);
  assert.equal(message.stop_reason, 'end_turn');
});

test('streaming text chunks coalesce into one text block without per-chunk block splits', async () => {
  const frames = [
    `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'first ' }] } }] })}\n\n`,
    `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'second' }] }, finishReason: 'STOP' }] })}\n\n`,
  ];
  const up = Readable.from(frames.map(f => Buffer.from(f)));
  up.statusCode = 200;
  const sink = memorySink();
  const relayed = await relayGeminiStream(up, sink.res, 'gemini-4-neon');
  assert.equal(relayed.aborted, false);
  const message = collectAnthropicMessage(sink.text());
  assert.equal(message.content.length, 1);
  assert.equal(message.content[0].text, 'first second');
});
const {
  anthropicToGemini, responsesToGemini, geminiToResponses, geminiToAnthropic,
  geminiErrorOf, relayGeminiStream, relayGeminiResponsesStream,
} = require('../lib/wire-gemini');
const { memorySink, collectAnthropicMessage } = require('../lib/wire-responses');

const result = (parts, finishReason = 'STOP') => ({
  candidates: [{ content: { role: 'model', parts }, finishReason }],
  modelVersion: 'gemini-4-neon',
  usageMetadata: { promptTokenCount: 50, cachedContentTokenCount: 20, candidatesTokenCount: 8, thoughtsTokenCount: 12 },
});
const toolParts = [
  { functionCall: { id: 'google-call-1', name: 'Read', args: { file_path: '/tmp/one' } }, thoughtSignature: 'secret-signature+/=' },
  { functionCall: { id: 'google-call-2', name: 'Read', args: { file_path: '/tmp/two' } } },
];

test('streamed function names and arguments form complete calls before emission', async () => {
  const frames = [
    { functionCall: { name: 'codemode', args: {}, id: 'call-1' }, thoughtSignature: 'signed-call' },
    { functionCall: { name: '', args: { code: 'return await tools.bash({command: "pwd"})' } } },
    { functionCall: { name: 'search', args: { query: 'Pi coding agent' } } },
  ].map((part, index) => ({
    candidates: [{ content: { parts: [part] }, ...(index === 2 ? { finishReason: 'STOP' } : {}) }],
  }));
  const up = Readable.from(frames.map(frame => Buffer.from(`data: ${JSON.stringify(frame)}\n\n`)));
  up.statusCode = 200;
  const sink = memorySink();
  const relayed = await relayGeminiStream(up, sink.res, 'gemini');
  assert.equal(relayed.aborted, false);
  const message = collectAnthropicMessage(sink.text());
  assert.equal(message.stop_reason, 'tool_use');
  assert.deepEqual(anthropicToGemini({ messages: [message] }).contents[0].parts, [
    {
      functionCall: {
        name: 'codemode',
        args: { code: 'return await tools.bash({command: "pwd"})' },
        id: 'call-1',
      },
      thoughtSignature: 'signed-call',
    },
    { functionCall: { name: 'search', args: { query: 'Pi coding agent' } } },
  ]);
});

test('orphan function arguments and interrupted tool headers never emit executable calls', async () => {
  for (const part of [
    { functionCall: { name: '', args: { command: 'pwd' } } },
    { functionCall: { name: 'bash', args: {} } },
  ]) {
    const up = Readable.from([Buffer.from(`data: ${JSON.stringify({
      candidates: [{ content: { parts: [part] } }],
    })}\n\n`)]);
    up.statusCode = 200;
    const sink = memorySink();
    const relayed = await relayGeminiStream(up, sink.res, 'gemini');
    assert.equal(relayed.aborted, true);
    assert.doesNotMatch(sink.text(), /"type":"tool_use"/);
  }
});

test('gateway JSON argument fragments are assembled without changing literal arguments parameters', async () => {
  for (const literal of [false, true]) {
    const chunks = literal ? ['{"literal":true}'] : ['{"command":', '"pwd"', '}'];
    const frames = [
      { functionCall: { name: 'bash', args: {} } },
      ...chunks.map(argumentsText => ({ functionCall: { name: '', args: { arguments: argumentsText } } })),
    ];
    const up = Readable.from(frames.map((part, i) => Buffer.from(`data: ${JSON.stringify({
      candidates: [{ content: { parts: [part] }, ...(i === frames.length - 1 ? { finishReason: 'STOP' } : {}) }],
    })}\n\n`)));
    up.statusCode = 200;
    const sink = memorySink();
    const relayed = await relayGeminiStream(up, sink.res, 'gemini', {
      tools: [{ name: 'bash', input_schema: { type: 'object', properties: {
        [literal ? 'arguments' : 'command']: { type: 'string' },
      } } }],
    });
    assert.equal(relayed.aborted, false);
    const message = collectAnthropicMessage(sink.text());
    assert.deepEqual(message.content[0].input, literal ? { arguments: chunks[0] } : { command: 'pwd' });
  }
});

test('incomplete JSON argument fragments fail without dispatching a tool', async () => {
  const frames = [
    { functionCall: { name: 'bash', args: {} } },
    { functionCall: { name: '', args: { arguments: '{"command":' } } },
  ];
  const up = Readable.from(frames.map((part, i) => Buffer.from(`data: ${JSON.stringify({
    candidates: [{ content: { parts: [part] }, ...(i === 1 ? { finishReason: 'STOP' } : {}) }],
  })}\n\n`)));
  up.statusCode = 200;
  const sink = memorySink();
  const relayed = await relayGeminiStream(up, sink.res, 'gemini');
  assert.equal(relayed.aborted, true);
  assert.doesNotMatch(sink.text(), /"type":"tool_use"/);
});

test('malformed collection fields do not throw during Gemini request conversion', () => {
  for (const field of ['system', 'messages', 'tools']) {
    for (const value of [42, true, {}]) {
      assert.doesNotThrow(() => anthropicToGemini({ [field]: value }));
    }
  }
});

test('Claude Code receives the whole final text, not a detached terminal signature as its last block', async () => {
  const chunks = [{ parts: [{ text: '7' }] }, { parts: [{ text: '2' }] },
    { parts: [{ text: '', thoughtSignature: 'tail' }], finishReason: 'STOP' }];
  const upstream = Readable.from(chunks.map(({ parts, finishReason }) => Buffer.from(
    `data: ${JSON.stringify({ candidates: [{ content: { parts }, finishReason }] })}\n\n`)));
  upstream.statusCode = 200;
  const sink = memorySink();
  const result = await relayGeminiStream(upstream, sink.res, 'gemini');
  assert.equal(result.aborted, false);
  const message = collectAnthropicMessage(sink.text());
  assert.deepEqual(message.content, [{ type: 'text', text: '72' }]);
  assert.equal(message.stop_reason, 'end_turn');
});

test('parallel and sequential tool histories preserve original signatures and IDs without process state', () => {
  const first = geminiToAnthropic(result(toolParts), 'gemini-4-neon');
  const nextPart = { functionCall: { name: 'Write', args: { file_path: '/tmp/out', content: 'ok' } }, thoughtSignature: 'second-signature' };
  const second = geminiToAnthropic(result([nextPart]), 'gemini-4-neon');
  const messages = [
    { role: 'user', content: 'Read both files and write a summary.' }, first,
    { role: 'user', content: first.content.map((b, i) => ({ type: 'tool_result', tool_use_id: b.id, content: String(i) })) },
    second,
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: second.content[0].id, content: 'saved' }] },
  ];
  const converted = anthropicToGemini({ messages });
  assert.deepEqual(converted.contents[1].parts, toolParts);
  assert.deepEqual(converted.contents[3].parts, [nextPart]);
  assert.deepEqual(converted.contents[2].parts.map(p => p.functionResponse), [
    { id: 'google-call-1', name: 'Read', response: { output: '0' } },
    { id: 'google-call-2', name: 'Read', response: { output: '1' } },
  ]);
  assert.equal(first.stop_reason, 'tool_use');
  assert.deepEqual(first.usage, { input_tokens: 30, output_tokens: 20, cache_read_input_tokens: 20 });
});

test('thinking and text part signatures survive message round trip', () => {
  const parts = [
    { text: 'thinking', thought: true, thoughtSignature: 'thought-signature' },
    { text: 'answer', thoughtSignature: 'text-signature' },
    { text: '', thoughtSignature: 'empty-signature' },
  ];
  const message = geminiToAnthropic(result(parts), 'gemini-4-neon');
  assert.deepEqual(anthropicToGemini({ messages: [message] }).contents[0].parts, parts);
  assert.deepEqual(anthropicToGemini({
    messages: message.content.map(block => ({ role: 'assistant', content: [block] })),
  }).contents[0].parts, parts);
});

test('request conversion retains system, schemas, media, tool errors and explicit tool choice', () => {
  const schema = { type: 'object', properties: { value: { anyOf: [{ type: 'string' }, { type: 'null' }] } } };
  const request = anthropicToGemini({
    system: [{ type: 'text', text: 'system', cache_control: { type: 'ephemeral' } }],
    tools: [{ name: 'Read', input_schema: schema }],
    tool_choice: { type: 'tool', name: 'Read' },
    max_tokens: 4096, temperature: 0.5, stream: true,
    messages: [
      { role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aW1hZ2U=' } }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'external', name: 'Read', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'external', is_error: true, content: 'missing file' }] },
    ],
  });
  assert.deepEqual(request.systemInstruction, { parts: [{ text: 'system' }] });
  assert.deepEqual(request.tools[0].functionDeclarations[0].parametersJsonSchema, schema);
  assert.deepEqual(request.toolConfig, { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['Read'] } });
  assert.deepEqual(request.contents[0].parts[0], { inlineData: { mimeType: 'image/png', data: 'aW1hZ2U=' } });
  assert.deepEqual(request.contents[2].parts[0], { functionResponse: { name: 'Read', response: { error: 'missing file' } } });
  assert.deepEqual(request.generationConfig, { maxOutputTokens: 4096, temperature: 0.5 });
  assert.equal(request.stream, undefined);
  assert.equal(request.model, undefined);
});

test('Responses request maps system, messages, images, reasoning, tools and outputs to Gemini', () => {
  const signature = 'google-signature';
  const encrypted = `mixr_gemini_${Buffer.from(JSON.stringify({ kind: 'thought', signature })).toString('base64url')}`;
  const body = {
    model: 'ignored-model', instructions: 'system prompt', stream: true,
    reasoning: { effort: 'high' }, max_output_tokens: 1234, top_p: 0.8,
    tools: [{ type: 'function', name: 'Read', description: 'read file',
      parameters: { type: 'object', properties: { path: { type: 'string' } } } }],
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'inspect' },
        { type: 'input_image', image_url: 'data:image/png;base64,aW1hZ2U=' }] },
      { type: 'reasoning', summary: [{ type: 'summary_text', text: 'thinking' }], encrypted_content: encrypted },
      { type: 'function_call', call_id: 'call-1', name: 'Read', arguments: '{"path":"/tmp/a"}' },
      { type: 'function_call_output', call_id: 'call-1', output: 'file contents' },
    ],
  };
  const out = responsesToGemini(body);
  assert.equal(out.model, undefined);
  assert.equal(out.stream, undefined);
  assert.deepEqual(out.systemInstruction, { parts: [{ text: 'system prompt' }] });
  assert.deepEqual(out.contents, [
    { role: 'user', parts: [{ text: 'inspect' }, { inlineData: { mimeType: 'image/png', data: 'aW1hZ2U=' } }] },
    { role: 'model', parts: [{ text: 'thinking', thought: true, thoughtSignature: signature },
      { functionCall: { name: 'Read', args: { path: '/tmp/a' } } }] },
    { role: 'user', parts: [{ functionResponse: { name: 'Read', response: { output: 'file contents' } } }] },
  ]);
  assert.deepEqual(out.tools[0].functionDeclarations[0], {
    name: 'Read', description: 'read file', parametersJsonSchema: body.tools[0].parameters,
  });
  assert.deepEqual(out.generationConfig, {
    maxOutputTokens: 1234, topP: 0.8,
    thinkingConfig: { thinkingLevel: 'HIGH', includeThoughts: true },
  });
});

test('Gemini result maps to a Responses tool item and replays its original call id and signature', () => {
  const part = { functionCall: { id: 'google-call-id', name: 'Read', args: { path: '/tmp/a' } },
    thoughtSignature: 'tool-signature' };
  const response = geminiToResponses(result([part]), 'gemini-model', {
    tools: [{ type: 'function', name: 'Read', parameters: { type: 'object', properties: { path: { type: 'string' } } } }],
  });
  const call = response.output.find(item => item.type === 'function_call');
  assert.equal(call.name, 'Read');
  assert.deepEqual(JSON.parse(call.arguments), { path: '/tmp/a' });
  const replay = responsesToGemini({
    tools: [{ type: 'function', name: 'Read', parameters: { type: 'object', properties: { path: { type: 'string' } } } }],
    input: [call, { type: 'function_call_output', call_id: call.call_id, output: 'ok' }],
  });
  assert.deepEqual(replay.contents[0].parts[0], part);
  assert.deepEqual(replay.contents[1].parts[0].functionResponse, {
    id: 'google-call-id', name: 'Read', response: { output: 'ok' },
  });
  assert.equal(response.usage.input_tokens, 50);
  assert.equal(response.usage.output_tokens, 20);
});

test('Gemini Responses stream emits valid Responses terminal events and usage', async () => {
  const json = result([{ text: 'answer' }]);
  const up = Readable.from([Buffer.from(`data: ${JSON.stringify(json)}\n\n`)]);
  up.statusCode = 200;
  const sink = memorySink();
  const resultStream = await relayGeminiResponsesStream(up, sink.res, 'gemini-model');
  assert.equal(resultStream.aborted, false);
  assert.deepEqual(resultStream.usage, {
    input_tokens: 50, output_tokens: 20, total_tokens: 70,
    input_tokens_details: { cached_tokens: 20 }, output_tokens_details: { reasoning_tokens: 12 },
  });
  assert.match(sink.text(), /"type":"response.output_text.delta"/);
  assert.match(sink.text(), /"type":"response.completed"/);
  assert.doesNotMatch(sink.text(), /response.failed/);
});

test('Gemini Responses stream replays signed text in the original order', async () => {
  const parts = [
    { text: 'before' },
    { text: 'signed text', thoughtSignature: 'signed' },
    { text: '', thoughtSignature: 'signature-only' },
    toolParts[0],
  ];
  const up = Readable.from([Buffer.from(`data: ${JSON.stringify(result(parts))}\n\n`)]);
  const { response } = await relayGeminiResponsesStream(up, memorySink().res, 'gemini-model');
  assert.deepEqual(responsesToGemini({ input: response.output }).contents[0].parts, parts);
});

test('Gemini Responses stream rejects invalid custom tool input without throwing', async () => {
  const json = result([{ text: 'Working' }, { functionCall: { name: 'patch', args: {} } }]);
  const up = Readable.from([Buffer.from(`data: ${JSON.stringify(json)}\n\n`)]);
  const sink = memorySink();
  const relayed = await relayGeminiResponsesStream(up, sink.res, 'gemini-model', {
    tools: [{ type: 'custom', name: 'patch' }],
  });
  assert.equal(relayed.aborted, true);
  assert.match(relayed.error.message, /input/);
  assert.match(sink.text(), /response.failed/);
  assert.doesNotMatch(sink.text(), /response.completed/);
});

test('fragmented UTF-8 SSE preserves tools, signatures, usage and the explicit terminal', async () => {
  const json = result([{ text: '中文思考', thought: true, thoughtSignature: 'thought' }, ...toolParts]);
  const bytes = Buffer.from(`data: ${JSON.stringify(json)}\r\n\r\n`);
  const up = Readable.from(Array.from(bytes, b => Buffer.from([b])));
  up.statusCode = 200;
  const sink = memorySink();
  const reported = [];
  const relayed = await relayGeminiStream(up, sink.res, 'gemini-4-neon', { onUpstreamModel: value => reported.push(value) });
  const message = collectAnthropicMessage(sink.text());
  assert.equal(relayed.aborted, false);
  assert.deepEqual(relayed.usage, { input_tokens: 30, output_tokens: 20, cache_read_input_tokens: 20 });
  assert.deepEqual(reported, ['gemini-4-neon']);
  assert.equal(message.content[0].thinking, '中文思考');
  assert.equal(message.stop_reason, 'tool_use');
  assert.deepEqual(anthropicToGemini({ messages: [message] }).contents[0].parts, json.candidates[0].content.parts);
});

test('HTTP 200 empty streams and incomplete streams do not manufacture a successful message', async () => {
  for (const text of ['', `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'partial' }] } }] })}\n\n`]) {
    const up = Readable.from([Buffer.from(text)]);
    up.statusCode = 200;
    const sink = memorySink();
    const relayed = await relayGeminiStream(up, sink.res, 'gemini-4-neon');
    assert.equal(relayed.aborted, true);
    assert.doesNotMatch(sink.text(), /event: message_stop/);
    assert.match(sink.text(), /event: error/);
  }
});

test('malformed Gemini stream collections settle with an error instead of throwing from data listeners', async () => {
  for (const json of [null, [], { candidates: {} }, { candidates: [null] },
    { candidates: [{ content: { parts: {} } }] }, { candidates: [{ content: { parts: [null] } }] }]) {
    assert.ok(geminiErrorOf(json, { partial: true }));
    const up = Readable.from([Buffer.from(`data: ${JSON.stringify(json)}\n\n`)]);
    up.statusCode = 200;
    const sink = memorySink();
    const relayed = await relayGeminiStream(up, sink.res, 'gemini');
    assert.equal(relayed.aborted, true);
    assert.match(sink.text(), /event: error/);
    assert.doesNotMatch(sink.text(), /event: message_stop/);
  }
});

test('blocked, malformed-tool and missing-terminal responses fail; token exhaustion stays max_tokens', () => {
  assert.match(geminiErrorOf({ promptFeedback: { blockReason: 'SAFETY' } }).message, /SAFETY/);
  assert.match(geminiErrorOf(result([], 'MALFORMED_FUNCTION_CALL')).message, /MALFORMED_FUNCTION_CALL/);
  assert.ok(geminiErrorOf(result([{ functionCall: { name: 'Bash', args: 'broken' } }])));
  assert.ok(geminiErrorOf({ candidates: [] }));
  assert.equal(geminiToAnthropic(result([{ text: 'partial' }], 'MAX_TOKENS'), 'gemini').stop_reason, 'max_tokens');
});
