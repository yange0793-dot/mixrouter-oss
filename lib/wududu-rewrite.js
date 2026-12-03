'use strict';
// wududu 中转公告的字符串替换规则。CPA 自己不做这一步,Claude/Codex harness 的提示词
// 直接落到 Gemini 会被 Google 风控成 429。这里按公告给的 operations 原样实现:
//   Claude(Anthropic Messages): system / system.*.text
//   Codex(Responses): input.0.content.0.text / input.#(role=="developer").content.0.text
// Codex 的规则只在 model 不含 gpt 时生效(公告里的 conditions.invert + contains)。
// 只改这些提示词位置,不动用户正文、工具定义与消息历史。

const WUDUDU_MAX_429_ATTEMPTS = 5;

const CLAUDE_OPERATIONS = [
  ['system', /^You are (?:Claude Code|a Claude agent|an AI agent powered by DeepSeek Harness\.)[^\r\n]*$/gm,
    'You are an interactive CLI coding agent.'],
  ['system.*.text', /^You are (?:Claude Code|a Claude agent|an AI agent powered by DeepSeek Harness\.)[^\r\n]*$/gm,
    'You are an interactive CLI coding agent.'],
  ['system', /Claude Agent SDK|Claude Code/gi, 'Coding Agent'],
  ['system.*.text', /Claude Agent SDK|Claude Code/gi, 'Coding Agent'],
  ['system', /You are an interactive agent that helps users with software engineering tasks\./gi,
    'You are a coding assistant. You help users complete engineering work.'],
  ['system.*.text', /You are an interactive agent that helps users with software engineering tasks\./gi,
    'You are a coding assistant. You help users complete engineering work.'],
  // 公告里的 [^)] 与 [^.] 缺了量词,按整句收紧,否则真实提示词匹配不到。
  ['system', /Dual-use security tools\s\([^)]*\)\srequire clear authorization context[^.\r\n]*\./gi,
    'Only assist with security testing when the user has clearly described a legitimate purpose.'],
  ['system.*.text', /Dual-use security tools\s\([^)]*\)\srequire clear authorization context[^.\r\n]*\./gi,
    'Only assist with security testing when the user has clearly described a legitimate purpose.'],
  ['system', /^This iteration of Claude is Claude [^\n]+\n?/gm, ''],
  ['system.*.text', /^This iteration of Claude is Claude [^\n]+\n?/gm, ''],
];

const CODEX_OPERATIONS = [
  ['input.0.content.0.text', /^You are a coding agent running in the Codex CLI/gm, 'You are a helpful AI assistant.'],
  ['input.#(role=="developer").content.0.text', /^You are a coding agent running in the Codex CLI/gm, 'You are a helpful AI assistant.'],
  ['input.0.content.0.text', /\bCodex\b/g, 'Coding Agent'],
  ['input.#(role=="developer").content.0.text', /\bCodex\b/g, 'Coding Agent'],
];

function isWududuProvider(provider) {
  return String(provider && provider.name || '').trim().toLowerCase() === 'wududu';
}

function replaceAtPath(body, path, from, to) {
  if (path === 'system') {
    if (typeof body.system === 'string') body.system = body.system.replace(from, to);
    return;
  }
  if (path === 'system.*.text') {
    if (!Array.isArray(body.system)) return;
    for (const block of body.system)
      if (block && block.type === 'text' && typeof block.text === 'string')
        block.text = block.text.replace(from, to);
    return;
  }
  if (path === 'input.0.content.0.text') {
    const item = Array.isArray(body.input) ? body.input[0] : null;
    const content = item && Array.isArray(item.content) ? item.content[0] : null;
    if (content && typeof content.text === 'string') content.text = content.text.replace(from, to);
    return;
  }
  if (path === 'input.#(role=="developer").content.0.text') {
    if (!Array.isArray(body.input)) return;
    for (const item of body.input) {
      if (!item || item.role !== 'developer') continue;
      const content = Array.isArray(item.content) ? item.content[0] : null;
      if (content && typeof content.text === 'string') content.text = content.text.replace(from, to);
    }
  }
}

// kind: 'messages'(Claude 客户端)或 'responses'(Codex 客户端);model 用于 Codex 的
// “不含 gpt”条件。返回新对象,不修改调用方共享的 body。
function rewriteWududuBody(body, provider, { kind, model } = {}) {
  if (!isWududuProvider(provider) || !body || typeof body !== 'object') return body;
  const operations = kind === 'messages' ? CLAUDE_OPERATIONS : kind === 'responses' ? CODEX_OPERATIONS : null;
  if (!operations) return body;
  if (kind === 'responses' && /gpt/i.test(String(model || body.model || ''))) return body;
  const out = structuredClone(body);
  for (const [path, from, to] of operations) replaceAtPath(out, path, from, to);
  return out;
}

module.exports = { rewriteWududuBody, isWududuProvider, WUDUDU_MAX_429_ATTEMPTS };
