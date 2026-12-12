'use strict';
// Antigravity CLI uses Gemini's native API. Only the MixRouter entries in
// customModels are managed. Neither keys nor the Claude model list are copied.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { isObject, invalid } = require('../validation');
const { writeJsonAtomic } = require('../atomic-write');
const { isJsonRequest } = require('../http/local-access');
const { channelPrefixes, usableProvider } = require('../routing/resolve');

const PREFIX = 'mixr-agy-';
const MAIN = PREFIX + 'main';
const URI = 'gemini-api:///models/';
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
const digest = data => crypto.createHash('sha256').update(JSON.stringify(data)).digest('hex');
const fail = (statusCode, message) => Object.assign(new Error(message), { statusCode });

function createAgyClient({ home, routerURL, getProviders }) {
  const file = path.join(home, '.gemini', 'antigravity-cli', 'settings.json');
  const base = routerURL + '/agy';

  function read() {
    let settings = {};
    try { settings = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); }
    catch (e) { if (e.code !== 'ENOENT') throw invalid('无法读取 agy settings.json，未覆盖文件'); }
    if (!isObject(settings) || (settings.customModelsConfig !== undefined && !isObject(settings.customModelsConfig)))
      throw invalid('agy 设置格式错误，未覆盖文件');
    const custom = settings.customModelsConfig?.customModels;
    if (custom !== undefined && !isObject(custom)) throw invalid('agy customModels 必须是对象');
    const group = getProviders();
    const prefixes = channelPrefixes(group);
    const providers = group.filter(p => typeof p.id === 'string' && SEGMENT.test(p.id)).map(p => ({
      id: p.id, name: p.name || p.id, enabled: usableProvider(p), prefix: prefixes.get(p.id),
    }));
    const models = [];
    let selected = '', level = 'high';
    for (const [key, value] of Object.entries(custom || {})) {
      if (!key.startsWith(PREFIX)) continue;
      const name = value?.modelName;
      const id = typeof name === 'string' && name.startsWith(URI) ? name.slice(URI.length) : '';
      const [provider_id, model, ...rest] = id.split('/');
      if (!provider_id || !model || rest.length || !SEGMENT.test(provider_id) || !SEGMENT.test(model)
          || typeof value.label !== 'string' || (key !== MAIN && key !== PREFIX + digest(id).slice(0, 16)))
        throw invalid('agy 受管模型配置冲突，未覆盖文件');
      const provider = providers.find(p => p.id === provider_id);
      models.push({ id, provider_id, provider: provider?.name || provider_id, model,
        label: value.label, enabled: !!provider?.enabled });
      if (key === MAIN) { selected = id; level = value.thinkingLevel || level; }
    }
    const revision = digest([settings, providers, base]);
    const connected = settings.modelProvider === 'gemini' && !!models.find(m => m.id === selected && m.enabled);
    return { settings, info: { config_path: file, base_url: base, revision, connected, providers,
      models, selected, thinking_level: level, levels: LEVELS } };
  }

  function save(input) {
    const { settings, info } = read();
    if (input.revision !== info.revision) throw fail(409, 'agy 设置或渠道已变化，请重新读取后保存');
    if (!['models', 'selected', 'thinking_level'].some(k => Object.hasOwn(input, k))) throw invalid('未提供 agy 配置');
    const ids = input.models ?? info.models.map(m => m.id);
    const selected = input.selected ?? info.selected;
    const level = input.thinking_level ?? info.thinking_level;
    if (!Array.isArray(ids) || ids.length > 100 || !ids.length || new Set(ids).size !== ids.length
        || !ids.includes(selected) || !LEVELS.includes(level)) throw invalid('请选择有效的 agy 模型和推理强度');
    const config = settings.customModelsConfig ||= {};
    const entries = Object.entries(config.customModels || {}).filter(([key]) => !key.startsWith(PREFIX));
    const labels = new Set(entries.map(([, value]) => value?.label));
    const next = Object.fromEntries(entries);
    for (const id of ids) {
      if (typeof id !== 'string') throw invalid('agy 模型必须是渠道 ID/模型名');
      const [pid, model, ...rest] = id.split('/');
      const provider = info.providers.find(p => p.id === pid);
      const existing = info.models.find(m => m.id === id);
      if (!model || rest.length || !SEGMENT.test(model) || (!provider?.enabled && (id === selected || !existing)))
        throw invalid('agy 渠道或模型不可用');
      const label = `${provider?.prefix || pid}/${model}`;
      if (labels.has(label)) throw invalid(`agy 模型名称冲突：${label}`);
      labels.add(label);
      const key = id === selected ? MAIN : PREFIX + digest(id).slice(0, 16);
      next[key] = { modelName: URI + id, label, thinkingLevel: level };
    }
    config.customModels = next;
    settings.modelProvider = 'gemini';
    settings.model = next[MAIN].label;
    const warnings = [];
    const target = fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink() ? fs.realpathSync(file) : file;
    writeJsonAtomic(target, settings, { backup: true, onWarn: message => warnings.push(message) });
    return { ...read().info, warnings };
  }

  function resolve(modelIn) {
    const { models, selected } = read().info;
    // Explicit provider IDs pin same-named models. For built-in agy choices
    // without a namespace, stay on the selected provider, never on a Claude slot.
    const id = modelIn === MAIN ? selected : modelIn.includes('/') ? modelIn
      : `${selected.split('/')[0]}/${modelIn}`;
    const match = models.find(m => m.id === id);
    if (!match) throw fail(400, '此模型未接入 agy，请在 agy 模型设置中选择');
    const provider = getProviders().find(p => p.id === match.provider_id);
    if (!usableProvider(provider)) throw fail(503, 'agy 所选渠道已停用、已删除或没有可用 Key');
    const model = match.model;
    const rule = { id: `agy:${provider.id}`, app: 'claude', provider: provider.id, model, strategy: 'priority' };
    return { rule, provider, model, strategy: rule.strategy, members: [{ provider, model, weight: 1 }] };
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
