'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');

function cliFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mixr-owner-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.copyFileSync(path.join(__dirname, '../mixctl'), path.join(root, 'mixctl'));
  fs.cpSync(path.join(__dirname, '../lib'), path.join(root, 'lib'), { recursive: true });
  fs.mkdirSync(path.join(root, '.run'));
  const env = { ...process.env, HOME: root, USERPROFILE: root, MIXUI_PORT: '0', MIXR_DATA_DIR: root };
  const run = command => spawnSync(process.execPath, [path.join(root, 'mixctl'), command], {
    env, encoding: 'utf8', timeout: 5000,
  });
  return { root, env, run, pidFile: path.join(root, '.run/mixrouter.pid') };
}

test('mixctl 不认领旧 PID 指向的其他程序，也不对它执行停止或重启', async t => {
  const { run, pidFile } = cliFixture(t);
  const other = spawn(process.execPath, ['-e', 'console.log("ready");setInterval(()=>{},1000)']);
  t.after(() => { other.kill(); });
  await once(other.stdout, 'data');
  fs.writeFileSync(pidFile, String(other.pid));
  const status = run('status');
  assert.equal(status.status, 1);
  assert.match(status.stdout, /无法确认 pid/);
  assert.doesNotMatch(status.stdout, /运行中/);
  for (const command of ['start', 'stop', 'restart']) {
    const result = run(command);
    assert.equal(result.status, 1, command);
    assert.match(result.stderr, /无法确认 pid/);
    assert.equal(fs.readFileSync(pidFile, 'utf8'), String(other.pid));
    process.kill(other.pid, 0);
  }
});

test('已有 LaunchAgent 启动失败时不从当前副本另起服务', t => {
  const { root, env, run, pidFile } = cliFixture(t);
  const agents = path.join(root, 'Library', 'LaunchAgents');
  fs.mkdirSync(agents, { recursive: true });
  fs.writeFileSync(path.join(agents, 'com.test.mixrouter.plist'), '');
  const args = path.join(root, 'args');
  fs.writeFileSync(path.join(root, 'launchctl'), '#!/bin/sh\necho "$@" > "$HOME/args"\nexit 5\n', { mode: 0o755 });
  env.PATH = root + path.delimiter + env.PATH;
  const result = run('start');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /launchd 拉起失败，未另起进程/);
  assert.equal(fs.readFileSync(args, 'utf8').trim(), `kickstart gui/${process.getuid()}/com.test.mixrouter`);
  assert.equal(fs.existsSync(pidFile), false);
});

test('mixctl restart waits for a slow old process to exit before starting its replacement', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mixr-restart-'));
  fs.copyFileSync(path.join(__dirname, '../mixctl'), path.join(root, 'mixctl'));
  fs.cpSync(path.join(__dirname, '../lib'), path.join(root, 'lib'), { recursive: true });
  const eventsFile = path.join(root, 'events.jsonl');
  fs.writeFileSync(path.join(root, 'mixrouter.js'), `
    const fs = require('node:fs'), http = require('node:http');
    const record = type => fs.appendFileSync(${JSON.stringify(eventsFile)},
      JSON.stringify({type, pid:process.pid, at:Date.now()}) + '\\n');
    const server = http.createServer((req, res) => res.end('{"ok":true}'));
    server.listen(Number(process.env.MIXUI_PORT), '127.0.0.1', () => record('started'));
    process.once('SIGTERM', () => setTimeout(() => server.close(() => {
      record('stopped'); process.exit(0);
    }), 1100));
  `);
  const portServer = net.createServer();
  await new Promise(resolve => portServer.listen(0, '127.0.0.1', resolve));
  const port = portServer.address().port;
  await new Promise(resolve => portServer.close(resolve));
  const env = { ...process.env, HOME: root, USERPROFILE: root, MIXUI_PORT: String(port), MIXR_DATA_DIR: root };
  const run = command => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(root, 'mixctl'), command], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', data => { output += data; });
    child.stderr.on('data', data => { output += data; });
    const timer = setTimeout(() => { child.kill(); reject(new Error('mixctl timeout')); }, 12000);
    child.on('error', reject);
    child.on('close', code => { clearTimeout(timer); resolve({ code, output }); });
  });
  t.after(async () => {
    await run('stop');
    fs.rmSync(root, { recursive: true, force: true });
  });
  assert.equal((await run('start')).code, 0);
  const result = await run('restart');
  assert.equal(result.code, 0, result.output);
  assert.doesNotMatch(result.output, /已在运行/);
  const events = fs.readFileSync(eventsFile, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(events.map(event => event.type), ['started', 'stopped', 'started']);
  assert.notEqual(events[0].pid, events[2].pid);
  assert.ok(events[2].at >= events[1].at);
});
