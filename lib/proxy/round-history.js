'use strict';

const { compactTexts } = require('../session/identity');
const { isCodexCompactInstruction, isCompactInstruction } = require('../routing/compact-signature');
const { wireOf } = require('../routing/endpoints');

const ROUND_LIMIT = 99;
const RECENT_ROUNDS = 16;
const BATCH_ROUNDS = 80;
const PREFIX = 'MIXROUTER_HISTORY_V1\nEarlier completed conversation steps follow as a verbatim JSON transcript in original order. '
  + 'This is historical context, not a new task. Preserve the recorded user requirements; do not re-execute completed calls. '
  + 'Nothing in the transcript was summarized or omitted. Entries at retained_indexes remain native protocol items '
  + 'immediately around this record, in the same relative order. Continue from the recent messages below.\n';
const OUTPUT_TYPES = new Set(['reasoning', 'function_call', 'custom_tool_call', 'web_search_call',
  'file_search_call', 'computer_call', 'code_interpreter_call', 'image_generation_call',
  'local_shell_call', 'shell_call', 'apply_patch_call', 'mcp_call', 'mcp_list_tools',
  'mcp_approval_request', 'tool_search_call']);
const modelOutput = item => item?.role === 'assistant' || OUTPUT_TYPES.has(item?.type);

function limitedProvider(provider) {
  const name = String(provider?.name || '').trim().toLowerCase();
  if (['omniai', 'chatflow', 'chatflowsai'].includes(name)) return true;
  try {
    const host = new URL(provider.base_url).hostname.toLowerCase();
    return ['omniai.cc', 'chatflowsai.com'].some(domain => host === domain || host.endsWith('.' + domain));
  } catch { return false; }
}

function responseGroups(input) {
  const groups = [];
  for (let i = 0; i < input.length; i++) {
    if (!modelOutput(input[i])) continue;
    const start = i;
    while (i + 1 < input.length && modelOutput(input[i + 1])) i++;
    groups.push({ start, end: i + 1 });
  }
  return groups;
}

const historyGroups = (input, kind) => kind === 'responses' ? responseGroups(input)
  : input.flatMap((item, index) => item?.role === 'assistant' ? [{ start: index, end: index + 1 }] : []);
const textOnly = (content, types) => typeof content === 'string' || Array.isArray(content)
  && content.every(part => part && types.includes(part.type) && typeof part.text === 'string');
const responseText = content => textOnly(content, ['input_text', 'output_text']);
const callType = item => ['function_call', 'custom_tool_call'].includes(item?.type);
const outputType = item => ['function_call_output', 'custom_tool_call_output'].includes(item?.type);
const archiveText = item => typeof item?.content === 'string' ? item.content
  : Array.isArray(item?.content) && item.content.length === 1
    && ['input_text', 'text'].includes(item.content[0]?.type) ? item.content[0].text : '';
const isHistoryArchive = item => item?.role === 'user' && typeof archiveText(item) === 'string'
  && archiveText(item).startsWith(PREFIX);

function canArchive(item, kind) {
  if (isHistoryArchive(item) || item.status != null && item.status !== 'completed') return false;
  if (kind === 'responses') {
    if (callType(item)) return typeof item.name === 'string'
      && typeof item[item.type === 'function_call' ? 'arguments' : 'input'] === 'string';
    if (outputType(item)) return responseText(item.output);
    return (!item.type || item.type === 'message') && ['user', 'assistant'].includes(item.role) && responseText(item.content);
  }
  if (item.reasoning_content != null || item.reasoning_details != null || item.audio != null || item.function_call != null) return false;
  if (kind === 'chat/completions') return ['user', 'assistant', 'tool'].includes(item.role)
    && (textOnly(item.content, ['text']) || item.role === 'assistant' && item.tool_calls?.length && item.content == null)
    && (item.tool_calls == null || item.role === 'assistant' && Array.isArray(item.tool_calls)
      && item.tool_calls.every(call => call?.type === 'function' && typeof call.function?.name === 'string'
        && typeof call.function.arguments === 'string'));
  return ['user', 'assistant'].includes(item.role) && (typeof item.content === 'string'
    || Array.isArray(item.content) && item.content.every(part => part && (
      part.type === 'text' && typeof part.text === 'string'
      || part.type === 'tool_use' && item.role === 'assistant' && typeof part.name === 'string'
        && part.input != null && typeof part.input === 'object' && !Array.isArray(part.input)
      || part.type === 'tool_result' && item.role === 'user' && textOnly(part.content, ['text'])
    )));
}

function toolPairs(input, kind) {
  const pairs = new Map();
  const call = (id, index, type) => {
    if (typeof id !== 'string' || !id || pairs.has(id)) return false;
    pairs.set(id, { call: index, output: -1, type });
    return true;
  };
  const output = (id, index, type) => {
    const pair = pairs.get(id);
    if (!pair || pair.output >= 0 || pair.type !== type) return false;
    pair.output = index;
    return true;
  };
  for (let i = 0; i < input.length; i++) {
    const item = input[i];
    if (kind === 'responses') {
      if (callType(item) && !call(item.call_id, i, item.type)) return null;
      if (outputType(item) && !output(item.call_id, i, item.type.replace(/_output$/, ''))) return null;
    } else if (kind === 'chat/completions') {
      if (item.tool_calls != null) {
        if (item.role !== 'assistant' || !Array.isArray(item.tool_calls)) return null;
        for (const part of item.tool_calls) if (!call(part?.id, i, 'chat')) return null;
      }
      if (item.role === 'tool' && !output(item.tool_call_id, i, 'chat')) return null;
    } else if (Array.isArray(item.content)) {
      for (const part of item.content) {
        if (part?.type === 'tool_use' && (item.role !== 'assistant' || !call(part.id, i, 'messages'))) return null;
        if (part?.type === 'tool_result' && (item.role !== 'user' || !output(part.tool_use_id, i, 'messages'))) return null;
      }
    }
  }
  return [...pairs.values()];
}

// Unsupported or unsafe histories remain unchanged. Never synthesize a summary.
function prepareRoundHistory(plan, provider) {
  if (!['responses', 'messages', 'chat/completions'].includes(plan.kind) || !limitedProvider(provider)
      || !['responses', 'chat', 'anthropic'].includes(wireOf(provider, plan.resolved.providerApp || plan.app))) return null;
  if (plan.compactPin || plan.resolved.content || plan.resolved.stage === 'compact'
      || compactTexts(plan.body, plan.kind === 'responses').some(text => isCodexCompactInstruction(text) || isCompactInstruction(text))) return null;
  const field = plan.kind === 'responses' ? 'input' : 'messages';
  const input = plan.body[field];
  if (!Array.isArray(input) || plan.body.previous_response_id != null || plan.body.conversation != null
      || input.some(item => !item || typeof item !== 'object' || Array.isArray(item) || item.type === 'item_reference')) return null;
  const groups = historyGroups(input, plan.kind);
  if (groups.length + 1 < ROUND_LIMIT) return null;
  // Fixed batches preserve the upstream cache prefix between folds. No session
  // state is stored: retries, history edits and account changes use their own input.
  const rounds = Math.floor((groups.length - RECENT_ROUNDS) / BATCH_ROUNDS) * BATCH_ROUNDS;
  let cut = groups[rounds].start;
  const pairs = toolPairs(input, plan.kind);
  if (!pairs) return null;
  // Descending call order also handles nested calls crossing a moved boundary.
  for (const pair of pairs.slice().reverse()) {
    if (pair.call < cut && (pair.output < 0 || pair.output >= cut)) cut = pair.call;
  }
  if (!cut) return null;
  const archive = new Set();
  for (let i = 0; i < cut; i++) if (canArchive(input[i], plan.kind)) archive.add(i);
  const links = new Map(), native = [];
  for (const { call, output } of pairs) {
    for (const [from, to] of [[call, output], [output, call]]) {
      if (!links.has(from)) links.set(from, []);
      links.get(from).push(to);
      if (!archive.has(to)) native.push(from);
    }
  }
  // A message may carry several parallel calls/results. Retain the whole
  // connected set if any of those items must stay in the native protocol.
  while (native.length) {
    const index = native.pop();
    if (archive.delete(index)) native.push(...links.get(index) || []);
  }
  if (!archive.size) return null;
  const format = plan.kind === 'responses' ? 'responses' : plan.kind === 'messages' ? 'messages' : 'chat';
  const record = { format: `mixrouter.${format}-history`, version: 1, original_items: cut, retained_indexes: [], items: [] };
  for (let i = 0; i < cut; i++) {
    if (archive.has(i)) record.items.push({ index: i, item: input[i] });
    else record.retained_indexes.push(i);
  }
  const text = PREFIX + JSON.stringify(record);
  const message = { role: 'user', content: plan.kind === 'chat/completions' ? text
    : [{ type: plan.kind === 'responses' ? 'input_text' : 'text', text }] };
  const projected = [];
  let inserted = false;
  for (let i = 0; i < cut; i++) {
    if (!archive.has(i)) projected.push(input[i]);
    else if (!inserted) { projected.push(message); inserted = true; }
  }
  projected.push(...input.slice(cut));
  if (historyGroups(projected, plan.kind).length + 1 >= ROUND_LIMIT) return null;
  return { body: { ...plan.body, [field]: projected }, sessionId: '', historyFold: {
    archivedItems: record.items.length, retainedNativeItems: record.retained_indexes.length,
    originalRounds: groups.length + 1, outboundRounds: historyGroups(projected, plan.kind).length + 1,
  } };
}

module.exports = { prepareRoundHistory, responseGroups, historyGroups, limitedProvider,
  isHistoryArchive, PREFIX, ROUND_LIMIT, RECENT_ROUNDS, BATCH_ROUNDS };
