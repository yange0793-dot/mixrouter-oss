'use strict';
// 恢复只接受目标表中的原位备份。预览只报元数据,不输出配置值或解析器错误原文。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { TextDecoder } = require('node:util');
const { backupTargets } = require('./targets');
const { baseFromBackupName, parseBackupName, backupPrefix } = require('./naming');
const { backupFile } = require('../config-backup');
const { writeFileAtomic, uniqueSuffix } = require('../atomic-write');

const MAX_BYTES = 512 * 1024;
const TOML_SUBSET = '普通表、单行字符串、单行一维字符串数组、布尔值和十进制数';
const fail = (code, message) => Object.assign(new Error(message), { code });
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

// 标量和数组元素走同一套字符串校验。只从指定位置匹配，不能跳过未知字符。
function readTomlString(value, start) {
  const token = /"(?:[^"\\\x00-\x1f]|\\(?:["\\btnfr]|u[0-9a-fA-F]{4}))*"|'[^'\x00-\x1f]*'/y;
  token.lastIndex = start;
  const match = token.exec(value);
  if (!match) throw new Error('unsupported');
  const raw = match[0];
  if (raw.startsWith('"')) {
    // JSON combines surrogate pairs, but TOML requires each escape to be scalar.
    for (const [, hex] of raw.matchAll(/\\(?:u([0-9a-fA-F]{4})|.)/g)) {
      const code = hex ? parseInt(hex, 16) : 0;
      if (code >= 0xD800 && code <= 0xDFFF) throw new Error('unicode');
    }
    if (/[\uD800-\uDFFF]/u.test(JSON.parse(raw))) throw new Error('unicode');
  }
  return token.lastIndex;
}

function validateStringArray(value) {
  let i = 1;
  const skipSpace = () => { while (value[i] === ' ' || value[i] === '\t') i++; };
  skipSpace();
  while (value[i] !== ']') {
    i = readTomlString(value, i);
    skipSpace();
    if (value[i] !== ',') break;
    i++;
    skipSpace();
  }
  if (value[i] !== ']' || i !== value.length - 1) throw new Error('unsupported');
}

// 恢复仅接受可完整验证的子集。数组限单行、一维、全字符串。
function validateToml(text) {
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]|\r(?!\n)/.test(text)) throw new Error('control character');
  const tables = new Set();
  const values = new Set();
  let table = '';
  const key = '(?:[A-Za-z0-9_-]+|"(?:[^"\\\\\\x00-\\x1f]|\\\\["\\\\])*"|\'[^\'\\x00-\\x1f]*\')';
  const section = new RegExp('^\\[(' + key + '(?:\\s*\\.\\s*' + key + ')*)\\]$');
  const assignment = new RegExp('^(' + key + ')\\s*=\\s*(.+)$');
  const decodeKey = s => s.startsWith('"') ? JSON.parse(s) : s.startsWith("'") ? s.slice(1, -1) : s;
  for (const raw of text.split(/\r?\n/)) {
    let quote = null, escaped = false, end = raw.length;
    for (let i = 0; i < raw.length; i++) {
      const c = raw[i];
      if (quote) {
        if (escaped) escaped = false;
        else if (quote === '"' && c === '\\') escaped = true;
        else if (c === quote) quote = null;
      } else if (c === '"' || c === "'") quote = c;
      else if (c === '#') { end = i; break; }
      else if (c !== ' ' && c !== '\t' && /\s/.test(c)) throw new Error('unsupported whitespace');
    }
    if (quote) throw new Error('unsupported');
    const line = raw.slice(0, end).trim();
    if (!line) continue;
    const header = section.exec(line);
    if (header) {
      const parts = header[1].match(new RegExp(key, 'g')).map(decodeKey);
      table = JSON.stringify(parts);
      if (tables.has(table) || values.has(table)) throw new Error('duplicate');
      for (let n = 1; n < parts.length; n++) {
        if (values.has(JSON.stringify(parts.slice(0, n)))) throw new Error('conflict');
      }
      tables.add(table);
      continue;
    }
    const pair = assignment.exec(line);
    if (!pair) throw new Error('unsupported');
    const parts = table ? JSON.parse(table) : [];
    const full = JSON.stringify([...parts, decodeKey(pair[1])]);
    if (values.has(full) || tables.has(full)) throw new Error('duplicate');
    // 隐式父表也不能被同名标量覆盖。
    for (const t of tables) {
      const names = JSON.parse(t), own = JSON.parse(full);
      if (names.length > own.length && own.every((v, i) => names[i] === v)) throw new Error('conflict');
    }
    values.add(full);
    const v = pair[2];
    if (v.startsWith('[')) {
      validateStringArray(v);
    } else if (v.startsWith('"') || v.startsWith("'")) {
      if (readTomlString(v, 0) !== v.length) throw new Error('unsupported');
    } else if (!/^(?:true|false|[+-]?(?:0|[1-9](?:_?\d)*)(?:\.\d(?:_?\d)*)?(?:[eE][+-]?\d(?:_?\d)*)?)$/.test(v)) {
      throw new Error('unsupported');
    } else if (v !== 'true' && v !== 'false') {
      const n = Number(v.replace(/_/g, ''));
      if (!Number.isFinite(n) || (!/[.eE]/.test(v) && !Number.isSafeInteger(n))) throw new Error('range');
    }
  }
}

function validateProviders(value) {
  const object = v => v && typeof v === 'object' && !Array.isArray(v);
  const lists = Array.isArray(value) ? [value] : object(value)
    && Array.isArray(value.claude) && Array.isArray(value.codex) ? [value.claude, value.codex] : null;
  if (!lists) throw new Error('provider groups');
  for (const list of lists) for (const p of list) {
    if (!object(p) || typeof p.id !== 'string' || !p.id
      || typeof p.base_url !== 'string' || typeof p.api_key !== 'string'
      || (p.models !== undefined && (!Array.isArray(p.models) || p.models.some(m => typeof m !== 'string')))
      || (p.slots !== undefined && !object(p.slots))) throw new Error('provider shape');
  }
  if (value.current !== undefined && (!object(value.current)
    || Object.values(value.current).some(v => v !== null && typeof v !== 'string'))) throw new Error('current shape');
}

function validate(bytes, format, targetId) {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (text.includes('\0')) throw new Error('nul');
    if (format === 'toml') validateToml(text);
    else {
      const value = JSON.parse(text);
      if (targetId === 'data') validateProviders(value);
      else if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('object required');
      else if (targetId === 'pi-models') require('../clients/pi').validatePiModels(value);
    }
  } catch {
    throw fail(format === 'toml' ? 'unsupported_toml' : 'invalid_backup', format === 'toml'
      ? `无法完整验证该 TOML。仅支持${TOML_SUBSET}。`
      : targetId === 'pi-models' ? '备份必须是有效 UTF-8 JSON 对象，且符合 Pi 模型配置结构'
      : targetId === 'data' ? '备份必须是有效 UTF-8 渠道库:claude/codex 数组及渠道字段类型须合法（兼容旧裸数组）' : '备份必须是有效 UTF-8 JSON 对象');
  }
}

function readRegular(file, { allowMissing = false } = {}) {
  // 拒绝父目录重定向,包括间接符号链接。调用方应传真实路径,不沿链接猜目标。
  if (fs.realpathSync(path.dirname(file)) !== path.dirname(file)) throw fail('unsafe_path', '父目录含符号链接,请使用真实受管路径');
  // 只有初次检查现役文件时允许缺失。父目录、备份或打开已见文件失败仍需中止。
  const before = fs.lstatSync(file, { throwIfNoEntry: !allowMissing });
  if (!before) return null;
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1) throw fail('unsafe_path', '只接受无链接的普通文件');
  if (before.size > MAX_BYTES) throw fail('too_large', '配置超过 512 KiB,拒绝自动恢复');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || st.dev !== before.dev || st.ino !== before.ino) throw fail('changed_file', '文件已变化,请重新预览');
    const bytes = Buffer.alloc(MAX_BYTES + 1);
    let size = 0, count;
    while (size < bytes.length && (count = fs.readSync(fd, bytes, size, bytes.length - size, null))) size += count;
    if (size > MAX_BYTES) throw fail('too_large', '配置超过 512 KiB,拒绝自动恢复');
    return { bytes: bytes.subarray(0, size), st };
  } finally { fs.closeSync(fd); }
}

function unchanged(file, snapshot) {
  const current = readRegular(file);
  if (current.st.dev !== snapshot.st.dev || current.st.ino !== snapshot.st.ino
      || current.st.mode !== snapshot.st.mode || !current.bytes.equals(snapshot.bytes)) {
    throw fail('changed_file', '文件已变化,请重新预览');
  }
}

// 先写完同目录临时文件，再用 link 原子占用空缺的目标名。rename 会覆盖并发创建的文件，
// 直接以 wx 写终名又会让读者看到半份配置。源备份始终是独立文件。
function rebuildMissing(file, backupPath, source, mode) {
  const tmp = `${file}.${uniqueSuffix()}.tmp`;
  const fd = fs.openSync(tmp, 'wx', mode);
  try {
    try {
      fs.fchmodSync(fd, mode);
      fs.writeFileSync(fd, source.bytes);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    unchanged(backupPath, source);
    try { fs.linkSync(tmp, file); }
    catch (error) {
      if (error.code === 'EEXIST') throw fail('changed_file', '现役文件已出现，请重新预览');
      throw error;
    }
  } finally { fs.unlinkSync(tmp); }
}

function replaceExisting(file, live, backupPath, source, mode) {
  unchanged(file, live);
  // 恢复期间不轮换池:旧源与本次安全备份都必须留下,包括机器时钟倒退的情况。
  const keep = fs.readdirSync(path.dirname(file)).filter(n => n.startsWith(backupPrefix(file))).length + 1;
  const safetyBackup = backupFile(file, { keep });
  if (!safetyBackup) throw fail('backup_failed', '现役文件备份失败,未恢复');
  const saved = readRegular(safetyBackup);
  if ((saved.st.mode & 0o777) !== (live.st.mode & 0o600)) throw fail('backup_failed', '安全备份权限未正确收紧,未恢复');
  if (!saved.bytes.equals(live.bytes)) throw fail('changed_file', '安全备份与预览不同,未恢复');
  unchanged(backupPath, source);
  unchanged(file, live);
  writeFileAtomic(file, source.bytes, { mode });
  return safetyBackup;
}

function restoreBackup(options = {}) {
  if (options.yes && options.dryRun) throw fail('invalid_arguments', '--yes 与 --dry-run 不能同时使用');
  if (typeof options.backup !== 'string' || !options.backup) throw fail('invalid_arguments', '必须指定一份备份');
  const name = path.basename(options.backup);
  const base = baseFromBackupName(name);
  if (!base || !parseBackupName(base, name).ok) throw fail('invalid_backup_name', '不是有效的受管备份名');
  const locations = backupTargets(options).map(loc => ({ ...loc, file: path.resolve(loc.file) }));
  let hits = locations.filter(loc => path.basename(loc.file) === base);
  if (options.file) hits = hits.filter(loc => loc.file === path.resolve(options.file));
  if (options.backup.includes(path.sep)) hits = hits.filter(loc => path.dirname(loc.file) === path.dirname(path.resolve(options.backup)));
  if (hits.length !== 1) throw fail('undecidable_target', '备份必须唯一对应原目录中的受管文件。请给出完整备份路径，或用 --file 明确受管目标。');
  const target = hits[0];
  const backupPath = path.join(path.dirname(target.file), name);
  const source = readRegular(backupPath);
  const live = readRegular(target.file, { allowMissing: true });
  const format = target.id === 'codex' ? 'toml' : 'json';
  validate(source.bytes, format, target.id);
  const mode = (live?.st.mode ?? 0o600) & source.st.mode & 0o600;
  const result = { ok: true, dryRun: !options.yes, restored: false, file: target.file,
    backupPath, targetId: target.id, fileInferred: !options.file, format,
    bytes: source.bytes.length, sha256: sha(source.bytes), mode: mode.toString(8).padStart(3, '0'),
    liveMissing: !live, identical: !!live && source.bytes.equals(live.bytes), safetyBackup: null,
    note: (live ? '' : '现役文件缺失，确认后将原位重建，不另存安全备份。')
      + '仅显示元数据，不显示配置值。恢复前请停止相关客户端及路由器，避免并发覆盖。' };
  if (!options.yes) return result;
  unchanged(backupPath, source);
  if (live) result.safetyBackup = replaceExisting(target.file, live, backupPath, source, mode);
  else rebuildMissing(target.file, backupPath, source, mode);
  const client = target.id.startsWith('pi-') ? 'Pi' : target.id === 'codex' ? 'Codex' : 'Claude';
  return { ...result, dryRun: false, restored: true,
    note: (live ? '恢复完成。' : '已原位重建缺失的现役文件，未另存安全备份。')
      + (target.id === 'data' ? '请重启 mixrouter，运行中的路由器内存不会自动刷新。' : `请重启 ${client} 客户端。`)
      + '本次保留全部旧备份，未执行轮换，未自动重启任何进程。' };
}

module.exports = { restoreBackup, validateToml, MAX_BYTES, TOML_SUBSET };
