'use strict';

const { execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const path = require('node:path');
const { scanImages } = require('./image-slim');

const CHATFLOW_LIMIT = 1024 * 1024;
const MIN_BYTES = 8 * 1024;
const MAX_BYTES = 24 * 1024 * 1024;
const CACHE_BYTES = 24 * 1024 * 1024;
const FORMATS = new Map([['image/png', 'PNG'], ['image/jpeg', 'JPEG'], ['image/jpg', 'JPEG'], ['image/webp', 'WEBP']]);

function outputMime(bytes) {
  if (bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'image/jpeg';
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

function replaceParts(value, replacements) {
  if (!value || typeof value !== 'object') return value;
  if (replacements.has(value)) return replacements.get(value);
  let copy;
  for (const key of Object.keys(value)) {
    const updated = replaceParts(value[key], replacements);
    if (updated !== value[key]) {
      if (!copy) copy = Array.isArray(value) ? value.slice() : { ...value };
      copy[key] = updated;
    }
  }
  return copy || value;
}

function createImageCompressor({ python = process.env.MIXR_IMAGE_PYTHON || 'python3' } = {}) {
  const cache = new Map();
  let cacheBytes = 0, queue = Promise.resolve(), unavailable = false;
  const encoder = path.join(__dirname, 'image-compress.py');

  function reencode(format, data, target, capped, signal) {
    return new Promise(resolve => {
      const child = execFile(python, ['-I', encoder, format, String(target), capped ? '1' : '0'],
        { encoding: 'buffer', signal, timeout: 5000, killSignal: 'SIGKILL', maxBuffer: target + 1024 },
        (error, bytes, stderr) => {
          if (error?.code === 'ENOENT' || error && stderr?.includes('No module named \'PIL\'')) {
            unavailable = true;
            console.warn('[mixrouter] 图片压缩不可用: 未找到 Python 3 或 Pillow; 保留原图');
          }
          const mime = !error && bytes.length && bytes.length <= target && outputMime(bytes);
          resolve(error ? undefined : mime ? { mime, data: bytes.toString('base64') } : null);
        });
      child.stdin.on('error', () => {}); // The encoder can exit before consuming all stdin.
      child.stdin.end(Buffer.from(data, 'base64'));
    });
  }

  async function encodeOnce(format, data, target, capped, signal) {
    const key = createHash('sha256').update(`${format}:${target}:`).update(data).digest('hex');
    const work = queue.then(async () => {
      if (signal.aborted || unavailable) return null;
      if (cache.has(key)) {
        const hit = cache.get(key);
        cache.delete(key); cache.set(key, hit);
        return hit;
      }
      const result = await reencode(format, data, target, capped, signal);
      if (result !== undefined) {
        cacheBytes += result?.data.length || 0;
        cache.set(key, result);
        while (cache.size > 128 || cacheBytes > CACHE_BYTES) {
          const oldest = cache.keys().next().value;
          cacheBytes -= cache.get(oldest)?.data.length || 0;
          cache.delete(oldest);
        }
      }
      return result;
    });
    // Repeated turns typically hit the content cache; uncached encodes share one worker slot.
    queue = work.catch(() => {});
    return work;
  }

  return function job(upstream, wire, body) {
    if (unavailable) return null;
    const chatflow = wire === 'responses' && upstream.origin === 'https://ai.chatflowsai.com';
    const images = scanImages(body, wire).images.flatMap(({ content, at, inline }) => {
      const format = FORMATS.get(inline.mime.toLowerCase());
      const bytes = Buffer.byteLength(inline.data, 'base64');
      return format && bytes >= MIN_BYTES && bytes <= MAX_BYTES ? [{ part: content[at], inline, format, bytes }] : [];
    });
    if (!images.length) return null;

    return async signal => {
      const replacements = new Map();
      let bytesSaved = 0;
      for (const { part, inline, format, bytes } of images) {
        if (signal.aborted) break;
        const capped = chatflow && bytes > CHATFLOW_LIMIT;
        const encoded = await encodeOnce(format, inline.data, capped ? CHATFLOW_LIMIT : bytes - 1, capped, signal);
        if (!encoded) continue;
        const revised = inline.replace(encoded.data, encoded.mime);
        const saved = Buffer.byteLength(JSON.stringify(part)) - Buffer.byteLength(JSON.stringify(revised));
        if (saved <= 0) continue;
        replacements.set(part, revised);
        bytesSaved += saved;
      }
      return { body: replacements.size ? replaceParts(body, replacements) : body, count: replacements.size, bytesSaved };
    };
  };
}

module.exports = { createImageCompressor };
