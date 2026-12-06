'use strict';

function normalizeChatflowTools(body, provider) {
  try {
    const url = new URL(provider?.base_url);
    if (url.protocol !== 'https:' || url.hostname !== 'ai.chatflowsai.com') return body;
  } catch { return body; }
  if (!Array.isArray(body?.input)) return body;

  let changed = false;
  const input = [];
  for (const item of body.input) {
    if (item?.type !== 'tool_search_output' || item.execution !== 'client'
        || item.status !== 'completed' || !Array.isArray(item.tools) || !item.tools.length) {
      input.push(item);
      continue;
    }
    // Chatflow folds search results into the initial tool inventory. Keep the
    // call/result pair, but introduce definitions at their original position.
    input.push({ ...item, tools: [] }, { type: 'additional_tools', role: 'developer', tools: item.tools });
    changed = true;
  }
  return changed ? { ...body, input } : body;
}

module.exports = { normalizeChatflowTools };
