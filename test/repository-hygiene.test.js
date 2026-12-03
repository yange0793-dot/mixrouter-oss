'use strict';
// 公共源码的隐私边界与用户文档链接,不扫描或输出任何真实运行配置。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const ROOT = path.resolve(__dirname, '..');

function ignoredFiles(files) {
  // The repository currently uses literals, *, directory rules and one file
  // exception. Reject new syntax until this snapshot check can interpret it.
  const rules = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8').split(/\r?\n/)
    .filter(line => line && !line.startsWith('#')).map(line => {
      assert.ok(!/\\|\?|\[|\]|\*\*|\s$/.test(line), `Unsupported ignore syntax: ${line}`);
      const negated = line.startsWith('!');
      const pattern = negated ? line.slice(1) : line;
      if (negated) assert.equal(pattern, '.env.example', 'Review new ignore exceptions explicitly');
      const directory = pattern.endsWith('/');
      const body = pattern.replace(/^\//, '').replace(/\/$/, '');
      const anchored = pattern.startsWith('/') || body.includes('/');
      const expression = body.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*');
      return { negated, regex: new RegExp((anchored ? '^' : '(?:^|/)') + expression
        + (directory ? '/' : '(?:/|$)')) };
    });
  return files.filter(file => {
    let ignored = false;
    for (const rule of rules) if (rule.regex.test(file)) ignored = !rule.negated;
    return ignored;
  });
}

function snapshotFiles(root) {
  const files = [];
  const walk = relative => {
    for (const entry of fs.readdirSync(path.join(root, relative), { withFileTypes: true })) {
      const file = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(file);
      else files.push(file); // Include hidden members and symlinks, without following links.
    }
  };
  walk('');
  return files.sort();
}

function sourceFiles() {
  if (fs.existsSync(path.join(ROOT, '.git')))
    return execFileSync('git', ['-C', ROOT, 'ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean);
  // Do not filter through .gitignore: a snapshot containing ignored credentials
  // must fail just like a Git index that accidentally force-added those files.
  return snapshotFiles(ROOT);
}

test('gitignore 包含运行配置、原子写临时名、日志和客户端备份', () => {
  const configs = ['providers.json', 'routes.json', 'sessions.json', 'slots.json'];
  const files = [
    ...configs,
    ...configs.map(name => name + '.1760700000000-' + 'a'.repeat(32) + '.tmp'),
    'logs/requests.jsonl', '.run/mixrouter.pid', 'backups/providers.json', '.env', '.env.local',
    'settings.json.bak-mixui-20261018-000000-000-abcd',
  ];
  assert.deepEqual(ignoredFiles(files), files);
  assert.deepEqual(ignoredFiles(['.env.example', 'providers.example.json', 'routes.example.json',
    'docs/backups/guide.md', 'lib/logs.js']), [], '示例与同名前缀源码不能被当作运行文件');
});

test('源码索引没有误跟踪运行数据或环境凭据', () => {
  const { isRuntimeData } = require('../scripts/release-manifest');
  const tracked = sourceFiles();
  assert.ok(tracked.includes('mixrouter.js') && tracked.includes('test/repository-hygiene.test.js'),
    '源码成员检查必须覆盖真实源码快照,不能使用空清单');
  const unsafe = tracked.filter(file => isRuntimeData(file)
    || /^\.env(?:\.|$)/.test(file) && file !== '.env.example');
  assert.deepEqual(unsafe, [], '运行数据即使被强制加入索引或混入源码快照也不能公开');
});

test('无 Git 快照遍历包含隐藏与嵌套成员,不会按忽略规则隐藏运行数据', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mixr-hygiene-snapshot-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const files = ['.env.local', '.github/workflows/ci.yml', '.run/mixrouter.pid',
    'lib/code.js', 'lib/providers.json', 'logs/requests.jsonl', 'providers.example.json'];
  for (const file of files) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), '');
  }
  const found = snapshotFiles(root);
  assert.deepEqual(found, files.slice().sort());
  const { isRuntimeData } = require('../scripts/release-manifest');
  assert.deepEqual(found.filter(file => isRuntimeData(file) || /^\.env(?:\.|$)/.test(file)),
    ['.env.local', '.run/mixrouter.pid', 'lib/providers.json', 'logs/requests.jsonl']);
});

test('公开用户文档的相对文件链接都存在,不指向作者机器绝对目录', () => {
  const docs = ['README.md', 'CONTRIBUTING.md', 'SECURITY.md', 'CHANGELOG.md',
    'docs/quick-start.md', 'docs/routing-and-sessions.md', 'docs/troubleshooting.md',
    'docs/offline-run-and-acceptance.md', 'docs/upgrade-and-rollback.md'];
  const reference = path.join(ROOT, 'docs/reference.md');
  if (fs.existsSync(reference)) docs.push('docs/reference.md');
  for (const relative of docs) {
    const file = path.join(ROOT, relative);
    const text = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(text, /\/Users\/[^/\s]+\/Documents\/zcode\//, relative);
    for (const match of text.matchAll(/!?\[[^\]\n]*\]\(([^)\s]+)\)/g)) {
      const href = match[1];
      if (/^(?:[a-z][a-z0-9+.-]*:|#)/i.test(href)) continue;
      const target = decodeURIComponent(href.split('#')[0]);
      if (!target) continue;
      assert.ok(fs.existsSync(path.resolve(path.dirname(file), target)), `${relative}: ${href}`);
    }
  }
});
