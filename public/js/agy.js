'use strict';
// Display only saved targets as current. Polling never changes an edited choice.
let agyState = null, agyDraft = null, agyRead = null, agySaving = false, agyError = '';
const agyTests = new Map();
function agyMessage(text, kind = '') {
  $('agy-status').textContent = text;
  $('agy-status').dataset.kind = kind;
}
function agyOptions(id, pairs, value) {
  const control = $(id);
  const html = pairs.map(([key, label]) => `<option value="${esc(key)}">${esc(label)}</option>`).join('');
  if (control._options !== html) { control.innerHTML = html; control._options = html; }
  if (value !== undefined && control.value !== value) control.value = value;
}
function renderAgyConfig() {
  if (!$('view-agy')) return;
  const info = agyState;
  const available = online && !agyError && !!info;
  const connected = available && info.connected;
  const current = info?.models.find(m => m.id === info.selected);
  const message = !online ? '控制台离线' : agyError ? '读取失败' : !info ? '读取中…'
    : connected ? '已写入配置' : current && !current.enabled ? '渠道不可用' : '尚未配置';
  $('nav-agy').dataset.conn = connected ? 'on' : 'off';
  $('nav-agy').title = `Antigravity CLI · ${message}`;
  $('agy-connection').textContent = message;
  $('agy-connection').dataset.kind = connected ? 'ok' : 'warn';
  $('agy-base').textContent = info?.base_url || '—';
  $('agy-path').textContent = info?.config_path || '—';
  $('agy-current-thinking').textContent = current ? info.thinking_level : '—';
  $('agy-current-provider').textContent = $('ov-agy-provider').textContent = current?.provider || '—';
  $('agy-current-model').textContent = $('ov-agy-model').textContent = current?.model || '—';
  $('overview-agy').hidden = false;
  $('ov-agy-status').textContent = message;
  $('ov-agy-status').dataset.state = !online ? 'stale' : agyError ? 'error' : connected ? 'configured' : 'missing';
  $('ov-agy-path').textContent = info?.config_path.replace(/^\/(?:Users|home)\/[^/]+\//, '~/') || '';
  $('ov-agy-path-mode').dataset.connected = String(connected);
  $('ov-agy-mode').textContent = connected ? 'Gemini API' : '—';
  const stale = agyDraft && agyDraft.revision !== info?.revision;
  const locked = !available || agySaving || stale;
  $('agy-reload').disabled = !online || agySaving;
  $('agy-toggle').disabled = $('agy-add-save').disabled = locked || !!agyDraft;
  const models = info?.models || [], enabled = models.filter(m => m.enabled);
  const target = agyDraft?.selected ?? info?.selected;
  const choice = enabled.find(m => m.id === target) || enabled[0];
  const level = agyDraft?.level || info?.thinking_level;
  $('agy-count').textContent = `${new Set(models.map(m => m.provider_id)).size} 个渠道 · ${models.length} 个模型`;
  agyOptions('agy-provider', [...new Map(enabled.map(m => [m.provider_id, m.provider]))], choice?.provider_id);
  agyOptions('agy-model', enabled.filter(m => m.provider_id === choice?.provider_id).map(m => [m.id, m.model]), choice?.id);
  agyOptions('agy-thinking', (info?.levels || []).map(v => [v, v]), level);
  agyOptions('agy-source', (info?.providers || []).filter(p => p.enabled).map(p => [p.id, p.name]));
  for (const id of ['agy-provider','agy-model','agy-thinking']) $(id).disabled = locked || !choice;
  $('agy-save').disabled = locked || !choice || (connected && choice.id === info.selected && level === info.thinking_level);
  if (agyError || stale) agyMessage(agyError || '配置已变化，请重新读取后再选择。', 'warn');
  const catalog = models.map((m, i) => {
    const test = agyTests.get(m.id), selected = info.selected === m.id;
    const disabled = locked || !m.enabled;
    return `<div class="agy-route">
      <strong>${esc(m.provider)}</strong><code>${esc(m.model)}</code>
      <span class="hint" data-kind="${test?.kind || ''}">${esc(!m.enabled ? '渠道已停用或不可用' : test?.text || '')}</span>
      <div class="actions">
        ${selected ? '<span class="badge info">当前默认</span>' : `<button class="small" type="button" onclick="selectAgyRow(${i})" ${disabled ? 'disabled' : ''}>选择</button>`}
        <button class="small" type="button" onclick="testAgyRow(${i})" ${disabled || test?.busy ? 'disabled' : ''}>测试</button>
        <button class="small quiet" type="button" onclick="removeAgyRow(${i})" ${locked || selected || agyDraft ? 'disabled' : ''}>移除</button>
      </div></div>`;
  }).join('') || '<p class="hint">请先添加一个 Gemini 原生模型。</p>';
  const list = $('agy-catalog');
  if (list._html !== catalog) { list.innerHTML = catalog; list._html = catalog; }
}
async function loadAgyConfig(manual = false) {
  if (!online || agySaving || (!manual && document.hidden)) return;
  if (agyRead) return agyRead;
  agyRead = (async () => {
    try {
      agyState = await api('/api/agy/config');
      if (manual) agyDraft = null;
      if (manual || agyError) agyMessage('已读取 agy 配置。');
      agyError = '';
    } catch (e) { agyError = e.message; }
    finally { agyRead = null; renderAgyConfig(); }
  })();
  return agyRead;
}
function chooseAgyProvider(pid) {
  const group = agyState.models.filter(m => m.enabled && m.provider_id === pid);
  const old = agyState.models.find(m => m.id === $('agy-model').value);
  editAgyDraft((group.find(m => m.model === old?.model) || group[0])?.id);
}
function selectAgyRow(i) {
  editAgyDraft(agyState.models[i].id);
  $('agy-save').focus();
}
function editAgyDraft(selected = $('agy-model').value) {
  const level = $('agy-thinking').value;
  agyDraft = selected === agyState.selected && level === agyState.thinking_level ? null
    : { selected, level, revision: agyDraft?.revision || agyState.revision };
  agyMessage(agyDraft ? '选择尚未保存。' : '当前设置未变。');
  renderAgyConfig();
}
async function saveAgyConfig(patch = {}) {
  if (!online || agySaving || !agyState || agyError) return;
  const body = { revision: agyDraft?.revision || agyState.revision, selected: $('agy-model').value,
    thinking_level: $('agy-thinking').value, ...patch };
  agySaving = true; renderAgyConfig();
  try {
    if (agyRead) await agyRead;
    agyState = await api('/api/agy/config', { method: 'POST', body: JSON.stringify(body) });
    agyDraft = null;
    if (patch.models) { $('agy-id').value = ''; toggleAgyAdd(false); }
    agyMessage(agyState.warnings?.join(' ') || '已保存，重新启动 agy 生效。', agyState.warnings?.length ? 'warn' : 'ok');
  } catch (e) { agyMessage(e.message, 'error'); }
  finally { agySaving = false; renderAgyConfig(); }
}
function toggleAgyAdd(show = $('agy-add').hidden) {
  $('agy-add').hidden = !show;
  $('agy-toggle').setAttribute('aria-expanded', String(show));
  $('agy-toggle').textContent = show ? '取消添加' : '＋ 添加模型';
  if (show) $('agy-source').focus();
}
function addAgyModel() {
  const id = `${$('agy-source').value}/${$('agy-id').value.trim()}`;
  const ids = agyState.models.map(m => m.id);
  if (ids.includes(id)) return agyMessage('该渠道已接入这个模型。', 'warn');
  return saveAgyConfig({ models: [...ids, id], selected: agyState.connected ? agyState.selected : id });
}
async function removeAgyRow(i) {
  const { models, revision } = agyState, item = models[i];
  if (await askConfirm('从 agy 移除模型', `移除 ${item.label}？共享渠道和其他客户端不受影响。`, '移除'))
    return saveAgyConfig({ revision, models: models.filter(m => m !== item).map(m => m.id) });
}
async function testAgyRow(i) {
  const item = agyState.models[i];
  agyTests.set(item.id, { busy: true, text: '测试中…' }); renderAgyConfig();
  try {
    const data = await api(`/api/providers/${encodeURIComponent(item.provider_id)}/models/test`, {
      method: 'POST', body: JSON.stringify({ wire: 'gemini', models: [item.model] }),
    });
    const result = data.results[0];
    agyTests.set(item.id, result.ok ? { text: `通过 · ${result.ms} ms`, kind: 'ok' }
      : { text: result.error || `HTTP ${result.status}`, kind: 'error' });
  } catch (e) { agyTests.set(item.id, { text: e.message, kind: 'error' }); }
  renderAgyConfig();
}
