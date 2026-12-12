'use strict';
// Generate the CLI's Gemini catalog from the shared provider libraries.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { isObject, invalid } = require('../validation');
const { writeJsonAtomic, writeFileAtomic } = require('../atomic-write');
const { isJsonRequest } = require('../http/local-access');
const { channelPrefixes, registeredModels, usableProvider } = require('../routing/resolve');
const { wireOf } = require('../routing/endpoints');

const PREFIX = 'mixr-agy-';
const MAIN = PREFIX + 'main';
const URI = 'gemini-api:///models/';
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
const digest = data => crypto.createHash('sha256').update(JSON.stringify(data)).digest('hex');
const fail = (statusCode, message) => Object.assign(new Error(message), { statusCode });
const keyFor = id => PREFIX + digest(id).slice(0, 16);
const validName = name => typeof name === 'string' && name.length <= 256 && name.trim() && !/[\x00-\x1f\x7f]/.test(name);
// A literal slash, colon, space or suffix in a model name must not become a
// path segment or an API method. Only previously synced IDs may resolve.
const routeFor = id => SEGMENT.test(id.slice(id.indexOf('/') + 1)) ? id : keyFor(id);

function isSubagentRequest(body) {
  // agy adds this block to the system instruction of a delegated conversation,
  // even when the subagent inherits the parent's model URL.
  const instruction = body?.systemInstruction ?? body?.system_instruction;
  const parts = Array.isArray(instruction?.parts) ? instruction.parts : [];
  return parts.some(part => typeof part?.text === 'string' &&
    /^<subagent_reminder>\r?\nYou are running as a subagent, invoked by a caller agent\b[\s\S]*?^<\/subagent_reminder>\s*$/m.test(part.text));
}

function documentAt(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const value = JSON.parse(raw.replace(/^\uFEFF/, ''));
    if (isObject(value)) return { raw, value };
  } catch (e) { if (e.code === 'ENOENT') return { raw: null, value: {} }; }
  throw invalid(`无法读取 agy ${path.basename(file)}，未覆盖文件`);
}

function createAgyClient({ home, dataDir = home, routerURL, getProviders }) {
  const file = path.join(home, '.gemini', 'antigravity-cli', 'settings.json');
  const metaFile = path.join(dataDir, 'agy-catalog.json');
  const base = routerURL + '/agy';
  function library() {
    const seen = new Set(), result = [];
    for (const app of ['claude', 'codex']) {
      const group = getProviders(app) || [];
      const prefixes = channelPrefixes(group);
      for (const p of group) {
        if (typeof p.id !== 'string' || !SEGMENT.test(p.id)) continue;
        if (seen.has(p.id)) throw invalid('渠道 ID 重复，无法确定 agy 的目标渠道');
        seen.add(p.id);
        const prefix = prefixes.get(p.id);
        result.push({ id: p.id, name: p.name || p.id, app, enabled: usableProvider(p),
          prefix: app === 'codex' ? 'codex-' + prefix : prefix,
          wire_api: wireOf(p, app), models: registeredModels(p).filter(validName) });
      }
    }
    return result;
  }
  function read() {
    const settingsDoc = documentAt(file), settings = settingsDoc.value;
    const meta = documentAt(metaFile).value;
    const custom = settings.customModelsConfig?.customModels;
    if ((settings.customModelsConfig !== undefined && !isObject(settings.customModelsConfig)) ||
        (custom !== undefined && !isObject(custom))) throw invalid('agy 设置格式错误，未覆盖文件');
    if (Object.keys(meta).length && (meta.version !== 1 || !Array.isArray(meta.ids)
      || meta.ids.some(id => !validNameId(id)) || (meta.subagent && !validNameId(meta.subagent))
      || !LEVELS.includes(meta.level)))
      throw invalid('agy 目录格式错误，未覆盖文件');
    const providers = library();
    const synced = new Map(), aliases = new Map((meta.ids || []).map(id => [routeFor(id), id]));
    let selected = '', level = meta.level || 'xhigh';
    for (const [key, value] of Object.entries(custom || {})) {
      if (!key.startsWith(PREFIX)) continue;
      const name = value?.modelName;
      const route = typeof name === 'string' && name.startsWith(URI) ? name.slice(URI.length) : '';
      const id = aliases.get(route) || route;
      if (!validNameId(id) || routeFor(id) !== route || typeof value.label !== 'string'
          || (key !== MAIN && key !== keyFor(id)) || synced.has(id)) throw invalid('agy 受管模型配置冲突，未覆盖文件');
      synced.set(id, value);
      if (key === MAIN) { selected = id; level = value.thinkingLevel || level; }
    }
    if (!LEVELS.includes(level)) throw invalid('agy 推理强度无效，未覆盖文件');
    const subagent = meta.subagent || '';
    const rows = describe(providers, synced, [selected, subagent]);
    const current = rows.find(m => m.id === selected);
    const connected = settings.modelProvider === 'gemini' && !!current?.enabled && current.synced;
    const revision = digest([settings, meta, providers, base]);
    const entries = catalogEntries(rows, selected);
    const changed = entries.length !== synced.size || entries.some(m => !m.synced || synced.get(m.id).label !== m.label
      || synced.get(m.id).thinkingLevel !== level);
    return { settingsDoc, synced, info: {
      config_path: file, base_url: base, revision, connected, providers, models: rows, selected,
      thinking_level: level, levels: LEVELS, subagent, catalog_changed: changed } };
  }
  function validNameId(id) {
    if (typeof id !== 'string' || !id.includes('/')) return false;
    const at = id.indexOf('/');
    return SEGMENT.test(id.slice(0, at)) && validName(id.slice(at + 1));
  }
  function describe(providers, synced, selections) {
    const byId = new Map(providers.map(p => [p.id, p]));
    const registered = new Set(providers.flatMap(p => p.models.map(model => p.id + '/' + model)));
    const ids = new Set([...registered, ...selections.filter(Boolean)]);
    const rows = [];
    for (const id of ids) {
      const at = id.indexOf('/'), pid = id.slice(0, at), model = id.slice(at + 1);
      const p = byId.get(pid);
      const enabled = !!p?.enabled && registered.has(id);
      rows.push({ id, provider_id: pid, provider: p?.name || pid, app: p?.app || '', model,
        label: `${p?.prefix || pid}/${model}`, enabled, wire: p?.wire_api || '',
        synced: synced.has(id) });
    }
    return rows;
  }
  function catalogEntries(rows, selected) {
    // Keep the saved main binding if a channel edit makes it unavailable.
    return rows.filter(m => m.enabled || m.id === selected);
  }
  function save(input) {
    const snapshot = read(), { info } = snapshot;
    if (input.revision !== info.revision) throw fail(409, 'agy 设置或渠道已变化，请重新读取后保存');
    const fields = Object.keys(input).filter(key => key !== 'revision');
    if (!fields.length || fields.some(key => !['selected', 'thinking_level', 'subagent'].includes(key)))
      throw invalid('请在渠道库编辑模型和协议，在 agy 模型设置选择主模型、子代理与推理强度');
    const selected = input.selected ?? info.selected;
    const level = input.thinking_level ?? info.thinking_level;
    const subagent = input.subagent ?? info.subagent;
    if (typeof selected !== 'string' || typeof subagent !== 'string' || !LEVELS.includes(level))
      throw invalid('请选择有效的 agy 模型和推理强度');
    if (!selected) throw invalid('请选择主模型');
    for (const target of [selected, input.subagent]) {
      if (target && !info.models.some(m => m.id === target && m.enabled)) throw invalid('agy 所选渠道或模型不可用');
    }
    return writeCatalog(snapshot, selected, level, subagent);
  }
  function writeCatalog({ settingsDoc, synced, info }, selected, level, subagent) {
    const entries = catalogEntries(info.models, selected);
    const settings = settingsDoc.value;
    const oldSettings = JSON.stringify(settings);
    const config = settings.customModelsConfig ||= {};
    const next = Object.fromEntries(Object.entries(config.customModels || {}).filter(([key]) => !key.startsWith(PREFIX)));
    const labels = new Set(Object.values(next).map(item => item?.label));
    for (const item of entries) {
      if (labels.has(item.label)) throw invalid(`agy 模型名称冲突：${item.label}`);
      labels.add(item.label);
      const key = item.id === selected ? MAIN : keyFor(item.id);
      next[key] = { ...synced.get(item.id), modelName: URI + routeFor(item.id), label: item.label, thinkingLevel: level };
    }
    config.customModels = next;
    settings.modelProvider = 'gemini';
    settings.model = next[MAIN].label;
    // Empty legacy fields keep the generated metadata readable by older releases.
    const metadata = { version: 1, ids: entries.map(m => m.id), level, subagent, manual: [], hidden: [], overrides: {}, auxiliary: '' };
    const warnings = [];
    const target = fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink() ? fs.realpathSync(file) : file;
    const write = JSON.stringify(settings) !== oldSettings;
    if (write) writeJsonAtomic(target, settings, { backup: true, onWarn: message => warnings.push(message) });
    try { writeJsonAtomic(metaFile, metadata); }
    catch (error) {
      if (write) {
        try {
          if (settingsDoc.raw === null) fs.unlinkSync(target);
          else writeFileAtomic(target, settingsDoc.raw);
        } catch (rollbackError) {
          throw new AggregateError([error, rollbackError], 'agy 目录写入失败，设置文件也未能恢复，请核对备份');
        }
      }
      throw error;
    }
    return { ...read().info, warnings };
  }
  function syncCatalog() {
    const snapshot = read(), { settingsDoc, info } = snapshot;
    if (settingsDoc.value.modelProvider !== 'gemini' || !info.selected || !info.catalog_changed) return [];
    return writeCatalog(snapshot, info.selected, info.thinking_level, info.subagent).warnings;
  }
  function resolve(modelIn, body) {
    const { info: { models, selected, subagent } } = read();
    const main = models.find(m => m.id === selected);
    const exact = models.find(m => m.id === modelIn || routeFor(m.id) === modelIn);
    const child = isSubagentRequest(body);
    // Ordinary Flash Lite requests can be title generation. A delegated call
    // has its own instruction block, so those two choices remain independent.
    const match = child ? (subagent ? models.find(m => m.id === subagent) : exact || main)
      : exact || (modelIn === MAIN || modelIn === 'gemini-3.1-flash-lite' ? main
      : models.find(m => m.provider_id === main?.provider_id && m.model === modelIn && !modelIn.includes('/')));
    const unavailable = '此模型未接入 agy，请在共享渠道登记模型后到 agy 模型设置中选择';
    if (!match) throw fail(400, unavailable);
    const provider = getProviders(match.app)?.find(p => p.id === match.provider_id);
    if (!match.enabled || !usableProvider(provider)) throw fail(503, 'agy 所选渠道或模型不可用，请在模型设置中重新选择');
    if (!match.synced) throw fail(400, unavailable);
    const model = match.model;
    const rule = { id: `agy:${provider.id}`, app: match.app, provider: provider.id, model, strategy: 'priority' };
    return { rule, provider, model, providerApp: match.app, agyWire: match.wire,
      strategy: rule.strategy, members: [{ provider, model, weight: 1 }] };
  }
  async function handler({ req, url, readObject, send, sendErr }) {
    if (url.pathname !== '/api/agy/config') return false;
    if (req.method === 'GET') send(200, read().info);
    else if (req.method === 'POST') {
      if (!isJsonRequest(req)) sendErr(415, 'Content-Type 必须是 application/json');
      else send(200, save(await readObject()));
    } else sendErr(405, 'method not allowed');
    return true;
  }
  return { handler, resolve, syncCatalog };
}
module.exports = { createAgyClient };
