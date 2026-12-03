'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createUsageSummary, compact } = require('../lib/usage/summary');
const { createProviderTiming } = require('../lib/usage/provider-timing');
const { truncateFileByAge, textLineAge, DAY_MS } = require('../lib/log-retention');
const { createRequestLog } = require('../lib/observability/request-log');

const NOW = Date.parse('2026-12-03T12:00:00.000Z');
const iso = offset => new Date(NOW + offset).toISOString();
const query = { range: 'today', dashboard: '1' };
const jsonl = rows => rows.map(row => JSON.stringify(row) + '\n').join('');
const row = overrides => ({
  ts: iso(-3000), source: 'gateway', app: 'codex', provider_app: 'codex',
  provider_id: 'provider-one', provider: 'Mock', model_out: 'model-one',
  in: 60, out: 10, cache_read: 40, usage_normalized: true, status: 200, ms: 2500,
  ...overrides,
});
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mixr-audit-usage-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('LU1: an independent cleanup preserves a real append made after its read', t => {
  const file = path.join(fixture(t), 'launchd.log');
  const initial = iso(-4 * DAY_MS) + ' old\n' + iso(-1000) + ' retained\n';
  const late = iso(-500) + ' CONCURRENT_APPEND\n';
  fs.writeFileSync(file, initial);
  const inode = fs.statSync(file).ino, read = fs.readFileSync;
  let injected = false;
  fs.readFileSync = function (name, ...args) {
    const value = read.call(fs, name, ...args);
    if (name === file && !injected) {
      injected = true;
      const child = spawnSync(process.execPath, ['-e',
        "require('node:fs').appendFileSync(process.argv[1], process.argv[2])", file, late],
      { encoding: 'utf8', timeout: 5000 });
      assert.equal(child.status, 0, child.stderr);
    }
    return value;
  };
  let result;
  try { result = truncateFileByAge(file, NOW - 2 * DAY_MS, textLineAge); }
  finally { fs.readFileSync = read; }
  assert.equal(injected, true);
  assert.equal(result.rewritten, false);
  assert.equal(result.dropped, 0);
  assert.equal(result.skipped, 'not-log-writer');
  assert.equal(fs.readFileSync(file, 'utf8'), initial + late);
  assert.equal(fs.statSync(file).ino, inode);
});

for (const writerProcess of [false, true]) test(`LU1: a redirected cleanup requires writerProcess=${writerProcess}`, t => {
  const file = path.join(fixture(t), 'launchd.log');
  const fresh = iso(-1000) + ' retained\n', after = iso(-500) + ' AFTER_CLEANUP\n';
  fs.writeFileSync(file, iso(-4 * DAY_MS) + ' old\n' + fresh);
  const inode = fs.statSync(file).ino, fd = fs.openSync(file, 'a');
  let child;
  try {
    child = spawnSync(process.execPath, ['-e', `
      const fs = require('node:fs');
      const { sweepLogs } = require(process.argv[1]);
      const result = sweepLogs({ directory: process.argv[2], now: () => Number(process.argv[3]),
        writerProcess: process.argv[5] === 'true' });
      fs.writeSync(1, process.argv[4]);
      process.stderr.write(JSON.stringify(result));
    `, require.resolve('../lib/log-retention'), path.dirname(file), String(NOW), after, String(writerProcess)], {
      stdio: ['ignore', fd, 'pipe'], encoding: 'utf8', timeout: 5000,
    });
  } finally { fs.closeSync(fd); }
  assert.equal(child.status, 0, child.stderr);
  const result = JSON.parse(child.stderr);
  assert.deepEqual(result.errors, []);
  if (writerProcess) {
    assert.deepEqual(result.launchd, { kept: 1, dropped: 1, rewritten: true });
    assert.equal(fs.readFileSync(file, 'utf8'), fresh + after);
  } else {
    assert.deepEqual(result.launchd, { kept: 2, dropped: 0, rewritten: false, skipped: 'not-log-writer' });
    assert.equal(fs.readFileSync(file, 'utf8'), iso(-4 * DAY_MS) + ' old\n' + fresh + after);
  }
  assert.equal(fs.statSync(file).ino, inode);
});

test('LU1: writerProcess alone cannot authorize truncation without the matching output fd', t => {
  const file = path.join(fixture(t), 'launchd.log'), initial = iso(-4 * DAY_MS) + ' old\n';
  fs.writeFileSync(file, initial);
  const result = truncateFileByAge(file, NOW - 2 * DAY_MS, textLineAge, { writerProcess: true });
  assert.equal(result.skipped, 'not-log-writer');
  assert.equal(result.rewritten, false);
  assert.equal(fs.readFileSync(file, 'utf8'), initial);
});

async function timingFixture(t, remote = {}) {
  const root = fixture(t), authFile = path.join(root, 'auth.json');
  fs.writeFileSync(authFile, JSON.stringify({ connections: [{
    app: 'codex', provider_id: 'provider-one', origin: 'https://provider.invalid',
    access_token: 'MOCK', expires_at: NOW + 3600000,
  }] }));
  let calls = 0;
  const tracker = createProviderTiming({
    file: path.join(root, 'cache.json'), authFile, now: () => NOW, writeIntervalMs: 0,
    getProviders: () => ({ codex: [{ id: 'provider-one', name: 'Mock' }] }),
    fetchImpl: async () => {
      calls++;
      return { ok: true, status: 200, json: async () => ({ data: { pages: 1, items: [{
        id: 101, model: 'model-one', input_tokens: 60, output_tokens: 10, cache_read_tokens: 40,
        created_at: iso(-1000), duration_ms: 500, first_token_ms: 100, ...remote,
      }] } }) };
    },
  });
  await tracker.sync({ from: NOW - DAY_MS, to: NOW });
  assert.equal(calls, 1);
  return { tracker, root };
}

test('LU2: two independent requests cannot claim the same backend timing, even when filtered or reordered', async t => {
  const { tracker } = await timingFixture(t);
  const rows = [
    row({ request_id: 'gateway-1', session: 'session1' }),
    row({ request_id: 'gateway-2', session: 'session2', ts: iso(-2900) }),
    row({ request_id: 'wrong-usage', out: 11 }),
  ];
  for (const input of [rows, rows.slice().reverse()]) {
    const summary = createUsageSummary({ memoryEntries: () => input, providerTiming: tracker, now: () => NOW });
    for (const filter of [{}, { search: 'gateway-1' }, { limit: 1 }]) {
      const result = await summary.summarize({
        ...query, timing: 'provider', timing_refresh: 'cache', ...filter,
      });
      assert.ok(result.dashboard.records.rows.every(record => record.provider_timing_id === null));
      assert.equal(result.totals.speed_tps, null);
      assert.equal(result.totals.ttft_p50_ms, null);
      assert.equal(result.totals.reqs, filter.search ? 1 : 3);
    }
  }
  assert.equal(tracker.match(compact(rows[2])), null);
});

test('LU2: disk/ring duplication is removed before timing ownership and refreshes do not consume samples', async t => {
  const { tracker, root } = await timingFixture(t);
  const record = row({ request_id: 'unique' });
  const file = path.join(root, 'requests.jsonl');
  fs.writeFileSync(file, jsonl([record]));
  const summary = createUsageSummary({ file, memoryEntries: () => [record],
    providerTiming: tracker, now: () => NOW });
  for (let n = 0; n < 2; n++) {
    const result = await summary.summarize({ ...query, timing: 'provider', timing_refresh: 'cache' });
    assert.equal(result.totals.reqs, 1);
    assert.equal(result.dashboard.records.rows[0].provider_timing_id, 101);
    assert.equal(result.totals.speed_tps, 20);
  }
});

test('LU2: an ambiguous local request still prevents another request claiming one of its candidates', async t => {
  const root = fixture(t), file = path.join(root, 'cache.json');
  const sample = { app: 'codex', provider_id: 'provider-one', model: 'model-one',
    input: 60, output: 10, cache: 40, duration_ms: 500, first_token_ms: 100 };
  fs.writeFileSync(file, JSON.stringify({ rows: [
    { ...sample, id: 101, at: NOW - 1000 }, { ...sample, id: 102, at: NOW - 5000 },
  ] }));
  const tracker = createProviderTiming({ file });
  const broad = compact(row({ request_id: 'broad', ts: iso(-6000), ms: 5500 }));
  const narrow = compact(row({ request_id: 'narrow' }));
  assert.deepEqual(tracker.matchAll([broad, narrow]), [null, null]);
  assert.equal(tracker.matchAll([narrow])[0].id, 101);
});

test('LU2: dense overlaps remain ambiguous while an independent unique request still matches', t => {
  const root = fixture(t), file = path.join(root, 'cache.json');
  const sample = { app: 'codex', provider_id: 'provider-one', model: 'model-one',
    input: 60, output: 10, cache: 40, duration_ms: 500, first_token_ms: 100, at: NOW - 1000 };
  fs.writeFileSync(file, JSON.stringify({ rows: [
    ...Array.from({ length: 300 }, (_, id) => ({ ...sample, id })),
    { ...sample, id: 301, model: 'unique-model' },
  ] }));
  const tracker = createProviderTiming({ file });
  const rows = Array.from({ length: 500 }, (_, id) => compact(row({ request_id: 'dense-' + id })));
  rows.push(compact(row({ request_id: 'unique', model_out: 'unique-model' })));
  for (const input of [rows, rows.slice().reverse()]) {
    const matched = tracker.matchAll(input);
    assert.equal(matched.filter(Boolean).length, 1);
    assert.equal(matched[input.findIndex(r => r.requestId === 'unique')].id, 301);
  }
});

test('LU3: absent usage does not dilute TPS, TPM or decode, while real zero and legacy counts remain samples', async () => {
  const known = row({ request_id: 'known', in: 20, out: 10, cache_read: 0,
    usage_recorded: true, ms: 1000, decode_ms: 500 });
  const absent = row({ request_id: 'absent', in: 0, out: 0, cache_read: 0,
    usage_recorded: false, ms: 9000, decode_ms: 8000 });
  const summarize = rows => createUsageSummary({ memoryEntries: () => rows, now: () => NOW }).summarize(query);
  const control = await summarize([known]), result = await summarize([known, absent]);
  assert.equal(result.totals.reqs, 2);
  assert.equal(result.totals.tokens_total, 30);
  for (const field of ['speed_tps', 'speed_tpm', 'decode_tps']) {
    assert.equal(result.totals[field], control.totals[field], field);
    assert.equal(result.dashboard.records.rows.find(r => r.request_id === 'absent')[field], null, field);
  }
  assert.equal(result.totals.speed_tps, 10);
  assert.equal(result.totals.speed_tpm, 600);
  assert.equal(result.totals.decode_tps, 20);
  for (const usage_recorded of [true, undefined]) {
    const zero = { ...absent, usage_recorded, request_id: 'zero', ms: 1000, decode_ms: 500 };
    const retained = await summarize([known, zero]);
    assert.equal(retained.dashboard.records.rows.find(r => r.request_id === 'zero').speed_tps, 0);
    assert.equal(retained.totals.speed_tps, 5);
    assert.equal(retained.totals.speed_tpm, 300);
    assert.equal(retained.totals.decode_tps, 10);
  }
});

async function compressionFixture(t) {
  const root = fixture(t), file = path.join(root, 'requests.jsonl');
  const recent = row({ request_id: 'recent', ts: iso(-1000), in: 3, out: 2, cache_read: 0 });
  const archived = [
    row({ request_id: 'archive-1', ts: iso(-10000), in: 7, out: 3, cache_read: 0 }),
    row({ request_id: 'archive-2', ts: iso(-9000), in: 11, out: 4, cache_read: 0 }),
  ];
  fs.writeFileSync(file, jsonl([recent]));
  const archiveFile = file + `.archive-2026-12-03-${NOW}-${'a'.repeat(24)}`;
  fs.writeFileSync(archiveFile, jsonl(archived));
  const log = createRequestLog({ file, compress: true, maxBytes: 0, rotateDaily: false, now: () => NOW });
  t.after(() => log.flush());
  return { file, archiveFile, log, summary: createUsageSummary({ file, now: () => NOW }) };
}

for (const phase of ['scan', 'detail']) {
  test(`LU4: raw-to-gzip replacement during ${phase} keeps this query's totals and detail complete`, async t => {
    const { archiveFile, log, summary } = await compressionFixture(t);
    const open = fs.promises.open;
    let reads = 0, injected = false;
    fs.promises.open = async function (name, ...args) {
      if (name === archiveFile && !injected && ++reads === (phase === 'scan' ? 1 : 2)) {
        injected = true;
        await log.maintenance();
      }
      return open.call(fs.promises, name, ...args);
    };
    let result;
    try { result = await summary.summarize(query); }
    finally { fs.promises.open = open; }
    assert.equal(injected, true);
    assert.equal(result.totals.reqs, 3);
    assert.equal(result.totals.tokens_total, 30);
    assert.deepEqual(result.dashboard.records.rows.map(r => r.request_id), ['recent', 'archive-2', 'archive-1']);
    assert.equal(result.dashboard.coverage.first_ts, iso(-10000));
    assert.equal(fs.existsSync(archiveFile), false);
    assert.equal(fs.existsSync(archiveFile + '.gz'), true);
    assert.equal(log.storageStatus().healthy, true);
    assert.deepEqual((await summary.summarize(query)).totals, result.totals);
  });
}

test('LU4: repeated replacement rejects explicitly instead of returning partial successful statistics', async t => {
  const { archiveFile, summary } = await compressionFixture(t), open = fs.promises.open;
  let replacements = 0;
  fs.promises.open = async function (name, ...args) {
    if (name === archiveFile) {
      const temp = archiveFile + '.replacement';
      fs.copyFileSync(archiveFile, temp);
      fs.renameSync(temp, archiveFile);
      replacements++;
    }
    return open.call(fs.promises, name, ...args);
  };
  try {
    await assert.rejects(summary.summarize(query), { code: 'USAGE_SNAPSHOT_CHANGED', statusCode: 503 });
  } finally { fs.promises.open = open; }
  assert.equal(replacements, 2);
  assert.equal((await summary.summarize(query)).totals.reqs, 3);
});
