'use strict';

function isAnyrouterCcFormat(provider, model) {
  if (!/-cc-format(?:\[1m\])?$/i.test(String(model || ''))) return false;
  if (String(provider?.name || '').trim().toLowerCase() === 'anyrouter') return true;
  try {
    const host = new URL(provider.base_url).hostname.toLowerCase();
    return host === 'anyrouter.top' || host.endsWith('.anyrouter.top');
  } catch { return false; }
}

function normalizeAnyrouterTools(body, provider, model) {
  if (!isAnyrouterCcFormat(provider, model) || !Array.isArray(body?.messages)
      || (body.tools !== undefined && !Array.isArray(body.tools))) return body;
  const tools = (body.tools || []).slice();
  const positions = new Map(tools.map((tool, index) => [tool?.name, index]));
  let changed = false;
  const messages = [];
  for (const message of body.messages) {
    if (message?.role !== 'system' || !Array.isArray(message.content)) {
      messages.push(message);
      continue;
    }
    const content = [];
    let lifted = false;
    for (const block of message.content) {
      const definition = block?.type === 'tool_addition' && block.tool?.type === 'tool_definition'
        ? block.tool.definition : null;
      if (!definition || typeof definition.name !== 'string' || !definition.name.trim()) {
        content.push(block);
        continue;
      }
      // The cc-format bridge accepts tool definitions only in top-level tools.
      const at = positions.get(definition.name);
      if (at === undefined) {
        positions.set(definition.name, tools.length);
        tools.push(definition);
      } else tools[at] = definition;
      lifted = changed = true;
    }
    if (!lifted) messages.push(message);
    else if (content.length) messages.push({ ...message, content });
  }
  return changed ? { ...body, tools, messages } : body;
}

module.exports = { normalizeAnyrouterTools };
