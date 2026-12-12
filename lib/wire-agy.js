'use strict';

const { StringDecoder } = require('node:string_decoder');
const { PassThrough } = require('node:stream');
const { isObject } = require('./validation');
const chat = require('./wire-chat');
const responses = require('./wire-responses');
const { bufferText } = require('./upstream-collect');
const { hasUsage, hasUsageInResponse } = require('./observability/upstream-usage');
const { rememberUpstreamModel, rememberUpstreamModelFromJson } = require('./observability/upstream-model');
const { upstreamErrorText } = require('./upstream-error-text');
const { errBodyText, errLineOrPlaceholder } = require('./observability/err-text');

const list = value => Array.isArray(value) ? value : [];
const field = (value, camel, snake) => value?.[camel] ?? value?.[snake];
const textBlock = text => ({ type: 'text', text });
const levels = ['low', 'medium', 'high', 'xhigh', 'max'];
const SIGNATURE_PREFIX = 'mixr-anthropic:';
const encodeSignature = signature => Buffer.from(SIGNATURE_PREFIX + signature).toString('base64');
function decodeSignature(part) {
  const value = field(part, 'thoughtSignature', 'thought_signature');
  const decoded = typeof value === 'string' ? Buffer.from(value, 'base64').toString() : '';
  return decoded.startsWith(SIGNATURE_PREFIX) ? decoded.slice(SIGNATURE_PREFIX.length) : '';
}

function imageBlock(part) {
  const inline = field(part, 'inlineData', 'inline_data');
  const file = field(part, 'fileData', 'file_data');
  const mime = field(inline || file, 'mimeType', 'mime_type');
  if (mime && (typeof mime !== 'string' || !mime.startsWith('image/'))) return null;
  if (typeof inline?.data === 'string' && inline.data) {
    return { type: 'image', source: { type: 'base64', media_type: mime || 'image/png', data: inline.data } };
  }
  const url = field(file, 'fileUri', 'file_uri');
  if (typeof url === 'string' && /^https?:\/\//i.test(url)) return { type: 'image', source: { type: 'url', url } };
  return null;
}

// Gemini's Schema uses OpenAPI enum spellings and nests schemas under these keys.
// JSON property names and values in enum/default/examples are left verbatim.
function jsonSchema(schema, closed = false) {
  if (!isObject(schema)) return schema;
  const { propertyOrdering, nullable, ...out } = schema;
  if (typeof out.type === 'string') out.type = out.type.toLowerCase();
  if (nullable && typeof out.type === 'string') out.type = [out.type, 'null'];
  for (const key of ['properties', 'patternProperties', '$defs', 'definitions']) {
    if (isObject(out[key])) out[key] = Object.fromEntries(Object.entries(out[key])
      .map(([name, value]) => [name, jsonSchema(value, closed)]));
  }
  for (const key of ['anyOf', 'allOf', 'oneOf', 'prefixItems']) {
    if (Array.isArray(out[key])) out[key] = out[key].map(value => jsonSchema(value, closed));
  }
  for (const key of ['items', 'additionalProperties', 'not']) {
    if (isObject(out[key])) out[key] = jsonSchema(out[key], closed);
  }
  if (closed && (out.type === 'object' || out.type?.includes('object') || out.properties)
      && out.additionalProperties === undefined) out.additionalProperties = false;
  return out;
}

function toolResult(response, id) {
  const value = response.response;
  const keys = isObject(value) ? Object.keys(value) : [];
  const simple = keys.length === 1 && ['output', 'result', 'error'].includes(keys[0]);
  const payload = simple ? value[keys[0]] : value;
  const text = typeof payload === 'string' ? payload : payload == null ? '' : JSON.stringify(payload);
  const extra = list(response.parts).flatMap(part => {
    if (typeof part?.text === 'string' && part.text) return [textBlock(part.text)];
    const image = imageBlock(part);
    return image ? [image] : [];
  });
  const isError = field(response, 'isError', 'is_error') === true || (isObject(value) && Object.hasOwn(value, 'error'));
  return { type: 'tool_result', tool_use_id: id, content: extra.length ? [...(text ? [textBlock(text)] : []), ...extra] : text,
    ...(isError ? { is_error: true } : {}) };
}

function historyOf(contents, wire) {
  const messages = [];
  const reserved = new Set(contents.flatMap(turn => list(turn?.parts).flatMap(part => {
    const id = field(part, 'functionCall', 'function_call')?.id;
    return typeof id === 'string' && id ? [id] : [];
  })));
  let pending = [], nextId = 0;
  for (const turn of contents) {
    // agy sends read_file results with role=model. A functionResponse is a
    // user-side tool result even in that envelope. Validate ID and name below.
    const parts = list(turn?.parts);
    const isResult = parts.some(part => field(part, 'functionResponse', 'function_response'));
    const role = !isResult && ['model', 'assistant'].includes(turn?.role) ? 'assistant' : 'user';
    const last = messages.at(-1);
    if (role === 'assistant' && last?.role !== role) pending = [];
    const blocks = [];
    for (const [position, part] of parts.entries()) {
      const call = field(part, 'functionCall', 'function_call');
      const result = field(part, 'functionResponse', 'function_response');
      if (call) {
        if (role !== 'assistant' || typeof call.name !== 'string' || !call.name || !isObject(call.args ?? {})) {
          throw new Error('会话历史中的 functionCall 缺少名称或对象参数');
        }
        let id = typeof call.id === 'string' ? call.id : '';
        if (!id) {
          do { id = `toolu_agy_${++nextId}`; } while (reserved.has(id));
          reserved.add(id);
        }
        if (pending.some(block => block.id === id)) throw new Error(`重复的 functionCall ID ${id}`);
        const signature = wire === 'anthropic' && decodeSignature(part);
        // agy may move the preceding thought's signature onto the call.
        // Replay its exact text with that signature, including an empty block.
        if (signature) {
          const prev = parts[position - 1];
          const thinking = prev?.thought && typeof prev.text === 'string' && !decodeSignature(prev) ? prev.text : '';
          blocks.push({ type: 'thinking', thinking, signature });
        }
        const block = { type: 'tool_use', id, name: call.name, input: call.args ?? {} };
        pending.push(block);
        blocks.push(block);
      } else if (result) {
        const index = pending.findIndex(call => result.id ? call.id === result.id : call.name === result.name);
        if (role !== 'user' || index < 0 || result.name && result.name !== pending[index].name) {
          throw new Error(`functionResponse 找不到对应的 functionCall (${result.id || result.name || '?'})`);
        }
        blocks.push(toolResult(result, pending.splice(index, 1)[0].id));
      } else if (part?.thought && role === 'assistant') {
        const signature = decodeSignature(part);
        if (typeof part.text === 'string' && part.text && (wire !== 'anthropic' || signature)) {
          blocks.push({ type: 'thinking', thinking: part.text, signature });
        }
      } else if (typeof part?.text === 'string' && part.text) {
        blocks.push(textBlock(part.text));
      } else {
        const image = imageBlock(part);
        if (image) blocks.push(image);
      }
    }
    if (!blocks.length) continue;
    if (last?.role === role) last.content.push(...blocks);
    else messages.push({ role, content: blocks });
  }
  // Anthropic requires tool results to precede the user text in the same turn.
  for (const message of messages) {
    if (message.role !== 'user' || !message.content.some(block => block.type === 'tool_result')) continue;
    message.content = [...message.content.filter(block => block.type === 'tool_result'),
      ...message.content.filter(block => block.type !== 'tool_result')];
  }
  return messages;
}

function toMessages(body, { wire, stream } = {}) {
  const config = field(body, 'generationConfig', 'generation_config');
  const messages = historyOf(list(body.contents), wire);
  if (!messages.length) messages.push({ role: 'user', content: [textBlock('(empty request)')] });
  const limit = field(config, 'maxOutputTokens', 'max_output_tokens');
  const out = { model: body.model, messages, max_tokens: Number.isInteger(limit) && limit > 0 ? limit : 32000, stream: stream === true };
  const instruction = field(body, 'systemInstruction', 'system_instruction');
  const system = typeof instruction === 'string' ? instruction : list(instruction?.parts)
    .filter(part => typeof part?.text === 'string' && part.text).map(part => part.text).join('\n\n');
  if (system) out.system = system;
  for (const [key, value] of Object.entries({ temperature: config?.temperature,
    top_p: field(config, 'topP', 'top_p'), top_k: field(config, 'topK', 'top_k') })) {
    if (Number.isFinite(value)) out[key] = value;
  }
  const stop = field(config, 'stopSequences', 'stop_sequences');
  if (list(stop).length) out.stop_sequences = stop;
  const thinking = field(config, 'thinkingConfig', 'thinking_config');
  const effort = String(field(thinking, 'thinkingLevel', 'thinking_level') || '').toLowerCase();
  if (levels.includes(effort)) out.output_config = { effort };
  const rawSchema = field(config, 'responseJsonSchema', 'response_json_schema');
  const schema = rawSchema ?? field(config, 'responseSchema', 'response_schema');
  if (isObject(schema)) {
    const format = { type: 'json_schema', schema: jsonSchema(schema, wire === 'anthropic') };
    out.output_config = { ...out.output_config, format };
  }

  const toolConfig = field(body, 'toolConfig', 'tool_config');
  const selection = field(toolConfig, 'functionCallingConfig', 'function_calling_config');
  const mode = String(selection?.mode || '').toUpperCase();
  const allow = ['ANY', 'VALIDATED'].includes(mode) ? list(field(selection, 'allowedFunctionNames', 'allowed_function_names')) : [];
  const tools = list(body.tools).flatMap(tool => list(field(tool, 'functionDeclarations', 'function_declarations')))
    .filter(tool => typeof tool?.name === 'string' && tool.name && (!allow.length || allow.includes(tool.name)))
    .map(tool => ({ name: tool.name, ...(typeof tool.description === 'string' ? { description: tool.description } : {}),
      input_schema: jsonSchema(field(tool, 'parametersJsonSchema', 'parameters_json_schema') ?? tool.parameters
        ?? { type: 'object', properties: {} }) }));
  if (tools.length) out.tools = tools;
  if (mode === 'ANY') {
    if (!tools.length) throw new Error('functionCallingConfig ANY 需要可调用的函数');
    out.tool_choice = allow.length && tools.length === 1 ? { type: 'tool', name: tools[0].name } : { type: 'any' };
  } else if (mode === 'NONE') out.tool_choice = { type: 'none' };
  else if (tools.length && ['AUTO', 'VALIDATED'].includes(mode)) out.tool_choice = { type: 'auto' };
  return out;
}

const openAI = {
  chat: { relay: chat.relayChatStream, convert: chat.chatToAnthropic, error: chat.chatErrorOf },
  responses: { convert: responses.responsesToAnthropic, error: responses.responsesErrorOf },
};
const stopReasons = new Map([
  ['end_turn', 'STOP'], ['stop_sequence', 'STOP'], ['tool_use', 'STOP'], ['max_tokens', 'MAX_TOKENS'],
  ['model_context_window_exceeded', 'MAX_TOKENS'], ['refusal', 'SAFETY'],
]);
const tokens = value => Number.isFinite(value) && value >= 0 ? value : 0;
const usageLog = usage => ({ in: tokens(usage?.input_tokens), out: tokens(usage?.output_tokens),
  cache_read: tokens(usage?.cache_read_input_tokens), cache_write: tokens(usage?.cache_creation_input_tokens) });
function geminiUsage(usage, raw) {
  const { in: input, out, cache_read, cache_write } = usageLog(usage);
  const prompt = input + cache_read + cache_write;
  const thoughts = Math.min(out, tokens(raw?.completion_tokens_details?.reasoning_tokens
    ?? raw?.output_tokens_details?.reasoning_tokens));
  return { promptTokenCount: prompt, candidatesTokenCount: out - thoughts,
    totalTokenCount: tokens(raw?.total_tokens) || prompt + out,
    ...(cache_read ? { cachedContentTokenCount: cache_read } : {}), ...(thoughts ? { thoughtsTokenCount: thoughts } : {}) };
}

function geminiPart(block) {
  if (block.type === 'text' && typeof block.text === 'string' && block.text) return { text: block.text };
  if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking) {
    return { text: block.thinking, thought: true,
      ...(block.signature ? { thoughtSignature: encodeSignature(block.signature) } : {}) };
  }
  if (block.type === 'tool_use') {
    if (typeof block.id !== 'string' || !block.id || typeof block.name !== 'string' || !block.name || !isObject(block.input)) {
      throw new Error('上游返回不完整的工具调用');
    }
    return { functionCall: { id: block.id, name: block.name, args: block.input } };
  }
  if (block.type === 'image' && block.source?.data) {
    return { inlineData: { mimeType: block.source.media_type || 'image/png', data: block.source.data } };
  }
  if (block.type === 'image' && block.source?.url) return { fileData: { mimeType: 'image/jpeg', fileUri: block.source.url } };
  return null;
}

function sourceFinish(wire, json) {
  if (wire === 'chat' && json.choices?.[0]?.finish_reason === 'content_filter') return 'SAFETY';
  if (wire === 'responses' && json.incomplete_details?.reason === 'content_filter') return 'SAFETY';
  return '';
}

const validArgs = args => isObject(args) || (typeof args === 'string' && args.trim()
  && responses.toolArgsOk(args) && isObject(responses.toolArgsValue(args)));

function jsonMessage(wire, json, model) {
  if (!isObject(json)) throw new Error('上游未返回完整 JSON 对象');
  const line = openAI[wire];
  const error = line?.error(json);
  if (error || json.error) throw new Error(error?.message || upstreamErrorText(JSON.stringify(json)));
  if (wire === 'chat' && !isObject(json.choices?.[0]?.message)) throw new Error('Chat 上游缺少完整消息');
  if (wire === 'responses' && (!Array.isArray(json.output) || !['completed', 'incomplete'].includes(json.status))) {
    throw new Error('Responses 上游缺少完整终态');
  }
  // The shared converters accept omitted arguments for zero-argument calls. At
  // an explicit token limit, a partial call must not become an executable {}.
  let source = json;
  if (wire === 'chat' && json.choices[0].finish_reason === 'length') {
    const [choice] = json.choices;
    source = { ...json, choices: [{ ...choice, message: { ...choice.message,
      tool_calls: list(choice.message.tool_calls).filter(call => validArgs(call?.function?.arguments)) } }] };
  } else if (wire === 'responses' && json.status === 'incomplete') {
    source = { ...json, output: json.output.filter(item => item?.type !== 'function_call' || validArgs(item.arguments)) };
  }
  // Relay actual arguments. The optional pruner is specific to Claude clients.
  const message = line ? line.convert(source, model) : json;
  if (!Array.isArray(message.content)) throw new Error('上游缺少完整消息');
  return message;
}

// A normalized Anthropic stream is consumed as it is written by the existing
// relays. Only a function's JSON or a signed thinking block needs to be whole.
function createOutput(a, emit) {
  const parts = [];
  const streaming = a.body.stream === true;
  let active, started = false, stopped = false, hasPart = false, badTool = '', error = '';
  let id, model, reason, usage;
  const push = part => {
    if (!part) return;
    hasPart = true;
    if (streaming) emit({ candidates: [candidate([part])], ...metadata() });
    else parts.push(part);
  };
  const metadata = () => ({ ...(id ? { responseId: id } : {}), ...(model || a.model ? { modelVersion: model || a.model } : {}) });
  const candidate = (content, finishReason) => ({ index: 0,
    ...(content.length ? { content: { role: 'model', parts: content } } : {}), ...(finishReason ? { finishReason } : {}) });
  // cc-format sometimes sends only a signature before a tool. The CLI
  // replays the call part, but drops empty thought parts. Carry the opaque
  // signature once on that call and restore the original block on replay.
  let pendingSignature = '';
  const partOf = block => {
    if (a.wire === 'anthropic' && block.type === 'thinking' && !block.thinking && block.signature) {
      pendingSignature = block.signature;
      return null;
    }
    const signature = pendingSignature;
    pendingSignature = '';
    if (block.type !== 'tool_use') return geminiPart(block);
    try {
      const part = geminiPart(block);
      if (signature) part.thoughtSignature = encodeSignature(signature);
      return part;
    } catch (e) { badTool ||= e.message; return null; }
  };
  const start = message => {
    if (started || !isObject(message)) throw new Error('上游流消息头无效');
    started = true;
    ({ id, model, usage, stop_reason: reason } = message);
  };
  const load = (message, override) => {
    const complete = message.content.map(block => block && partOf(block)).filter(Boolean);
    validate(override, complete.length > 0, message.stop_reason, message.usage);
    if (!started) start(message);
    else ({ id, model, usage, stop_reason: reason } = message);
    for (const part of complete) push(part);
    stopped = true;
  };
  function validate(override, nonEmpty = hasPart, stop = reason, reportedUsage = usage) {
    const finish = override || stopReasons.get(stop);
    if (!finish) throw new Error('上游未给出有效的消息终态');
    if (badTool && finish !== 'MAX_TOKENS') throw new Error(badTool);
    if (!nonEmpty && finish !== 'SAFETY' && !(finish === 'MAX_TOKENS' && tokens(reportedUsage?.output_tokens))) {
      throw new Error(badTool || '上游流或消息没有可用内容');
    }
    return finish;
  }
  function handle(event) {
    if (error || stopped) return;
    try {
      const { type, delta, index } = event;
      if (type === 'error' || event.error) {
        error = event.error?.message || event.message || '上游返回错误事件';
      } else if (type === 'message_start') {
        start(event.message);
      } else if (type === 'content_block_start') {
        if (!started || active || !isObject(event.content_block)) throw new Error('上游流内容块顺序无效');
        active = { index, block: { ...event.content_block }, args: '' };
        const { block } = active;
        if (streaming && block.type === 'text') push(geminiPart(block));
        if (streaming && a.wire !== 'anthropic' && block.type === 'thinking') push(geminiPart(block));
      } else if (type === 'content_block_delta') {
        if (!active || active.index !== index || !isObject(delta)) throw new Error('上游流内容增量缺少对应块');
        const { block } = active;
        if (delta.type === 'text_delta' && typeof delta.text === 'string') {
          if (streaming) push(geminiPart({ type: 'text', text: delta.text }));
          else block.text = (block.text || '') + delta.text;
        } else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
          if (streaming && a.wire !== 'anthropic') push(geminiPart({ type: 'thinking', thinking: delta.thinking }));
          else block.thinking = (block.thinking || '') + delta.thinking;
        } else if (delta.type === 'signature_delta') block.signature = (block.signature || '') + (delta.signature || '');
        else if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') active.args += delta.partial_json;
      } else if (type === 'content_block_stop') {
        if (!active || active.index !== index) throw new Error('上游内容块在开始前结束');
        const { block, args } = active;
        if (block.type === 'tool_use') {
          try { block.input = args ? JSON.parse(args) : block.input ?? {}; }
          catch { badTool ||= '上游返回的工具调用参数不完整'; block.input = null; }
          push(partOf(block));
        } else if (!streaming || (block.type !== 'text' && (block.type !== 'thinking' || a.wire === 'anthropic'))) {
          push(partOf(block));
        }
        active = null;
      } else if (type === 'message_delta') {
        if (delta?.stop_reason != null) reason = delta.stop_reason;
        if (isObject(event.usage)) usage = { ...usage, ...event.usage };
      } else if (type === 'message_stop') {
        if (!started || active) throw new Error('上游流缺少完整消息块');
        stopped = true;
      }
    } catch (e) { error = e.message; }
  }
  return {
    handle, load, get error() { return error; }, get stopped() { return stopped; },
    get usage() { return usage; },
    finish(override, normalizedUsage, rawUsage) {
      if (!stopped) throw new Error('上游流在终态前结束');
      return { candidates: [candidate(parts, validate(override))], ...metadata(),
        ...(normalizedUsage ? { usageMetadata: geminiUsage(normalizedUsage, rawUsage) } : {}) };
    },
  };
}

function readSse(upstream, onEvent, onInvalid, onRaw) {
  const decoder = new StringDecoder('utf8');
  let pending = '', started = false, raw = false;
  const ingest = (text, eof = false) => {
    if (raw) return onRaw(text);
    pending += text;
    if (onRaw && !started && pending.trim()) {
      started = true;
      if (/^\s*[{<]/.test(pending)) {
        raw = true;
        onRaw(pending);
        pending = '';
        return;
      }
    }
    let boundary;
    if (/[\r\n]/.test(text)) {
      while ((boundary = /\r\n\r\n|\n\n|\r\r/.exec(pending))) {
        frame(pending.slice(0, boundary.index));
        pending = pending.slice(boundary.index + boundary[0].length);
      }
    }
    if (eof && pending) { frame(pending); pending = ''; }
    if (pending.length > responses.SSE_BUFFER_LIMIT) {
      onInvalid?.('上游 SSE 帧超过缓冲上限');
      pending = '';
    }
  };
  const frame = text => {
    const events = responses.parseSseEventsAtEof(text);
    if (!events.length && /(?:^|[\r\n])data:\s*\S/.test(text)) onInvalid?.('上游返回无效 SSE JSON');
    for (const event of events) onEvent(event);
  };
  upstream.on('data', chunk => ingest(decoder.write(chunk)));
  upstream.once('end', () => ingest(decoder.end(), true));
}

// Responses may provide the only complete tool arguments in the terminal
// snapshot. Feed those items through the existing relay's done-event handling.
function relayResponses(cres, sink, model, options, onTerminal) {
  const bridge = new PassThrough();
  bridge.statusCode = cres.statusCode;
  const task = responses.relayAnthropicStream(bridge, sink, model, options);
  const write = text => { if (!bridge.destroyed) bridge.write(text); };
  const send = event => write(`data: ${JSON.stringify(event)}\n\n`);
  readSse(cres, event => {
    if (!isObject(event) || bridge.destroyed) return;
    if (['response.completed', 'response.incomplete'].includes(event.type) && isObject(event.response)) {
      const response = event.response;
      onTerminal(response);
      if (!response.error && !['failed', 'cancelled'].includes(response.status)) {
        const incomplete = event.type === 'response.incomplete' || response.status === 'incomplete';
        for (const [output_index, item] of list(response.output).entries()) {
          if (!isObject(item)) continue;
          // Let the relay classify invalid arguments and keep truncated calls out of the client stream.
          if (incomplete && item.type === 'function_call' && !validArgs(item.arguments)) {
            send({ type: 'response.function_call_arguments.done', output_index, item_id: item.id, arguments: '<incomplete>' });
            continue;
          }
          send({ type: 'response.output_item.done', output_index, item });
        }
      }
    } else if (event.type === 'response.output_item.added' && event.item?.type === 'function_call' && !event.item.call_id) {
      // Preserve the item alias while allowing a call_id supplied at done to win.
      const { id, ...item } = event.item;
      event = { ...event, item_id: event.item_id || id, item };
    }
    send(event);
  }, detail => bridge.destroy(new Error(detail)), write);
  cres.once('end', () => { if (!bridge.destroyed) bridge.end(); });
  cres.once('error', error => bridge.destroy(error));
  cres.once('close', () => { if (!cres.readableEnded) bridge.destroy(); });
  return task.finally(() => { if (!cres.destroyed) cres.destroy(); });
}

const errorStatus = status => ({ 400: 'INVALID_ARGUMENT', 401: 'UNAUTHENTICATED', 403: 'PERMISSION_DENIED',
  404: 'NOT_FOUND', 429: 'RESOURCE_EXHAUSTED', 502: 'UNAVAILABLE', 503: 'UNAVAILABLE', 504: 'DEADLINE_EXCEEDED' })[status] || 'UNKNOWN';

function dispatchAgyResponse(a) {
  const { cres, res, wire, entry } = a;
  const status = cres.statusCode || 200;
  const streaming = a.body.stream === true;
  const line = openAI[wire];
  const closed = () => a.clientClosed || res.destroyed || res.writableEnded;
  const emit = json => {
    if (closed()) return;
    if (!res.headersSent) {
      res.writeHead(200, { ...a.outHeaders, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      a.startKeepAlive?.();
    }
    res.write(`data: ${JSON.stringify(json)}\n\n`);
  };
  const output = createOutput(a, emit);
  const canRetry = () => a.convRetriesLeft > 0 && typeof a.retrySame === 'function' && !closed() && !res.headersSent && !a.deadlineHit;
  const failure = (detail, usage, code = 502, kind = 'stream_aborted') => {
    if (closed()) return;
    if (a.deadlineHit) { code = 504; kind = 'timeout'; }
    else if (kind === 'stream_aborted' && /^Upstream HTTP 429\b/.test(detail)) { code = 429; kind = 'rate_limit'; }
    else if (kind === 'stream_aborted' && /^Upstream HTTP 400\b/.test(detail)) { code = 400; kind = 'upstream_request'; }
    else if (kind === 'stream_aborted' && /timeout/i.test(detail)) kind = 'timeout';
    if (!res.headersSent) entry.status = code;
    entry.err ||= detail;
    entry.err_class ||= kind;
    a.finishEntry(usageLog(usage));
    if (!res.headersSent) return a.sendErr(code, errorStatus(code), entry.err, entry.err_class);
    emit({ error: { code, status: errorStatus(code), message: entry.err } });
    res.end();
  };
  const success = (payload, usage) => {
    a.finishEntry(usageLog(usage));
    if (closed()) return;
    if (streaming) { emit(payload); res.end(); }
    else {
      res.writeHead(200, { ...a.outHeaders, 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    }
  };

  if (status >= 400 || !a.isSse) {
    // The attempt owns connection errors and deadlines while the JSON body is collected.
    a.markResourcePrefixPending?.(true);
    bufferText(cres, text => {
      a.markResourcePrefixPending?.(false);
      if (closed()) return;
      let json;
      try { json = JSON.parse(text); } catch {}
      rememberUpstreamModelFromJson(entry, json);
      entry.usage_recorded = hasUsageInResponse(wire, json);
      const usage = () => line ? (wire === 'chat' ? chat.usageOf(json?.usage) : {
        input_tokens: Math.max(0, tokens(json?.usage?.input_tokens) - tokens(json?.usage?.input_tokens_details?.cached_tokens)),
        output_tokens: json?.usage?.output_tokens, cache_read_input_tokens: json?.usage?.input_tokens_details?.cached_tokens,
      }) : json?.usage;
      if (status >= 400) {
        const event = !json && responses.parseSseEventsAtEof(text).find(value => value?.error || value?.response?.error);
        const detail = event?.response?.error?.message || upstreamErrorText(event ? JSON.stringify(event) : text);
        return failure(errLineOrPlaceholder(status, detail), usage(), status, '');
      }
      if (a.deadlineHit) return failure('上游响应超时', usage());
      try {
        const message = jsonMessage(wire, json, a.model);
        const override = sourceFinish(wire, json);
        output.load(message, override);
        success(output.finish(override, entry.usage_recorded ? message.usage : null, json.usage), message.usage);
      } catch (e) { failure(errBodyText(e.message), usage(), 502, 'protocol_error'); }
    });
    return { mode: status >= 400 ? 'agy/error' : 'agy/json' };
  }

  let override = '';
  const complete = (result = {}) => {
    if (closed()) return;
    const usage = result.usage ?? output.usage;
    const raw = result.rawUsage ?? output.usage;
    entry.usage_recorded = hasUsage(wire, raw);
    if (a.deadlineHit) return failure(result.detail || '上游流超时', usage);
    if (result.retryable && canRetry()) return a.retrySame(result.detail || '上游流在终态前结束', wire === 'responses' ? a.rotateConvCacheGen : undefined);
    if (result.aborted || result.retryable || output.error) return failure(output.error || result.detail || '上游流在终态前结束', usage);
    try {
      const payload = output.finish(override, entry.usage_recorded ? usage : null, raw);
      success(payload, usage);
    } catch (e) { return failure(e.message, usage); }
  };

  if (line) {
    const sink = {
      headersSent: true, writableEnded: false,
      get destroyed() { return closed(); },
      write(frames) {
        for (const event of responses.parseSseEvents(frames).events) output.handle(event);
        return true;
      },
      end() { this.writableEnded = true; },
    };
    const options = { mayRetry: canRetry(), provider: a.provider, onUpstreamModel: value => rememberUpstreamModel(entry, value) };
    let result;
    if (wire === 'responses') {
      result = relayResponses(cres, sink, a.model, options, response => { override ||= sourceFinish(wire, response); });
    } else {
      readSse(cres, event => { if (isObject(event)) override ||= sourceFinish(wire, event); });
      result = line.relay(cres, sink, a.model, options);
    }
    result.then(complete, error => complete({ aborted: true, detail: error.message }));
  } else {
    let settled = false;
    const settle = detail => {
      if (settled) return;
      settled = true;
      complete(detail ? { aborted: true, detail } : undefined);
      if (!cres.destroyed) cres.destroy();
    };
    readSse(cres, event => {
      if (settled || closed()) return;
      rememberUpstreamModelFromJson(entry, event);
      output.handle(event);
      if (output.error || output.stopped) settle(output.error);
    }, settle);
    cres.once('end', () => settle());
    cres.once('error', error => settle(error.message));
    cres.once('close', () => settle('上游连接中断'));
  }
  return { mode: 'agy/sse' };
}

module.exports = { toMessages, dispatchAgyResponse };
