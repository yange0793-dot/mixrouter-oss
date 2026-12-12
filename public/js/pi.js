'use strict';
let piSnapshot = null, piDraft = null, piLoading = false, piSaving = false;
let piReadError = '', piMessage = '', piMessageKind = '', piConflict = false, piEditRevision = 0;
let piLoadTask = null, piWriteTask = null, piSyncing = false, piPane = 'library';

function piConfigPayload(value) {
  if (!value || !['ready', 'missing', 'unavailable'].includes(value.status)
    || !Array.isArray(value.models) || typeof value.selected !== 'string'
    || typeof value.connected !== 'boolean' || typeof value.config_path !== 'string'
    || typeof value.base_url !== 'string' || !(value.revision === null || typeof value.revision === 'string')
    || value.models.some(m => !m || typeof m.id !== 'string' || typeof m.name !== 'string')) {
    throw new Error('Pi 配置数据不完整');
  }
  return value;
}
function showPiPane(pane) {
  piPane = ['models', 'agent'].includes(pane) ? pane : 'library';
  for (const name of ['library', 'models', 'agent']) {
    $(name === 'library' ? 'pi-library-host' : `pi-${name}-pane`).hidden = name !== piPane;
    $('pi-show-' + name).setAttribute('aria-pressed', String(name === piPane));
  }
}
function piNewDraft(snapshot) {
  return { model: snapshot.selected, subagent: snapshot.subagent || '', thinking_level: snapshot.thinking_level || '',
    subagent_thinking_level: snapshot.subagent_thinking_level || '', subagentThinkingDirty: false, agentChanges: {},
    revision: snapshot.revision, dirty: false, thinkingDirty: false,
    baseSelection: piSelectionSignature(snapshot) };
}
function piSelectionSignature(snapshot) {
  return JSON.stringify([snapshot.selected, snapshot.subagent, snapshot.thinking_level,
    snapshot.subagent_thinking_level, snapshot.agent_settings]);
}
function piRebaseDraft(snapshot) {
  piDraft.revision = snapshot.revision;
  piDraft.baseSelection = piSelectionSignature(snapshot);
}
function piConnectionKnown() {
  return online && !piReadError && piSnapshot?.status === 'ready' && piSnapshot.connected;
}
function piActiveProviderId() {
  return piSnapshot?.models.find(model => model.id === piSnapshot.selected)?.provider_id || '';
}
function piProviderCandidate(id) {
  const models = (piSnapshot?.models || []).filter(model => model.provider_id === id && model.id.includes('/'));
  const current = piSnapshot?.models.find(model => model.id === piSnapshot.selected);
  return models.find(model => model.id === piDraft?.model)
    || models.find(model => model.id === piSnapshot.selected)
    || models.find(model => model.model === current?.model) || models[0];
}
function piCanWrite() {
  return online && !piLoading && !piSaving && !piReadError && !piHasConflict() && piSnapshot?.status === 'ready';
}
function piCatalogSyncable(snapshot) {
  return typeof snapshot?.revision === 'string'
    && (snapshot.status === 'ready' || snapshot.models.length === 0);
}
function piCanApplyProvider(id) {
  return piCanWrite() && !!piProviderCandidate(id);
}
function piThinkingValid(model = piDraft?.model) {
  return !piDraft?.thinkingDirty || !piDraft.thinking_level
    || !!piSnapshot?.models.find(item => item.id === model)?.thinking_levels?.includes(piDraft.thinking_level);
}
function piSubagentThinkingValid() {
  return !piDraft?.subagentThinkingDirty || !piDraft.subagent_thinking_level
    || !!piSnapshot?.models.find(item => item.id === piDraft.subagent)?.thinking_levels?.includes(piDraft.subagent_thinking_level);
}
function piHasConflict() {
  return piConflict || !!(piDraft && piSnapshot && piDraft.revision !== piSnapshot.revision);
}
function piCanSave() {
  return piCanWrite() && piDraft && piThinkingValid() && piSubagentThinkingValid()
    && piSnapshot.models.some(m => m.id === piDraft.model)
    && piSnapshot.models.some(m => m.id === piDraft.subagent)
    && (piDraft.dirty || !piSnapshot.connected || !piSnapshot.subagent_configured);
}
function piModelGroup(model) {
  const slash = model.id.indexOf('/'), separator = model.name.indexOf(' · ');
  if (slash < 0) return { provider: model.id.startsWith('mixr-') ? '@slots' : '@router',
    name: model.id.startsWith('mixr-') ? '模型槽位' : 'MixRouter',
    label: model.id.startsWith('mixr-') ? model.id.slice(5) : model.name };
  return { provider: model.provider_id || model.id.slice(0, slash),
    name: separator > 0 ? model.name.slice(0, separator) : model.id.slice(0, slash),
    label: separator > 0 ? model.name.slice(separator + 3)
      : model.name === model.id ? model.id.slice(slash + 1) : model.name };
}
function renderPiConfig() {
  if (!$('view-pi')) return;
  const snapshot = piSnapshot, models = snapshot?.models || [];
  const known = online && !piReadError && snapshot?.status === 'ready';
  const connection = !online ? '控制台离线，接入状态待确认'
    : piReadError ? '读取失败，接入状态待确认'
    : !snapshot ? '正在读取 Pi 配置…'
    : snapshot.status === 'missing' ? '未找到 Pi 模型配置'
    : snapshot.status === 'unavailable' ? 'Pi 配置不可用'
    : snapshot.connected ? '已接入 Pi 独立地址' : '尚未接入 Pi 独立地址';
  $('pi-connection-status').textContent = connection;
  $('pi-connection-status').dataset.kind = known && snapshot.connected ? 'ok' : 'warn';
  const nav = $('nav-pi');
  nav.dataset.conn = known && snapshot.connected ? 'on' : 'off';
  nav.title = connection;
  $('pi-base-url').textContent = snapshot?.base_url || '—';
  $('pi-config-path').textContent = snapshot?.config_path || '—';
  $('pi-settings-row').hidden = !snapshot?.settings_path;
  $('pi-settings-path').textContent = snapshot?.settings_path || '';
  const current = models.find(m => m.id === snapshot?.selected);
  $('pi-current-model').textContent = current?.model || current?.name || snapshot?.selected || '未选择';
  $('pi-current-model').title = snapshot?.selected || '';
  const currentProvider = typeof providers === 'function' ? providers('claude').find(p => p.id === current?.provider_id) : null;
  $('pi-current-provider').textContent = currentProvider?.name || (current ? piModelGroup(current).name : '未选择');
  // 概览只显示已读配置，不使用未保存的 piDraft，也不把「接入」解释为上游测活成功。
  const row = $('overview-pi');
  if (row) {
    row.hidden = !online && !snapshot;
    const status = $('ov-pi-status');
    status.dataset.state = !online ? 'stale' : piReadError || snapshot?.status === 'unavailable' ? 'error'
      : !snapshot ? 'unknown' : known && snapshot.connected ? 'configured' : 'missing';
    status.textContent = !online ? '离线 · 最后快照' : piReadError ? '配置读取失败'
      : snapshot?.status === 'unavailable' ? '配置不可用' : !snapshot ? '读取中…'
      : known && snapshot.connected ? '已写入配置' : '尚未配置';
    status.title = connection;
    $('ov-pi-path').textContent = snapshot?.config_path.replace(/^\/(?:Users|home)\/[^/]+\//, '~/') || '';
    $('ov-pi-path-mode').dataset.connected = String(known && snapshot.connected);
    $('ov-pi-mode').textContent = !known ? '待确认' : snapshot.connected ? 'Pi 独立路由' : '未接入';
    $('ov-pi-provider').textContent = known || !online ? $('pi-current-provider').textContent : '待确认';
    $('ov-pi-model').textContent = known || !online ? $('pi-current-model').textContent : '—';
  }
  $('pi-current-thinking').textContent = snapshot?.thinking_level || '客户端默认';
  $('pi-new-provider').disabled = !online;
  $('pi-catalog-status').textContent = !snapshot ? '模型目录读取中…'
    : snapshot.catalog_changed ? `${models.length} 个候选模型 · 目录待同步` : `${models.length} 个候选模型 · 目录已同步`;
  $('pi-catalog-status').dataset.kind = snapshot?.catalog_changed ? 'warn' : '';
  $('pi-sync').disabled = !online || piLoading || piSaving || !!piReadError || !piCatalogSyncable(snapshot);
  $('pi-sync').textContent = piSyncing ? '同步中…' : '同步模型目录';
  const select = $('pi-model'), chosen = piDraft?.model || '';
  const providerSelect = $('pi-provider');
  const groups = new Map(models.map(model => { const group = piModelGroup(model); return [group.provider, group.name]; }));
  const chosenGroup = chosen ? piModelGroup(models.find(model => model.id === chosen) || { id: chosen, name: chosen }) : null;
  if (chosenGroup && !groups.has(chosenGroup.provider)) groups.set(chosenGroup.provider, chosenGroup.name);
  if (document.activeElement !== providerSelect) {
    const html = '<option value="">选择 Provider</option>' + [...groups].map(([id, name]) =>
      `<option value="${esc(id)}">${esc(name)}</option>`).join('');
    if (providerSelect.innerHTML !== html) providerSelect.innerHTML = html;
    providerSelect.value = chosenGroup?.provider || '';
  }
  const filtered = models.filter(model => piModelGroup(model).provider === chosenGroup?.provider);
  $('pi-model-count').textContent = snapshot ? `（${filtered.length} 个）` : '';
  // 焦点仍在原生下拉框时不重建选项；草稿始终沿用编辑开始时的 revision。
  if (document.activeElement !== select) {
    const choices = [{ id: '', name: chosenGroup ? '选择模型' : '先选择 Provider' },
      ...filtered.map(model => ({ id: model.id, name: piModelGroup(model).label }))];
    if (chosen && !models.some(m => m.id === chosen)) choices.push({ id: chosen, name: `${chosen}（不在当前目录中）` });
    const html = choices.map(m => `<option value="${esc(m.id)}">${esc(m.name)}</option>`).join('');
    if (select.innerHTML !== html) select.innerHTML = html;
    select.value = chosen;
  }
  providerSelect.disabled = !online || piSaving || snapshot?.status !== 'ready' || !models.length;
  select.disabled = providerSelect.disabled || !chosenGroup;
  const subagent = $('pi-subagent'), subProvider = $('pi-subagent-provider');
  const subChosen = piDraft?.subagent || '';
  const subGroup = subChosen ? piModelGroup(models.find(m => m.id === subChosen) || { id: subChosen, name: subChosen }) : null;
  const subGroups = new Map(groups);
  if (subGroup && !subGroups.has(subGroup.provider)) subGroups.set(subGroup.provider, subGroup.name);
  if (document.activeElement !== subProvider) {
    const html = '<option value="">选择 Provider</option>' + [...subGroups].map(([id, name]) =>
      `<option value="${esc(id)}">${esc(name)}</option>`).join('');
    if (subProvider.innerHTML !== html) subProvider.innerHTML = html;
    subProvider.value = subGroup?.provider || '';
  }
  if (document.activeElement !== subagent) {
    const options = models.filter(model => piModelGroup(model).provider === subGroup?.provider)
      .map(model => ({ id: model.id, name: piModelGroup(model).label }));
    if (subChosen && !models.some(model => model.id === subChosen))
      options.push({ id: subChosen, name: `${subChosen}（不可用）` });
    const html = '<option value="">选择子代理模型</option>' + options.map(model =>
      `<option value="${esc(model.id)}">${esc(model.name)}</option>`).join('');
    if (subagent.innerHTML !== html) subagent.innerHTML = html;
    subagent.value = subChosen;
  }
  subProvider.disabled = providerSelect.disabled;
  subagent.disabled = providerSelect.disabled || !subGroup;
  const thinking = $('pi-thinking');
  const levels = models.find(model => model.id === chosen)?.thinking_levels || [];
  if (document.activeElement !== thinking) {
    const value = piDraft?.thinking_level || '';
    const options = ['', ...levels];
    if (value && !options.includes(value)) options.push(value);
    const html = options.map(level => `<option value="${esc(level)}">${esc(level
      ? level + (!levels.includes(level) ? '（当前值，保持不变）' : '') : '客户端默认 / 保持当前')}</option>`).join('');
    if (thinking.innerHTML !== html) thinking.innerHTML = html;
    thinking.value = value;
  }
  thinking.disabled = select.disabled || !levels.length;
  const subThinking = $('pi-subagent-thinking');
  const subLevels = models.find(model => model.id === subChosen)?.thinking_levels || [];
  if (document.activeElement !== subThinking) {
    const value = piDraft?.subagent_thinking_level || '', options = ['', ...subLevels];
    if (value && !options.includes(value)) options.push(value);
    const html = options.map(level => `<option value="${esc(level)}">${esc(level
      ? level + (!subLevels.includes(level) ? '（当前值，保持不变）' : '') : '保持当前')}</option>`).join('');
    if (subThinking.innerHTML !== html) subThinking.innerHTML = html;
    subThinking.value = value;
  }
  subThinking.disabled = subagent.disabled || !subLevels.length;
  $('pi-reload').disabled = !online || piLoading || piSaving;
  $('pi-save').disabled = !piCanSave();
  $('pi-save').textContent = piSaving ? '正在保存…' : '保存';
  let message = piMessage, kind = piMessageKind;
  if (!online) { message = '控制台离线，模型选择已保留；恢复连接后可保存。'; kind = 'warn'; }
  else if (piSaving) { message = piSyncing ? '正在同步 Pi 模型目录…' : '正在写入 Pi 配置…'; kind = ''; }
  else if (piReadError) { message = `读取失败：${piReadError}。模型选择已保留，可重新读取。`; kind = 'error'; }
  else if ((snapshot?.status === 'unavailable' || snapshot?.status === 'missing') && !piMessage) {
    message = snapshot.error || (snapshot.status === 'missing' ? '未找到 Pi 模型配置。' : 'Pi 配置不可用。'); kind = 'warn';
  } else if (piHasConflict()) {
    message = `${piMessageKind === 'error' ? piMessage + ' ' : ''}配置已变化，模型选择已保留；请重新读取最新配置，核对后再保存。`; kind = 'warn';
  } else if (!piThinkingValid() || !piSubagentThinkingValid()) {
    message = '所选模型不支持草稿中的推理强度，请重新选择。'; kind = 'warn';
  } else if (!message) {
    message = !snapshot ? '正在读取 Pi 配置…' : !models.length ? '暂无可用模型，请新建或启用渠道并登记模型。'
      : piDraft?.dirty || piAgentDirty() ? '有尚未保存的 Pi 设置。'
      : !snapshot.connected ? '保存后将写入 Pi 独立地址和默认模型，重新打开 Pi 后生效。' : '已读取 Pi 配置。';
  }
  $('pi-status').textContent = message;
  $('pi-status').dataset.kind = kind;
  renderPiAgent();
  if (view === 'pi' && typeof renderProviders === 'function') renderProviders();
}
function loadPiConfig(manual = true) {
  if (!online || piSaving || (!manual && view !== 'pi' && (view !== 'overview' || document.hidden))) return;
  if (piLoadTask) return piLoadTask;
  piLoading = true;
  const edit = piEditRevision;
  renderPiConfig();
  piLoadTask = (async () => { try {
    const next = piConfigPayload(await api('/api/pi/config'));
    const preserve = piDraft && (piDraft.dirty || piAgentDirty() || edit !== piEditRevision
      || !!document.activeElement?.dataset?.piSetting
      || ['pi-model', 'pi-provider', 'pi-thinking', 'pi-subagent', 'pi-subagent-provider', 'pi-subagent-thinking']
        .some(id => document.activeElement === $(id)));
    if (piSnapshot?.revision !== next.revision && piMessageKind === 'ok') { piMessage = ''; piMessageKind = ''; }
    piSnapshot = next; piReadError = '';
    if (!preserve) piDraft = piNewDraft(next);
    else if (manual && edit === piEditRevision) piRebaseDraft(next);
    if (manual && edit === piEditRevision) {
      piConflict = false;
      piMessage = preserve ? '已重新读取配置，模型选择已保留；请核对后保存。' : '';
      piMessageKind = '';
    }
  } catch (e) { piReadError = e.message; }
  finally { piLoading = false; piLoadTask = null; renderPiConfig(); }
  })();
  return piLoadTask;
}
function setPiProvider(provider) {
  if (!online || piSaving || piSnapshot?.status !== 'ready' || !piDraft) return;
  const models = piSnapshot.models.filter(model => piModelGroup(model).provider === provider);
  const selected = models.find(model => model.id === piDraft.model) || models[0];
  setPiModel(selected?.id || '');
}
function setPiModel(model) {
  if (!online || piSaving || piSnapshot?.status !== 'ready' || !piDraft) return;
  piDraft.model = model; piDraft.dirty = true; piEditRevision++;
  piMessage = ''; piMessageKind = '';
  renderPiConfig();
}
function setPiSubagent(model) {
  if (!online || !piDraft || piSaving || piSnapshot?.status !== 'ready') return;
  piDraft.subagent = model; piDraft.dirty = true; piEditRevision++;
  piMessage = ''; piMessageKind = ''; renderPiConfig();
}
function setPiSubagentProvider(provider) {
  const models = (piSnapshot?.models || []).filter(model => piModelGroup(model).provider === provider);
  setPiSubagent(models.find(model => model.id === piDraft?.subagent)?.id || models[0]?.id || '');
}
function setPiSubagentThinking(level) {
  if (!online || !piDraft || piSaving || piSnapshot?.status !== 'ready') return;
  piDraft.subagent_thinking_level = level;
  piDraft.subagentThinkingDirty = !!level;
  piDraft.dirty = true; piEditRevision++;
  piMessage = ''; piMessageKind = ''; renderPiConfig();
}
function setPiThinking(level) {
  if (!online || piSaving || piSnapshot?.status !== 'ready' || !piDraft) return;
  piDraft.thinking_level = level;
  piDraft.thinkingDirty = !!level;
  piDraft.dirty = true; piEditRevision++;
  piMessage = ''; piMessageKind = '';
  renderPiConfig();
}
function savePiConfig() {
  if (!piCanSave()) { renderPiConfig(); return; }
  return writePiSelection(piDraft.model);
}
function applyPiProvider(id) {
  if (!piCanApplyProvider(id)) return;
  const candidate = piProviderCandidate(id);
  // 另一渠道的未保存模型/推理草稿不随卡片操作丢失。
  const preserve = piDraft?.dirty && (piDraft.model !== candidate.id || !piThinkingValid(candidate.id));
  return writePiSelection(candidate.id, preserve);
}
function writePiSelection(model, preserve = false) {
  const revision = piDraft?.revision || piSnapshot.revision;
  const thinking = !preserve && piDraft?.thinkingDirty ? piDraft.thinking_level : '';
  const subagent = (preserve ? piSnapshot.subagent : piDraft?.subagent || piSnapshot.subagent) || model;
  const subThinking = !preserve && piDraft?.subagentThinkingDirty ? piDraft.subagent_thinking_level : '';
  const body = { model, revision, subagent,
    ...(thinking ? { thinking_level: thinking } : {}),
    ...(subThinking ? { subagent_thinking_level: subThinking } : {}) };
  piSaving = true; piMessage = ''; piMessageKind = '';
  renderPiConfig();
  piWriteTask = (async () => { try {
    const next = piConfigPayload(await api('/api/pi/config', { method: 'POST', body: JSON.stringify(body) }));
    if (next.status !== 'ready' || !next.connected || next.selected !== model || next.subagent !== subagent
      || (thinking && next.thinking_level !== thinking) || (subThinking && next.subagent_thinking_level !== subThinking)) {
      throw new Error(next.error || '返回的接入状态或默认模型与保存内容不一致，请重新读取核对');
    }
    piSnapshot = next;
    if (preserve) piRebaseDraft(next);
    else piDraft = { ...piNewDraft(next), agentChanges: piDraft?.agentChanges || {} };
    piConflict = false; piReadError = '';
    piMessage = '已写入 Pi 配置：独立接入地址和默认模型已保存，重新打开 Pi 后生效。'
      + (preserve ? '未保存的模型与推理草稿已保留。' : '');
    piMessageKind = 'ok';
  } catch (e) {
    if (e.status === 409) piConflict = true;
    piMessage = `保存失败：${e.message}。模型选择已保留。`; piMessageKind = 'error';
  } finally { piSaving = false; piWriteTask = null; renderPiConfig(); }
  })();
  return piWriteTask;
}
async function syncPiCatalog(afterMutation = false) {
  // 渠道写入可能碰上轮询或一次 Pi 保存；等它结束再读新的 revision。
  if (afterMutation) await Promise.all([piLoadTask, piWriteTask]);
  if (!online || piLoading || piSaving) {
    if (afterMutation) {
      piMessage = '渠道已保存，Pi 模型目录尚未同步；恢复连接后请同步模型目录。'; piMessageKind = 'error';
      renderPiConfig(); toast(piMessage, 'err');
    }
    return;
  }
  piSaving = true; piSyncing = true; piMessage = ''; piMessageKind = '';
  renderPiConfig();
  piWriteTask = (async () => { try {
    const fresh = piConfigPayload(await api('/api/pi/config'));
    piSnapshot = fresh; piReadError = '';
    if (!piCatalogSyncable(fresh)) throw new Error(fresh.error || 'Pi 配置不可用');
    const rebase = !piConflict && (!piDraft || piDraft.baseSelection === piSelectionSignature(fresh));
    const next = piConfigPayload(await api('/api/pi/config', {
      method: 'POST', body: JSON.stringify({ revision: fresh.revision, sync: true }),
    }));
    if (!piCatalogSyncable(next) || next.selected !== fresh.selected
      || next.subagent !== fresh.subagent || next.subagent_thinking_level !== fresh.subagent_thinking_level
      || (next.thinking_level || '') !== (fresh.thinking_level || '') || next.catalog_changed) {
      throw new Error('同步结果与目录或原默认设置不一致，请重新读取核对');
    }
    piSnapshot = next;
    if (!piDraft) piDraft = piNewDraft(next);
    else if (rebase) piRebaseDraft(next);
    else piConflict = true;
    piMessage = 'Pi 模型目录已同步，默认模型与推理强度保持不变。'
      + (piDraft.dirty ? '未保存草稿已保留。' : '');
    piMessageKind = 'ok';
  } catch (e) {
    if (e.status === 409) piConflict = true;
    piMessage = `${afterMutation ? '渠道已保存；' : ''}Pi 模型目录同步失败：${e.message}。草稿已保留。`;
    piMessageKind = 'error';
    if (afterMutation) toast(piMessage, 'err');
  } finally { piSaving = false; piSyncing = false; piWriteTask = null; renderPiConfig(); }
  })();
  return piWriteTask;
}

function piAgentDirty() { return !!piDraft && Object.keys(piDraft.agentChanges).length > 0; }
function piCanSaveAgent() {
  return online && !piLoading && !piSaving && !piReadError && !piHasConflict()
    && typeof piSnapshot?.revision === 'string' && piAgentDirty();
}
function piSettingId(key) { return 'pi-agent-' + key.replaceAll('.', '-'); }
function renderPiAgent() {
  const fields = piSnapshot?.agent_settings || [], host = $('pi-agent-fields');
  const groups = new Map();
  for (const field of fields) {
    if (!groups.has(field.group)) groups.set(field.group, []);
    const id = piSettingId(field.key);
    let control;
    if (field.type === 'boolean') control = `<input id="${esc(id)}" type="checkbox" data-pi-setting="${esc(field.key)}">`;
    else if (field.type === 'select') control = `<select id="${esc(id)}" data-pi-setting="${esc(field.key)}">`
      + field.options.map(([value, label]) => `<option value="${esc(value)}">${esc(label)}</option>`).join('') + '</select>';
    else control = `<input id="${esc(id)}" type="number" min="0" max="${Number.MAX_SAFE_INTEGER}" step="1" required data-pi-setting="${esc(field.key)}">`;
    groups.get(field.group).push(`<label class="${field.type === 'boolean' ? 'pi-toggle' : 'field'}" for="${esc(id)}" title="${esc(field.key)}"><span>${esc(field.label)}</span>${control}</label>`);
  }
  const html = [...groups].map(([group, controls]) =>
    `<fieldset class="pi-settings-group"><legend>${esc(group)}</legend><div class="pi-settings-grid">${controls.join('')}</div></fieldset>`).join('');
  if (host.innerHTML !== html) host.innerHTML = html;
  for (const field of fields) {
    const el = $(piSettingId(field.key));
    const value = Object.hasOwn(piDraft?.agentChanges || {}, field.key) ? piDraft.agentChanges[field.key] : field.value;
    if (document.activeElement !== el) {
      if (field.type === 'boolean') el.checked = value;
      else el.value = field.type === 'timeout' && value === 'disabled' ? '0' : String(value ?? '');
    }
    el.disabled = !online || piSaving || !!piReadError || !piDraft;
  }
  $('pi-agent-save').disabled = !piCanSaveAgent();
  $('pi-agent-save').textContent = piSaving ? '正在保存…' : '保存 Agent 设置';
  const resources = piSnapshot?.resources;
  const labels = { tools: '默认工具', skills: '技能目录', extensions: '扩展路径', packages: '扩展包' };
  $('pi-resources').innerHTML = resources ? Object.entries(labels).map(([key, label]) =>
    `<div><dt>${label}</dt><dd>${resources[key]?.length ? resources[key].map(item => `<code>${esc(item)}</code>`).join(' ') : '未单独配置'}</dd></div>`).join('') : '';
}
function setPiAgentSetting(el) {
  if (!online || !piDraft || piSaving) return;
  const field = piSnapshot.agent_settings.find(item => item.key === el.dataset.piSetting);
  if (!field) return;
  const value = field.type === 'boolean' ? el.checked : field.type === 'select' ? el.value
    : el.value === '' ? '' : Number(el.value);
  const saved = field.type === 'timeout' && field.value === 'disabled' ? 0 : field.value;
  if (value === saved) delete piDraft.agentChanges[field.key];
  else piDraft.agentChanges[field.key] = value;
  piEditRevision++; piMessage = ''; piMessageKind = ''; renderPiConfig();
}
function savePiAgent() {
  if (!piCanSaveAgent() || !$('pi-agent-form').reportValidity()) return;
  const changes = { ...piDraft.agentChanges }, revision = piDraft.revision;
  piSaving = true; piMessage = ''; piMessageKind = ''; renderPiConfig();
  piWriteTask = (async () => { try {
    const next = piConfigPayload(await api('/api/pi/config', {
      method: 'POST', body: JSON.stringify({ revision, agent_settings: changes }),
    }));
    if (Object.entries(changes).some(([key, value]) => next.agent_settings?.find(field => field.key === key)?.value !== value))
      throw new Error('返回的 Agent 设置与保存内容不一致');
    piSnapshot = next; piDraft.agentChanges = {}; piRebaseDraft(next);
    piReadError = ''; piConflict = false;
    piMessage = 'Agent 设置已保存，重新打开 Pi 后生效。'; piMessageKind = 'ok';
  } catch (error) {
    if (error.status === 409) piConflict = true;
    piMessage = `保存失败：${error.message}。设置草稿已保留。`; piMessageKind = 'error';
  } finally { piSaving = false; piWriteTask = null; renderPiConfig(); }
  })();
  return piWriteTask;
}
renderPiConfig();
