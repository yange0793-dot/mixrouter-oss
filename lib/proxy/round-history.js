'use strict';

const { limitedProvider, ROUND_LIMIT } = require('./round-compaction');
const { compactTexts } = require('../session/identity');
const { isCodexCompactInstruction } = require('../routing/compact-signature');
const { wireOf } = require('../routing/endpoints');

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

const textOnly = content => typeof content === 'string' || Array.isArray(content)
  && content.every(part => part && ['input_text', 'output_text'].includes(part.type) && typeof part.text === 'string');
const callType = item => ['function_call', 'custom_tool_call'].includes(item?.type);
const outputType = item => ['function_call_output', 'custom_tool_call_output'].includes(item?.type);
const isHistoryArchive = item => item?.role === 'user' && Array.isArray(item.content)
  && item.content.length === 1 && item.content[0]?.type === 'input_text'
  && typeof item.content[0].text === 'string' && item.content[0].text.startsWith(PREFIX);

// undefined delegates to the existing compactor; null means eligible but no fold needed.
function prepareRoundHistory(plan, provider) {
  if (plan.kind !== 'responses' || !limitedProvider(provider)
      || wireOf(provider, plan.resolved.providerApp || plan.app) !== 'responses') return undefined;
  if (plan.compactPin || plan.resolved.content || plan.resolved.stage === 'compact'
      || compactTexts(plan.body, true).some(isCodexCompactInstruction)) return null;
  const input = plan.body.input;
  if (!Array.isArray(input) || plan.body.previous_response_id != null || plan.body.conversation != null
      || input.some(item => !item || typeof item !== 'object' || item.type === 'item_reference')) return undefined;
  const groups = responseGroups(input);
  if (groups.length + 1 < ROUND_LIMIT) return null;
  // Fixed batches preserve the upstream cache prefix between folds. No session
  // state is stored: retries, history edits and account changes use their own input.
  const rounds = Math.floor((groups.length - RECENT_ROUNDS) / BATCH_ROUNDS) * BATCH_ROUNDS;
  let cut = groups[rounds].start;
  const pairs = new Map();
  for (let i = 0; i < input.length; i++) {
    const item = input[i];
    if (callType(item)) {
      if (typeof item.call_id !== 'string' || !item.call_id || pairs.has(item.call_id)) return undefined;
      pairs.set(item.call_id, { call: i, output: -1 });
    } else if (outputType(item)) {
      const pair = pairs.get(item.call_id);
      if (!pair || pair.output >= 0 || input[pair.call].type !== item.type.replace(/_output$/, '')) return undefined;
      pair.output = i;
    }
  }
  // Never move a call away from its pending/cross-boundary result.
  for (const pair of pairs.values()) {
    if (pair.call < cut && (pair.output < 0 || pair.output >= cut)) cut = pair.call;
  }
  if (!cut) return undefined;
  const archive = new Set();
  for (let i = 0; i < cut; i++) {
    const item = input[i];
    if (!isHistoryArchive(item) && (!item.type || item.type === 'message') && ['user', 'assistant'].includes(item.role)
        && (item.status == null || item.status === 'completed') && textOnly(item.content)) archive.add(i);
  }
  for (const pair of pairs.values()) {
    const call = input[pair.call], output = input[pair.output];
    if (pair.call < cut && pair.output >= 0 && pair.output < cut
        && (call.status == null || call.status === 'completed')
        && (output.status == null || output.status === 'completed')
        && typeof call.name === 'string' && typeof call[call.type === 'function_call' ? 'arguments' : 'input'] === 'string'
        && textOnly(output.output)) {
      archive.add(pair.call);
      archive.add(pair.output);
    }
  }
  if (!archive.size) return undefined;
  const record = { format: 'mixrouter.responses-history', version: 1, original_items: cut, retained_indexes: [], items: [] };
  for (let i = 0; i < cut; i++) {
    if (archive.has(i)) record.items.push({ index: i, item: input[i] });
    else record.retained_indexes.push(i);
  }
  const message = { role: 'user', content: [{ type: 'input_text', text: PREFIX + JSON.stringify(record) }] };
  const projected = [];
  let inserted = false;
  for (let i = 0; i < cut; i++) {
    if (!archive.has(i)) projected.push(input[i]);
    else if (!inserted) { projected.push(message); inserted = true; }
  }
  projected.push(...input.slice(cut));
  if (responseGroups(projected).length + 1 >= ROUND_LIMIT) return undefined;
  return { body: { ...plan.body, input: projected }, sessionId: '', historyFold: {
    archivedItems: record.items.length, retainedNativeItems: record.retained_indexes.length,
    originalRounds: groups.length + 1, outboundRounds: responseGroups(projected).length + 1,
  } };
}

module.exports = { prepareRoundHistory, responseGroups, isHistoryArchive, PREFIX, RECENT_ROUNDS, BATCH_ROUNDS };
