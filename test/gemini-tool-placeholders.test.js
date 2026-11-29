'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Readable, PassThrough } = require('node:stream');
const { anthropicToGemini, geminiToAnthropic, relayGeminiStream } = require('../lib/wire-gemini');
const { memorySink, collectAnthropicMessage } = require('../lib/wire-responses');

const tool = { functionCall: { name: 'Read', args: { file_path: '/tmp/input' } } };
const response = parts => ({ candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP' }] });
const frame = (parts, terminal = false) => Buffer.from(`data: ${JSON.stringify({
  candidates: [{ content: { role: 'model', parts }, ...(terminal ? { finishReason: 'STOP' } : {}) }],
})}\n\n`);
const textOf = message => message.content.filter(block => block.type === 'text').map(block => block.text).join('');

test('Gemini tool preambles omit only standalone unsigned ellipsis', () => {
  const placeholder = geminiToAnthropic(response([{ text: '...' }, { text: '\n\n' }, tool]), 'gemini');
  assert.deepEqual(placeholder.content.map(block => block.type), ['tool_use']);
  assert.deepEqual(placeholder.content[0].input, tool.functionCall.args);
  assert.equal(placeholder.stop_reason, 'tool_use');
  assert.equal(textOf(geminiToAnthropic(response([{ text: '...' }]), 'gemini')), '...');
  assert.equal(textOf(geminiToAnthropic(response([tool, { text: '...' }]), 'gemini')), '...');
  assert.equal(textOf(geminiToAnthropic(response([{ text: 'Wait... reading.' }, tool]), 'gemini')), 'Wait... reading.');
  assert.equal(textOf(geminiToAnthropic(response([{ text: '...', thoughtSignature: 'signed' }, tool]), 'gemini')), '...');
});

test('Claude history drops tool placeholders across adjacent assistant messages without changing user or tool data', () => {
  const body = { messages: [
    { role: 'user', content: '...' },
    { role: 'assistant', content: [{ type: 'text', text: '...' }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'call', name: 'Read', input: { file_path: '...' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call', content: '...' }] },
    { role: 'assistant', content: '...' },
  ] };
  const original = JSON.stringify(body);
  const out = anthropicToGemini(body);
  assert.deepEqual(out.contents[0].parts, [{ text: '...' }]);
  assert.deepEqual(out.contents[1].parts, [{ functionCall: { name: 'Read', args: { file_path: '...' } } }]);
  assert.equal(out.contents[2].parts[0].functionResponse.response.output, '...');
  assert.deepEqual(out.contents[3].parts, [{ text: '...' }]);
  assert.equal(JSON.stringify(body), original);
});

test('Gemini SSE buffers fragmented placeholder text until the following tool call', async () => {
  for (const chunks of [['...'], ['...', '\n\n'], ['.', '.', '.', '\n', '\n']]) {
    const upstream = new PassThrough();
    upstream.statusCode = 200;
    const sink = memorySink();
    const settled = relayGeminiStream(upstream, sink.res, 'gemini');
    for (const text of chunks) upstream.write(frame([{ text }]));
    assert.equal(sink.text(), '', 'placeholder text must not be committed before its next block');
    upstream.write(frame([{ functionCall: { name: 'Read', args: {} } }]));
    upstream.write(frame([{ functionCall: { name: '', args: { file_path: '/tmp/input' } } }]));
    upstream.end(frame([], true));
    assert.equal((await settled).aborted, false);
    const message = collectAnthropicMessage(sink.text());
    assert.deepEqual(message.content.map(block => block.type), ['tool_use']);
    assert.deepEqual(message.content[0].input, tool.functionCall.args);
    assert.equal(message.stop_reason, 'tool_use');
  }
});

test('Gemini SSE preserves final ellipsis, substantive text, and signed text', async () => {
  for (const parts of [
    [{ text: '...' }],
    [tool, { text: '...' }],
    [{ text: '...' }, { text: ' still working' }, tool],
    [{ text: 'Working' }, { text: '...' }, tool],
    [{ text: '...', thoughtSignature: 'signed' }, tool],
  ]) {
    const upstream = Readable.from(parts.map((part, index) => frame([part], index === parts.length - 1)));
    upstream.statusCode = 200;
    const sink = memorySink();
    assert.equal((await relayGeminiStream(upstream, sink.res, 'gemini')).aborted, false);
    const message = collectAnthropicMessage(sink.text());
    assert.equal(textOf(message), parts.filter(part => part.text).map(part => part.text).join(''));
  }
});

test('unfinished ellipsis is retained on transport failure without inventing completion', async () => {
  for (const mode of ['end', 'close', 'error']) {
    const upstream = new PassThrough();
    upstream.statusCode = 200;
    const sink = memorySink();
    const settled = relayGeminiStream(upstream, sink.res, 'gemini');
    upstream.write(frame([{ text: '...' }]));
    if (mode === 'end') upstream.end();
    else upstream.destroy(mode === 'error' ? new Error('fixture disconnect') : undefined);
    assert.equal((await settled).aborted, true);
    assert.match(sink.text(), /"text":"\.\.\."/);
    assert.doesNotMatch(sink.text(), /event: message_stop/);
  }
});
