'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createApplication } = require('../lib/application');

test('Pi HTTP requests use independent hot aliases while Claude retains its own main slot', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mixr-pi-http-')), captures = [];
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const upstream = http.createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    captures.push(JSON.parse(text));
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ id: 'msg_fixture', type: 'message', role: 'assistant', model: captures.at(-1).model,
      content: [{ type: 'text', text: 'OK' }], stop_reason: 'end_turn', stop_sequence: null,
      usage: { input_tokens: 12, output_tokens: 1 } }));
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const app = createApplication({ root: path.resolve(__dirname, '..'), version: 'test', home,
    env: { MIXR_DATA_DIR: home, PI_CODING_AGENT_DIR: path.join(home, 'pi'),
      MIXR_RESPONSE_ARCHIVE: 'off', MIXROUTER_PORT: '0', MIXUI_PORT: '0', MIXR_UPSTREAM_PROXY: '' } });
  app._state.store = { claude: [{ id: 'fixture', name: 'Fixture', slug: 'fixture', enabled: true,
    api_key: 'fixture-key', base_url: `http://127.0.0.1:${upstream.address().port}`,
    models: ['main-native', 'child-native', 'claude-native'], wire_api: 'anthropic' }], codex: [] };
  app._state.slotMap = { claude: { main: { provider: 'fixture', model: 'claude-native' } }, codex: {} };
  const consoleServer = await app.listen(0, app.apiHandler), proxy = await app.listen(0, app.proxyHandler);
  t.after(() => { for (const server of [consoleServer, proxy]) { server.closeAllConnections(); server.close(); } });
  const config = async body => {
    const response = await fetch(`http://127.0.0.1:${consoleServer.address().port}/api/pi/config`, {
      method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  const first = await config();
  await config({ revision: first.revision, model: 'fixture/main-native', subagent: 'fixture/child-native' });
  const send = async (prefix, model) => {
    const response = await fetch(`http://127.0.0.1:${proxy.address().port}${prefix}/v1/messages`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': app.ROUTER_TOKEN },
      body: JSON.stringify({ model, max_tokens: 100, messages: [{ role: 'user', content: 'test' }] }),
    });
    assert.equal(response.status, 200, await response.text());
  };
  await send('/pi', 'mixr-main');
  await send('/pi', 'mixr-subagent');
  await send('', 'mixr-main');
  assert.deepEqual(captures.map(body => body.model), ['main-native', 'child-native', 'claude-native']);
  const current = await config();
  await config({ revision: current.revision, model: 'fixture/child-native', subagent: 'fixture/main-native' });
  await send('/pi', 'mixr-main');
  assert.equal(captures.at(-1).model, 'child-native');
  assert.equal(fs.existsSync(path.join(home, '.claude', 'settings.json')), false);
  assert.equal(fs.existsSync(path.join(home, '.codex', 'config.toml')), false);
});
