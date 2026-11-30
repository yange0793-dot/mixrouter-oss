'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createImageCompressor } = require('../lib/image-compression');
const { scanImages } = require('../lib/image-slim');

const python = process.env.MIXR_IMAGE_PYTHON || 'python3';
const pillow = spawnSync(python, ['-I', '-c', 'from PIL import Image']).status === 0;
const origin = new URL('https://fixture.invalid/v1');
const chatflow = new URL('https://ai.chatflowsai.com/v1');
const limit = 1024 ** 2;

function pythonImage(code, input) {
  const result = spawnSync(python, ['-I', '-c', code], { input, maxBuffer: 24 * limit });
  assert.equal(result.status, 0, result.stderr?.toString());
  return result.stdout;
}

function readImage(data) {
  return JSON.parse(pythonImage(`from PIL import Image
import io, json, sys
im = Image.open(io.BytesIO(sys.stdin.buffer.read()))
print(json.dumps([list(im.size), im.format, im.convert("RGBA").getchannel("A").getextrema(), im.getexif().get(274, 1)]))`,
  Buffer.from(data, 'base64')));
}

test('all four wire formats keep their image schema, pixels and neighboring data', { skip: !pillow && 'Pillow not installed' }, async () => {
  const source = pythonImage(`from PIL import Image
import sys
Image.new("RGBA", (900, 600), (32, 140, 170, 255)).save(sys.stdout.buffer, "PNG", compress_level=0)`).toString('base64');
  const url = 'data:image/png;base64,' + source;
  const remote = 'https://fixture.invalid/image.png';
  const fixtures = {
    responses: { input: [
      { role: 'user', content: [{ type: 'input_image', image_url: url, detail: 'high' },
        { type: 'input_image', image_url: remote }, { type: 'input_image', file_id: 'file-keep' }] },
      { type: 'custom_tool_call_output', call_id: 'call-keep', output: { content: [
        { type: 'input_text', text: 'tool-text-keep' }, { type: 'image', mimeType: 'image/png', data: source },
      ] } },
    ] },
    anthropic: { messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call-keep', content: [
      { type: 'text', text: 'tool-text-keep' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: source } },
    ] }] }] },
    chat: { messages: [{ role: 'user', content: [{ type: 'text', text: 'tool-text-keep' },
      { type: 'image_url', image_url: { url, detail: 'high' } }] }] },
    gemini: { contents: [{ role: 'user', parts: [
      { inlineData: { mimeType: 'image/png', data: source } },
      { function_response: { response: { text: 'tool-text-keep' }, parts: [{ inline_data: { mime_type: 'image/png', data: source } }] } },
    ] }] },
  };
  const compress = createImageCompressor({ python });
  for (const [wire, body] of Object.entries(fixtures)) {
    const before = JSON.stringify(body);
    const result = await compress(origin, wire, body)(new AbortController().signal);
    const expectedCount = wire === 'responses' || wire === 'gemini' ? 2 : 1;
    assert.equal(result.count, expectedCount, wire);
    assert.equal(JSON.stringify(body), before, `${wire} client request is unchanged`);
    assert.match(JSON.stringify(result.body), /tool-text-keep/);
    assert.equal(result.bytesSaved, Buffer.byteLength(before) - Buffer.byteLength(JSON.stringify(result.body)));
    for (const { inline } of scanImages(result.body, wire).images) {
      assert.equal(inline.mime, 'image/jpeg');
      assert.ok(inline.data.length < source.length);
      assert.deepEqual(readImage(inline.data), [[900, 600], 'JPEG', [255, 255], 1]);
    }
  }
  const received = await compress(origin, 'responses', fixtures.responses)(new AbortController().signal);
  assert.deepEqual(received.body.input[0].content.slice(1), fixtures.responses.input[0].content.slice(1));
  assert.equal(received.body.input[0].content[0].detail, 'high');
});

test('preserves transparency and EXIF orientation, and applies Chatflow’s cap without resizing', {
  skip: !pillow && 'Pillow not installed',
}, async () => {
  const compress = createImageCompressor({ python });
  async function send(destination, bytes) {
    const body = { input: [{ role: 'user', content: [{ type: 'input_image', image_url: `data:image/png;base64,${bytes.toString('base64')}` }] }] };
    const result = await compress(destination, 'responses', body)(new AbortController().signal);
    return scanImages(result.body, 'responses').images[0].inline.data;
  }
  const alpha = pythonImage(`from PIL import Image
import sys
im = Image.new("RGBA", (400, 300), (0, 0, 0, 64))
exif = Image.Exif()
exif[274] = 6
im.save(sys.stdout.buffer, "PNG", exif=exif, compress_level=0)`);
  assert.deepEqual(readImage(await send(origin, alpha)), [[400, 300], 'PNG', [64, 64], 6]);
  const dense = pythonImage(`from PIL import Image
import random, sys
r = random.Random(71)
im = Image.frombytes("RGB", (1600, 1200), r.randbytes(1600 * 1200 * 3))
im.save(sys.stdout.buffer, "PNG", compress_level=0)`);
  assert.ok(Buffer.byteLength(await send(origin, dense), 'base64') > limit);
  const capped = await send(chatflow, dense);
  assert.ok(Buffer.byteLength(capped, 'base64') <= limit);
  assert.deepEqual(readImage(capped), [[1600, 1200], 'JPEG', [255, 255], 1]);
});
