'use strict';

const TOKEN_FIELDS = {
  anthropic: ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'],
  responses: ['input_tokens', 'output_tokens', 'total_tokens'],
  chat: ['prompt_tokens', 'completion_tokens', 'total_tokens'],
  gemini: ['promptTokenCount', 'candidatesTokenCount', 'thoughtsTokenCount', 'cachedContentTokenCount', 'totalTokenCount'],
};
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function hasUsage(wire, usage) {
  return isObject(usage) && (TOKEN_FIELDS[wire] || []).some(field =>
    typeof usage[field] === 'number' && Number.isFinite(usage[field]) && usage[field] >= 0);
}

function hasUsageInResponse(wire, value) {
  if (!isObject(value)) return false;
  if (wire === 'gemini') return hasUsage(wire, value.usageMetadata);
  if (wire === 'anthropic' && value.type === 'message_start') return hasUsage(wire, value.message?.usage);
  if (wire === 'responses' && typeof value.type === 'string' && value.type.startsWith('response.'))
    return hasUsage(wire, value.response?.usage);
  return hasUsage(wire, value.usage);
}

// Inspect existing response buffers/samples only; text inside content is never usage.
function hasUsageInText(wire, text) {
  if (typeof text !== 'string' || !text) return false;
  if (text.trimStart().startsWith('{')) {
    try { return hasUsageInResponse(wire, JSON.parse(text)); } catch { return false; }
  }
  for (const frame of text.split(/\r\n\r\n|\n\n|\r\r|\u0000/)) {
    const data = frame.split(/\r\n|\n|\r/).filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).trimStart()).join('\n');
    if (!data || data.trim() === '[DONE]') continue;
    try { if (hasUsageInResponse(wire, JSON.parse(data))) return true; } catch {}
  }
  return false;
}

module.exports = { hasUsage, hasUsageInResponse, hasUsageInText };
