'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { LIVE_FILES } = require('../paths');
const { writeJsonAtomic, writeFileAtomic } = require('../atomic-write');
const { backupFile } = require('../config-backup');
const { isJsonRequest } = require('../http/local-access');
const { buildPiCatalog, THINKING_LEVELS } = require('./pi-catalog');
const { describeSettings, applySettings, describeResources } = require('./pi-settings');

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const fail = (statusCode, message) => Object.assign(new Error(message), { statusCode });

function writeTarget(file) {
  let stat;
  try { stat = fs.lstatSync(file); }
  catch (error) { if (error.code === 'ENOENT') return file; throw error; }
  return stat.isSymbolicLink() ? fs.realpathSync(file) : file;
}

function readDocument(file) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    let doc;
    try { doc = JSON.parse(text); } catch { throw fail(400, `${path.basename(file)} 不是合法 JSON`); }
    if (!isObject(doc)) throw fail(400, `${path.basename(file)} 必须是 JSON 对象`);
    return { text, doc };
  } catch (error) {
    if (error.code === 'ENOENT') return { text: null, doc: {} };
    if (error.statusCode) throw error;
    throw fail(403, `无法读取 Pi ${path.basename(file)}，未修改配置`);
  }
}

// 接管前的备份可能只有第三方 provider，恢复与客户端读取共用结构校验。
function validatePiModels(doc) {
  if (doc.providers !== undefined && !isObject(doc.providers))
    throw fail(400, 'Pi models.json 的 providers 必须是对象，未修改配置');
  const provider = doc.providers?.mixrouter;
  if (provider !== undefined && (!isObject(provider)
    || (provider.models !== undefined && !Array.isArray(provider.models))))
    throw fail(400, 'Pi 的 MixRouter 模型配置格式无效，未修改配置');
  return provider;
}

function createPiClient({ env = process.env, home = os.homedir(), routerURL, routerToken, getProviders, getSlots }) {
  const modelsFile = LIVE_FILES.piModels(env, home);
  const settingsFile = LIVE_FILES.piSettings(env, home);
  const baseUrl = routerURL.replace(/\/+$/, '') + '/pi';

  function read() {
    const models = readDocument(modelsFile), settings = readDocument(settingsFile);
    const provider = validatePiModels(models.doc);
    const imported = isObject(provider) && Array.isArray(provider.models)
      ? provider.models.filter(model => isObject(model) && typeof model.id === 'string' && model.id)
      : [];
    const savedCatalog = models.doc.x_mixrouter?.pi_catalog;
    const archived = Array.isArray(savedCatalog) ? savedCatalog : [];
    const source = [...imported.filter(m => !m.id.startsWith('mixr-')),
      ...archived.filter(row => !row.slot).map(row => row.definition)];
    const catalog = buildPiCatalog(getProviders(), [], source, archived);
    const choices = catalog.entries.map(entry => entry.choice);
    const savedSlots = models.doc.x_mixrouter?.pi_slots || {};
    const initial = settings.doc.defaultProvider === 'mixrouter' ? settings.doc.defaultModel : '';
    const legacySlot = (getSlots?.() || []).find(slot => slot.alias === initial);
    const legacy = legacySlot && choices.find(model => model.provider_id === legacySlot.provider && model.model === legacySlot.model);
    const main = savedSlots.main || (choices.some(m => m.id === initial) ? initial : legacy?.id || '');
    const subagent = savedSlots.subagent || main;
    const slots = { main, subagent };
    const slotArchive = Object.entries(slots).flatMap(([slot, target]) => {
      const entry = catalog.archive.find(row => row.definition.id === target);
      const previous = archived.find(row => row.slot === slot);
      const sameTarget = !previous || (entry
        ? previous.provider === entry.provider && previous.model === entry.model
        : previous.target === target);
      if (!entry) return previous && sameTarget ? [previous] : [];
      // Native Pi can edit alias capabilities directly. Associate those edits
      // with their target so sync preserves them without moving them to a new model.
      const saved = sameTarget && imported.find(model => model.id === `mixr-${slot}`);
      const metadata = saved || (sameTarget && previous?.definition) || entry.definition;
      return [{ provider: entry.provider, model: entry.model, slot, target,
        definition: { ...metadata, id: `mixr-${slot}`,
          name: `${slot === 'main' ? '主模型' : '子代理模型'} · ${entry.definition.name}` } }];
    });
    const definitions = [
      ...slotArchive.filter(row => choices.some(choice => choice.id === slots[row.slot])).map(row => row.definition),
      ...catalog.entries.map(row => row.definition),
    ];
    const revision = crypto.createHash('sha256')
      .update(JSON.stringify([models.text, settings.text, catalog, slots])).digest('hex');
    const compatible = !provider || provider.api === 'anthropic-messages'
      && imported.every(model => (!model.api || model.api === 'anthropic-messages') && !model.baseUrl);
    return { models, settings, provider, imported, choices, definitions, compatible, revision,
      archive: [...catalog.archive, ...slotArchive], slots };
  }

  function describe(current) {
    const { models, settings, provider, imported, choices, definitions, compatible, revision } = current;
    const nativeModel = settings.doc.defaultProvider === 'mixrouter' ? settings.doc.defaultModel : '';
    const nativeSlot = /^mixr-(main|subagent)$/.exec(nativeModel || '')?.[1];
    const selected = nativeSlot ? current.slots[nativeSlot] : nativeModel || current.slots.main;
    const clientModel = nativeModel || 'mixr-main';
    return {
      status: choices.length && compatible ? 'ready' : !models.text ? 'missing' : 'unavailable',
      config_path: modelsFile, settings_path: settingsFile, base_url: baseUrl,
      connected: !!(compatible && provider?.baseUrl?.replace(/\/+$/, '') === baseUrl
        && provider?.apiKey === routerToken && settings.doc.defaultProvider === 'mixrouter'
        && choices.some(model => model.id === selected)
        && imported.some(model => model.id === nativeModel)),
      selected, subagent: current.slots.subagent, models: choices,
      client_model: nativeModel, slot_main: current.slots.main,
      thinking_level: settings.doc.modelThinkingLevels?.[`mixrouter/${clientModel}`] || settings.doc.defaultThinkingLevel || '',
      subagent_thinking_level: settings.doc.subagents?.defaultThinking
        || settings.doc.modelThinkingLevels?.['mixrouter/mixr-subagent'] || settings.doc.defaultThinkingLevel || '',
      subagent_configured: settings.doc.subagents?.defaultModel === 'mixrouter/mixr-subagent'
        && choices.some(model => model.id === current.slots.subagent),
      agent_settings: describeSettings(settings.doc),
      resources: describeResources(settings.doc),
      catalog_changed: JSON.stringify(imported) !== JSON.stringify(definitions),
      revision,
      ...(!choices.length ? { error: '渠道库中没有已启用的模型，请先新建或启用渠道' }
        : !compatible ? { error: 'Pi 的 MixRouter 模型需使用 Anthropic Messages 协议且共享接入地址' } : {}),
    };
  }

  function inspect() {
    try { return describe(read()); }
    catch (error) {
      return { status: 'unavailable', config_path: modelsFile, settings_path: settingsFile,
        base_url: baseUrl, connected: false, selected: '', models: [], revision: null, error: error.message };
    }
  }

  function save(input) {
    const current = read();
    if (input.revision !== current.revision) throw fail(409, 'Pi 配置已变化，请重新读取后保存');
    const before = describe(current);
    if (input.sync !== undefined && typeof input.sync !== 'boolean') throw fail(400, 'sync 必须是布尔值');
    const syncOnly = input.sync === true;
    const selectionKeys = ['model', 'subagent', 'thinking_level', 'subagent_thinking_level'];
    const selectionWrite = selectionKeys.some(key => input[key] !== undefined);
    if (syncOnly && (selectionWrite || input.agent_settings !== undefined))
      throw fail(400, '同步目录不能同时修改模型或 Agent 设置');
    if (!syncOnly && !selectionWrite && input.agent_settings === undefined)
      throw fail(400, '未提供要保存的 Pi 设置');
    let settings = input.agent_settings === undefined ? { ...current.settings.doc }
      : applySettings(current.settings.doc, input.agent_settings);
    if (!syncOnly && !selectionWrite) {
      if (JSON.stringify(settings) === JSON.stringify(current.settings.doc)) return { ...before, warnings: [] };
      const warnings = [], target = writeTarget(settingsFile);
      backupFile(target, { onWarn: message => warnings.push(message) });
      writeJsonAtomic(target, settings);
      return { ...inspect(), warnings };
    }
    if (!current.compatible) throw fail(400, before.error);
    const slots = syncOnly ? current.slots : {
      main: input.model ?? current.slots.main,
      subagent: input.subagent ?? (current.slots.subagent || input.model || current.slots.main),
    };
    if (!syncOnly) for (const [slot, target] of Object.entries(slots)) {
      const choice = current.choices.find(model => model.id === target);
      if (!choice) throw fail(400, `${slot === 'main' ? '主模型' : '子代理模型'}的渠道或模型不可用，请重新选择`);
      const level = input[slot === 'main' ? 'thinking_level' : 'subagent_thinking_level'];
      if (level !== undefined && (!THINKING_LEVELS.includes(level) || !choice.thinking_levels.includes(level)))
        throw fail(400, `${slot === 'main' ? '主模型' : '子代理模型'}不支持所选推理强度`);
    }
    const slotArchive = Object.entries(slots).flatMap(([slot, target]) => {
      const previous = current.archive.find(row => row.slot === slot);
      if (target === current.slots[slot] && previous) return [previous];
      const entry = current.archive.find(row => !row.slot && row.definition.id === target);
      return entry ? [{ provider: entry.provider, model: entry.model, slot, target,
        definition: { ...entry.definition, id: `mixr-${slot}`,
          name: `${slot === 'main' ? '主模型' : '子代理模型'} · ${entry.definition.name}` } }] : [];
    });
    const definitions = [
      ...slotArchive.filter(row => current.choices.some(choice => choice.id === slots[row.slot])).map(row => row.definition),
      ...current.choices.map(choice => current.archive.find(row => !row.slot && row.definition.id === choice.id).definition),
    ];
    const models = { ...current.models.doc,
      x_mixrouter: { ...current.models.doc.x_mixrouter,
        pi_catalog: [...current.archive.filter(row => !row.slot), ...slotArchive], pi_slots: slots },
      providers: { ...current.models.doc.providers,
      mixrouter: { ...current.provider, api: 'anthropic-messages', baseUrl, apiKey: routerToken,
        models: definitions } } };
    if (!syncOnly) {
      settings = { ...settings, defaultProvider: 'mixrouter', defaultModel: 'mixr-main',
        subagents: { ...settings.subagents, defaultProvider: 'mixrouter', defaultModel: 'mixrouter/mixr-subagent',
          ...(input.subagent_thinking_level === undefined ? {} : { defaultThinking: input.subagent_thinking_level }) },
      };
      if (Array.isArray(settings.enabledModels)) {
        const oldAliases = new Set(['mixrouter/mixr-main', 'mixrouter/mixr-subagent']);
        settings.enabledModels = settings.enabledModels.length === 2
          && settings.enabledModels.every(model => oldAliases.has(model))
          ? ['mixrouter/**']
          : [...new Set([...settings.enabledModels, ...(!settings.enabledModels.includes('mixrouter/**')
            ? [...oldAliases] : [])])];
      }
      if (input.thinking_level !== undefined) settings.defaultThinkingLevel = input.thinking_level;
      for (const [slot, level] of [['main', input.thinking_level], ['subagent', input.subagent_thinking_level]]) {
        if (level !== undefined) settings.modelThinkingLevels = {
          ...settings.modelThinkingLevels, [`mixrouter/mixr-${slot}`]: level,
        };
      }
    }
    const modelsChanged = JSON.stringify(models) !== JSON.stringify(current.models.doc);
    const settingsChanged = !syncOnly && JSON.stringify(settings) !== JSON.stringify(current.settings.doc);
    if (!modelsChanged && !settingsChanged) return { ...before, warnings: [] };
    const warnings = [];
    const modelsTarget = writeTarget(modelsFile);
    const settingsTarget = syncOnly ? null : writeTarget(settingsFile);
    if (modelsChanged) backupFile(modelsTarget, { onWarn: message => warnings.push(message) });
    if (settingsChanged) backupFile(settingsTarget, { onWarn: message => warnings.push(message) });
    // Both documents form one client selection. Restore the catalog if the
    // settings write fails, so a failed save does not silently move the endpoint.
    if (modelsChanged) writeJsonAtomic(modelsTarget, models);
    try { if (settingsChanged) writeJsonAtomic(settingsTarget, settings); }
    catch (error) {
      if (modelsChanged && current.models.text === null) fs.unlinkSync(modelsTarget);
      else if (modelsChanged) writeFileAtomic(modelsTarget, current.models.text);
      throw error;
    }
    return { ...inspect(), warnings };
  }

  async function handler({ req, url, readObject, send, sendErr }) {
    if (url.pathname !== '/api/pi/config') return false;
    if (req.method === 'GET') send(200, inspect());
    else if (req.method === 'POST') {
      if (!isJsonRequest(req)) sendErr(415, 'Content-Type 必须是 application/json');
      else send(200, save(await readObject()));
    } else sendErr(405, 'method not allowed');
    return true;
  }
  function resolveModel(model) {
    const match = /^mixr-(main|subagent)$/.exec(model);
    if (!match) return model;
    const target = read().slots[match[1]];
    if (!target) throw fail(503, `Pi ${match[1]} 槽位未配置，请在 Pi 模型设置中选择`);
    return target;
  }
  return { inspect, save, handler, resolveModel };
}

module.exports = { createPiClient, validatePiModels };
