'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createPiClient } = require('../lib/clients/pi');
const { restoreBackup } = require('../lib/backup/restore');

function fixture(t) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mixr-pi-config-')));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const modelsFile = path.join(directory, 'models.json'), settingsFile = path.join(directory, 'settings.json');
  const providers = [
    { id: 'channel', name: 'Channel', slug: 'channel', enabled: true, models: ['model-a', 'model-b'] },
    { id: 'other', name: 'Other', slug: 'other', enabled: true, models: ['model-a'] },
  ];
  const definitions = ['channel/model-a', 'channel/model-b', 'other/model-a'].map(id => ({
    id, name: id, reasoning: true, contextWindow: 200000, maxTokens: 16384,
    compat: { forceAdaptiveThinking: true }, thinkingLevelMap: { xhigh: 'xhigh', max: 'max' },
  }));
  const models = { providers: { mixrouter: { api: 'anthropic-messages', baseUrl: 'http://localhost:8787/pi',
    apiKey: 'private-token', models: definitions }, untouched: { apiKey: 'keep-secret', models: [] } } };
  const settings = { defaultProvider: 'mixrouter', defaultModel: 'channel/model-a', defaultThinkingLevel: 'xhigh',
    defaultTools: ['+read', '+codemode', '+tool_search'], packages: ['npm:pi-subagents@0.90.0'],
    enabledModels: ['other/*'], theme: 'system',
    subagents: { defaultThinking: 'medium', agentOverrides: { reviewer: { model: 'other/model-a' } } },
    compaction: { reserveTokens: 17000, modelOverrides: { 'other/keep': { reserveTokens: 9000 } } },
    retry: { provider: { maxRetries: 0 } } };
  fs.writeFileSync(modelsFile, JSON.stringify(models));
  fs.writeFileSync(settingsFile, JSON.stringify(settings));
  const client = createPiClient({ env: { PI_CODING_AGENT_DIR: directory }, routerURL: 'http://localhost:8787',
    routerToken: 'private-token', getProviders: () => providers,
    getSlots: () => [{ alias: 'mixr-main', provider: 'channel', model: 'model-a' }] });
  const save = body => client.save({ revision: client.inspect().revision, ...body });
  const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
  return { directory, modelsFile, settingsFile, models, settings, providers, client, save, read };
}

test('Pi saves independent aliases and child effort without replacing unrelated client settings', t => {
  const f = fixture(t);
  const state = f.save({ model: 'channel/model-b', subagent: 'other/model-a',
    thinking_level: 'xhigh', subagent_thinking_level: 'high' });
  assert.equal(state.connected, true);
  assert.equal(state.subagent_configured, true);
  assert.equal(f.client.resolveModel('mixr-main'), 'channel/model-b');
  assert.equal(f.client.resolveModel('mixr-subagent'), 'other/model-a');
  assert.equal(f.client.resolveModel('explicit/model'), 'explicit/model');
  const settings = f.read(f.settingsFile);
  assert.equal(settings.defaultProvider, 'mixrouter');
  assert.equal(settings.defaultModel, 'mixr-main');
  assert.equal(settings.subagents.defaultModel, 'mixrouter/mixr-subagent');
  assert.equal(settings.subagents.defaultThinking, 'high');
  assert.equal(settings.modelThinkingLevels['mixrouter/mixr-subagent'], 'high');
  assert.deepEqual(settings.subagents.agentOverrides, f.settings.subagents.agentOverrides);
  assert.deepEqual(settings.enabledModels, ['other/*', 'mixrouter/mixr-main', 'mixrouter/mixr-subagent']);
  assert.deepEqual(settings.defaultTools, f.settings.defaultTools);
  assert.deepEqual(settings.packages, f.settings.packages);
  assert.deepEqual(f.read(f.modelsFile).providers.untouched, f.models.providers.untouched);
  assert.equal(JSON.stringify(state).includes('private-token'), false);
  assert.equal(JSON.stringify(state).includes('keep-secret'), false);
  assert.equal(fs.statSync(f.settingsFile).mode & 0o777, 0o600);
});

test('Pi agent settings are a field patch and do not reconnect or rewrite the model catalog', t => {
  const f = fixture(t), before = fs.readFileSync(f.modelsFile, 'utf8');
  const state = f.save({ agent_settings: { 'compaction.enabled': false, 'compaction.reserveTokens': 24000,
    'retry.maxRetries': 6, steeringMode: 'all', 'codemode.mode': 'only', httpIdleTimeoutMs: 'disabled' } });
  const settings = f.read(f.settingsFile);
  assert.deepEqual(settings.compaction, { ...f.settings.compaction, enabled: false, reserveTokens: 24000 });
  assert.deepEqual(settings.retry, { provider: { maxRetries: 0 }, maxRetries: 6 });
  assert.equal(settings.steeringMode, 'all');
  assert.equal(settings.codemode.mode, 'only');
  assert.equal(settings.defaultModel, f.settings.defaultModel);
  assert.equal(fs.readFileSync(f.modelsFile, 'utf8'), before);
  assert.equal(state.agent_settings.find(field => field.key === 'httpIdleTimeoutMs').value, 'disabled');
  f.save({ agent_settings: { 'compaction.reserveTokens': null } });
  assert.equal(f.client.inspect().agent_settings.find(field => field.key === 'compaction.reserveTokens').value, 16384);
  assert.deepEqual(f.read(f.settingsFile).compaction.modelOverrides, f.settings.compaction.modelOverrides);
});

test('Pi rejects malformed settings, unsupported efforts, missing slots and mixed sync without writes', t => {
  const f = fixture(t), beforeModels = fs.readFileSync(f.modelsFile, 'utf8'), beforeSettings = fs.readFileSync(f.settingsFile, 'utf8');
  const cases = [
    { agent_settings: { 'retry.maxRetries': -1 } },
    { agent_settings: { 'compaction.reserveTokens': 1.2 } },
    { agent_settings: { 'retry.enabled': 'true' } },
    { agent_settings: { steeringMode: 'unsupported' } },
    { agent_settings: { unrecognized: true } },
    { agent_settings: [] },
    { model: 'channel/model-a', subagent: 'missing/model' },
    { model: 'channel/model-a', subagent_thinking_level: 'ultra' },
    { sync: true, subagent: 'channel/model-a' },
    { sync: true, agent_settings: { hideThinkingBlock: true } },
  ];
  for (const body of cases) assert.throws(() => f.save(body), { statusCode: 400 });
  assert.equal(fs.readFileSync(f.modelsFile, 'utf8'), beforeModels);
  assert.equal(fs.readFileSync(f.settingsFile, 'utf8'), beforeSettings);
});

test('Pi sync tolerates removed targets without silently changing defaults', t => {
  const f = fixture(t);
  f.save({ model: 'channel/model-a', subagent: 'other/model-a' });
  const settings = fs.readFileSync(f.settingsFile, 'utf8');
  f.providers[0].enabled = false;
  let state = f.save({ sync: true });
  assert.equal(state.selected, 'channel/model-a');
  assert.equal(state.connected, false);
  assert.equal(state.catalog_changed, false);
  assert.deepEqual(f.read(f.modelsFile).providers.mixrouter.models.map(model => model.id), ['mixr-subagent', 'other/model-a']);
  assert.equal(fs.readFileSync(f.settingsFile, 'utf8'), settings);
  f.providers[1].enabled = false;
  state = f.save({ sync: true });
  assert.equal(state.models.length, 0);
  assert.deepEqual(f.read(f.modelsFile).providers.mixrouter.models, []);
  f.providers[0].enabled = true;
  state = f.save({ sync: true });
  assert.equal(state.connected, true);
  assert.equal(f.read(f.modelsFile).providers.mixrouter.models[0].thinkingLevelMap.xhigh, 'xhigh');
});

test('Pi uses revision checks for settings edits and shared channel changes', t => {
  const f = fixture(t), revision = f.client.inspect().revision;
  f.save({ agent_settings: { hideThinkingBlock: true } });
  assert.throws(() => f.client.save({ revision, model: 'channel/model-a' }), { statusCode: 409 });
  const next = f.client.inspect().revision;
  f.providers[0].enabled = false;
  assert.throws(() => f.client.save({ revision: next, agent_settings: { hideThinkingBlock: false } }), { statusCode: 409 });
});

test('Pi preserves symlinks and rolls back models when settings cannot be written', t => {
  const f = fixture(t), target = path.join(f.directory, 'linked-settings.json');
  fs.renameSync(f.settingsFile, target);
  fs.symlinkSync(target, f.settingsFile);
  f.save({ agent_settings: { hideThinkingBlock: true } });
  assert.equal(fs.lstatSync(f.settingsFile).isSymbolicLink(), true);
  const before = fs.readFileSync(f.modelsFile, 'utf8'), settings = fs.readFileSync(target, 'utf8');
  const realTarget = fs.realpathSync(target);
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (source, dest) => {
    if (dest === realTarget) throw Object.assign(new Error('write denied'), { code: 'EACCES' });
    return rename(source, dest);
  });
  assert.throws(() => f.save({ model: 'channel/model-b' }), /write denied/);
  assert.equal(fs.readFileSync(f.modelsFile, 'utf8'), before);
  assert.equal(fs.readFileSync(target, 'utf8'), settings);
});

test('Pi migration resolves an older shared alias and does not impose a model allowlist', t => {
  const f = fixture(t);
  const settings = { ...f.settings, defaultModel: 'mixr-main' };
  delete settings.enabledModels;
  fs.writeFileSync(f.settingsFile, JSON.stringify(settings));
  assert.equal(f.client.inspect().selected, 'channel/model-a');
  f.save({ model: 'channel/model-a' });
  assert.equal(f.read(f.settingsFile).enabledModels, undefined);
  settings.defaultProvider = 'unrelated';
  fs.writeFileSync(f.settingsFile, JSON.stringify(settings));
  assert.equal(f.client.inspect().connected, false);
});

test('Pi imports every enabled route and upgrades the old two-alias cycling scope', t => {
  const f = fixture(t);
  fs.writeFileSync(f.settingsFile, JSON.stringify({ ...f.settings,
    enabledModels: ['mixrouter/mixr-main', 'mixrouter/mixr-subagent'] }));
  f.save({ model: 'channel/model-a', subagent: 'other/model-a' });
  assert.deepEqual(f.read(f.modelsFile).providers.mixrouter.models.map(model => model.id),
    ['mixr-main', 'mixr-subagent', 'channel/model-a', 'channel/model-b', 'other/model-a']);
  assert.deepEqual(f.read(f.settingsFile).enabledModels, ['mixrouter/**']);
  f.save({ sync: true });
  assert.equal(f.client.inspect().catalog_changed, false);
});

test('Pi native model and thinking selection survives catalog sync and is shown as connected', t => {
  const f = fixture(t);
  f.save({ model: 'channel/model-a', subagent: 'other/model-a' });
  const settings = f.read(f.settingsFile);
  settings.defaultModel = 'channel/model-b';
  settings.modelThinkingLevels = { 'mixrouter/channel/model-b': 'high', 'mixrouter/mixr-main': 'xhigh' };
  fs.writeFileSync(f.settingsFile, JSON.stringify(settings));
  const before = fs.readFileSync(f.settingsFile, 'utf8');
  const state = f.save({ sync: true });
  assert.equal(state.connected, true);
  assert.equal(state.selected, 'channel/model-b');
  assert.equal(state.thinking_level, 'high');
  assert.equal(state.slot_main, 'channel/model-a');
  assert.equal(state.client_model, 'channel/model-b');
  assert.equal(state.subagent, 'other/model-a');
  assert.equal(fs.readFileSync(f.settingsFile, 'utf8'), before);
  assert.equal(f.client.resolveModel('mixr-main'), 'channel/model-a');
  assert.equal(f.client.resolveModel('channel/model-b'), 'channel/model-b');
});

test('Pi recognizes a native subagent alias selection without moving the main slot', t => {
  const f = fixture(t);
  f.save({ model: 'channel/model-a', subagent: 'other/model-a' });
  const settings = f.read(f.settingsFile);
  settings.defaultModel = 'mixr-subagent';
  settings.modelThinkingLevels = { 'mixrouter/mixr-subagent': 'high' };
  fs.writeFileSync(f.settingsFile, JSON.stringify(settings));
  const state = f.save({ sync: true });
  assert.equal(state.connected, true);
  assert.equal(state.selected, 'other/model-a');
  assert.equal(state.client_model, 'mixr-subagent');
  assert.equal(state.thinking_level, 'high');
  assert.equal(state.slot_main, 'channel/model-a');
});

test('Pi keeps a removed native selection visible while reporting it unavailable', t => {
  const f = fixture(t);
  f.save({ model: 'channel/model-a', subagent: 'channel/model-b' });
  const settings = f.read(f.settingsFile);
  settings.defaultModel = 'other/model-a';
  fs.writeFileSync(f.settingsFile, JSON.stringify(settings));
  f.providers[1].enabled = false;
  const state = f.save({ sync: true });
  assert.equal(state.connected, false);
  assert.equal(state.selected, 'other/model-a');
  assert.equal(state.client_model, 'other/model-a');
  assert.equal(state.slot_main, 'channel/model-a');
  assert.equal(f.read(f.settingsFile).defaultModel, 'other/model-a');
  f.providers[1].enabled = true;
  assert.equal(f.save({ sync: true }).connected, true);
});

test('Pi 无变化的保存和目录同步不轮换备份，停用子代理渠道不再显示已配置', t => {
  const f = fixture(t), selection = { model: 'channel/model-a', subagent: 'other/model-a' };
  f.save(selection);
  const backups = () => fs.readdirSync(f.directory).filter(name => name.includes('.bak-mixui-')).sort();
  const before = backups();
  for (let i = 0; i < 6; i++) f.save(selection);
  f.save({ sync: true });
  assert.deepEqual(backups(), before);
  f.providers[1].enabled = false;
  assert.equal(f.save({ sync: true }).subagent_configured, false);
});

test('Pi 保存产生的两份备份可分别预览和原位恢复，保留第三方配置和恢复前版本', t => {
  const f = fixture(t);
  fs.writeFileSync(f.modelsFile, '{"providers":{"custom":{"apiKey":"original-secret"}}}\n');
  fs.writeFileSync(f.settingsFile, '{"defaultProvider":"custom","defaultModel":"prior","theme":"system"}\n');
  const files = [[f.modelsFile, 'pi-models'], [f.settingsFile, 'pi-settings']];
  const originals = files.map(([file]) => fs.readFileSync(file));
  f.save({ model: 'channel/model-b', subagent: 'other/model-a' });
  const backups = fs.readdirSync(f.directory).filter(name => name.includes('.bak-mixui-'));
  assert.equal(backups.length, 2);
  const opts = { root: f.directory, home: f.directory, env: { PI_CODING_AGENT_DIR: f.directory } };
  for (const [index, [file, targetId]] of files.entries()) {
    const name = backups.find(n => n.startsWith(path.basename(file) + '.'));
    const backup = path.join(f.directory, name);
    const live = fs.readFileSync(file);
    const preview = restoreBackup({ ...opts, backup });
    assert.equal(preview.targetId, targetId);
    assert.equal(preview.file, file);
    assert.equal(preview.dryRun, true);
    assert.deepEqual(fs.readFileSync(file), live);
    if (file === f.settingsFile) {
      assert.throws(() => restoreBackup({ ...opts, backup: name, yes: true }), { code: 'undecidable_target' });
    }
    const result = restoreBackup({ ...opts, backup: name, file, yes: true });
    assert.equal(result.restored, true);
    assert.match(result.note, /重启 Pi/);
    assert.doesNotMatch(JSON.stringify([preview, result]), /original-secret|private-token|Claude/);
    assert.deepEqual(fs.readFileSync(result.safetyBackup), live);
    assert.deepEqual(fs.readFileSync(file), originals[index]);
    assert.deepEqual(fs.readFileSync(backup), originals[index]);
  }
});
