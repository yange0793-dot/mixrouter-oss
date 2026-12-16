'use strict';

// Adapted from euanguo/magpie-middleware-image-slim, Copyright (c) 2026 Euan Guo.
// Upstream: https://github.com/euanguo/magpie-middleware-image-slim
// MIT license: ../docs/licenses/image-slim-MIT.txt

const DEFAULT_SETTINGS = Object.freeze({
  enabled: false,
  compress: false,
  keep_last: 0,
  keep_last_turns: 1,
  min_bytes: 8192,
  attachments: true,
});

const { isCompactInstruction, isCodexCompactInstruction } = require('./routing/compact-signature');

// A host reminder or the two known compaction instructions are not a prompt,
// so they must not open a new user turn and evict the images the model still sees.
function isPromptText(text) {
  const s = typeof text === 'string' ? text : '';
  if (isCompactInstruction(s) || isCodexCompactInstruction(s)) return false;
  const trimmed = s.trim();
  return !!trimmed && !(trimmed.startsWith('<system-reminder>') && trimmed.endsWith('</system-reminder>'));
}

function hasPrompt(content) {
  if (typeof content === 'string') return isPromptText(content);
  if (!Array.isArray(content)) return false;
  return content.some(part => typeof part === 'string' ? isPromptText(part)
    : part?.type === 'text' || part?.type === 'input_text' || part?.type === 'output_text'
      ? isPromptText(part.text)
      : ['image', 'image_url', 'input_image', 'document', 'input_file', 'file', 'input_audio'].includes(part?.type));
}

function toolInfo(name, args) {
  const info = { name: typeof name === 'string' ? name : '', path: '' };
  if (typeof args === 'string') {
    try { args = JSON.parse(args); } catch { return info; }
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) return info;
  for (const key of ['path', 'file_path', 'image_path', 'screenshot_path', 'filename', 'file']) {
    const path = args[key];
    if (typeof path !== 'string' || !path.trim()) continue;
    // A URL in a tool's arguments is not evidence of a local file.
    if (/^[a-z][a-z0-9+.-]*:/i.test(path) && !/^[a-z]:[\\/]/i.test(path)) continue;
    info.path = path;
    break;
  }
  return info;
}

function inlineImage(part, protocol, isTool) {
  if (!part || part.file_id != null) return null;
  if (protocol === 'gemini') {
    const key = part.inlineData ? 'inlineData' : 'inline_data';
    const inline = part[key];
    if (!inline) return null;
    const mimeKey = typeof inline.mimeType === 'string' ? 'mimeType' : 'mime_type';
    const mime = inline[mimeKey], data = inline.data;
    return typeof data === 'string' && /^image\/[a-z0-9.+-]+$/i.test(mime || '')
      ? { data, mime, replace: (data, mime) => ({ ...part, [key]: { ...inline, [mimeKey]: mime, data } }) } : null;
  }
  if (protocol === 'anthropic' || protocol === 'responses' && isTool && part.type === 'image') {
    if (part.type !== 'image') return null;
    const source = part.source;
    const data = source?.type === 'base64' ? source.data
      : protocol === 'responses' && !source ? part.data : null;
    const mime = source?.type === 'base64' ? source.media_type : part.mimeType || part.media_type;
    return typeof data === 'string' && typeof mime === 'string' && /^image\/[a-z0-9.+-]+$/i.test(mime)
      ? { data, mime, replace: (data, mime) => source
          ? { ...part, source: { ...source, media_type: mime, data } }
          : { ...part, [part.mimeType ? 'mimeType' : 'media_type']: mime, data } } : null;
  }
  if (part.type !== 'image_url' && !(protocol === 'responses' && part.type === 'input_image')) return null;
  const url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
  if (typeof url !== 'string') return null;
  const prefix = /^data:(image\/[a-z0-9.+-]+)(?:;[^;,]*)*;base64,/i.exec(url);
  return prefix ? { data: url.slice(prefix[0].length), mime: prefix[1], replace(data, mime) {
    const revised = `data:${mime};base64,${data}`;
    return { ...part, image_url: typeof part.image_url === 'string' ? revised : { ...part.image_url, url: revised } };
  } } : null;
}

function placeholder(info) {
  const source = info ? `tool ${info.name || '(unknown)'}` : 'message attachment';
  let text = `[Historical image omitted. Source: ${source}.`;
  if (info?.path) {
    text += ` Local path: ${JSON.stringify(info.path)}.`;
    if (/(?:^|[._])Read$/.test(info.name)) text += ` Use ${info.name} to read it again if needed.`;
    else if (/(?:^|[._])view_image$/.test(info.name)) text += ` Use ${info.name} to view it again if needed.`;
    else text += ' Read this local file again if needed.';
  } else {
    text += ' No local path is available;';
    text += info ? ' rerun the original tool if needed.' : ' ask the user to attach it again if needed.';
  }
  return text + ']';
}

function scanImages(body, protocol) {
  const images = [], turns = [];
  if (!['anthropic', 'responses', 'chat', 'gemini'].includes(protocol)) return { images, turns };
  const items = protocol === 'responses' ? body?.input : protocol === 'gemini' ? body?.contents : body?.messages;
  if (!Array.isArray(items)) return { images, turns };

  const calls = new Map();
  for (const item of items) {
    if (protocol === 'responses') {
      if ((item?.type === 'function_call' || item?.type === 'custom_tool_call') && item.call_id) {
        calls.set(item.call_id, toolInfo(item.name, item.type === 'custom_tool_call' ? item.input : item.arguments));
      }
    } else if (item?.role === 'assistant') {
      if (protocol === 'anthropic' && Array.isArray(item.content)) {
        for (const part of item.content) {
          if (part?.type === 'tool_use' && part.id) calls.set(part.id, toolInfo(part.name, part.input));
        }
      } else if (protocol === 'chat' && Array.isArray(item.tool_calls)) {
        for (const call of item.tool_calls) {
          if (call?.id && call.type === 'function') {
            calls.set(call.id, toolInfo(call.function?.name, call.function?.arguments));
          }
        }
      }
    }
  }

  const collect = (content, index, info = null) => {
    if (!Array.isArray(content)) return;
    for (let at = 0; at < content.length; at++) {
      const part = content[at];
      if (protocol === 'anthropic' && !info && part?.type === 'tool_result') {
        collect(part.content, index, calls.get(part.tool_use_id) || { name: '', path: '' });
        continue;
      }
      if (protocol === 'gemini' && !info && (part?.functionResponse || part?.function_response)) {
        collect((part.functionResponse || part.function_response).parts, index, { name: '', path: '' });
      }
      const inline = inlineImage(part, protocol, info !== null);
      if (inline?.data) images.push({ content, at, index, info, inline });
    }
  };

  for (let index = 0; index < items.length; index++) {
    const item = items[index];
    if (!item) continue;
    if (protocol === 'gemini') {
      collect(item.parts, index);
      continue;
    }
    if (protocol === 'responses') {
      if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') {
        const content = Array.isArray(item.output) ? item.output : item.output?.content;
        collect(content, index, calls.get(item.call_id) || { name: '', path: '' });
        continue;
      }
      if (item.type !== undefined && item.type !== 'message') continue;
    }
    if (!['user', 'assistant', 'system', 'developer', ...(protocol === 'chat' ? ['tool'] : [])].includes(item.role)) continue;
    const content = item.content;
    // Tool-only user messages continue the current turn. An image-only user
    // message starts a turn just as a text message does. 带 tool_result 的消息即使
    // 还附了文字(Claude Code 会把 system-reminder 塞进同一条用户消息)仍是工具续轮,
    // 不能当新回合把上一轮还在用的图片推进精简窗口。
    const toolResultMessage = protocol === 'anthropic' && Array.isArray(content)
      && content.some(part => part?.type === 'tool_result');
    // Only a real prompt starts a turn: an image-only user item right after a
    // chat tool reply is that turn's screenshot, and bare reminders are noise.
    const prevItem = items[index - 1];
    const toolFollowUp = protocol === 'chat' && prevItem?.role === 'tool'
      && Array.isArray(content) && content.length
      && content.every(part => part?.type === 'image_url' || part?.type === 'input_image');
    if (item.role === 'user' && !toolResultMessage && !toolFollowUp && hasPrompt(content)) {
      turns.push(index);
    }
    collect(content, index, item.role === 'tool'
      ? calls.get(item.tool_call_id) || toolInfo(item.name, null) : null);
  }
  return { images, turns };
}

function slimImages(body, protocol, settings) {
  const stats = { images_total: 0, images_removed: 0, bytes_saved: 0 };
  if (!settings.enabled || protocol === 'gemini') return stats;
  const { images, turns } = scanImages(body, protocol);
  stats.images_total = images.length;
  // Incremental requests may contain only tool outputs. Without a user turn
  // anchor, none of their images are known to belong to completed history.
  if (!turns.length) return stats;
  const floor = turns[Math.max(0, turns.length - settings.keep_last_turns - 1)];
  const newest = images.length - settings.keep_last;
  for (let n = 0; n < images.length; n++) {
    const image = images[n];
    if (image.index >= floor || n >= newest || Buffer.byteLength(image.inline.data, 'utf8') < settings.min_bytes
        || !settings.attachments && !image.info) continue;
    const before = image.content[image.at];
    const after = {
      type: protocol === 'responses' ? 'input_text' : 'text',
      text: placeholder(image.info),
    };
    // 占位文本比原图还大(min_bytes 可以设为 0)时不替换:否则请求反而变大,
    // 统计里还会出现负的"节省字节"。
    const saved = Buffer.byteLength(JSON.stringify(before), 'utf8') - Buffer.byteLength(JSON.stringify(after), 'utf8');
    if (saved <= 0) continue;
    stats.bytes_saved += saved;
    image.content[image.at] = after;
    stats.images_removed++;
  }
  return stats;
}

module.exports = { DEFAULT_SETTINGS, scanImages, slimImages };
