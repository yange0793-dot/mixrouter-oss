'use strict';
const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mixr-anyrouter-tools-'));
process.env.MIXR_DATA_DIR = tmp;
process.env.MIXR_CLAUDE_SETTINGS = path.join(tmp, 'claude.json');
process.env.MIXR_CODEX_CONFIG = path.join(tmp, 'codex.toml');
process.env.MIXR_RETRY_DELAY_MS = '0';
process.env.MIXR_MAX_ATTEMPTS = '1';
process.env.MIXR_CONV_RETRIES = '0';
const router = require('../mixrouter');
const model = 'gemini-4-neon-cc-format';
const requests = [];
let rejectDynamic = true, upstream, proxy, provider;

const definition = name => ({ name, description: 'Fixture tool ' + name,
  input_schema: { type: 'object', properties: { path: { type: 'string' } },
    required: ['path'], additionalProperties: false } });
const addition = tool => ({ type: 'tool_addition',
  tool: { type: 'tool_definition', definition: tool } });
function payload() {
  return { model: 'mixr-main', stream: true, max_tokens: 128000,
    thinking: { type: 'adaptive', display: 'updates' }, output_config: { effort: 'max' },
    system: [{ type: 'text', text: 'Keep the original instructions.' }],
    tools: [definition('Read')],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] },
      { role: 'system', content: [{ type: 'text', text: 'Additional tools are available.',
        cache_control: { type: 'ephemeral' } },
      ...Array.from({ length: 6 }, (_, index) => addition(definition('mcp__fixture__tool_' + index)))] }],
    metadata: { user_id: 'fixture-session' } };
}
async function send(body) {
  const response = await fetch(`http://127.0.0.1:${proxy.address().port}/v1/messages`, {
    method: 'POST', headers: { 'Content-Type': 'application/json',
      'x-api-key': 'mixrouter-local', 'User-Agent': 'claude-cli/2.1.337',
      'anthropic-beta': 'inline-tools-2026-09-15,mid-conversation-tool-changes-2026-07-01' },
    body: JSON.stringify(body),
  });
  return { status: response.status, text: await response.text() };
}

before(async () => {
  upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      requests.push({ body, headers: req.headers });
      if (rejectDynamic && body.messages.some(message => message.role === 'system'
          && Array.isArray(message.content) && message.content.some(block => block.type !== 'text'))) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { type: 'bad_response_status_code',
          message: 'GenAI systemInstruction can only represent text system blocks' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const events = [
        { type: 'message_start', message: { id: 'msg_fixture', type: 'message', role: 'assistant',
          model: body.model, content: [], usage: { input_tokens: 1, output_tokens: 0 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'OK' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
        { type: 'message_stop' },
      ];
      for (const event of events) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      res.end();
    });
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  proxy = await router.listen(0, router.proxyHandler);
});
beforeEach(() => {
  requests.length = 0;
  rejectDynamic = true;
  provider = { id: 'fixture-anyrouter', name: 'AnyRouter', enabled: true,
    base_url: `http://127.0.0.1:${upstream.address().port}`, api_key: 'fixture-key', models: [model] };
  router._state.store = { claude: [provider], codex: [] };
  router._state.slotMap = { claude: { main: { provider: provider.id, model } }, codex: {} };
  router._state.routes = { rules: [] };
  router._state.sessions.clear();
  router._state.resetPools();
});
after(async () => {
  require('../lib/upstream-proxy').destroyAgents();
  await Promise.all([proxy, upstream].map(server => new Promise(resolve => {
    server.closeAllConnections();
    server.close(resolve);
  })));
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('lifts all inline tools before sending the real Anthropic upstream request', async () => {
  const body = payload();
  const expectedTools = body.tools.concat(body.messages[1].content.slice(1).map(block => block.tool.definition));
  const result = await send(body);
  assert.equal(result.status, 200, result.text);
  assert.match(result.text, /message_stop/);
  assert.equal(requests.length, 1);
  const sent = requests[0].body;
  assert.deepEqual(sent.tools, expectedTools);
  assert.deepEqual(sent.messages, [body.messages[0],
    { ...body.messages[1], content: [body.messages[1].content[0]] }]);
  for (const field of ['system', 'max_tokens', 'thinking', 'output_config', 'metadata'])
    assert.deepEqual(sent[field], body[field], field);
  assert.equal(sent.model, model);
  assert.match(requests[0].headers['anthropic-beta'], /inline-tools-2026-09-15/);
});

test('removes a tool-only system turn while retaining all tool calls and results', async () => {
  const body = payload();
  body.messages[1].content.shift();
  const history = [
    { role: 'assistant', content: [{ type: 'tool_use', id: 'call_1',
      name: 'mcp__fixture__tool_0', input: { path: '/fixture' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'fixture result' }] },
  ];
  body.messages.push(...history);
  const result = await send(body);
  assert.equal(result.status, 200, result.text);
  assert.deepEqual(requests[0].body.messages, [body.messages[0], ...history]);
  assert.equal(requests[0].body.tools.length, 7);
});

test('the latest same-name definition replaces the earlier schema without duplicate tools', async () => {
  const body = payload();
  const revised = { ...definition('Read'), description: 'Latest Read definition',
    input_schema: { type: 'object', properties: { filename: { type: 'string' } }, required: ['filename'] } };
  body.messages[1].content.push(addition(revised));
  const result = await send(body);
  assert.equal(result.status, 200, result.text);
  const tools = requests[0].body.tools;
  assert.equal(tools.length, 7);
  assert.equal(tools.filter(tool => tool.name === 'Read').length, 1);
  assert.deepEqual(tools.find(tool => tool.name === 'Read'), revised);
});

test('slot tool exclusions also apply to promoted definitions', async () => {
  router._state.slotMap.claude.main.dropTools = ['Read', 'mcp__fixture__tool_0'];
  const body = payload();
  body.messages[1].content.push(addition(definition('Read')));
  const result = await send(body);
  assert.equal(result.status, 200, result.text);
  assert.deepEqual(requests[0].body.tools.map(tool => tool.name),
    Array.from({ length: 5 }, (_, index) => 'mcp__fixture__tool_' + (index + 1)));
});

test('other providers and ordinary Claude models keep native dynamic tool blocks', async () => {
  rejectDynamic = false;
  for (const [name, selected] of [['Other', model], ['AnyRouter', 'claude-opus-5-5']]) {
    provider.name = name;
    provider.models = [selected];
    router._state.slotMap.claude.main.model = selected;
    const body = payload();
    assert.equal((await send(body)).status, 200);
    assert.deepEqual(requests.at(-1).body.messages, body.messages);
    assert.deepEqual(requests.at(-1).body.tools, body.tools);
  }
});

test('unknown dynamic blocks and non-system content are never silently dropped', async () => {
  rejectDynamic = false;
  const body = payload();
  const reference = { type: 'tool_addition', tool: { type: 'tool_reference', name: 'remote_tool' } };
  body.messages[1].content.push(reference);
  body.messages[0].content.push(addition(definition('user_supplied_block')));
  const result = await send(body);
  assert.equal(result.status, 200, result.text);
  assert.deepEqual(requests[0].body.messages[0], body.messages[0]);
  assert.deepEqual(requests[0].body.messages[1].content, [body.messages[1].content[0], reference]);
  assert.equal(requests[0].body.tools.length, 7);
});

test('normalization preserves the shared retry input and is idempotent', () => {
  const { normalizeAnyrouterTools } = require('../lib/anyrouter-tools');
  const body = payload();
  const snapshot = structuredClone(body);
  const normalized = normalizeAnyrouterTools(body, provider, model);
  assert.notEqual(normalized, body);
  assert.deepEqual(body, snapshot);
  assert.equal(normalizeAnyrouterTools(normalized, provider, model), normalized);
  assert.deepEqual(normalizeAnyrouterTools(body, { name: 'Other' }, model), snapshot);
});

test('renamed AnyRouter hosts match exactly and similar hostnames remain untouched', () => {
  const { normalizeAnyrouterTools } = require('../lib/anyrouter-tools');
  const body = payload();
  for (const base_url of ['https://anyrouter.top', 'https://api.anyrouter.top/v1'])
    assert.notEqual(normalizeAnyrouterTools(body, { name: 'Renamed', base_url }, model), body);
  for (const base_url of ['https://anyrouter.top.example.com', 'https://fakeanyrouter.top'])
    assert.equal(normalizeAnyrouterTools(body, { name: 'Other', base_url }, model), body);
});
