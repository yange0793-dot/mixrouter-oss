'use strict';
// The CLI reads a Gemini catalog. Credentials and channel configuration stay in
// the provider library, and protocol overrides belong only to agy.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { isObject, invalid } = require('../validation');
const { writeJsonAtomic, writeFileAtomic } = require('../atomic-write');
const { isJsonRequest } = require('../http/local-access');
const { channelPrefixes, registeredModels, usableProvider } = require('../routing/resolve');
const { wireOf } = require('../routing/endpoints');
const { WIRES } = require('../model-probe');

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
const modes = ['auto', ...WIRES];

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
        if (!SEGMENT.test(p.id) || typeof p.id !== 'string') continue;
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
    const legacy = !Object.keys(meta).length;
    if (!legacy && (meta.version !== 1 || !Array.isArray(meta.ids) || !Array.isArray(meta.manual)
      || !Array.isArray(meta.hidden) || !isObject(meta.overrides) || meta.ids.some(id => !validNameId(id))
      || meta.manual.some(id => !validNameId(id)) || meta.hidden.some(id => !validNameId(id))
      || (meta.auxiliary && !validNameId(meta.auxiliary)) || !LEVELS.includes(meta.level)
      || Object.entries(meta.overrides).some(([id, mode]) => !validNameId(id) || !WIRES.includes(mode)))) throw invalid('agy 目录格式错误，未覆盖文件');
    const providers = library();
    const registered = new Set(providers.flatMap(p => p.models.map(model => p.id + '/' + model)));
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
    const manual = new Set(meta.manual || [...synced.keys()].filter(id => !registered.has(id)));
    const hidden = new Set(meta.hidden || []);
    const overrides = new Map(Object.entries(meta.overrides || {}));
    if (legacy) for (const id of manual) overrides.set(id, 'gemini');
    const auxiliary = meta.auxiliary || '';
    const rows = describe(providers, registered, manual, hidden, overrides, synced, selected, auxiliary);
    const current = rows.find(m => m.id === selected);
    const connected = settings.modelProvider === 'gemini' && !!current?.enabled && current.synced;
    const revision = digest([settings, meta, providers, base]);
    const active = rows.filter(m => m.enabled);
    const changed = active.length !== synced.size || active.some(m => !m.synced || synced.get(m.id).label !== m.label
      || synced.get(m.id).thinkingLevel !== level) || !!current && !current.enabled;
    return { settingsDoc, synced, manual, hidden, overrides, registered, info: {
      config_path: file, base_url: base, revision, connected, providers, models: rows, selected,
      thinking_level: level, levels: LEVELS, wires: WIRES, auxiliary, catalog_changed: changed,
      hidden_count: hidden.size } };
  }
  function validNameId(id) {
    if (typeof id !== 'string' || !id.includes('/')) return false;
    const at = id.indexOf('/');
    return SEGMENT.test(id.slice(0, at)) && validName(id.slice(at + 1));
  }
  function describe(providers, registered, manual, hidden, overrides, synced, selected, auxiliary) {
    const byId = new Map(providers.map(p => [p.id, p]));
    const ids = new Set([...registered, ...manual]);
    for (const id of [selected, auxiliary]) if (id) ids.add(id);
    const rows = [];
    for (const id of ids) {
      if (hidden.has(id)) continue;
      const at = id.indexOf('/'), pid = id.slice(0, at), model = id.slice(at + 1);
      const p = byId.get(pid), mode = overrides.get(id) || 'auto';
      const enabled = !!p?.enabled && (registered.has(id) || manual.has(id));
      if (!enabled && id !== selected && id !== auxiliary && !manual.has(id)) continue;
      rows.push({ id, provider_id: pid, provider: p?.name || pid, app: p?.app || '', model,
        label: `${p?.prefix || pid}/${model}`, enabled, wire_mode: mode,
        wire: mode === 'auto' ? p?.wire_api || 'gemini' : mode, registered: registered.has(id), synced: synced.has(id) });
    }
    return rows;
  }
  function save(input) {
    const { settingsDoc, synced, info, registered, manual, hidden, overrides } = read();
    if (input.revision !== info.revision) throw fail(409, 'agy 设置或渠道已变化，请重新读取后保存');
    if (!['models','selected','thinking_level','wire_mode','auxiliary','add','remove','restore','sync'].some(k => Object.hasOwn(input,k)))
      throw invalid('未提供 agy 配置');
    const selected = input.selected ?? info.selected;
    const level = input.thinking_level ?? info.thinking_level;
    const auxiliary = input.auxiliary ?? info.auxiliary;
    if (typeof selected !== 'string' || typeof auxiliary !== 'string' || !LEVELS.includes(level)) throw invalid('请选择有效的 agy 模型和推理强度');
    function setMode(id, mode) {
      if (!modes.includes(mode)) throw invalid('agy 上游协议无效');
      if (mode === 'auto') overrides.delete(id); else overrides.set(id, mode);
    }
    function add(id, mode) {
      if (!validNameId(id) || !info.providers.some(p => p.enabled && p.id === id.split('/')[0])) throw invalid('agy 渠道或模型不可用');
      if (!registered.has(id)) manual.add(id);
      hidden.delete(id);
      if (mode !== undefined) setMode(id, mode);
    }
    // The original API supplied an explicit list of native Gemini routes.
    if (input.models !== undefined) {
      const ids = input.models;
      if (!Array.isArray(ids) || !ids.length || ids.length > 100 || new Set(ids).size !== ids.length || !ids.includes(selected))
        throw invalid('请选择有效的 agy 模型和推理强度');
      manual.clear();
      for (const id of registered) if (!ids.includes(id)) hidden.add(id);
      for (const id of ids) add(id, overrides.get(id) || 'gemini');
    }
    if (input.restore === true) hidden.clear();
    if (input.add !== undefined) add(input.add, input.add_wire || 'auto');
    if (input.remove !== undefined) {
      const id = input.remove;
      if (!info.models.some(m => m.id === id) || [selected, auxiliary].includes(id)) throw invalid('请先更换默认模型或辅助模型');
      manual.delete(id); overrides.delete(id);
      if (registered.has(id)) hidden.add(id);
    }
    if (input.wire_mode !== undefined) {
      const id = input.wire_target ?? selected;
      if (!info.models.some(m => m.id === id && m.enabled) && id !== input.add)
        throw invalid('请选择可用的 agy 模型再设置协议');
      setMode(id, input.wire_mode);
    }
    const rows = describe(info.providers, registered, manual, hidden, overrides, synced, selected, auxiliary);
    const active = rows.filter(m => m.enabled);
    for (const target of [selected, auxiliary]) {
      if (target && !active.some(m => m.id === target)) throw invalid('agy 渠道或模型不可用，请更换默认或辅助模型');
    }
    if (!selected && (info.selected || input.selected !== undefined)) throw invalid('请选择默认模型');
    const settings = settingsDoc.value;
    const oldSettings = JSON.stringify(settings);
    const config = settings.customModelsConfig ||= {};
    const next = Object.fromEntries(Object.entries(config.customModels || {}).filter(([key]) => !key.startsWith(PREFIX)));
    const labels = new Set(Object.values(next).map(item => item?.label));
    for (const item of active) {
      if (labels.has(item.label)) throw invalid(`agy 模型名称冲突：${item.label}`);
      labels.add(item.label);
      const key = item.id === selected ? MAIN : keyFor(item.id);
      next[key] = { ...synced.get(item.id), modelName: URI + routeFor(item.id), label: item.label, thinkingLevel: level };
    }
    config.customModels = next;
    if (selected) { settings.modelProvider = 'gemini'; settings.model = next[MAIN].label; }
    const metadata = { version: 1, ids: active.map(m => m.id), manual: [...manual], hidden: [...hidden],
      overrides: Object.fromEntries(overrides), auxiliary, level };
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
  function resolve(modelIn) {
    const { info: { models, selected, auxiliary } } = read();
    const main = models.find(m => m.id === selected);
    const exact = models.find(m => m.id === modelIn || routeFor(m.id) === modelIn);
    // agy sends a separate, unqualified model for title generation.
    const match = exact || (modelIn === MAIN ? main : modelIn === 'gemini-3.1-flash-lite'
      ? models.find(m => m.id === (auxiliary || selected))
      : models.find(m => m.provider_id === main?.provider_id && m.model === modelIn && !modelIn.includes('/')));
    if (!match || !match.synced) throw fail(400, '此模型未接入 agy，请在 agy 模型设置中选择并同步目录');
    const provider = getProviders(match.app)?.find(p => p.id === match.provider_id);
    if (!match.enabled || !usableProvider(provider)) throw fail(503, 'agy 所选渠道已停用、已删除或没有可用 Key');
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
  return { handler, resolve };
}
module.exports = { createAgyClient };
