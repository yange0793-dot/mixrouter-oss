'use strict';

const crypto = require('node:crypto');
const { StringDecoder } = require('node:string_decoder');
const { AnthropicStream, SSE_BUFFER_LIMIT } = require('./wire-responses');
const { relayAnthropicStream } = require('./upstream-relay');
const codexTools = require('./codex-tools');

// Tool IDs are always echoed by Anthropic clients. Carry the original Gemini ID
// and signature there so tool continuations also work after a proxy restart.
const CALL_PREFIX = 'toolu_gm_';
const SIGNATURE_PREFIX = 'mixr_gemini_';
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
function decode(value, prefix) {
  if (typeof value !== 'string' || !value.startsWith(prefix)) return null;
  try { return JSON.parse(Buffer.from(value.slice(prefix.length), 'base64url').toString()); }
  catch { return null; }
}
function callId(part) {
  return CALL_PREFIX + encode({
    nonce: crypto.randomBytes(8).toString('hex'),
    ...(part.functionCall.id ? { id: part.functionCall.id } : {}),
    ...(part.thoughtSignature ? { signature: part.thoughtSignature } : {}),
  });
}
const signature = (kind, value) => SIGNATURE_PREFIX + encode({ kind, signature: value });
const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value);

function mediaPart(block) {
  const source = block.source;
  if (!source) return null;
  if (source.type === 'base64' && source.data)
    return { inlineData: { mimeType: source.media_type || 'image/png', data: source.data } };
  if (source.type === 'url' && source.url)
    return { fileData: { mimeType: source.media_type || 'image/jpeg', fileUri: source.url } };
  if (source.type === 'text' && typeof source.data === 'string') return { text: source.data };
  return null;
}

function omitToolPlaceholders(parts) {
  const out = [];
  let textStart = 0;
  for (const part of parts) {
    if (part.functionCall && out.slice(textStart).map(p => p.text).join('').trim() === '...')
      out.length = textStart;
    out.push(part);
    if (typeof part.text !== 'string' || part.thought || part.thoughtSignature) textStart = out.length;
  }
  return out;
}

function anthropicToGemini(body, { stats } = {}) {
  const out = { contents: [] };
  const system = typeof body.system === 'string' ? [{ text: body.system }]
    : (Array.isArray(body.system) ? body.system : []).filter(p => p?.type === 'text').map(p => ({ text: p.text }));
  if (system.length) out.systemInstruction = { parts: system };
  const calls = new Map();
  const messages = Array.isArray(body.messages) ? body.messages : [];
  for (const message of messages) {
    for (const block of Array.isArray(message?.content) ? message.content : []) {
      if (block?.type === 'tool_use') calls.set(block.id, block);
    }
  }
  let textSignature = '';
  for (const message of messages) {
    if (!message) continue;
    const role = message.role === 'assistant' ? 'model' : 'user';
    if (role !== 'model') textSignature = '';
    const blocks = typeof message.content === 'string' ? [{ type: 'text', text: message.content }]
      : Array.isArray(message.content) ? message.content : [];
    const parts = [];
    for (const block of blocks) {
      if (!block) continue;
      if (block.type === 'thinking') {
        if (stats) stats.think = (stats.think || 0) + 1;
        const saved = decode(block.signature, SIGNATURE_PREFIX);
        if (saved?.kind === 'text') textSignature = saved.signature;
        else if (saved?.kind === 'empty') parts.push({ text: '', thoughtSignature: saved.signature });
        else if (saved?.kind === 'thought') {
          parts.push({ text: block.thinking || '', thought: true, thoughtSignature: saved.signature });
          if (stats) stats.reasoning = (stats.reasoning || 0) + 1;
        }
      } else if (block.type === 'text') {
        parts.push({ text: block.text || '', ...(textSignature ? { thoughtSignature: textSignature } : {}) });
        textSignature = '';
      } else if (block.type === 'image' || block.type === 'document') {
        const media = mediaPart(block);
        if (media) parts.push(media);
      } else if (block.type === 'tool_use') {
        const saved = decode(block.id, CALL_PREFIX);
        parts.push({
          functionCall: { name: block.name, args: block.input || {}, ...(saved?.id ? { id: saved.id } : {}) },
          ...(saved?.signature ? { thoughtSignature: saved.signature } : {}),
        });
      } else if (block.type === 'tool_result') {
        const call = calls.get(block.tool_use_id);
        const saved = decode(block.tool_use_id, CALL_PREFIX);
        const result = typeof block.content === 'string' ? [{ type: 'text', text: block.content }]
          : Array.isArray(block.content) ? block.content : [];
        const text = result.map(p => p?.type === 'text' ? p.text : p?.type === 'tool_reference' ? p.tool_name : '')
          .filter(Boolean).join('\n');
        const response = {
          name: call?.name || block.tool_use_id,
          ...(saved?.id ? { id: saved.id } : {}),
          response: { [block.is_error ? 'error' : 'output']: text },
        };
        const media = result.filter(p => p?.type === 'image' || p?.type === 'document').map(mediaPart).filter(Boolean);
        // Gateways may ignore media nested inside functionResponse.parts.
        parts.push({ functionResponse: response }, ...media);
      }
    }
    if (!parts.length) continue;
    const previous = out.contents.at(-1);
    if (previous?.role === role) previous.parts.push(...parts);
    else out.contents.push({ role, parts });
  }
  for (const content of out.contents) {
    if (content.role === 'model') content.parts = omitToolPlaceholders(content.parts);
  }
  const functions = (Array.isArray(body.tools) ? body.tools : []).filter(t => t?.name && t.input_schema).map(t => ({
    name: t.name, description: t.description || '',
    parametersJsonSchema: t.input_schema,
  }));
  if (functions.length) {
    out.tools = [{ functionDeclarations: functions }];
    const choice = body.tool_choice;
    if (choice) {
      out.toolConfig = { functionCallingConfig: {
        mode: choice.type === 'none' ? 'NONE' : ['any', 'tool'].includes(choice.type) ? 'ANY' : 'AUTO',
        ...(choice.type === 'tool' && choice.name ? { allowedFunctionNames: [choice.name] } : {}),
      } };
    }
  }
  const config = {};
  if (Number.isFinite(body.max_tokens)) config.maxOutputTokens = body.max_tokens;
  if (Number.isFinite(body.temperature)) config.temperature = body.temperature;
  if (Number.isFinite(body.top_p)) config.topP = body.top_p;
  if (Number.isFinite(body.top_k)) config.topK = body.top_k;
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length) config.stopSequences = body.stop_sequences;
  if (body.output_config?.format?.type === 'json_schema') {
    config.responseMimeType = 'application/json';
    config.responseJsonSchema = body.output_config.format.schema;
  }
  const effort = body.output_config?.effort;
  if (['low', 'medium', 'high', 'xhigh', 'max'].includes(effort)) {
    const level = effort === 'max' ? 'xhigh' : effort;
    config.thinkingConfig = { thinkingLevel: level, includeThoughts: true };
    if (stats) stats.effort = level;
  }
  if (Object.keys(config).length) out.generationConfig = config;
  return out;
}

function usageOf(usage = {}) {
  if (!isObject(usage)) usage = {};
  const cached = Number(usage.cachedContentTokenCount) || 0;
  return {
    input_tokens: Math.max(0, (Number(usage.promptTokenCount) || 0) - cached),
    output_tokens: (Number(usage.candidatesTokenCount) || 0) + (Number(usage.thoughtsTokenCount) || 0),
    ...(cached ? { cache_read_input_tokens: cached } : {}),
  };
}

function geminiErrorOf(json, { partial = false } = {}) {
  if (!isObject(json) || (json.candidates !== undefined && !Array.isArray(json.candidates)))
    return { type: 'api_error', message: 'Gemini returned malformed response candidates' };
  if (json?.error) return { type: 'api_error', message: json.error.message || String(json.error) };
  if (json?.promptFeedback?.blockReason)
    return { type: 'api_error', message: `Gemini blocked prompt: ${json.promptFeedback.blockReason}` };
  const candidate = json?.candidates?.[0];
  if (json.candidates?.length && (!isObject(candidate)
    || (candidate.content !== undefined && !isObject(candidate.content))
    || (candidate.content?.parts !== undefined && !Array.isArray(candidate.content.parts))))
    return { type: 'api_error', message: 'Gemini returned malformed response content' };
  const reason = candidate?.finishReason;
  if (reason && !['STOP', 'MAX_TOKENS'].includes(reason))
    return { type: 'api_error', message: `Gemini ${reason}${candidate.finishMessage ? ': ' + candidate.finishMessage : ''}` };
  for (const part of candidate?.content?.parts || []) {
    if (!isObject(part))
      return { type: 'api_error', message: 'Gemini returned malformed response part' };
    if (part.functionCall && (!part.functionCall.name || !isObject(part.functionCall.args ?? {})))
      return { type: 'api_error', message: 'Gemini returned invalid function call arguments' };
  }
  if (!partial && !reason) return { type: 'api_error', message: 'Gemini response has no finishReason' };
  return null;
}

function responseImagePart(block, provider) {
  if (provider?.drop_images) return { text: '[图片:该渠道按配置丢弃图片,模型看不到它]' };
  const image = block?.image_url;
  const url = typeof image === 'string' ? image : image?.url;
  if (typeof url !== 'string' || !url) return null;
  const data = /^data:([^;,]+);base64,(.+)$/i.exec(url);
  return data
    ? { inlineData: { mimeType: data[1], data: data[2] } }
    : { fileData: { mimeType: 'image/jpeg', fileUri: url } };
}

function responseText(value) {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  return value.map(part => typeof part === 'string' ? part
    : ['input_text', 'output_text', 'text'].includes(part?.type) ? part.text || '' : '')
    .filter(Boolean).join('\n');
}

function geminiArguments(value) {
  if (isObject(value)) return value;
  try {
    const parsed = JSON.parse(typeof value === 'string' ? value : '{}');
    return isObject(parsed) ? parsed : {};
  } catch { return {}; }
}

// Codex keeps speaking Responses. Only the routed upstream request becomes Gemini.
function responsesToGemini(body, { provider, stats } = {}) {
  const out = { contents: [] };
  const systemParts = [];
  const calls = new Map();
  const tools = Array.isArray(body.tools) ? body.tools : [];
  const book = codexTools.registry(tools);
  const pendingTextSignatures = [];
  if (typeof body.instructions === 'string' && body.instructions) systemParts.push({ text: body.instructions });

  const append = (role, parts) => {
    if (!parts.length) return;
    const previous = out.contents.at(-1);
    if (previous?.role === role) previous.parts.push(...parts);
    else out.contents.push({ role, parts });
  };
  const messageParts = (content, role) => {
    const input = typeof content === 'string' ? [{ type: 'input_text', text: content }]
      : Array.isArray(content) ? content : [];
    const parts = [];
    for (const block of input) {
      if (!block) continue;
      if (typeof block === 'string') {
        parts.push({ text: block });
      } else if (['input_text', 'output_text', 'text'].includes(block.type)) {
        const part = { text: block.text || '' };
        if (role === 'model' && pendingTextSignatures.length) part.thoughtSignature = pendingTextSignatures.shift();
        parts.push(part);
      } else if (block.type === 'input_image' || block.type === 'image_url') {
        const part = responseImagePart(block, provider);
        if (part) parts.push(part);
      }
    }
    return parts;
  };

  const input = Array.isArray(body.input) ? body.input
    : typeof body.input === 'string' ? [{ type: 'message', role: 'user', content: body.input }] : [];
  for (const item of input) {
    if (typeof item === 'string') {
      append('user', [{ text: item }]);
      continue;
    }
    if (!isObject(item)) continue;
    const type = item.type || (item.role ? 'message' : '');
    if (type === 'message') {
      const roleName = item.role || 'user';
      const parts = messageParts(item.content, roleName === 'assistant' ? 'model' : 'user');
      if (roleName === 'system' || roleName === 'developer') {
        systemParts.push(...parts.filter(part => typeof part.text === 'string'));
      } else {
        append(roleName === 'assistant' ? 'model' : 'user', parts);
      }
    } else if (type === 'reasoning' || type === 'reasoning_summary') {
      const text = codexTools.reasoningText(item);
      const saved = decode(item.encrypted_content, SIGNATURE_PREFIX);
      if (saved?.kind === 'text') pendingTextSignatures.push(saved.signature);
      else if (saved?.kind === 'thought') {
        append('model', [{ text, thought: true, thoughtSignature: saved.signature }]);
      } else if (saved?.kind === 'empty') {
        append('model', [{ text: '', thoughtSignature: saved.signature }]);
      } else if (text) {
        if (stats) stats.reasoning = (stats.reasoning || 0) + 1;
        append('model', [{ text, thought: true }]);
      }
    } else if (type === 'function_call' || type === 'custom_tool_call') {
      const saved = decode(item.call_id || item.id, CALL_PREFIX);
      const name = item.name || '';
      const spec = book.byIdentity.get(JSON.stringify([item.namespace || '', name]));
      const callName = spec?.chatName || name;
      const args = type === 'custom_tool_call' ? { input: item.input || '' } : geminiArguments(item.arguments);
      calls.set(item.call_id || item.id, { name: callName, saved });
      append('model', [{
        functionCall: { name: callName, args, ...(saved?.id ? { id: saved.id } : {}) },
        ...(saved?.signature ? { thoughtSignature: saved.signature } : {}),
      }]);
    } else if (type === 'function_call_output' || type === 'custom_tool_call_output') {
      const callIdValue = item.call_id || '';
      const call = calls.get(callIdValue);
      const saved = decode(callIdValue, CALL_PREFIX);
      const response = { name: call?.name || callIdValue, ...(saved?.id ? { id: saved.id } : {}),
        response: { output: responseText(item.output) } };
      const media = Array.isArray(item.output) ? item.output
        .filter(part => part?.type === 'input_image' || part?.type === 'image_url')
        .map(part => responseImagePart(part, provider)).filter(Boolean) : [];
      if (media.length) response.parts = media;
      append('user', [{ functionResponse: response }]);
    }
  }

  if (systemParts.length) out.systemInstruction = { parts: systemParts };
  if (!out.contents.length) out.contents.push({ role: 'user', parts: [{ text: '(empty request)' }] });
  const declarations = codexTools.definitions(book).map(tool => ({
    name: tool.function.name, description: tool.function.description || '',
    parametersJsonSchema: tool.function.parameters,
  }));
  if (declarations.length) {
    out.tools = [{ functionDeclarations: declarations }];
    const choice = body.tool_choice;
    if (choice != null) {
      const required = choice === 'required' || choice?.type === 'any';
      const none = choice === 'none' || choice?.type === 'none';
      const named = choice && typeof choice === 'object'
        && ['function', 'custom'].includes(choice.type) && choice.name
        ? book.byIdentity.get(JSON.stringify([choice.namespace || '', choice.name]))?.chatName || choice.name : '';
      out.toolConfig = { functionCallingConfig: {
        mode: none ? 'NONE' : required || named ? 'ANY' : 'AUTO',
        ...(named ? { allowedFunctionNames: [named] } : {}),
      } };
    }
  }
  const config = {};
  if (Number.isFinite(body.max_output_tokens)) config.maxOutputTokens = body.max_output_tokens;
  if (Number.isFinite(body.temperature)) config.temperature = body.temperature;
  if (Number.isFinite(body.top_p)) config.topP = body.top_p;
  if (Number.isFinite(body.top_k)) config.topK = body.top_k;
  if (Array.isArray(body.stop)) config.stopSequences = body.stop;
  if (body.text?.format?.type === 'json_object') config.responseMimeType = 'application/json';
  if (body.text?.format?.type === 'json_schema') {
    config.responseMimeType = 'application/json';
    config.responseJsonSchema = body.text.format.schema;
  }
  const effort = body.reasoning?.effort;
  if (['minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(effort)) {
    const level = effort === 'max' ? 'XHIGH' : effort.toUpperCase();
    config.thinkingConfig = { thinkingLevel: level, includeThoughts: true };
    if (stats) stats.effort = level;
  }
  if (Object.keys(config).length) out.generationConfig = config;
  return out;
}

const responseUsageOf = usage => {
  const prompt = Number(usage?.promptTokenCount) || 0;
  const cached = Number(usage?.cachedContentTokenCount) || 0;
  const thoughts = Number(usage?.thoughtsTokenCount) || 0;
  const output = (Number(usage?.candidatesTokenCount) || 0) + thoughts;
  return {
    input_tokens: prompt, output_tokens: output,
    total_tokens: Number(usage?.totalTokenCount) || prompt + output,
    input_tokens_details: { cached_tokens: cached },
    output_tokens_details: { reasoning_tokens: thoughts },
  };
};

function geminiToResponses(json, model, request = {}) {
  const candidate = json.candidates?.[0] || {};
  const output = [];
  const book = codexTools.registry(request.tools);
  const addReasoning = (text, thoughtSignature, kind = 'thought') => {
    output.push({
      type: 'reasoning', id: `rs_${crypto.randomBytes(8).toString('hex')}`,
      summary: text ? [{ type: 'summary_text', text }] : [],
      ...(thoughtSignature ? { encrypted_content: signature(kind, thoughtSignature) } : {}),
    });
  };
  for (const part of candidate.content?.parts || []) {
    if (part.functionCall) {
      const call = codexTools.callFromChat({
        id: callId(part), function: {
          name: part.functionCall.name,
          arguments: JSON.stringify(part.functionCall.args || {}),
        },
      }, book, `fc_${crypto.randomBytes(8).toString('hex')}`);
      output.push(call);
    } else if (part.thought) {
      addReasoning(part.text || '', part.thoughtSignature, 'thought');
    } else {
      if (part.thoughtSignature) addReasoning('', part.thoughtSignature, part.text ? 'text' : 'empty');
      if (typeof part.text === 'string' && part.text) output.push({
        type: 'message', id: `msg_${crypto.randomBytes(8).toString('hex')}`,
        role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text: part.text, annotations: [] }],
      });
    }
  }
  const incomplete = candidate.finishReason === 'MAX_TOKENS';
  return {
    id: `resp_${crypto.randomBytes(12).toString('hex')}`, object: 'response',
    status: incomplete ? 'incomplete' : 'completed', model: json.modelVersion || model, output,
    usage: responseUsageOf(json.usageMetadata),
    ...(incomplete ? { incomplete_details: { reason: 'max_output_tokens' } } : {}),
  };
}

function relayGeminiResponsesStream(upRes, res, model, {
  headers = {}, streaming = true, tools = [], onCommit = null, onUpstreamModel = null,
} = {}) {
  return new Promise(resolve => {
    const decoder = new StringDecoder('utf8');
    const book = codexTools.registry(tools);
    const responseId = `resp_${crypto.randomBytes(12).toString('hex')}`;
    let buffer = '', sequence = 0, nextIndex = 0, started = false, committed = false, settled = false;
    let usage = null, upstreamModel = '', finishReason = '', textItem = null, textValue = '';
    const output = [], pending = [];
    const write = event => {
      const frame = `data: ${JSON.stringify({ ...event, sequence_number: sequence++ })}\n\n`;
      if (!streaming) return;
      if (committed) {
        try { if (!res.destroyed && !res.writableEnded) res.write(frame); } catch {}
      } else pending.push(frame);
    };
    const commit = () => {
      if (committed || !streaming) return;
      committed = true;
      try {
        if (!res.headersSent) res.writeHead(200, {
          ...headers, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive',
        });
        if (onCommit) onCommit();
        for (const frame of pending) res.write(frame);
      } catch {}
      pending.length = 0;
    };
    const start = () => {
      if (started) return;
      started = true;
      const initial = { id: responseId, object: 'response', status: 'in_progress', model, output: [] };
      write({ type: 'response.created', response: initial });
      write({ type: 'response.in_progress', response: initial });
    };
    const allocate = item => {
      const index = nextIndex++;
      output[index] = item;
      return index;
    };
    const addText = text => {
      if (!text) return;
      start();
      if (!textItem) {
        const item = { type: 'message', id: `msg_${crypto.randomBytes(8).toString('hex')}`,
          role: 'assistant', status: 'in_progress', content: [] };
        const index = allocate(item);
        const part = { type: 'output_text', text: '', annotations: [] };
        item.content.push(part);
        textItem = { item, part, index };
        write({ type: 'response.output_item.added', output_index: index, item: { ...item, content: [] } });
        write({ type: 'response.content_part.added', item_id: item.id, output_index: index,
          content_index: 0, part });
      }
      textValue += text;
      write({ type: 'response.output_text.delta', item_id: textItem.item.id,
        output_index: textItem.index, content_index: 0, delta: text });
      if (streaming) commit();
    };
    const addReasoning = (text, thoughtSignature, kind = 'thought') => {
      start();
      const id = `rs_${crypto.randomBytes(8).toString('hex')}`;
      const index = allocate({ type: 'reasoning', id, summary: [], ...(thoughtSignature
        ? { encrypted_content: signature(kind, thoughtSignature) } : {}) });
      const part = { type: 'summary_text', text: '' };
      const item = output[index];
      item.summary.push(part);
      write({ type: 'response.output_item.added', output_index: index, item: { ...item, summary: [] } });
      write({ type: 'response.reasoning_summary_part.added', item_id: id, output_index: index,
        summary_index: 0, part });
      if (text) {
        part.text = text;
        write({ type: 'response.reasoning_summary_text.delta', item_id: id, output_index: index,
          summary_index: 0, delta: text });
        if (streaming) commit();
      }
      write({ type: 'response.reasoning_summary_text.done', item_id: id, output_index: index,
        summary_index: 0, text });
      write({ type: 'response.reasoning_summary_part.done', item_id: id, output_index: index,
        summary_index: 0, part });
      write({ type: 'response.output_item.done', output_index: index, item });
    };
    const addTool = part => {
      start();
      const call = codexTools.callFromChat({
        id: callId(part),
        function: { name: part.functionCall.name, arguments: JSON.stringify(part.functionCall.args || {}) },
      }, book, `fc_${crypto.randomBytes(8).toString('hex')}`);
      const index = allocate(call);
      const custom = call.type === 'custom_tool_call';
      const field = custom ? 'input' : 'arguments';
      const eventName = custom ? 'custom_tool_call_input' : 'function_call_arguments';
      const value = call[field];
      write({ type: 'response.output_item.added', output_index: index,
        item: { ...call, status: 'in_progress', [field]: '' } });
      if (value) write({ type: `response.${eventName}.delta`, item_id: call.id, output_index: index, delta: value });
      write({ type: `response.${eventName}.done`, item_id: call.id, output_index: index, [field]: value });
      write({ type: 'response.output_item.done', output_index: index, item: call });
      if (streaming) commit();
    };
    const closeText = status => {
      if (!textItem) return;
      const { item, part, index } = textItem;
      part.text = textValue;
      item.status = status;
      write({ type: 'response.output_text.done', item_id: item.id, output_index: index, content_index: 0, text: textValue });
      write({ type: 'response.content_part.done', item_id: item.id, output_index: index, content_index: 0, part });
      write({ type: 'response.output_item.done', output_index: index, item });
      textItem = null;
      textValue = '';
    };
    const makeResponse = status => ({
      id: responseId, object: 'response', status, model,
      output: output.filter(Boolean), usage: responseUsageOf(usage),
      ...(status === 'incomplete' ? { incomplete_details: { reason: 'max_output_tokens' } } : {}),
    });
    const settle = (result, endResponse = true) => {
      if (settled) return;
      settled = true;
      try { upRes.destroy(); } catch {}
      resolve({ ...result, usage: responseUsageOf(usage), rawUsage: usage, model: upstreamModel || '', committed });
      if (endResponse && !res.writableEnded && !res.destroyed) { try { res.end(); } catch {} }
    };
    const fail = message => {
      if (settled) return;
      const error = { type: 'upstream_error', code: 'gemini_error', message: String(message || 'Gemini 上游响应无效').slice(0, 400) };
      if (!streaming || !committed) {
        pending.length = 0;
        if (!res.headersSent && !res.destroyed) {
          try {
            res.writeHead(502, { ...headers, 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error }));
          } catch {}
        }
      } else {
        const response = { ...makeResponse('failed'), error };
        write({ type: 'response.failed', response });
      }
      settle({ aborted: true, error, response: makeResponse('failed') }, !res.writableEnded);
    };
    const finish = () => {
      if (settled || !finishReason) return;
      const status = finishReason === 'MAX_TOKENS' ? 'incomplete' : 'completed';
      closeText(status === 'completed' ? 'completed' : 'incomplete');
      const response = makeResponse(status);
      start();
      if (!streaming) {
        try {
          res.writeHead(200, { ...headers, 'Content-Type': 'application/json' });
          res.end(JSON.stringify(response));
        } catch {}
      } else {
        commit();
        write({ type: `response.${status}`, response });
      }
      settle({ aborted: false, response }, false);
      try { if (streaming && !res.writableEnded && !res.destroyed) res.end(); } catch {}
    };
    const handle = frame => {
      const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:'))
        .map(line => line.slice(5).trimStart()).join('\n');
      if (!data || data === '[DONE]') return;
      let json;
      try { json = JSON.parse(data); } catch { return fail('Gemini 返回了无效的 SSE JSON'); }
      const error = geminiErrorOf(json, { partial: true });
      if (error) return fail(error.message);
      if (json.modelVersion) {
        upstreamModel = json.modelVersion;
        if (onUpstreamModel) onUpstreamModel(json.modelVersion);
      }
      if (json.usageMetadata) usage = json.usageMetadata;
      start();
      for (const part of json.candidates?.[0]?.content?.parts || []) {
        if (part.functionCall || part.thought || part.thoughtSignature) closeText('completed');
        if (part.functionCall) {
          try { addTool(part); } catch (error) { return fail(error.message); }
        } else if (part.thought) addReasoning(part.text || '', part.thoughtSignature, 'thought');
        else {
          if (part.thoughtSignature) addReasoning('', part.thoughtSignature, part.text ? 'text' : 'empty');
          if (typeof part.text === 'string') addText(part.text);
          if (part.thoughtSignature) closeText('completed');
        }
      }
      const reason = json.candidates?.[0]?.finishReason;
      if (reason) { finishReason = reason; finish(); }
    };
    upRes.on('data', chunk => {
      if (settled) return;
      buffer += decoder.write(chunk);
      let boundary;
      while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
        const frame = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + boundary[0].length);
        handle(frame);
        if (settled) return;
      }
      if (buffer.length > SSE_BUFFER_LIMIT) fail('Gemini SSE 事件超过缓冲上限');
    });
    upRes.on('end', () => {
      if (settled) return;
      buffer += decoder.end();
      if (buffer.trim()) handle(buffer);
      if (settled) return;
      if (finishReason) return finish();
      const error = 'Gemini 流在终态前结束';
      if (!committed) settle({ retryable: true, aborted: true, error: { message: error } }, false);
      else {
        const response = { ...makeResponse('failed'), error: { message: error, type: 'upstream_error', code: 'stream_aborted' } };
        write({ type: 'response.failed', response });
        settle({ aborted: true, error: response.error, response }, true);
      }
    });
    upRes.on('close', () => {
      if (settled) return;
      const error = 'Gemini 上游连接中断';
      if (!committed) settle({ retryable: true, aborted: true, error: { message: error } }, false);
      else {
        const response = { ...makeResponse('failed'), error: { message: error, type: 'upstream_error', code: 'stream_aborted' } };
        write({ type: 'response.failed', response });
        settle({ aborted: true, error: response.error, response }, true);
      }
    });
    upRes.on('error', error => {
      if (!settled) fail(error.message || 'Gemini 上游连接错误');
    });
  });
}

function blocksOf(part) {
  if (part.functionCall) return [{ type: 'tool_use', id: callId(part), name: part.functionCall.name, input: part.functionCall.args || {} }];
  if (part.thought) return [{
    type: 'thinking', thinking: part.text || '',
    signature: part.thoughtSignature ? signature('thought', part.thoughtSignature) : '',
  }];
  const blocks = [];
  if (part.thoughtSignature) blocks.push({
    type: 'thinking', thinking: '',
    signature: signature(part.text ? 'text' : 'empty', part.thoughtSignature),
  });
  if (typeof part.text === 'string' && part.text) blocks.push({ type: 'text', text: part.text });
  return blocks;
}

function geminiToAnthropic(json, model) {
  const candidate = json.candidates?.[0] || {};
  const content = omitToolPlaceholders(candidate.content?.parts || []).flatMap(blocksOf);
  return {
    id: `msg_${crypto.randomBytes(12).toString('hex')}`, type: 'message', role: 'assistant',
    model: json.modelVersion || model, content,
    stop_reason: candidate.finishReason === 'MAX_TOKENS' ? 'max_tokens'
      : content.some(b => b.type === 'tool_use') ? 'tool_use' : 'end_turn',
    stop_sequence: null, usage: usageOf(json.usageMetadata),
  };
}

// Some gateways send the function name and arguments in separate SSE frames.
function relayGeminiStream(upRes, res, model, options = {}) {
  let conv, buffer = '', serial = 0, lastWasText = false, pendingTool = null, argumentJson = null;
  let pendingText = '';
  const emit = block => {
    let visible = false;
    if (block.type === 'tool_use') {
      const key = `g${serial++}`;
      const tool = conv.toolState(key);
      tool.id = block.id; tool.name = block.name; tool.args = JSON.stringify(block.input);
      conv.emitTool(key);
      visible = true;
    } else if (block.type === 'thinking') {
      if (block.signature) {
        const key = `g${serial++}`;
        conv.openBlock(key, 'thinking');
        if (block.thinking) {
          conv.send('content_block_delta', {
            type: 'content_block_delta', index: conv.index, delta: { type: 'thinking_delta', thinking: block.thinking },
          });
          visible = true;
        }
        conv.send('content_block_delta', {
          type: 'content_block_delta', index: conv.index, delta: { type: 'signature_delta', signature: block.signature },
        });
        conv.closeBlock();
      } else {
        conv.thinkingBlock('gemini_thinking');
        if (block.thinking) {
          conv.send('content_block_delta', {
            type: 'content_block_delta', index: conv.index, delta: { type: 'thinking_delta', thinking: block.thinking },
          });
          visible = true;
        }
      }
    } else {
      conv.textBlock('gemini_text');
      if (block.text) {
        conv.send('content_block_delta', {
          type: 'content_block_delta', index: conv.index, delta: { type: 'text_delta', text: block.text },
        });
        visible = true;
      }
    }
    // Signature-only thoughts are replay metadata, not visible progress; keep the stream retryable.
    if (visible) conv.maybeCommit();
  };
  const flushText = (beforeTool = false) => {
    const text = pendingText;
    pendingText = '';
    if (text && !(beforeTool && text.trim() === '...')) {
      emit({ type: 'text', text });
      lastWasText = true;
    }
  };
  const flushTool = () => {
    if (!pendingTool) return true;
    if (argumentJson !== null) {
      let args;
      try { args = JSON.parse(argumentJson); } catch {}
      if (!isObject(args)) {
        conv.finishTerminal('failed', { message: 'Gemini returned incomplete streamed function arguments' });
        return false;
      }
      pendingTool.functionCall.args = args;
    }
    for (const block of blocksOf(pendingTool)) emit(block);
    pendingTool = null;
    argumentJson = null;
    lastWasText = false;
    return true;
  };
  const handle = frame => {
    const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
    if (!data || data === '[DONE]') return;
    let json;
    try { json = JSON.parse(data); }
    catch { conv.abort('Gemini returned malformed SSE JSON'); return; }
    const continuations = new Set();
    let toolName = pendingTool?.functionCall.name;
    const frameParts = json?.candidates?.[0]?.content?.parts;
    for (const part of Array.isArray(frameParts) ? frameParts : []) {
      if (!isObject(part?.functionCall)) { toolName = ''; continue; }
      if (part.functionCall.name) toolName = part.functionCall.name;
      else if (toolName) {
        part.functionCall.name = toolName;
        continuations.add(part);
      }
    }
    const error = geminiErrorOf(json, { partial: true });
    if (error) { flushText(); conv.finishTerminal('failed', { message: error.message }); return; }
    if (json.modelVersion) conv.reportModel(json.modelVersion);
    if (json.usageMetadata) conv.usage = json.usageMetadata;
    const candidate = json.candidates?.[0];
    const parts = candidate?.content?.parts || [];
    for (const [index, part] of parts.entries()) {
      if (part.functionCall) {
        flushText(true);
        if (continuations.has(part)) {
          const args = part.functionCall.args;
          const schema = options.tools?.find(tool => tool.name === pendingTool.functionCall.name)?.input_schema;
          const jsonFragment = isObject(args) && Object.keys(args).length === 1
            && typeof args.arguments === 'string' && !schema?.properties?.arguments
            && (argumentJson !== null || args.arguments.trimStart().startsWith('{'));
          if (jsonFragment) argumentJson = (argumentJson ?? '') + args.arguments;
          pendingTool = {
            ...pendingTool, ...part,
            functionCall: {
              ...pendingTool.functionCall, ...part.functionCall,
              args: { ...pendingTool.functionCall.args, ...(jsonFragment ? {} : args) },
            },
          };
        } else {
          if (!flushTool()) return;
          pendingTool = part;
        }
        continue;
      }
      if (!flushTool()) return;
      // Some gateways send "..." before a tool. Wait for the next part before showing it.
      if (!lastWasText && !part.thought && !part.thoughtSignature && typeof part.text === 'string') {
        const text = pendingText + part.text;
        if ('...\n\n'.startsWith(text) || '...\r\n\r\n'.startsWith(text)) {
          pendingText = text;
          continue;
        }
      }
      flushText();
      // A detached signature at the end of a text-only reply is not a thought.
      // Claude Code prints the last block, so an empty thinking block hides the answer.
      if (lastWasText && !conv.toolCount && candidate.finishReason === 'STOP' && index === parts.length - 1
        && part.text === '' && part.thoughtSignature && !part.thought && !part.functionCall) continue;
      for (const block of blocksOf(part)) {
        emit(block);
        lastWasText = block.type === 'text';
      }
    }
    if (candidate?.finishReason) {
      flushText();
      if (!flushTool()) return;
      conv.finishTerminal(candidate.finishReason === 'MAX_TOKENS' ? 'incomplete' : 'completed', {
        reason: candidate.finishReason === 'MAX_TOKENS' ? 'max_output_tokens' : '',
      });
    }
  };
  return relayAnthropicStream(upRes, res, model, {
    ...options, toUsage: usageOf,
    terminalError: raw => {
      try { return geminiErrorOf(JSON.parse(raw), { partial: true })?.message || null; }
      catch { return null; }
    },
    makeStream: (target, name, hooks) => {
      // Signed Gemini calls must be replayed with their original arguments.
      conv = new AnthropicStream(target, name, { ...hooks, usageOf, onUpstreamModel: options.onUpstreamModel });
      const flushInterrupted = () => { if (!conv.finished) flushText(); };
      upRes.once('close', flushInterrupted);
      upRes.once('error', flushInterrupted);
      return conv;
    },
    onText: (_, text) => {
      buffer += text;
      let match;
      while ((match = /\r?\n\r?\n/.exec(buffer))) {
        const frame = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        handle(frame);
        if (conv.finished) return;
      }
      if (buffer.length > SSE_BUFFER_LIMIT) conv.abort('Gemini SSE frame exceeds buffer limit');
    },
    onEnd: () => {
      if (buffer.trim()) handle(buffer);
      if (!conv.finished) {
        flushText();
        conv.abort('Gemini stream ended without finishReason');
      }
    },
  });
}

module.exports = {
  anthropicToGemini, responsesToGemini, geminiToAnthropic, geminiToResponses,
  geminiErrorOf, relayGeminiStream, relayGeminiResponsesStream, usageOf, responseUsageOf,
};
