'use strict';
const AGY_CONFIG = '/api/agy/config';
const AGY_GROUPS = { claude: 'Claude / Pi', codex: 'Codex' };
const AGY_WIRES = { gemini: 'Gemini API', anthropic: 'Anthropic Messages', responses: 'OpenAI Responses', chat: 'OpenAI Chat Completions' };
const AGY_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
let agyGroup = 'claude';
let agyPane = 'library', agyState = null, agyDraft = null, agyRead = null, agyWrite = null;
let agyManualRead = false, agyConflict = false, agyError = '', agyBusy = '', agyNotice = '', agyNoticeKind = '';
const agyTests = new Map();

function showAgyPane(pane) {
  agyPane = ['models', 'agent'].includes(pane) ? pane : 'library';
  for (const name of ['library', 'models', 'agent']) {
    $(name === 'library' ? 'agy-library-host' : `agy-${name}-pane`).hidden = name !== agyPane;
    $(`agy-show-${name}`).setAttribute('aria-pressed', String(name === agyPane));
  }
  if (agyPane === 'library' && view === 'agy') renderProviders();
}
function setAgyGroup(group) {
  if (!Object.hasOwn(AGY_GROUPS, group)) return;
  agyGroup = group;
  renderAgyGroups();
  renderProviders();
}
function renderAgyGroups() {
  for (const [group, label] of Object.entries(AGY_GROUPS)) {
    const count = agyState?.providers.filter(p => (p.app || 'claude') === group).length;
    const button = $(`agy-group-${group}`);
    button.classList.toggle('active', agyGroup === group);
    button.setAttribute('aria-pressed', String(agyGroup === group));
    button.setAttribute('aria-label', count === undefined ? label : `${label}，${count} 个渠道`);
    $(`agy-count-${group}`).textContent = count ?? '—';
  }
}
function agyConfigPayload(info) {
  if (!info || !Array.isArray(info.models) || !Array.isArray(info.providers)
    || typeof info.selected !== 'string' || typeof info.connected !== 'boolean' || typeof info.revision !== 'string') {
    throw new Error('agy 配置数据不完整');
  }
  return info;
}
function agyFindModel(id) { return agyState?.models.find(m => m.id === id); }
function agyConnectionKnown() { return online && !agyError && !!agyState?.connected; }
function agyActiveProviderId() { return agyFindModel(agyState?.selected)?.provider_id || ''; }
function agyProviderCandidate(id) {
  const models = (agyState?.models || []).filter(m => m.enabled && m.provider_id === id);
  const current = agyFindModel(agyState?.selected);
  return models.find(m => m.id === agyDraft?.model?.selected)
    || models.find(m => m.id === current?.id) || models.find(m => m.model === current?.model) || models[0];
}
function agyHasConflict() {
  return agyConflict || !!(agyDraft && agyDraft.revision !== agyState?.revision);
}
function agyCanWrite() { return online && !!agyState && !agyWrite && !agyManualRead && !agyError && !agyHasConflict(); }
function agyCanApplyProvider(id) { return agyCanWrite() && !!agyProviderCandidate(id); }
function applyAgyProvider(id) {
  if (!agyCanApplyProvider(id)) return;
  return writeAgyConfig({ selected: agyProviderCandidate(id).id }, '已应用渠道。重新启动 agy 生效。');
}

function agyThinking(info = agyState) { return info?.thinking_level || 'xhigh'; }
function agyWireMode(item) { return item?.wire_mode || 'auto'; }
function agyEffectiveWire(item, mode = agyWireMode(item)) {
  if (mode !== 'auto') return mode;
  if (agyWireMode(item) === 'auto' && item.wire) return item.wire;
  return agyState.providers.find(p => p.id === item.provider_id)?.wire_api || 'gemini';
}
function agySource(app) { return AGY_GROUPS[app || 'claude'] || app; }
function agyProviderLabel(name, app) { return `${name} · ${agySource(app)}`; }
function agyOptionsHtml(pairs, selected) {
  return pairs.map(([key, label]) => `<option value="${esc(key)}"${key === selected ? ' selected' : ''}>${esc(label)}</option>`).join('');
}
function agyOptions(id, pairs, value) {
  const control = $(id);
  const html = agyOptionsHtml(pairs);
  if (control._options !== html) { control.innerHTML = html; control._options = html; }
  if (control.value !== value) control.value = value;
}
function agyWireOptions() {
  const wires = (agyState?.wires || []).filter(wire => Object.hasOwn(AGY_WIRES, wire));
  return [['auto', '跟随渠道（auto）'], ...wires.map(wire => [wire, AGY_WIRES[wire]])];
}
function agyWithCurrent(options, value, label = `${value}（不可用）`) {
  if (value && !options.some(([id]) => id === value)) options.push([value, label]);
  return options;
}
function agyMessage(text, kind = '') {
  agyNotice = text;
  agyNoticeKind = kind;
}

function agySelectionSignature(info) {
  const overrides = info.models.filter(m => agyWireMode(m) !== 'auto').map(m => [m.id, m.wire_mode]).sort();
  return JSON.stringify([info.selected, info.auxiliary || '', agyThinking(info), overrides]);
}
function agyEdit() {
  return agyDraft ||= { revision: agyState.revision, base: agySelectionSignature(agyState), model: null, agent: {} };
}
function agyPruneDraft() {
  if (!agyDraft || agyHasConflict()) return;
  const { model, agent } = agyDraft;
  if (model?.wire_mode === agyWireMode(agyFindModel(model?.selected))) delete model.wire_mode;
  if (model?.selected === agyState.selected && !model.wire_mode
    && (model.selected || !model.provider_id)) agyDraft.model = null;
  if (agent.auxiliary === (agyState.auxiliary || '')) delete agent.auxiliary;
  if (agent.thinking_level === agyThinking()) delete agent.thinking_level;
  if (!agyDraft.model && !Object.keys(agent).length) agyDraft = null;
}
function agyRebaseDraft() {
  agyConflict = false;
  if (!agyDraft) return;
  agyDraft.revision = agyState.revision;
  agyDraft.base = agySelectionSignature(agyState);
  agyPruneDraft();
}
function agyUpdateDraft() {
  agyPruneDraft();
  agyMessage('');
  renderAgyConfig();
}
function chooseAgyProvider(id) {
  if (!agyState || agyWrite) return;
  const candidate = agyProviderCandidate(id);
  if (candidate) return editAgyDraft(candidate.id);
  agyEdit().model = { provider_id: id, selected: '' };
  agyUpdateDraft();
}
function editAgyDraft(selected = $('agy-model').value) {
  const model = agyFindModel(selected);
  if (!model?.enabled || agyWrite) return;
  if (agyDraft?.model?.selected !== selected) agyEdit().model = { provider_id: model.provider_id, selected };
  agyUpdateDraft();
}
function setAgyWire(wire) {
  const item = agyFindModel(agyDraft?.model?.selected ?? agyState?.selected);
  if (!item?.enabled || agyWrite || !agyWireOptions().some(([mode]) => mode === wire)) return;
  const draft = agyEdit();
  draft.model ||= { provider_id: item.provider_id, selected: item.id };
  draft.model.wire_mode = wire;
  agyUpdateDraft();
}
function setAgyAgent(key, value) {
  if (!agyState || agyWrite || !['thinking_level', 'auxiliary'].includes(key)) return;
  agyEdit().agent[key] = value;
  agyUpdateDraft();
}
function selectAgyRow(id) {
  showAgyPane('models');
  editAgyDraft(id);
  $('agy-model').focus();
}
function agyModelPatch() {
  const model = agyDraft?.model;
  const selected = model?.selected ?? agyState?.selected;
  if (!agyFindModel(selected)?.enabled) return null;
  const patch = {};
  if (selected !== agyState.selected || !agyState.connected) patch.selected = selected;
  if (model?.wire_mode !== undefined) patch.wire_mode = model.wire_mode;
  return Object.keys(patch).length ? patch : null;
}
function agyAgentPatch() {
  const patch = agyDraft?.agent;
  if (!patch || !Object.keys(patch).length || (patch.auxiliary && !agyFindModel(patch.auxiliary)?.enabled)) return null;
  return patch;
}
function saveAgyConfig() {
  const patch = agyModelPatch();
  if (patch) return writeAgyConfig(patch, '已保存主模型。重新启动 agy 生效。', { clear: 'model' });
}
function saveAgyAgent() {
  const patch = agyAgentPatch();
  if (patch) return writeAgyConfig(patch, '已保存 Agent 设置。重新启动 agy 生效。', { clear: 'agent' });
}

function renderAgyConfig() {
  if (!$('view-agy')) return;
  const info = agyState, available = online && !agyError && !!info, connected = agyConnectionKnown();
  const current = agyFindModel(info?.selected);
  const connection = !online ? '控制台离线' : agyError ? '读取失败' : !info ? '读取中…'
    : connected ? '已写入配置' : current && !current.enabled ? '当前模型不可用' : '尚未配置';
  $('nav-agy').dataset.conn = connected ? 'on' : 'off';
  $('nav-agy').title = `Antigravity CLI · ${connection}`;
  $('agy-connection').textContent = connection;
  $('agy-connection').dataset.kind = connected ? 'ok' : 'warn';
  $('agy-base').textContent = info?.base_url || '—';
  $('agy-path').textContent = info?.config_path || '—';
  $('agy-current-thinking').textContent = info ? agyThinking(info) : '—';
  $('agy-current-provider').textContent = $('ov-agy-provider').textContent = current ? agyProviderLabel(current.provider, current.app) : '—';
  $('agy-current-model').textContent = $('ov-agy-model').textContent = current?.model || info?.selected || '—';
  $('agy-current-wire').textContent = `出站协议 · ${(current && AGY_WIRES[agyEffectiveWire(current)]) || '—'}`;
  $('overview-agy').hidden = !online && !info;
  $('ov-agy-status').textContent = connection;
  $('ov-agy-status').dataset.state = !online ? 'stale' : agyError ? 'error' : connected ? 'configured' : info ? 'missing' : 'unknown';
  $('ov-agy-path').textContent = info?.config_path?.replace(/^\/(?:Users|home)\/[^/]+\//, '~/') || '';
  $('ov-agy-path-mode').dataset.connected = String(connected);
  $('ov-agy-mode').textContent = connected ? 'Gemini API' : '—';
  $('agy-new-provider').disabled = !online;
  $('agy-reload').disabled = !online || !!agyWrite || agyManualRead;
  $('agy-sync').disabled = !available || !!agyWrite;
  renderAgyGroups();
  renderAgyModels(available, current);
  renderAgyStatus(available);
  if (view === 'agy' && agyPane === 'library' && typeof renderProviders === 'function') renderProviders();
}
function renderAgyModels(available, current) {
  const info = agyState, models = info?.models || [], enabled = models.filter(m => m.enabled);
  const sources = (info?.providers || []).filter(p => p.enabled);
  const providerOptions = sources.map(p => [p.id, agyProviderLabel(p.name, p.app)]);
  const draft = agyDraft?.model;
  const selected = draft?.selected ?? info?.selected ?? '';
  const providerId = draft?.provider_id ?? current?.provider_id ?? '';
  const choice = agyFindModel(selected), choices = enabled.filter(m => m.provider_id === providerId);
  const mode = draft?.wire_mode ?? agyWireMode(choice), wireOptions = agyWireOptions();
  const auxiliary = agyDraft?.agent.auxiliary ?? info?.auxiliary ?? '';
  const level = agyDraft?.agent.thinking_level ?? agyThinking(info);
  const addSource = $('agy-source').value || sources[0]?.id || '';
  const editable = available && !agyWrite, writable = agyCanWrite();
  const missingProvider = choice && `${agyProviderLabel(choice.provider, choice.app)}（不可用）`;
  agyOptions('agy-provider', agyWithCurrent([['', '选择渠道'], ...providerOptions], providerId, missingProvider), providerId);
  agyOptions('agy-model', agyWithCurrent([['', '选择模型'], ...choices.map(m => [m.id, m.model])], selected), selected);
  agyOptions('agy-wire', wireOptions, mode);
  const effective = choice ? AGY_WIRES[agyEffectiveWire(choice, mode)] : '';
  $('agy-wire-effective').textContent = effective ? `出站协议 · ${effective}${draft?.wire_mode ? '（保存后）' : ''}` : '';
  agyOptions('agy-auxiliary', agyWithCurrent([['', '跟随主模型'], ...enabled.map(m =>
    [m.id, `${agyProviderLabel(m.provider, m.app)} · ${m.model}`])], auxiliary), auxiliary);
  agyOptions('agy-thinking', agyWithCurrent((info?.levels || AGY_LEVELS).map(v => [v, v === 'xhigh' ? 'xhigh（默认）' : v]), level), level);
  agyOptions('agy-source', agyWithCurrent([['', '选择渠道'], ...providerOptions], addSource), addSource);
  agyOptions('agy-add-wire', wireOptions, $('agy-add-wire').value || 'auto');
  $('agy-provider').disabled = !editable || !sources.length;
  $('agy-model').disabled = !editable || !choices.length;
  $('agy-wire').disabled = !editable || !choice?.enabled || wireOptions.length === 1;
  $('agy-thinking').disabled = $('agy-auxiliary').disabled = !editable;
  $('agy-save').disabled = !writable || !agyModelPatch();
  $('agy-agent-save').disabled = !writable || !agyAgentPatch();
  $('agy-restore').disabled = !writable || !info?.hidden_count;
  $('agy-toggle').disabled = $('agy-add-save').disabled = !writable || !sources.length;
  for (const id of ['agy-source', 'agy-id', 'agy-add-wire']) $(id).disabled = !editable;

  $('agy-count').textContent = info ? `${enabled.length} 个可用${info.hidden_count ? ` · ${info.hidden_count} 个已隐藏` : ''}` : '';
  const catalogState = info?.catalog_changed === undefined ? '' : info.catalog_changed ? ' · 目录待同步' : ' · 目录已同步';
  $('agy-catalog-status').textContent = info ? `${enabled.length} 个候选模型${catalogState}` : '模型目录读取中…';
  $('agy-catalog-status').dataset.kind = info?.catalog_changed ? 'warn' : '';
  const catalog = models.map(item => {
    const arg = handlerArg(item.id), wire = agyEffectiveWire(item);
    const result = agyTests.get(item.id), test = result?.wire === wire ? result : null;
    const isMain = info.selected === item.id, isAux = info.auxiliary === item.id;
    const disabled = !editable || !item.enabled;
    return `<div class="agy-route">
      <div class="agy-route-model"><code>${esc(item.model)}</code><span class="hint">${esc(agyProviderLabel(item.provider, item.app))} · ${item.registered ? '渠道登记' : '手工添加'}${item.synced === false ? ' · 待同步' : ''}</span></div>
      <label class="field agy-route-wire"><span class="sr-only">${esc(item.label || item.id)} 的出站协议</span>
        <select onchange="setAgyRowWire(${arg}, this.value)" ${!writable || disabled || wireOptions.length === 1 ? 'disabled' : ''}>${agyOptionsHtml(wireOptions, agyWireMode(item))}</select>
        <span class="hint">生效协议 · ${esc(AGY_WIRES[wire])}</span></label>
      <span class="hint agy-test-result" data-kind="${test?.kind || ''}">${esc(!item.enabled ? '模型或渠道不可用' : test?.text || '')}</span>
      <div class="actions">
        ${isMain ? '<span class="badge info">当前主模型</span>' : `<button class="small" type="button" onclick="selectAgyRow(${arg})" ${disabled ? 'disabled' : ''}>选择</button>`}
        ${isAux ? '<span class="badge info">辅助模型</span>' : ''}
        <button class="small" type="button" onclick="testAgyRow(${arg})" ${disabled || result?.busy ? 'disabled' : ''}>测试</button>
        <button class="small quiet" type="button" onclick="removeAgyRow(${arg})" ${!writable || isMain || isAux ? 'disabled' : ''}>${item.registered ? '隐藏' : '移除'}</button>
      </div></div>`;
  }).join('') || '<p class="hint">暂无可用模型。可登记渠道模型或手工添加。</p>';
  const list = $('agy-catalog');
  if (list._html !== catalog) { list.innerHTML = catalog; list._html = catalog; }
}
function renderAgyStatus(available) {
  let text = agyNotice, kind = agyNoticeKind;
  if (!online && kind !== 'error') { text = '控制台离线。'; kind = 'warn'; }
  else if (agyBusy) { text = agyBusy; kind = ''; }
  else if (agyManualRead) { text = '正在重新读取 agy 配置…'; kind = ''; }
  else if (agyError) { text = `读取 agy 配置失败：${agyError}`; kind = 'error'; }
  else if (agyHasConflict()) {
    const previous = kind === 'error' ? `${text} ` : '';
    text = `${previous}配置已变化，请重新读取并核对。`;
    kind = 'warn';
  } else if (!text) {
    text = available ? (agyDraft ? '有尚未保存的 agy 设置。' : '已读取 agy 配置。') : '正在读取 agy 配置…';
    kind = '';
  }
  if (agyDraft && (agyHasConflict() || agyError || !online)) text += ' 未保存的设置已保留。';
  $('agy-status').textContent = text;
  $('agy-status').dataset.kind = kind;
}
function loadAgyConfig(manual = false) {
  if (!online || agyWrite || (!manual && document.hidden)) return;
  agyManualRead ||= manual;
  if (!agyRead) {
    agyRead = Promise.resolve().then(() => api(AGY_CONFIG)).then(data => {
      agyState = agyConfigPayload(data);
      if (agyManualRead) {
        agyRebaseDraft();
        agyMessage(agyDraft ? '已重新读取 agy 配置，草稿已保留。请核对后保存。' : '已重新读取 agy 配置。');
      }
      agyError = '';
    }).catch(error => { agyError = error.message; }).finally(() => {
      agyRead = null;
      agyManualRead = false;
      renderAgyConfig();
    });
  }
  if (manual) renderAgyConfig();
  return agyRead;
}
function writeAgyConfig(patch, success, { clear, revision = agyState?.revision, afterMutation = false } = {}) {
  if (!online || agyWrite || (!patch.sync && !agyCanWrite())) return;
  agyBusy = patch.sync ? '正在同步模型目录…' : '正在写入 agy 配置…';
  agyWrite = (async () => {
    try {
      await agyRead;
      if (!online) throw new Error('控制台离线');
      if (patch.sync) {
        agyState = agyConfigPayload(await api(AGY_CONFIG));
        agyError = '';
        revision = agyState.revision;
      } else {
        if (agyError) throw new Error(agyError);
        if (revision !== agyState.revision || agyHasConflict()) {
          throw Object.assign(new Error('读取到更新的配置'), { status: 409 });
        }
      }
      const canRebase = !agyConflict && (!agyDraft || agyDraft.revision === revision
        || (patch.sync && agyDraft.base === agySelectionSignature(agyState)));
      agyState = agyConfigPayload(await api(AGY_CONFIG, { method: 'POST', body: JSON.stringify({ revision, ...patch }) }));
      if (patch.sync && agyState.catalog_changed) throw new Error('模型目录仍待同步');
      if (clear && agyDraft) agyDraft[clear] = clear === 'agent' ? {} : null;
      if (canRebase) agyRebaseDraft();
      if (patch.add) {
        $('agy-id').value = '';
        $('agy-add-wire').value = 'auto';
        toggleAgyAdd(false);
      }
      const warnings = agyState.warnings || [];
      agyMessage([success, ...warnings, agyDraft && '未保存的设置已保留。'].filter(Boolean).join(' '), warnings.length ? 'warn' : 'ok');
      return true;
    } catch (error) {
      if (error.status === 409) agyConflict = true;
      const text = `${afterMutation ? '渠道已保存。' : ''}${patch.sync ? '模型目录同步失败' : '保存失败'}：${error.message}`;
      agyMessage(text, 'error');
      if (afterMutation) toast(text, 'err');
      return false;
    } finally { agyWrite = null; agyBusy = ''; renderAgyConfig(); }
  })();
  renderAgyConfig();
  return agyWrite;
}
async function syncAgyCatalog(afterMutation = false) {
  if (afterMutation) {
    while (agyWrite) await agyWrite;
    if (!online) {
      const text = '渠道已保存。控制台离线，agy 模型目录待同步。';
      agyMessage(text, 'error');
      toast(text, 'err');
      renderAgyConfig();
      return false;
    }
  }
  return writeAgyConfig({ sync: true }, '已同步 agy 模型目录。重新启动 agy 后读取新目录。', { afterMutation });
}
function toggleAgyAdd(show = $('agy-add').hidden) {
  $('agy-add').hidden = !show;
  $('agy-toggle').setAttribute('aria-expanded', String(show));
  $('agy-toggle').textContent = show ? '取消添加' : '＋ 添加模型';
  if (show) $('agy-source').focus();
}
function addAgyModel() {
  if (!agyCanWrite()) return;
  const provider = $('agy-source').value, model = $('agy-id').value.trim();
  const id = `${provider}/${model}`;
  if (!model || !agyState.providers.some(p => p.enabled && p.id === provider) || agyFindModel(id)) {
    agyMessage(agyFindModel(id) ? '该渠道已有此模型。' : '请选择可用渠道并输入上游模型名。', 'warn');
    renderAgyConfig();
    return;
  }
  return writeAgyConfig({ add: id, add_wire: $('agy-add-wire').value || 'auto' }, '已添加模型。重新启动 agy 后读取新目录。');
}
function restoreAgyModels() {
  if (agyState?.hidden_count) return writeAgyConfig({ restore: true }, '已恢复隐藏的模型。重新启动 agy 后读取新目录。');
}
function setAgyRowWire(id, wire) {
  const item = agyFindModel(id);
  if (!item?.enabled || wire === agyWireMode(item) || !agyWireOptions().some(([mode]) => mode === wire)) return;
  return writeAgyConfig({ wire_target: id, wire_mode: wire }, '已保存该模型的出站协议。');
}
async function removeAgyRow(id) {
  if (!agyCanWrite() || [agyState.selected, agyState.auxiliary].includes(id)) return;
  const item = agyFindModel(id);
  if (!item) return;
  const revision = agyState.revision;
  const action = item.registered ? '隐藏' : '移除';
  if (await askConfirm(`从 agy ${action}模型`, `${action} ${item.label || item.id}？此操作只更新 agy 的模型目录。`, action)) {
    return writeAgyConfig({ remove: id }, `已${action}模型。重新启动 agy 后读取新目录。`, { revision });
  }
}
async function testAgyRow(id) {
  const item = agyFindModel(id);
  if (!online || agyWrite || agyError || !item?.enabled || agyTests.get(id)?.busy) return;
  const wire = agyEffectiveWire(item);
  agyTests.set(id, { wire, busy: true, text: '测试中…' });
  renderAgyConfig();
  try {
    const data = await api(`/api/providers/${encodeURIComponent(item.provider_id)}/models/test`, {
      method: 'POST', body: JSON.stringify({ wire, models: [item.model] }),
    });
    const result = data.results[0];
    agyTests.set(id, result.ok ? { wire, text: `通过 · ${result.ms} ms`, kind: 'ok' }
      : { wire, text: result.error || `HTTP ${result.status}`, kind: 'error' });
  } catch (error) { agyTests.set(id, { wire, text: error.message, kind: 'error' }); }
  renderAgyConfig();
}
