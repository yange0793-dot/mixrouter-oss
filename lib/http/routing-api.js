'use strict';
const compactLib = require('../routing/compact');
const { invalid, isObject } = require('../validation');
const { isDeepStrictEqual } = require('node:util');
const { registeredModels, normalizeModel, usableProvider } = require('../routing/resolve');
const { CLAUDE_SLOTS, CODEX_SLOT_NAME_RE } = require('../routing/slots');
const { canBindSession, sessionBindingProvider } = require('../routing/session-binding');
const { hasCtlChar } = require('../routing/headers');
const { resolveKey, activeKeyId } = require('../routing/keys');

function normalizeSessionBinding(value, providers) {
  if (value === null) return null;
  if (!isObject(value) || Object.keys(value).some(key => !['provider', 'key_id'].includes(key)))
    throw invalid('binding 必须为 null 或 {provider, key_id?}');
  if (typeof value.provider !== 'string' || !value.provider.trim() || hasCtlChar(value.provider))
    throw invalid('binding.provider 必须是非空渠道 ID');
  if (value.key_id !== undefined && typeof value.key_id !== 'string')
    throw invalid('binding.key_id 必须是字符串');
  const provider = sessionBindingProvider(providers, value.provider);
  if (!provider || provider.enabled === false) throw invalid('所选渠道不存在、重复或已停用');
  if (!registeredModels(provider).length) throw invalid('所选渠道没有登记模型，不能绑定会话');
  const binding = { provider: provider.id, key_id: value.key_id || '' };
  if (binding.key_id && !resolveKey(provider, binding.key_id))
    throw invalid('所选 Key 不存在、重复、已停用或不可用');
  if (!binding.key_id && !resolveKey(provider, activeKeyId(provider)))
    throw invalid('所选渠道当前没有可用 Key');
  return binding;
}
function createRoutingApi(deps) {
  const {
    getStore, getRoutes, setRoutes, getSlotMap, getSess, configureClaudeSplit, sessionList,
    mutateSessions, saveRoutes, compactWindow,
    slotsPublic, validateSlotPut, commitSlotUpdate, storeOf, requestLog,
  } = deps;

  return async function handle({ req, res, url, readObject, send, sendErr }) {
    const p = url.pathname;
    if (!(p.startsWith('/api/sessions') || p.startsWith('/api/compact') || p === '/api/routes' || p === '/api/claude/split' || p === '/api/slots' || p === '/api/slots/candidates')) return false;
    await (async () => {
      if (req.method === 'GET' && p === '/api/sessions') {
        return send(200, { binding_capability: getSess().bindingCapability || '', sessions: sessionList() });
      }
      if (req.method === 'DELETE' && p === '/api/sessions') {
        try {
          mutateSessions(() => {
            getSess().sessions.clear();
            getSess().clearTransient?.();
          });
        }
        catch (e) { return sendErr(e.statusCode || 500, e.message); }
        return send(200, { ok: true, cleared: true });
      }
      const bindingMatch = p.match(/^\/api\/sessions\/([^/]+)\/binding$/);
      if (req.method === 'PUT' && bindingMatch) {
        let key;
        try { key = decodeURIComponent(bindingMatch[1]); }
        catch { return sendErr(400, '会话键编码无效'); }
        const row = getSess().sessions.get(key);
        if (!row) return sendErr(404, '会话不存在(可能已过期)');
        const app = row.app || 'claude';
        if (!canBindSession(key, app))
          return sendErr(400, '此会话没有可靠的客户端会话 ID，不能固定渠道或 Key');
        try {
          const input = await readObject();
          if (!Object.hasOwn(input, 'binding')) return sendErr(400, '必须提供 binding (配置对象或 null 以恢复继承)');
          const binding = normalizeSessionBinding(input.binding, storeOf(app));
          const saved = getSess().setBinding(key, binding);
          return send(200, { ok: true, binding: saved });
        } catch (error) { return sendErr(error.statusCode || 400, error.message); }
      }
      const ms = p.match(/^\/api\/sessions\/([^/]+)$/);
      if (req.method === 'DELETE' && ms) {
        let key;
        try { key = decodeURIComponent(ms[1]); }
        catch { return sendErr(400, '会话键编码无效'); }
        if (!getSess().sessions.has(key)) return sendErr(404, '会话不存在(可能已过期)');
        try { mutateSessions(() => getSess().sessions.delete(key)); }
        catch (e) { return sendErr(e.statusCode || 500, e.message); }
        return send(200, { ok: true });
      }

      if (req.method === 'GET' && p === '/api/compact/window') {
        const q = url.searchParams;
        return send(200, { window: compactWindow.get({ scope: q.get('scope') || 'global', project: q.get('project') || '' }) });
      }
      if (req.method === 'POST' && p === '/api/compact/window') {
        return send(200, { ok: true, ...compactWindow.set(await readObject()) });
      }
      if (req.method === 'GET' && p === '/api/compact') {
        const app = url.searchParams.get('app') || 'claude';
        if (!['claude', 'codex'].includes(app)) return sendErr(400, 'app 必须是 claude 或 codex');
        return send(200, { compact: compactLib.compactPublic(getRoutes(), getStore(), app) });
      }
      if (req.method === 'POST' && p === '/api/compact') {
        const input = await readObject();
        const next = compactLib.selectCompact(getRoutes(), getStore(), input);
        saveRoutes(next);
        setRoutes(next); getSess().resetPools();
        return send(200, { ok: true, compact: compactLib.compactPublic(getRoutes(), getStore(), input.app), routes: getRoutes() });
      }

      if (req.method === 'PUT' && p === '/api/routes') {
        await readObject();
        return sendErr(410, '通用路由规则已移除:压缩规则请在「压缩设置」里配置(POST /api/compact)');
      }

      if (req.method === 'POST' && p === '/api/claude/split') {
        try { return send(200, configureClaudeSplit(await readObject())); }
        catch (e) { return sendErr(e.statusCode || 500, e.message); }
      }

      if (req.method === 'GET' && p === '/api/slots') {
        return send(200, { slots: slotsPublic() });
      }
      if (req.method === 'GET' && p === '/api/slots/candidates') {
        const app = url.searchParams.get('app');
        if (!['claude', 'codex'].includes(app)) return sendErr(400, '渠道组无效');
        const name = url.searchParams.get('name');
        const slot = slotsPublic()[app].find(s => s.name === name) || null;
        if (app === 'claude' && !CLAUDE_SLOTS.includes(name)) return sendErr(400, 'Claude 槽位名无效');
        if (app === 'codex' && !CODEX_SLOT_NAME_RE.test(name || '')) return sendErr(400, 'Codex 槽位名无效');

        const primaryCandidates = () => storeOf(app).filter(usableProvider).map(provider => ({
          provider: provider.id, provider_name: provider.name || provider.id, models: registeredModels(provider),
        })).filter(item => item.models.length);
        const requestedProvider = url.searchParams.get('provider') || '';
        const requestedModel = url.searchParams.get('model') || '';
        const needsPrimary = !slot?.provider || !slot.model;
        if (needsPrimary && !requestedProvider && !requestedModel) {
          return send(200, { provider: slot?.provider || '', model: '', primary_required: true,
            primary_candidates: primaryCandidates(), candidates: [] });
        }
        if (needsPrimary && (!requestedProvider || !requestedModel))
          return sendErr(400, '请选择主渠道和已登记模型');
        if (!needsPrimary && (requestedProvider || requestedModel) &&
            (requestedProvider !== slot.provider || normalizeModel(requestedModel) !== normalizeModel(slot.model)))
          return sendErr(409, '槽位已变化，请重新打开');

        const providerId = needsPrimary ? requestedProvider : slot.provider;
        const modelInput = needsPrimary ? requestedModel : slot.model;
        const primary = storeOf(app).find(provider => provider.id === providerId);
        if (!primary || !usableProvider(primary)) return sendErr(400, '主渠道不存在、已停用或没有可用 Key');
        // 同名匹配沿用路由规则，优先选中完全相同的登记项（同一渠道可能同时登记带 [1M] 和不带的版本）。
        const target = normalizeModel(modelInput);
        const matchModel = models => models.includes(modelInput) ? modelInput : models.find(m => normalizeModel(m) === target);
        const registered = matchModel(registeredModels(primary));
        if (needsPrimary && !registered) return sendErr(400, '主模型未登记在所选渠道');
        // 已绑定槽位允许自定义模型。原样返回主槽值，供编辑器检查并发变化。
        const model = needsPrimary ? registered : modelInput;
        const samples = requestLog.routeSamples(app, model);
        const byId = new Map(samples.entries.map(s => [s.provider, s]));
        const candidates = [];
        for (const provider of storeOf(app)) {
          if (provider.id === primary.id || !usableProvider(provider)) continue;
          const models = registeredModels(provider);
          const candidateModel = matchModel(models);
          if (candidateModel) candidates.push({ provider: provider.id, model: candidateModel,
            models, stats: byId.get(provider.id) || null });
        }
        return send(200, { provider: primary.id, model, primary_required: false,
          unregistered_primary: !registered,
          ...(needsPrimary ? { primary_candidates: primaryCandidates() } : {}),
          window: samples.window, stats: byId.get(primary.id) || null, candidates });
      }
      if (req.method === 'PUT' && p === '/api/slots') {
        const b = await readObject();
        const err = validateSlotPut(b);
        if (err) return sendErr(400, err);
        const next = structuredClone(getSlotMap());
        let syncCodex = false;
        for (const app of ['claude', 'codex']) {
          const patch = b[app];
          if (!isObject(patch)) continue;
          for (const [name, val] of Object.entries(patch)) {
            if (val === null) { delete next[app][name]; if (app === 'codex') syncCodex = true; continue; }
            if (val.expected_slot !== undefined && !isDeepStrictEqual(val.expected_slot,
              slotsPublic()[app].find(s => s.name === name) ?? null))
              return sendErr(409, '槽位已变化，请取消草稿后重新打开');
            const before = next[app][name] || {};
            const model = val.model === undefined
              ? (before.provider === val.provider ? before.model : '') : val.model.trim();
            const slot = { provider: val.provider };
            if (app === 'claude' || model) slot.model = model || '';
            const drop = val.dropTools === undefined ? before.dropTools
              : val.dropTools.map(x => x.trim()).filter(Boolean);
            if (drop && drop.length) slot.dropTools = drop;
            const pool = val.pool === undefined ? before.pool : val.pool;
            if (Array.isArray(pool) && pool.length) {
              slot.pool = pool.map(x => (typeof x === 'string' ? { provider: x } : { ...x }));
              const weight = val.weight === undefined ? before.weight : val.weight;
              if (weight !== undefined) slot.weight = weight;
            }
            const strat = val.strategy === undefined ? before.strategy : val.strategy;
            if (strat && slot.pool) slot.strategy = strat;
            // 仅编辑池不改变客户端可见的别名和主落点，不应重写 TOML 或模型目录。
            if (app === 'codex' && (val.pool === undefined || before.provider !== slot.provider ||
                (before.model || '') !== (slot.model || ''))) syncCodex = true;
            next[app][name] = slot;
          }
        }
        try { return send(200, commitSlotUpdate(next, syncCodex)); }
        catch (e) { return sendErr(e.statusCode || 500, '写入槽位失败: ' + e.message); }
      }


      sendErr(404, 'not found');
    })();
    return true;
  };
}

module.exports = { createRoutingApi };
