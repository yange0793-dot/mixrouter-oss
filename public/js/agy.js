'use strict';
const AGY_CONFIG = '/api/agy/config';
const AGY_GROUPS = { claude: 'Claude / Pi', codex: 'Codex' };
const AGY_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
const AGY_SLOTS = {
  main: { key: 'selected', provider: 'agy-provider', model: 'agy-model' },
  subagent: { key: 'subagent', provider: 'agy-child-provider', model: 'agy-child-model' },
};
let agyGroup = 'claude';
let agyPane = 'library', agyState = null, agyDraft = null, agyRead = null, agyWrite = null;
let agyManualRead = false, agyConflict = false, agyError = '', agyNotice = '', agyNoticeKind = '';

function showAgyPane(pane) {
  agyPane = pane === 'models' ? 'models' : 'library';
  for (const name of ['library', 'models']) {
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
function agyProviderCandidate(id, currentId) {
  const models = (agyState?.models || []).filter(m => m.enabled && m.provider_id === id);
  const current = agyFindModel(currentId);
  return models.find(m => m.id === current?.id) || models.find(m => m.model === current?.model) || models[0];
}
function agyHasConflict() {
  return agyConflict || !!(agyDraft && agyDraft.revision !== agyState?.revision);
}
function agyCanWrite() { return online && !!agyState && !agyWrite && !agyManualRead && !agyError && !agyHasConflict(); }
function agyCanApplyProvider(id) { return agyCanWrite() && !!agyProviderCandidate(id, agyState.selected); }
function applyAgyProvider(id) {
  if (!agyCanApplyProvider(id)) return;
  return writeAgyConfig({ selected: agyProviderCandidate(id, agyState.selected).id }, '主模型已保存。重新打开 agy 生效。');
}

function agyThinking(info = agyState) { return info?.thinking_level || 'xhigh'; }
function agySource(app) { return AGY_GROUPS[app || 'claude'] || app; }
function agyProviderLabel(name, app) { return `${name} · ${agySource(app)}`; }
function agyOptionsHtml(pairs, selected) {
  return pairs.map(([key, label]) => `<option value="${esc(key)}"${key === selected ? ' selected' : ''}>${esc(label)}</option>`).join('');
}
function agyOptions(id, pairs, value) {
  const control = $(id);
  const html = agyOptionsHtml(pairs, value);
  if (control._options !== html) { control.innerHTML = html; control._options = html; }
  if (control.value !== value) control.value = value;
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
  return JSON.stringify([info.selected, info.subagent || '', agyThinking(info)]);
}
function agyChoice(slot) {
  const id = agyState?.[AGY_SLOTS[slot].key] || '';
  return agyDraft?.slots[slot] ?? { id, provider: agyFindModel(id)?.provider_id || '' };
}
function agyEdit() {
  return agyDraft ||= { revision: agyState.revision, base: agySelectionSignature(agyState), slots: {} };
}
function agyPruneDraft() {
  if (!agyDraft || agyHasConflict()) return;
  const { slots } = agyDraft;
  for (const [slot, { key }] of Object.entries(AGY_SLOTS)) {
    if (slots[slot]?.id === (agyState[key] || '') && (slots[slot].id || !slots[slot].provider)) delete slots[slot];
  }
  if (agyDraft.thinking === agyThinking()) delete agyDraft.thinking;
  if (!Object.keys(slots).length && agyDraft.thinking === undefined) agyDraft = null;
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
function chooseAgyProvider(slot, provider) {
  if (!agyState || agyWrite) return;
  const item = agyProviderCandidate(provider, agyChoice(slot).id);
  agyEdit().slots[slot] = { provider, id: item?.id || '' };
  agyUpdateDraft();
}
function chooseAgyModel(slot, id) {
  const item = agyFindModel(id);
  if (!item?.enabled || agyWrite) return;
  agyEdit().slots[slot] = { provider: item.provider_id, id };
  agyUpdateDraft();
}
function setAgyThinking(thinking) {
  if (!agyState || agyWrite || !(agyState.levels || AGY_LEVELS).includes(thinking)) return;
  agyEdit().thinking = thinking;
  agyUpdateDraft();
}
function agyModelPatch() {
  const main = agyChoice('main'), child = agyChoice('subagent');
  if (!agyFindModel(main.id)?.enabled || (agyDraft?.slots.subagent && child.provider && !agyFindModel(child.id)?.enabled)) return null;
  const patch = {};
  if (main.id !== agyState.selected || !agyState.connected || agyState.catalog_changed) patch.selected = main.id;
  if (child.id !== (agyState.subagent || '')) patch.subagent = child.id;
  if (agyDraft?.thinking !== undefined) patch.thinking_level = agyDraft.thinking;
  return Object.keys(patch).length ? patch : null;
}
function saveAgyConfig() {
  const patch = agyModelPatch();
  if (patch) {
    const needsReopen = Object.hasOwn(patch, 'selected') || Object.hasOwn(patch, 'thinking_level');
    return writeAgyConfig(patch, needsReopen ? '已保存。重新打开 agy 读取设置。' : '已保存子代理模型。', { clearDraft: true });
  }
}

function renderAgyConfig() {
  if (!$('view-agy')) return;
  const info = agyState, available = online && !agyError && !!info, connected = agyConnectionKnown();
  const current = agyFindModel(info?.selected);
  const connection = !online ? '控制台离线' : agyError ? '读取失败' : !info ? '读取中…'
    : connected ? '已写入配置' : current && !current.enabled ? '当前模型不可用' : '尚未配置';
  $('nav-agy').dataset.conn = connected ? 'on' : 'off';
  $('nav-agy').title = `Antigravity CLI · ${connection}`;
  $('agy-connection-mode').textContent = connected ? 'MixRouter 路由' : '待接入';
  $('agy-connection-mode').classList.toggle('on', connected);
  $('agy-connection').textContent = connection;
  $('agy-base').textContent = info?.base_url || '—';
  $('agy-path').textContent = info?.config_path || '—';
  $('agy-current-thinking').textContent = info ? agyThinking(info) : '—';
  $('agy-current-provider').textContent = $('ov-agy-provider').textContent = current ? agyProviderLabel(current.provider, current.app) : '—';
  $('agy-current-model').textContent = $('ov-agy-model').textContent = current?.model || info?.selected || '—';
  const child = agyFindModel(info?.subagent);
  const childLabel = child?.model || info?.subagent || '跟随主模型';
  $('agy-current-subagent').textContent = `子代理 · ${childLabel}${info?.subagent && !child?.enabled ? '（不可用）' : ''}`;
  $('overview-agy').hidden = !online && !info;
  $('ov-agy-status').textContent = connection;
  $('ov-agy-status').dataset.state = !online ? 'stale' : agyError ? 'error' : connected ? 'configured' : info ? 'missing' : 'unknown';
  $('ov-agy-path').textContent = info?.config_path?.replace(/^\/(?:Users|home)\/[^/]+\//, '~/') || '';
  $('ov-agy-path-mode').dataset.connected = String(connected);
  $('ov-agy-mode').textContent = connected ? 'Gemini API' : '—';
  $('agy-new-provider').disabled = !online;
  $('agy-reload').disabled = !online || !!agyWrite || agyManualRead;
  renderAgyGroups();
  renderAgyModels(available);
  renderAgyStatus(available);
  if (view === 'agy' && agyPane === 'library' && typeof renderProviders === 'function') renderProviders();
}
function renderAgyModels(available) {
  const enabled = (agyState?.models || []).filter(model => model.enabled);
  const sources = (agyState?.providers || []).filter(provider => provider.enabled);
  const providerOptions = sources.map(p => [p.id, agyProviderLabel(p.name, p.app)]);
  const editable = available && !agyWrite;
  for (const [slot, controls] of Object.entries(AGY_SLOTS)) {
    const { id, provider } = agyChoice(slot);
    const item = agyFindModel(id), choices = enabled.filter(m => m.provider_id === provider);
    const missing = item && `${agyProviderLabel(item.provider, item.app)}（不可用）`;
    agyOptions(controls.provider, agyWithCurrent([['', slot === 'main' ? '选择渠道' : '跟随主模型'], ...providerOptions], provider, missing), provider);
    const options = choices.map(m => [m.id, m.model]);
    if (!id) options.unshift(['', '—']);
    agyOptions(controls.model, agyWithCurrent(options, id, item ? `${item.model}（不可用）` : undefined), id);
    $(controls.provider).disabled = !editable || (slot === 'main' && !sources.length);
    $(controls.model).disabled = !editable || !choices.length;
  }
  const level = agyDraft?.thinking ?? agyThinking();
  agyOptions('agy-thinking', (agyState?.levels || AGY_LEVELS).map(v => [v, v]), level);
  $('agy-thinking').disabled = !editable;
  $('agy-save').disabled = !agyCanWrite() || !agyModelPatch();
}
function renderAgyStatus(available) {
  let text = agyNotice, kind = agyNoticeKind;
  if (!online && kind !== 'error') { text = '控制台离线。'; kind = 'warn'; }
  else if (agyWrite) { text = '正在保存 agy 配置…'; kind = ''; }
  else if (agyManualRead) { text = '正在重新读取 agy 配置…'; kind = ''; }
  else if (agyError) { text = `读取 agy 配置失败：${agyError}`; kind = 'error'; }
  else if (agyHasConflict()) {
    const previous = kind === 'error' ? `${text} ` : '';
    text = `${previous}配置已变化，请重新读取并核对。`;
    kind = 'warn';
  } else if (!text) {
    text = available ? (agyDraft ? '有未保存的模型设置。' : '') : '正在读取 agy 配置…';
    kind = '';
  }
  if (agyDraft && (agyHasConflict() || agyError || !online)) text += ' 未保存的设置已保留。';
  $('agy-status').textContent = text;
  $('agy-status').dataset.kind = kind;
  $('agy-status').hidden = !text;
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
      } else if (!agyConflict && agyDraft?.base === agySelectionSignature(agyState)) agyRebaseDraft();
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
function writeAgyConfig(patch, success, { clearDraft = false } = {}) {
  if (!agyCanWrite()) return;
  const revision = agyState.revision;
  agyWrite = (async () => {
    try {
      await agyRead;
      if (!online) throw new Error('控制台离线');
      if (agyError) throw new Error(agyError);
      if (revision !== agyState.revision || agyHasConflict())
        throw Object.assign(new Error('读取到更新的配置'), { status: 409 });
      agyState = agyConfigPayload(await api(AGY_CONFIG, { method: 'POST', body: JSON.stringify({ revision, ...patch }) }));
      if (clearDraft) agyDraft = null;
      agyRebaseDraft();
      const warnings = agyState.warnings || [];
      agyMessage([success, ...warnings].join(' '), warnings.length ? 'warn' : 'ok');
      return true;
    } catch (error) {
      if (error.status === 409) agyConflict = true;
      agyMessage(`保存失败：${error.message}`, 'error');
      return false;
    } finally { agyWrite = null; renderAgyConfig(); }
  })();
  renderAgyConfig();
  return agyWrite;
}
