'use strict';
// Plain-Node tests for e2e/er010b_run.cjs (supervisor) and its child contract.
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const pf = require('../e2e/er010b_preflight.cjs');
const sup = require('../e2e/er010b_run.cjs');
const gates = require('../e2e/er010b_performance_gates.cjs');
const harnessModule = require('../e2e/er010_measure_inprocess.cjs');
const outputHelper = require('../e2e/er010b_output.cjs');

const PREFIX = '/private/tmp/er010b-run-test-';
const GATE_IDS = ['S2-ax-target', 'S4-axf-target', 'S8-keep-target', 'S10-dup-target'];
const fixtures = [];

function mkTemp() {
  const dir = fs.mkdtempSync(PREFIX);
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink()) throw new Error('fixture is not a real directory');
  const rec = { dir, dev: st.dev, ino: st.ino };
  fixtures.push(rec);
  return dir;
}

function verifyAndRemove(rec) {
  let st;
  try {
    st = fs.lstatSync(rec.dir);
  } catch (e) {
    return e.code === 'ENOENT';
  }
  if (!rec.dir.startsWith(PREFIX) || st.isSymbolicLink() || !st.isDirectory()
    || st.dev !== rec.dev || st.ino !== rec.ino) return false;
  try { fs.rmSync(rec.dir, { recursive: true, force: false }); } catch (_) { return false; }
  return true;
}

function sweepFixtures() {
  const residuals = [];
  for (const rec of fixtures) {
    if (!verifyAndRemove(rec)) residuals.push(rec.dir);
  }
  return residuals;
}

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }
function expectReject(fn, needle) {
  let threw = false;
  try { fn(); } catch (e) {
    threw = true;
    if (needle) assert.ok(String(e.reason || e.message).includes(needle), 'unexpected: ' + (e.reason || e.message));
  }
  assert.ok(threw, 'expected rejection');
}

function syntheticMap(base) {
  const mk = (name) => path.join(base, name);
  const runs = {};
  for (const id of ['run1', 'run2']) {
    const root = mk('root-' + id);
    runs[id] = {
      run_id: id,
      root,
      userData: path.join(root, 'userdata'),
      partition: 'test-' + id + '-' + path.basename(base),
      metrics: path.join(root, 'metrics.json'),
      log: path.join(root, 'measure.log'),
      commands: path.join(root, 'commands.jsonl'),
      candidate: path.join(root, 'ER010B-RUN-FINISHED.json'),
      marker: path.join(root, 'ER010B-COMPLETE.json'),
      preflight: path.join(root, 'ER010B-PREFLIGHT.json'),
      run_lock: mk('lock-' + id),
    };
  }
  return {
    schema: 'er010b-frozen-profile-map-candidate/1',
    campaign_id: 'test-campaign',
    runs,
    campaign: {
      lock: mk('campaign-lock'),
      start_reservation: mk('campaign-lock') + '.start',
      provisional_verdict: mk('campaign-provisional.json'),
      terminal_verdict: mk('campaign-terminal.json'),
      durability: 'UNVERIFIED',
    },
  };
}

const EMPTY_PROTECTION = { fsPaths: [], partitions: ['er010a-full-baseline-memory-20261208'], projectPaths: [] };
const NOW = () => '2026-12-10T00:00:00Z';
const CLEAN_SCAN = () => 'OBSERVED_NONE';

function cellEvidence() {
  const cells = {};
  const metricsCells = {};
  for (let i = 0; i < 6; i += 1) {
    const key = 'cell-' + i;
    cells[key] = { status: 'VALID', warm_valid_count: 30, cold_present: true, warmup_present: true, warm_failures: 0 };
    metricsCells[key] = { status: 'VALID', warm: { n: 30 } };
  }
  return { cells, metricsCells };
}

function populateRun(root, env) {
  const metricsPath = path.join(root, 'metrics.json');
  const logPath = path.join(root, 'measure.log');
  const commandsPath = path.join(root, 'commands.jsonl');
  const candidatePath = path.join(root, 'ER010B-RUN-FINISHED.json');
  const { cells, metricsCells } = cellEvidence();
  const metrics = {
    cellMatrix: { status: 'MEASURED' },
    cells: metricsCells,
    scenarios: GATE_IDS.map((id) => ({ id, status: 'PASS' })),
    commandEvidence: { reconciled: true },
  };
  fs.writeFileSync(metricsPath, JSON.stringify(metrics));
  const logText = ['l1', 'l2', 'l3', 'l4', 'l5', 'l6', 'l7', 'l8', ''].join('\n');
  fs.writeFileSync(logPath, logText);
  fs.writeFileSync(commandsPath, '{"a":1}\n{"a":2}\n');
  const beforeFile = path.join(root, 'ER010B-ACCEPTED-HASHES-BEFORE-' + env.ER010B_RUN_ID + '.txt');
  const afterFile = path.join(root, 'ER010B-ACCEPTED-HASHES-AFTER-' + env.ER010B_RUN_ID + '.txt');
  fs.writeFileSync(beforeFile, 'abc  /x\n');
  fs.writeFileSync(afterFile, 'abc  /x\n');
  const nonceHash = pf.sha256Text(env.ER010B_PREFLIGHT_TOKEN);
  const candidate = pf.buildCandidate({
    run_id: env.ER010B_RUN_ID,
    campaign_id: env.ER010B_CAMPAIGN_ID,
    profile: env.ER010B_RUN_ID,
    metrics: metricsPath,
    log: logPath,
    commands: commandsPath,
    candidate: candidatePath,
    metrics_sha256: pf.sha256File(metricsPath),
    log_sha256: pf.sha256File(logPath),
    commands_sha256: pf.sha256File(commandsPath),
    metrics_count: 1,
    log_count: 8,
    commands_count: 2,
    invalid_target_count: 0,
    cells,
    gate_markers: Object.fromEntries(GATE_IDS.map((id) => [id, 'PASS'])),
    command_evidence: { reconciled: true },
    accepted_hashes: {
      before_file: beforeFile,
      after_file: afterFile,
      before_sha256: pf.sha256Text(fs.readFileSync(beforeFile, 'utf8')),
      after_sha256: pf.sha256Text(fs.readFileSync(afterFile, 'utf8')),
      equal: true,
    },
    env_profile: { nonce_sha256: nonceHash },
    nonce_sha256: nonceHash,
    harness_pid: process.pid,
    started_at: '2026-12-10T00:00:00Z',
    ended_at: '2026-12-10T00:00:01Z',
  });
  fs.writeFileSync(candidatePath, JSON.stringify(candidate));
  return candidate;
}

function makeFakeSpawn(mode, snapshots, events) {
  const spawn = (node, args, options) => {
    const env = options.env;
    const root = path.dirname(env.AI_BROWSER_USER_DATA);
    if (events) events.push('spawn:' + env.ER010B_RUN_ID);
    if (snapshots) {
      snapshots.push({
        runId: env.ER010B_RUN_ID,
        campaignLock: fs.existsSync(options.campaignLockPath),
        start: fs.existsSync(options.startPath),
        runLock: fs.existsSync(path.dirname(root) + '/lock-' + env.ER010B_RUN_ID),
        root: fs.existsSync(root),
        preflight: fs.existsSync(path.join(root, 'ER010B-PREFLIGHT.json')),
        marker: fs.existsSync(path.join(root, 'ER010B-COMPLETE.json')),
        candidate: fs.existsSync(path.join(root, 'ER010B-RUN-FINISHED.json')),
      });
    }
    if (mode === 'fail-runs') return Promise.resolve({ code: 1, signal: null });
    if (mode === 'signal') return Promise.resolve({ code: null, signal: 'SIGTERM' });
    if (mode === 'nullcode') return Promise.resolve({ code: null, signal: null });
    if (mode === 'consume-only') return Promise.resolve({ code: 0, signal: null });
    populateRun(root, env);
    const preflight = path.join(root, 'ER010B-PREFLIGHT.json');
    const consumed = path.join(root, 'ER010B-PREFLIGHT.consumed-' + env.ER010B_PREFLIGHT_TOKEN + '.json');
    fs.renameSync(preflight, consumed);
    return Promise.resolve({ code: 0, signal: null });
  };
  return { spawn };
}

const PASS_PERFORMANCE = async () => ({ state: 'PASS' });
function syntheticInterRunMetrics(p50Overrides) {
  const overrides = p50Overrides || {};
  const cells = {};
  for (const cell of gates.CELLS) {
    const p50 = Object.prototype.hasOwnProperty.call(overrides, cell) ? overrides[cell] : 100;
    cells[cell] = {
      status: 'VALID',
      warm: {
        n: 30,
        stats: { p50, p95: p50 + 10, iqr: 1 },
        prepStats: { p50: 0, p95: 0, iqr: 0 },
      },
    };
  }
  return { cells };
}
function syntheticInterRunBaseline() {
  return Object.fromEntries(gates.CELLS.map((cell) => [cell, { p50: 100, p95: 120, iqr: 3 }]));
}
function writeInterRunMetrics(map, run1Metrics, run2Metrics) {
  for (const runId of ['run1', 'run2']) fs.mkdirSync(path.dirname(map.runs[runId].metrics), { recursive: true });
  fs.writeFileSync(map.runs.run1.metrics, JSON.stringify(run1Metrics));
  fs.writeFileSync(map.runs.run2.metrics, JSON.stringify(run2Metrics));
}
function runOpts(map, spawn, extra) {
  return Object.assign({
    profileMap: map,
    protection: EMPTY_PROTECTION,
    sourceIdentity: { ok: true, reason: null },
    performanceEvaluator: PASS_PERFORMANCE,
    interRunEvaluator: PASS_PERFORMANCE,
    deps: { spawn, now: NOW, scanOrphans: CLEAN_SCAN },
  }, extra || {});
}

// ---------------------------------------------------------------------------
// CLI / child env
// ---------------------------------------------------------------------------
test('CLI parses the exact intent', () => {
  assert.deepStrictEqual(sup.parseCampaignArgs(['node', 'x', '--campaign', 'c1', '--runs', 'run1,run2']), { ok: true, campaign: 'c1' });
});
test('CLI rejects missing, unknown and wrong runs', () => {
  assert.strictEqual(sup.parseCampaignArgs(['node', 'x']).ok, false);
  assert.strictEqual(sup.parseCampaignArgs(['node', 'x', '--campaign', 'c1']).ok, false);
  assert.strictEqual(sup.parseCampaignArgs(['node', 'x', '--campaign', 'c1', '--runs', 'run2']).ok, false);
  assert.strictEqual(sup.parseCampaignArgs(['node', 'x', '--wat']).ok, false);
});
test('inherited denied selectors are reported, not forwarded', () => {
  const dropped = sup.droppedInherited({ ER010A_COMPAT_REPRO: '1', AI_BROWSER_FULL_BASELINE: '1', NODE_OPTIONS: '--x', PATH: '/bin' });
  assert.deepStrictEqual(dropped.sort(), ['AI_BROWSER_FULL_BASELINE', 'ER010A_COMPAT_REPRO', 'NODE_OPTIONS']);
});
test('child env is exactly the 12-name allowlist', () => {
  const run = { run_id: 'run1', userData: '/private/tmp/u', partition: 'p1' };
  const env = pf.buildChildEnv({
    PATH: '/bin', HOME: '/home', TMPDIR: '/tmp',
    ER010A_COMPAT_REPRO: '1', AI_BROWSER_FULL_BASELINE: '1', AI_BROWSER_HIDDEN_WINDOW_DIAGNOSTIC: '1',
    ER010B_VALIDATE_ONLY: '1', ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: '--x', AI_BROWSER_EXTRA: 'z',
  }, run, 'c1', 'f'.repeat(64));
  assert.deepStrictEqual(Object.keys(env).sort(), pf.CHILD_ENV_ALLOWLIST.slice().sort());
  for (const denied of ['ER010A_COMPAT_REPRO', 'AI_BROWSER_FULL_BASELINE', 'AI_BROWSER_HIDDEN_WINDOW_DIAGNOSTIC', 'ER010B_VALIDATE_ONLY', 'ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'AI_BROWSER_EXTRA']) {
    assert.strictEqual(env[denied], undefined);
  }
});

// ---------------------------------------------------------------------------
// T-DONE-46 start reservation classification
// ---------------------------------------------------------------------------
test('T-DONE-46: start reservation EEXIST is classified', () => {
  const base = mkTemp();
  const start = path.join(base, 'campaign.start');
  fs.writeFileSync(start, 'x');
  let err = null;
  try { sup.createStartReservation(start, {}); } catch (e) { err = e; }
  assert.ok(err && err.start_reservation_state === 'existing');
});
test('T-DONE-46: start reservation non-EEXIST is absent/unknown', () => {
  const base = mkTemp();
  const start = path.join(base, 'campaign.start');
  const orig = fs.openSync;
  fs.openSync = (p, ...rest) => {
    if (p === start) { const e = new Error('x'); e.code = 'ENOENT'; throw e; }
    return orig.call(fs, p, ...rest);
  };
  try {
    let err = null;
    try { sup.createStartReservation(start, {}); } catch (e) { err = e; }
    assert.ok(err && err.start_reservation_state === 'absent');
  } finally {
    fs.openSync = orig;
  }
  const orig2 = fs.openSync;
  fs.openSync = (p, ...rest) => {
    if (p === start) { const e = new Error('x'); e.code = 'EIO'; throw e; }
    return orig2.call(fs, p, ...rest);
  };
  try {
    let err = null;
    try { sup.createStartReservation(start, {}); } catch (e) { err = e; }
    assert.ok(err && err.start_reservation_state === 'unknown');
  } finally {
    fs.openSync = orig2;
  }
});
test('T-DONE-46: successful reservation reports close ok', () => {
  const base = mkTemp();
  const start = path.join(base, 'campaign.start');
  const r = sup.createStartReservation(start, { campaign_id: 'c1' });
  assert.strictEqual(r.state, 'confirmed');
  assert.strictEqual(r.close, 'ok');
  assert.ok(r.fileId && typeof r.fileId.ino === 'number');
});

// ---------------------------------------------------------------------------
// T-DONE-49 reservation close gate (F1)
// ---------------------------------------------------------------------------
test('T-DONE-49: reservation close failure prevents every run', async () => {
  const base = mkTemp();
  const map = syntheticMap(base);
  let spawnCount = 0;
  const fake = makeFakeSpawn('ok');
  const wrapped = (n, a, o) => { spawnCount += 1; return fake.spawn(n, a, o); };
  const origOpen = fs.openSync;
  const origClose = fs.closeSync;
  let startFd = null;
  let armed = false;
  fs.openSync = (p, ...rest) => {
    const fd = origOpen.call(fs, p, ...rest);
    if (String(p) === map.campaign.start_reservation) { startFd = fd; armed = true; }
    return fd;
  };
  fs.closeSync = (fd) => {
    if (armed && fd === startFd) { armed = false; throw new Error('EIO'); }
    return origClose.call(fs, fd);
  };
  let result;
  try {
    result = await sup.runCampaign(runOpts(map, wrapped));
  } finally {
    fs.openSync = origOpen;
    fs.closeSync = origClose;
  }
  assert.strictEqual(result.exitCode, 1);
  assert.strictEqual(result.campaignState, 'INVALID');
  assert.strictEqual(spawnCount, 0);
  for (const id of ['run1', 'run2']) {
    assert.ok(!fs.existsSync(map.runs[id].root), 'no run root');
    assert.ok(!fs.existsSync(map.runs[id].run_lock), 'no run lock');
    assert.ok(!fs.existsSync(map.runs[id].preflight), 'no preflight');
  }
  const terminal = JSON.parse(fs.readFileSync(map.campaign.terminal_verdict, 'utf8'));
  assert.strictEqual(terminal.state, 'INVALID');
  assert.strictEqual(terminal.start_reservation_state, 'confirmed');
  assert.strictEqual(terminal.start_reservation_close, 'failed');
  assert.strictEqual(terminal.runs[0].run_state, 'not-started');
});

// ---------------------------------------------------------------------------
// T-DONE-45 startup ordering
// ---------------------------------------------------------------------------
test('T-DONE-45: exact order preflight/locks/root/handshake/child', async () => {
  const base = mkTemp();
  const map = syntheticMap(base);
  const snapshots = [];
  const fake = makeFakeSpawn('ok', snapshots);
  const spawnWithPaths = (n, a, o) => fake.spawn(n, a, Object.assign({}, o, {
    campaignLockPath: map.campaign.lock,
    startPath: map.campaign.start_reservation,
  }));
  const result = await sup.runCampaign(runOpts(map, spawnWithPaths));
  assert.strictEqual(result.exitCode, 0, JSON.stringify(result));
  assert.strictEqual(snapshots.length, 2);
  for (const snap of snapshots) {
    assert.ok(snap.campaignLock && snap.start && snap.runLock && snap.root && snap.preflight);
    assert.ok(!snap.marker && !snap.candidate, 'no marker/candidate before the child writes it');
  }
  assert.strictEqual(snapshots[0].runId, 'run1');
  assert.strictEqual(snapshots[1].runId, 'run2');
});

test('T-DONE-45/F2: post-lock identity failure blocks root and spawn', async () => {
  const base = mkTemp();
  const map = syntheticMap(base);
  let spawnCount = 0;
  const fake = makeFakeSpawn('ok');
  const wrapped = (n, a, o) => { spawnCount += 1; return fake.spawn(n, a, o); };
  const orig = pf.verifyOwnedDir;
  pf.verifyOwnedDir = (lockDir, ownerPath, token, expected) => {
    if (String(lockDir) === map.runs.run1.run_lock) return false;
    return orig(lockDir, ownerPath, token, expected);
  };
  let result;
  try {
    result = await sup.runCampaign(runOpts(map, wrapped));
  } finally {
    pf.verifyOwnedDir = orig;
  }
  assert.strictEqual(spawnCount, 0);
  assert.strictEqual(result.campaignState, 'INVALID');
  assert.ok(!fs.existsSync(map.runs.run1.root));
  const terminal = JSON.parse(fs.readFileSync(map.campaign.terminal_verdict, 'utf8'));
  assert.strictEqual(terminal.runs[0].run_state, 'not-started');
  assert.strictEqual(terminal.runs[0].run_reason, 'run-owner-token-mismatch');
});

// ---------------------------------------------------------------------------
// T-DONE-50 provisional -> release -> terminal
// ---------------------------------------------------------------------------
test('T-DONE-50: provisional, verified campaign release, then terminal', async () => {
  const base = mkTemp();
  const map = syntheticMap(base);
  const events = [];
  const fake = makeFakeSpawn('ok');
  const origProv = pf.writeProvisional;
  const origRel = pf.releaseOwnedDir;
  const origTerm = pf.publishTerminalVerdict;
  pf.writeProvisional = (...args) => { events.push('provisional'); return origProv(...args); };
  pf.releaseOwnedDir = (lockDir, ...rest) => {
    if (String(lockDir) === map.campaign.lock) events.push('campaign-release');
    return origRel(lockDir, ...rest);
  };
  pf.publishTerminalVerdict = (...args) => { events.push('terminal'); return origTerm(...args); };
  let result;
  try {
    result = await sup.runCampaign(runOpts(map, fake.spawn));
  } finally {
    pf.writeProvisional = origProv;
    pf.releaseOwnedDir = origRel;
    pf.publishTerminalVerdict = origTerm;
  }
  assert.strictEqual(result.exitCode, 0, JSON.stringify(result));
  const pi = events.indexOf('provisional');
  const ci = events.indexOf('campaign-release');
  const ti = events.indexOf('terminal');
  assert.ok(pi >= 0 && ci > pi && ti > ci, 'order: ' + events.join(','));
  const terminal = JSON.parse(fs.readFileSync(map.campaign.terminal_verdict, 'utf8'));
  assert.strictEqual(pf.validateVerdict(terminal), true);
});
test('T-DONE-50: campaign-lock release uncertainty leaves only a provisional', async () => {
  const base = mkTemp();
  const map = syntheticMap(base);
  const lock = map.campaign.lock;
  const owner = path.join(lock, 'owner.json');
  const id = pf.acquireLockDir(lock);
  const ownerId = pf.writeOwnerManifest(lock, owner, { owner_token: 'right-token' });
  const result = sup.finishCampaign({
    map, campaignLock: lock, campaignOwnerPath: owner, campaignToken: 'wrong-token',
    campaignExpected: { lockDir: id, ownerFile: ownerId },
    startState: 'confirmed', startClose: 'ok',
    slots: [
      { run_id: 'run1', run_state: 'not-started', run_reason: 'x', marker: null, marker_sha256: null, run_lock_state: 'not-acquired' },
      { run_id: 'run2', run_state: 'not-started', run_reason: 'x', marker: null, marker_sha256: null, run_lock_state: 'not-acquired' },
    ],
    candidateState: 'INVALID', reason: 'x', now: NOW,
  });
  assert.strictEqual(result.campaignState, 'PROVISIONAL');
  assert.ok(fs.existsSync(map.campaign.provisional_verdict));
  assert.ok(!fs.existsSync(map.campaign.terminal_verdict));
});

// ---------------------------------------------------------------------------
// child exit / signal / close / orphan
// ---------------------------------------------------------------------------
test('scanOrphans detects a reparented Electron helper by exact run userData argv', () => {
  const userData = '/private/tmp/er010b-run-test-orphan/userdata';
  const output = [
    '  700  1 S /Electron Helper --type=renderer --user-data-dir=' + userData,
    '  701  1 S /usr/bin/unrelated-service',
    '',
  ].join('\n');
  const result = sup.scanOrphans(600, userData, (bin, args, opts) => {
    assert.strictEqual(bin, 'ps');
    assert.deepStrictEqual(args, ['-ww', '-axo', 'pid=,ppid=,stat=,command=']);
    assert.strictEqual(opts.encoding, 'utf8');
    return output;
  });
  assert.strictEqual(result, 'OBSERVED_PIDS', 'a helper reparented to PID 1 is still tied to this run');
});

test('scanOrphans reports none only after a complete process census', () => {
  const userData = '/private/tmp/er010b-run-test-orphan-clean/userdata';
  const output = '  701  1 S /usr/bin/unrelated-service\n';
  assert.strictEqual(sup.scanOrphans(600, userData, () => output), 'OBSERVED_NONE');
  assert.strictEqual(sup.scanOrphans(600, null, () => output), 'UNKNOWN');
  assert.strictEqual(sup.scanOrphans(600, userData, () => 'malformed ps row\n'), 'UNKNOWN');
  assert.strictEqual(sup.scanOrphans(600, userData, () => { throw new Error('ps failed'); }), 'UNKNOWN');
});

test('awaitChild waits for close, not exit or error', async () => {
  const ee = new EventEmitter();
  ee.pid = 4242;
  const p = sup.awaitChild(ee);
  let settled = false;
  p.then(() => { settled = true; });
  ee.emit('exit', 0, null);
  ee.emit('error', Object.assign(new Error('kill failed'), { code: 'EPERM' }));
  await new Promise((r) => setTimeout(r, 10));
  assert.strictEqual(settled, false, 'exit/error alone must not prove child close');
  ee.emit('close', 0, null);
  const res = await p;
  assert.strictEqual(res.code, 0);
  assert.deepStrictEqual(res.childError, { message: 'kill failed', code: 'EPERM' });
});
test('signal and null-code children are INVALID', async () => {
  for (const mode of ['signal', 'nullcode']) {
    const base = mkTemp();
    const map = syntheticMap(base);
    const fake = makeFakeSpawn(mode);
    const result = await sup.runCampaign(runOpts(map, fake.spawn));
    assert.strictEqual(result.exitCode, 1);
    const terminal = JSON.parse(fs.readFileSync(map.campaign.terminal_verdict, 'utf8'));
    assert.strictEqual(terminal.runs[0].run_state, 'failed');
    if (mode === 'signal') assert.strictEqual(terminal.runs[0].run_reason, 'child-signal-SIGTERM');
    else assert.strictEqual(terminal.runs[0].run_reason, 'child-null-code');
  }
});
test('run1 failure stops run2', async () => {
  const base = mkTemp();
  const map = syntheticMap(base);
  let count = 0;
  const fake = makeFakeSpawn('fail-runs');
  const wrapped = (n, a, o) => { count += 1; return fake.spawn(n, a, o); };
  const result = await sup.runCampaign(runOpts(map, wrapped));
  assert.strictEqual(result.exitCode, 1);
  assert.strictEqual(count, 1);
  const terminal = JSON.parse(fs.readFileSync(map.campaign.terminal_verdict, 'utf8'));
  assert.strictEqual(terminal.runs[0].run_state, 'failed');
  assert.strictEqual(terminal.runs[1].run_state, 'not-started');
});

// ---------------------------------------------------------------------------
// ER-010B output-pipe isolation (Supervisor side)
// ---------------------------------------------------------------------------
test('harness stdio is detached to per-run files, never inherit or pipe', async () => {
  const base = mkTemp();
  const map = syntheticMap(base);
  const fake = makeFakeSpawn('ok');
  const captured = [];
  const spawn = (n, a, o) => {
    captured.push(o.stdio);
    assert.ok(Array.isArray(o.stdio), 'stdio must be an explicit descriptor array');
    assert.strictEqual(o.stdio.length, 3);
    assert.strictEqual(o.stdio[0], 'ignore');
    assert.notStrictEqual(o.stdio, 'inherit');
    assert.notStrictEqual(o.stdio, 'pipe');
    assert.strictEqual(typeof o.stdio[1], 'number', 'stdout is a file descriptor');
    assert.strictEqual(typeof o.stdio[2], 'number', 'stderr is a file descriptor');
    const runId = o.env.ER010B_RUN_ID;
    fs.writeSync(o.stdio[1], 'stdout-' + runId + '\n');
    fs.writeSync(o.stdio[2], 'stderr-' + runId + '\n');
    return fake.spawn(n, a, o);
  };
  const result = await sup.runCampaign(runOpts(map, spawn));
  assert.strictEqual(result.exitCode, 0, JSON.stringify(result));
  assert.strictEqual(captured.length, 2);
  for (const id of ['run1', 'run2']) {
    const stdoutPath = path.join(map.runs[id].root, outputHelper.OUTPUT_FILES.stdout);
    const stderrPath = path.join(map.runs[id].root, outputHelper.OUTPUT_FILES.stderr);
    assert.strictEqual(fs.readFileSync(stdoutPath, 'utf8'), 'stdout-' + id + '\n');
    assert.strictEqual(fs.readFileSync(stderrPath, 'utf8'), 'stderr-' + id + '\n');
  }
});

test('output creation failure fails closed before spawn and releases the run lock', async () => {
  const base = mkTemp();
  const map = syntheticMap(base);
  let spawnCount = 0;
  const fake = makeFakeSpawn('ok');
  const wrapped = (n, a, o) => { spawnCount += 1; return fake.spawn(n, a, o); };
  const orig = outputHelper.createHarnessOutputFiles;
  outputHelper.createHarnessOutputFiles = () => { throw new Error('output open failed'); };
  let result;
  try {
    result = await sup.runCampaign(runOpts(map, wrapped));
  } finally {
    outputHelper.createHarnessOutputFiles = orig;
  }
  assert.strictEqual(spawnCount, 0, 'no child may be spawned');
  assert.strictEqual(result.exitCode, 1);
  const terminal = JSON.parse(fs.readFileSync(map.campaign.terminal_verdict, 'utf8'));
  assert.strictEqual(terminal.runs[0].run_state, 'failed');
  assert.strictEqual(terminal.runs[0].run_reason, 'harness-output-open-failed');
  assert.strictEqual(terminal.runs[0].run_lock_state, 'released');
  assert.strictEqual(terminal.runs[1].run_state, 'not-started');
});

test('descriptor close failure still awaits the child and then fails the run', async () => {
  const base = mkTemp();
  const map = syntheticMap(base);
  let spawnCount = 0;
  let closeCount = 0;
  const fake = makeFakeSpawn('ok');
  const wrapped = (n, a, o) => { spawnCount += 1; return fake.spawn(n, a, o); };
  const orig = outputHelper.createHarnessOutputFiles;
  outputHelper.createHarnessOutputFiles = () => ({
    stdio: ['ignore', 1, 2],
    close() { closeCount += 1; throw new Error('descriptor close failed'); },
  });
  let result;
  try {
    result = await sup.runCampaign(runOpts(map, wrapped));
  } finally {
    outputHelper.createHarnessOutputFiles = orig;
  }
  assert.strictEqual(spawnCount, 1, 'the already-spawned child is never abandoned');
  assert.strictEqual(closeCount, 1);
  const terminal = JSON.parse(fs.readFileSync(map.campaign.terminal_verdict, 'utf8'));
  assert.strictEqual(terminal.runs[0].run_state, 'failed');
  assert.strictEqual(terminal.runs[0].run_reason, 'harness-output-close-failed');
  assert.strictEqual(terminal.runs[0].run_lock_state, 'released');
});

test('a synchronous spawn throw still closes the supervisor descriptor copies', async () => {
  const base = mkTemp();
  const map = syntheticMap(base);
  let closeCount = 0;
  const orig = outputHelper.createHarnessOutputFiles;
  outputHelper.createHarnessOutputFiles = () => ({
    stdio: ['ignore', 1, 2],
    close() { closeCount += 1; },
  });
  const spawn = () => { throw new Error('spawn exploded'); };
  let result;
  try {
    result = await sup.runCampaign(runOpts(map, spawn));
  } finally {
    outputHelper.createHarnessOutputFiles = orig;
  }
  assert.strictEqual(closeCount, 1, 'descriptors are closed on the throw path');
  const terminal = JSON.parse(fs.readFileSync(map.campaign.terminal_verdict, 'utf8'));
  assert.strictEqual(terminal.runs[0].run_state, 'failed');
  assert.strictEqual(terminal.runs[0].run_reason, 'spawn-failed');
  assert.strictEqual(terminal.runs[0].run_lock_state, 'released');
});
test('source identity is required before any campaign resource', async () => {
  const base = mkTemp();
  const map = syntheticMap(base);
  let count = 0;
  const fake = makeFakeSpawn('ok');
  const wrapped = (n, a, o) => { count += 1; return fake.spawn(n, a, o); };
  const result = await sup.runCampaign(runOpts(map, wrapped, { sourceIdentity: undefined, deps: { spawn: wrapped, now: NOW, scanOrphans: CLEAN_SCAN } }));
  assert.strictEqual(result.exitCode, 2);
  assert.strictEqual(result.campaignState, 'NONE');
  assert.strictEqual(result.reason, 'source-identity-required');
  assert.strictEqual(count, 0);
  assert.ok(!fs.existsSync(map.campaign.lock));
  assert.ok(!fs.existsSync(map.campaign.start_reservation));
});
test('run1 performance FAIL/INCONCLUSIVE stops run2 and never upgrades', async () => {
  for (const state of ['FAIL', 'INCONCLUSIVE']) {
    const base = mkTemp();
    const map = syntheticMap(base);
    let count = 0;
    const fake = makeFakeSpawn('ok');
    const wrapped = (n, a, o) => { count += 1; return fake.spawn(n, a, o); };
    const result = await sup.runCampaign(runOpts(map, wrapped, {
      performanceEvaluator: async ({ runId }) => ({ state: runId === 'run1' ? state : 'PASS' }),
    }));
    assert.strictEqual(result.exitCode, 1);
    assert.strictEqual(count, 1, 'run2 must not start');
    assert.strictEqual(result.reason, 'run1-performance-' + state.toLowerCase());
    const terminal = JSON.parse(fs.readFileSync(map.campaign.terminal_verdict, 'utf8'));
    assert.strictEqual(terminal.runs[0].run_state, 'passed');
    assert.strictEqual(terminal.runs[0].performance_state, state);
    assert.strictEqual(terminal.runs[1].run_state, 'not-started');
    assert.strictEqual(result.campaignState, 'INVALID');
  }
});
test('run2 performance failure and inter-run failure never yield VALID', async () => {
  const base = mkTemp();
  const map = syntheticMap(base);
  const result = await sup.runCampaign(runOpts(map, makeFakeSpawn('ok').spawn, {
    performanceEvaluator: async ({ runId }) => ({ state: runId === 'run1' ? 'PASS' : 'FAIL' }),
  }));
  assert.strictEqual(result.exitCode, 1);
  assert.strictEqual(result.reason, 'run2-performance-fail');
  assert.strictEqual(result.campaignState, 'INVALID');

  const base2 = mkTemp();
  const map2 = syntheticMap(base2);
  const result2 = await sup.runCampaign(runOpts(map2, makeFakeSpawn('ok').spawn, {
    interRunEvaluator: async () => ({ state: 'INCONCLUSIVE' }),
  }));
  assert.strictEqual(result2.exitCode, 1);
  assert.strictEqual(result2.reason, 'inter-run-inconclusive');
  assert.strictEqual(result2.campaignState, 'INVALID');

  const base3 = mkTemp();
  const map3 = syntheticMap(base3);
  const result3 = await sup.runCampaign(runOpts(map3, makeFakeSpawn('ok').spawn, {
    performanceEvaluator: undefined,
  }));
  assert.strictEqual(result3.exitCode, 1);
  assert.strictEqual(result3.reason, 'run1-performance-inconclusive');
  assert.strictEqual(result3.campaignState, 'INVALID');
});
test('production inter-run evaluator reads frozen profile metrics paths from makeSlot records', async () => {
  const base = mkTemp();
  const map = syntheticMap(base);
  writeInterRunMetrics(map, syntheticInterRunMetrics(), syntheticInterRunMetrics({ 'small-dense': 101 }));
  const run1 = sup.makeSlot('run1', 'passed', null, 'released', map.runs.run1.marker, 'a'.repeat(64), 'PASS');
  const run2 = sup.makeSlot('run2', 'passed', null, 'released', map.runs.run2.marker, 'b'.repeat(64), 'PASS');
  assert.strictEqual(Object.prototype.hasOwnProperty.call(run1, 'metrics'), false,
    'verdict slots intentionally do not carry metrics paths');
  assert.strictEqual(Object.prototype.hasOwnProperty.call(run2, 'metrics'), false,
    'verdict slots intentionally do not carry metrics paths');
  const evaluate = sup.productionInterRunEvaluator({ baseline: { ok: true, cells: syntheticInterRunBaseline() } });
  const result = await evaluate({ run1, run2, map });
  assert.strictEqual(result.state, 'PASS', JSON.stringify(result));
  assert.strictEqual(result.reason, null);
});

test('production inter-run evaluator preserves a measured baseline-band FAIL', async () => {
  const base = mkTemp();
  const map = syntheticMap(base);
  writeInterRunMetrics(map, syntheticInterRunMetrics(), syntheticInterRunMetrics({ 'small-dense': 104 }));
  const run1 = sup.makeSlot('run1', 'passed', null, 'released', map.runs.run1.marker, 'c'.repeat(64), 'PASS');
  const run2 = sup.makeSlot('run2', 'passed', null, 'released', map.runs.run2.marker, 'd'.repeat(64), 'PASS');
  const evaluate = sup.productionInterRunEvaluator({ baseline: { ok: true, cells: syntheticInterRunBaseline() } });
  const result = await evaluate({ run1, run2, map });
  assert.strictEqual(result.state, 'FAIL', JSON.stringify(result));
  assert.strictEqual(result.reason, 'inter-run-p50-band:small-dense');
});

test('production inter-run evaluator refuses missing profile paths and mismatched slots without fallback', async () => {
  const base = mkTemp();
  const map = syntheticMap(base);
  writeInterRunMetrics(map, syntheticInterRunMetrics(), syntheticInterRunMetrics());
  const run1 = sup.makeSlot('run1', 'passed', null, 'released', map.runs.run1.marker, 'e'.repeat(64), 'PASS');
  const run2 = sup.makeSlot('run2', 'passed', null, 'released', map.runs.run2.marker, 'f'.repeat(64), 'PASS');
  const evaluate = sup.productionInterRunEvaluator({ baseline: { ok: true, cells: syntheticInterRunBaseline() } });

  const missingPathMap = Object.assign({}, map, {
    runs: Object.assign({}, map.runs, { run1: Object.assign({}, map.runs.run1, { metrics: undefined }) }),
  });
  run1.metrics = map.runs.run1.metrics;
  const missingPath = await evaluate({ run1, run2, map: missingPathMap });
  assert.strictEqual(missingPath.state, 'INCONCLUSIVE');
  assert.strictEqual(missingPath.reason, 'run1-profile-metrics-path-invalid');

  const wrongSlot = await evaluate({ run1: sup.makeSlot('run2', 'passed', null, 'released'), run2, map });
  assert.strictEqual(wrongSlot.state, 'INCONCLUSIVE');
  assert.strictEqual(wrongSlot.reason, 'run1-slot-id-mismatch');

  const missingMap = await evaluate({ run1, run2, map: null });
  assert.strictEqual(missingMap.state, 'INCONCLUSIVE');
  assert.strictEqual(missingMap.reason, 'profile-map-missing');
});

test('P3-1 run marker carries performance state/evidence bound to verified hashes', async () => {
  const base = mkTemp();
  const map = syntheticMap(base);
  const result = await sup.runCampaign(runOpts(map, makeFakeSpawn('ok').spawn));
  assert.strictEqual(result.exitCode, 0, JSON.stringify(result));
  for (const runId of ['run1', 'run2']) {
    const marker = JSON.parse(fs.readFileSync(map.runs[runId].marker, 'utf8'));
    assert.strictEqual(marker.durability, 'UNVERIFIED');
    assert.strictEqual(marker.publication, 'atomic-rename');
    assert.strictEqual(marker.release_state_at_publication, 'pending');
    assert.strictEqual(pf.validateMarker(marker), true, 'the production Supervisor path must publish a conforming marker');
    assert.strictEqual(marker.performance_state, 'PASS');
    assert.strictEqual(marker.performance_evidence.state, 'PASS');
    assert.strictEqual(marker.performance_evidence.metrics_sha256, marker.metrics_sha256);
    assert.strictEqual(marker.performance_evidence.commands_sha256, marker.commands_sha256);
    assert.strictEqual(pf.verifyContentHash(marker), true, 'marker content hash must cover performance evidence');
  }
});
test('P3-1 marker records performance FAIL while technical run_state stays passed', async () => {
  const base = mkTemp();
  const map = syntheticMap(base);
  const result = await sup.runCampaign(runOpts(map, makeFakeSpawn('ok').spawn, {
    performanceEvaluator: async ({ runId }) => ({
      state: runId === 'run1' ? 'FAIL' : 'PASS',
      reason: 'regressed',
    }),
  }));
  assert.strictEqual(result.campaignState, 'INVALID');
  const marker = JSON.parse(fs.readFileSync(map.runs.run1.marker, 'utf8'));
  assert.strictEqual(marker.performance_state, 'FAIL');
  assert.strictEqual(marker.performance_evidence.state, 'FAIL');
  assert.strictEqual(marker.performance_evidence.reason, 'regressed');
  const terminal = JSON.parse(fs.readFileSync(map.campaign.terminal_verdict, 'utf8'));
  assert.strictEqual(terminal.runs[0].run_state, 'passed');
  assert.strictEqual(terminal.runs[0].performance_state, 'FAIL');
});

test('orphan OBSERVED_PIDS/UNKNOWN never pass', async () => {
  for (const scan of ['OBSERVED_PIDS', 'UNKNOWN']) {
    const base = mkTemp();
    const map = syntheticMap(base);
    const fake = makeFakeSpawn('ok');
    const result = await sup.runCampaign({
      profileMap: map, protection: EMPTY_PROTECTION,
      sourceIdentity: { ok: true, reason: null },
      performanceEvaluator: PASS_PERFORMANCE,
      interRunEvaluator: PASS_PERFORMANCE,
      deps: { spawn: fake.spawn, now: NOW, scanOrphans: () => scan },
    });
    assert.strictEqual(result.exitCode, 1);
    const terminal = JSON.parse(fs.readFileSync(map.campaign.terminal_verdict, 'utf8'));
    assert.strictEqual(pf.validateVerdict(terminal), true, scan);
    assert.strictEqual(terminal.runs[0].run_state, 'failed');
    assert.strictEqual(terminal.runs[0].run_reason, scan === 'UNKNOWN' ? 'orphan-unknown' : 'orphan-observed');
    assert.strictEqual(Object.prototype.hasOwnProperty.call(terminal.runs[0], 'performance_state'), false,
      'orphan rejection precedes performance evaluation');
    assert.ok(!fs.existsSync(map.runs.run1.marker), 'no marker without a clean orphan scan');
  }
});

// ---------------------------------------------------------------------------
// candidate verification mutations (F5)
// ---------------------------------------------------------------------------
function makeRunFixture() {
  const base = mkTemp();
  const root = path.join(base, 'root');
  fs.mkdirSync(root);
  const run = {
    run_id: 'run1', root, userData: path.join(root, 'userdata'), partition: 'p1',
    metrics: path.join(root, 'metrics.json'), log: path.join(root, 'measure.log'),
    commands: path.join(root, 'commands.jsonl'), candidate: path.join(root, 'ER010B-RUN-FINISHED.json'),
    marker: path.join(root, 'ER010B-COMPLETE.json'), preflight: path.join(root, 'ER010B-PREFLIGHT.json'),
    run_lock: path.join(base, 'lock'),
  };
  const env = { ER010B_RUN_ID: 'run1', ER010B_CAMPAIGN_ID: 'c1', ER010B_PREFLIGHT_TOKEN: 'd'.repeat(64) };
  populateRun(root, env);
  return { base, root, run, nonceHash: pf.sha256Text(env.ER010B_PREFLIGHT_TOKEN) };
}
test('F5: valid candidate verifies', () => {
  const f = makeRunFixture();
  const r = sup.verifyCandidate(f.run, 'c1', f.nonceHash);
  assert.strictEqual(r.ok, true, r.reason);
  assert.strictEqual(r.metricsSha, pf.sha256File(f.run.metrics));
});
test('F5: every mutated candidate field is rejected', () => {
  const f = makeRunFixture();
  const original = JSON.parse(fs.readFileSync(f.run.candidate, 'utf8'));
  const mutations = [
    { status: 'aborted' },
    { candidate: path.join(f.root, 'other.json') },
    { metrics: path.join(f.root, 'other-metrics.json') },
    { metrics_sha256: 'f'.repeat(64) },
    { log_count: 7 },
    { commands_count: 1 },
    { metrics_count: 2 },
    { nonce_sha256: 'e'.repeat(64) },
    { invalid_target_count: 3 },
    { cells: Object.assign({}, original.cells, { 'cell-0': { status: 'INVALID', warm_valid_count: 30, cold_present: true, warmup_present: true, warm_failures: 0 } }) },
    { gate_markers: Object.assign({}, original.gate_markers, { 'S10-dup-target': 'INCONCLUSIVE' }) },
    { accepted_hashes: Object.assign({}, original.accepted_hashes, { equal: false }) },
  ];
  for (const mutation of mutations) {
    fs.writeFileSync(f.run.candidate, JSON.stringify(Object.assign({}, original, mutation)));
    const r = sup.verifyCandidate(f.run, 'c1', f.nonceHash);
    assert.strictEqual(r.ok, false, 'expected rejection for ' + JSON.stringify(Object.keys(mutation)));
  }
  fs.writeFileSync(f.run.candidate, JSON.stringify(original));
  const ok = sup.verifyCandidate(f.run, 'c1', f.nonceHash);
  assert.strictEqual(ok.ok, true, ok.reason);
});
test('F5: accepted before/after mismatch is rejected', () => {
  const f = makeRunFixture();
  const original = JSON.parse(fs.readFileSync(f.run.candidate, 'utf8'));
  fs.writeFileSync(original.accepted_hashes.after_file, 'different  /x\n');
  const r = sup.verifyCandidate(f.run, 'c1', f.nonceHash);
  assert.strictEqual(r.ok, false);
});

// ---------------------------------------------------------------------------
// validate-only subprocess sentinel (F8)
// ---------------------------------------------------------------------------
test('validate-only exits before electron and rejects legacy selectors', () => {
  const base = mkTemp();

  // Isolated synthetic repo: own copies of the entry modules plus synthetic
  // frozen inputs. Candidate paths are unique beneath this fixture directory and
  // do not touch the preserved real campaign artifacts. The copied preflight is
  // rebound to the synthetic frozen-input hashes; the production module and its
  // collision checks are unchanged.
  const repo = path.join(base, 'repo');
  const e2e = path.join(repo, 'e2e');
  const prep = path.join(repo, 'docs/refactor/element-pipeline/evidence/ER-010B/IMPLEMENTATION-B-PREP-01');
  const mapDir = path.dirname(path.join(repo, path.relative(pf.REPO, pf.PROFILE_MAP_PATH)));
  fs.mkdirSync(e2e, { recursive: true });
  fs.mkdirSync(prep, { recursive: true });
  fs.mkdirSync(mapDir, { recursive: true });

  const map = {
    schema: 'er010b-frozen-profile-map-candidate/1',
    campaign_id: pf.FROZEN_CAMPAIGN_ID,
    campaign: {
      durability: 'UNVERIFIED',
      lock: path.join(repo, 'campaign-lock'),
      start_reservation: path.join(repo, 'campaign.start'),
      provisional_verdict: path.join(repo, 'campaign.provisional.json'),
      terminal_verdict: path.join(repo, 'campaign.terminal.json'),
    },
    runs: {},
  };
  for (const id of ['run1', 'run2']) {
    const root = path.join(repo, 'run-' + id);
    map.runs[id] = {
      run_id: id,
      root,
      userData: path.join(root, 'userdata'),
      partition: 'er010b-synthetic-' + id + '-' + path.basename(base),
      metrics: path.join(root, 'metrics.json'),
      log: path.join(root, 'measure.log'),
      commands: path.join(root, 'commands.jsonl'),
      candidate: path.join(root, 'ER010B-RUN-FINISHED.json'),
      marker: path.join(root, 'marker.json'),
      preflight: path.join(repo, id + '-preflight.json'),
      run_lock: path.join(repo, id + '-lock'),
    };
  }
  const protection = {
    schema: 'er010b-accepted-paths-protection/1',
    required_11_entries: [{ path: 'er010a-synthetic-protected-partition', kind: 'session_partition_identifier' }],
    additional_filesystem_protection: [],
    additional_project_evidence_files: [],
  };
  const mapPath = path.join(repo, path.relative(pf.REPO, pf.PROFILE_MAP_PATH));
  const protPath = path.join(prep, 'ACCEPTED-PATHS-PROTECTION-01.json');
  fs.writeFileSync(mapPath, JSON.stringify(map, null, 2));
  fs.writeFileSync(protPath, JSON.stringify(protection, null, 2));

  const preflightSrc = fs.readFileSync(path.join(pf.REPO, 'e2e/er010b_preflight.cjs'), 'utf8');
  const rebound = preflightSrc
    .replace(/const PROFILE_MAP_SHA256 = '[0-9a-f]{64}';/, "const PROFILE_MAP_SHA256 = '" + pf.sha256File(mapPath) + "';")
    .replace(/const ACCEPTED_PATHS_SHA256 = '[0-9a-f]{64}';/, "const ACCEPTED_PATHS_SHA256 = '" + pf.sha256File(protPath) + "';");
  assert.notStrictEqual(rebound, preflightSrc, 'copied preflight must bind the synthetic frozen hashes');
  fs.writeFileSync(path.join(e2e, 'er010b_preflight.cjs'), rebound);
  fs.copyFileSync(path.join(pf.REPO, 'e2e/er010_measure_inprocess.cjs'), path.join(e2e, 'er010_measure_inprocess.cjs'));
  // The Harness now requires its shared output helper by the same relative path;
  // the synthetic repo must mirror that dependency or MODULE_NOT_FOUND is raised
  // before validate-only can run.
  const outputSrc = path.join(pf.REPO, 'e2e/er010b_output.cjs');
  const outputDest = path.join(e2e, 'er010b_output.cjs');
  fs.copyFileSync(outputSrc, outputDest);
  const outputStat = fs.lstatSync(outputDest);
  assert.ok(outputStat.isFile() && !outputStat.isSymbolicLink(), 'copied output helper must be a real file');

  const sentinel = path.join(base, 'sentinel.cjs');
  const sentinelOut = path.join(base, 'electron-required.txt');
  fs.writeFileSync(sentinel, [
    "const Module = require('module');",
    'const orig = Module._load;',
    'Module._load = function (request) {',
    "  if (request === 'electron') { require('fs').writeFileSync(process.env.PF_SENTINEL_FILE, 'required'); }",
    '  return orig.apply(this, arguments);',
    '};',
    '',
  ].join('\n'));

  const clean = {};
  for (const key of ['PATH', 'HOME', 'TMPDIR']) if (process.env[key]) clean[key] = process.env[key];
  Object.assign(clean, {
    ER010B_MODE: '1',
    ER010B_RUN_ID: 'run1',
    ER010B_CAMPAIGN_ID: pf.FROZEN_CAMPAIGN_ID,
    ER010B_VALIDATE_ONLY: '1',
    NODE_OPTIONS: '--require ' + sentinel,
    PF_SENTINEL_FILE: sentinelOut,
  });
  const harness = path.join(e2e, 'er010_measure_inprocess.cjs');
  const okRun = spawnSync(process.execPath, [harness], { env: clean, encoding: 'utf8' });
  assert.strictEqual(okRun.status, 0, okRun.stderr);
  assert.ok(/\[isolation\] validate-only OK run=run1 campaign=/.test(okRun.stdout), okRun.stdout);
  assert.ok(!fs.existsSync(sentinelOut), 'electron must not be required in validate-only');
  assert.ok(!fs.existsSync(map.runs.run1.root), 'validate-only must not create a run root');
  assert.ok(!fs.existsSync(map.campaign.start_reservation), 'validate-only must not create a reservation');

  const conflict = Object.assign({}, clean, { AI_BROWSER_FULL_BASELINE: '1' });
  const badRun = spawnSync(process.execPath, [harness], { env: conflict, encoding: 'utf8' });
  assert.strictEqual(badRun.status, 2);
  assert.ok(!fs.existsSync(sentinelOut), 'electron must not be required in rejected validate-only');
});

// ---------------------------------------------------------------------------
// F10/F12: strict campaign-lock release proof
// ---------------------------------------------------------------------------
function campaignLockFixture(base) {
  const lock = base + '/campaign-lock';
  const owner = lock + '/owner.json';
  const id = pf.acquireLockDir(lock);
  const ownerId = pf.writeOwnerManifest(lock, owner, { owner_token: 'right-token' });
  return { lock, owner, id, ownerId, expected: { lockDir: id, ownerFile: ownerId } };
}
function finishArgs(map, fixture) {
  return {
    map,
    campaignLock: fixture.lock,
    campaignOwnerPath: fixture.owner,
    campaignToken: 'right-token',
    campaignExpected: fixture.expected,
    startState: 'confirmed', startClose: 'ok',
    slots: [
      { run_id: 'run1', run_state: 'not-started', run_reason: 'x', marker: null, marker_sha256: null, run_lock_state: 'not-acquired' },
      { run_id: 'run2', run_state: 'not-started', run_reason: 'x', marker: null, marker_sha256: null, run_lock_state: 'not-acquired' },
    ],
    candidateState: 'INVALID', reason: 'x', now: NOW,
  };
}
test('F10: EACCES after release leaves provisional only, no terminal of any state', () => {
  const base = mkTemp();
  const map = syntheticMap(base);
  const f = campaignLockFixture(base);
  const origRel = pf.releaseOwnedDir;
  const origLstat = fs.lstatSync;
  pf.releaseOwnedDir = (lockDir, ...rest) => (String(lockDir) === f.lock ? 'release-failed' : origRel(lockDir, ...rest));
  fs.lstatSync = (p, ...rest) => {
    if (String(p) === f.lock) { const e = new Error('EACCES'); e.code = 'EACCES'; throw e; }
    return origLstat.call(fs, p, ...rest);
  };
  let result;
  try {
    result = sup.finishCampaign(finishArgs(map, f));
  } finally {
    pf.releaseOwnedDir = origRel;
    fs.lstatSync = origLstat;
  }
  assert.strictEqual(result.campaignState, 'PROVISIONAL');
  assert.ok(fs.existsSync(map.campaign.provisional_verdict));
  assert.ok(!fs.existsSync(map.campaign.terminal_verdict), 'no terminal of any state');
  assert.ok(fs.existsSync(f.lock), 'lock residual remains');
});
test('F10: lock-path EIO after release failure leaves provisional only', () => {
  const base = mkTemp();
  const map = syntheticMap(base);
  const f = campaignLockFixture(base);
  const origRel = pf.releaseOwnedDir;
  const origLstat = fs.lstatSync;
  pf.releaseOwnedDir = (lockDir, ...rest) => (String(lockDir) === f.lock ? 'release-failed' : origRel(lockDir, ...rest));
  fs.lstatSync = (p, ...rest) => {
    if (String(p) === f.lock) { const e = new Error('EIO'); e.code = 'EIO'; throw e; }
    return origLstat.call(fs, p, ...rest);
  };
  let result;
  try {
    result = sup.finishCampaign(finishArgs(map, f));
  } finally {
    pf.releaseOwnedDir = origRel;
    fs.lstatSync = origLstat;
  }
  assert.strictEqual(result.campaignState, 'PROVISIONAL');
  assert.strictEqual(result.reason, 'campaign-lock-release-unverified');
  const provisional = JSON.parse(fs.readFileSync(map.campaign.provisional_verdict, 'utf8'));
  assert.strictEqual(pf.validateVerdict(provisional), true);
  assert.strictEqual(provisional.state, 'PROVISIONAL');
  assert.strictEqual(provisional.terminal, false);
  assert.strictEqual(provisional.release_state, 'pending');
  assert.ok(!fs.existsSync(map.campaign.terminal_verdict), 'no terminal of any state');
  assert.ok(fs.existsSync(f.lock), 'lock residual remains');
});
test('F10: owner-path EACCES with lock path ENOENT leaves provisional only', () => {
  const base = mkTemp();
  const map = syntheticMap(base);
  const f = campaignLockFixture(base);
  const origRel = pf.releaseOwnedDir;
  const origLstat = fs.lstatSync;
  let lockRemoved = false;
  pf.releaseOwnedDir = (lockDir, ...rest) => {
    if (String(lockDir) !== f.lock) return origRel(lockDir, ...rest);
    const state = origRel(lockDir, ...rest);
    if (state === 'released') lockRemoved = true;
    return 'release-failed';
  };
  fs.lstatSync = (p, ...rest) => {
    if (lockRemoved && String(p) === f.owner) { const e = new Error('EACCES'); e.code = 'EACCES'; throw e; }
    return origLstat.call(fs, p, ...rest);
  };
  let result;
  try {
    result = sup.finishCampaign(finishArgs(map, f));
  } finally {
    pf.releaseOwnedDir = origRel;
    fs.lstatSync = origLstat;
  }
  assert.ok(lockRemoved, 'lock directory must actually be removed for this case');
  assert.strictEqual(result.campaignState, 'PROVISIONAL');
  assert.strictEqual(result.reason, 'campaign-lock-release-unverified');
  const provisional = JSON.parse(fs.readFileSync(map.campaign.provisional_verdict, 'utf8'));
  assert.strictEqual(pf.validateVerdict(provisional), true);
  assert.strictEqual(provisional.state, 'PROVISIONAL');
  assert.strictEqual(provisional.terminal, false);
  assert.strictEqual(provisional.release_state, 'pending');
  assert.ok(!fs.existsSync(map.campaign.terminal_verdict), 'no terminal of any state');
  assert.ok(!fs.existsSync(f.lock) && !fs.existsSync(f.owner), 'observed removal only');
});
test('F10: owner-path EIO with lock path ENOENT leaves provisional only', () => {
  const base = mkTemp();
  const map = syntheticMap(base);
  const f = campaignLockFixture(base);
  const origRel = pf.releaseOwnedDir;
  const origLstat = fs.lstatSync;
  let lockRemoved = false;
  pf.releaseOwnedDir = (lockDir, ...rest) => {
    if (String(lockDir) !== f.lock) return origRel(lockDir, ...rest);
    const state = origRel(lockDir, ...rest);
    if (state === 'released') lockRemoved = true;
    return 'release-failed';
  };
  fs.lstatSync = (p, ...rest) => {
    if (lockRemoved && String(p) === f.owner) { const e = new Error('EIO'); e.code = 'EIO'; throw e; }
    return origLstat.call(fs, p, ...rest);
  };
  let result;
  try {
    result = sup.finishCampaign(finishArgs(map, f));
  } finally {
    pf.releaseOwnedDir = origRel;
    fs.lstatSync = origLstat;
  }
  assert.ok(lockRemoved, 'lock directory must actually be removed for this case');
  assert.strictEqual(result.campaignState, 'PROVISIONAL');
  assert.strictEqual(result.reason, 'campaign-lock-release-unverified');
  const provisional = JSON.parse(fs.readFileSync(map.campaign.provisional_verdict, 'utf8'));
  assert.strictEqual(pf.validateVerdict(provisional), true);
  assert.strictEqual(provisional.state, 'PROVISIONAL');
  assert.strictEqual(provisional.terminal, false);
  assert.strictEqual(provisional.release_state, 'pending');
  assert.ok(!fs.existsSync(map.campaign.terminal_verdict), 'no terminal of any state');
  assert.ok(!fs.existsSync(f.lock) && !fs.existsSync(f.owner), 'observed removal only');
});
test('F10: strict ENOENT proof of both paths allows terminal', () => {
  const base = mkTemp();
  const map = syntheticMap(base);
  const f = campaignLockFixture(base);
  const origRel = pf.releaseOwnedDir;
  pf.releaseOwnedDir = (lockDir, ...rest) => {
    const r = origRel(lockDir, ...rest);
    return String(lockDir) === f.lock ? 'release-failed' : r;
  };
  let result;
  try {
    result = sup.finishCampaign(finishArgs(map, f));
  } finally {
    pf.releaseOwnedDir = origRel;
  }
  assert.strictEqual(result.campaignState, 'INVALID');
  assert.ok(fs.existsSync(map.campaign.terminal_verdict));
  assert.ok(!fs.existsSync(f.lock) && !fs.existsSync(f.owner));
});
test('F12: failed terminal verdicts include required fields', () => {
  const base = mkTemp();
  const map = syntheticMap(base);
  const f = campaignLockFixture(base);
  const result = sup.finishCampaign(finishArgs(map, f));
  assert.strictEqual(result.campaignState, 'INVALID');
  const terminal = JSON.parse(fs.readFileSync(map.campaign.terminal_verdict, 'utf8'));
  assert.strictEqual(pf.validateVerdict(terminal), true);
  assert.strictEqual(terminal.campaign_id, 'test-campaign');
  assert.ok(terminal.start_reservation);
  assert.ok(terminal.created_at);
});

// ---------------------------------------------------------------------------
// F11: CLI refuses a plain-Node host
// ---------------------------------------------------------------------------
test('F11: plain-Node CLI entrypoint fails closed without touching the durable reservation', () => {
  const clean = {};
  for (const key of ['PATH', 'HOME', 'TMPDIR']) if (process.env[key]) clean[key] = process.env[key];

  // Historical Campaign Run 01 artifacts are preserved authoritative evidence.
  // Snapshot the durable start reservation identity/content and the presence of
  // every campaign/run path; the plain-Node rejection must change neither.
  const startPath = '/private/tmp/er010b-campaign-20261210-c01.start';
  const startBefore = fs.lstatSync(startPath);
  const startHashBefore = pf.sha256File(startPath);
  const watched = [
    '/private/tmp/er010b-campaign-20261210-c01',
    startPath,
    '/private/tmp/er010b-campaign-verdict-20261210-c01.provisional.json',
    '/private/tmp/er010b-campaign-verdict-20261210-c01.json',
    '/private/tmp/er010b-after1-20261210-c01',
    '/private/tmp/er010b-after1-20261210-c01/metrics.json',
    '/private/tmp/er010b-after1-20261210-c01/measure.log',
    '/private/tmp/er010b-after1-20261210-c01/commands.jsonl',
    '/private/tmp/er010b-after1-20261210-c01/ER010B-RUN-FINISHED.json',
    '/private/tmp/er010b-lock-after1-20261210-c01',
    '/private/tmp/er010b-after2-20261210-c01',
    '/private/tmp/er010b-lock-after2-20261210-c01',
  ];
  const presenceBefore = new Map(watched.map((p) => [p, fs.existsSync(p)]));

  const run = spawnSync(process.execPath, [
    path.join(pf.REPO, 'e2e/er010b_run.cjs'),
    '--campaign', pf.FROZEN_CAMPAIGN_ID,
    '--runs', 'run1,run2',
  ], { env: clean, encoding: 'utf8' });
  assert.strictEqual(run.status, 2, run.stderr);
  assert.ok(/Electron host/.test(run.stderr), run.stderr);

  const startAfter = fs.lstatSync(startPath);
  assert.strictEqual(startAfter.dev, startBefore.dev, 'reservation device changed');
  assert.strictEqual(startAfter.ino, startBefore.ino, 'reservation inode changed');
  assert.strictEqual(startAfter.size, startBefore.size, 'reservation size changed');
  assert.strictEqual(startAfter.mode, startBefore.mode, 'reservation mode changed');
  assert.strictEqual(startAfter.mtimeMs, startBefore.mtimeMs, 'reservation mtime changed');
  assert.strictEqual(pf.sha256File(startPath), startHashBefore, 'reservation content changed');

  for (const p of watched) {
    assert.strictEqual(fs.existsSync(p), presenceBefore.get(p),
      'plain-Node rejection must not create or remove ' + p);
  }
});

// ---------------------------------------------------------------------------
// ER-010B: exact default-app entry predicate and unevaluated run slots
// ---------------------------------------------------------------------------
test('ER10B-C01-1: harness entry predicate accepts only the exact Electron default-app invocation', () => {
  const file = '/opt/Electron.app/Contents/Resources/default_app.asar/e2e/er010_measure_inprocess.cjs';
  const exact = {
    versions: { electron: '45.5.0' },
    defaultApp: true,
    argv: ['/opt/Electron.app/Contents/MacOS/Electron', file],
    filename: file,
  };
  assert.strictEqual(harnessModule.isDefaultAppHarnessEntry(exact), true);
  // Ordinary Node require() of the Harness as a helper must stay inert.
  assert.strictEqual(harnessModule.isDefaultAppHarnessEntry(), false);
  assert.strictEqual(typeof harnessModule.closePageManagerForEvidence, 'function');
  assert.strictEqual(harnessModule.isDefaultAppHarnessEntry({}), false);
  assert.strictEqual(harnessModule.isDefaultAppHarnessEntry(Object.assign({}, exact, { defaultApp: false })), false);
  assert.strictEqual(harnessModule.isDefaultAppHarnessEntry(Object.assign({}, exact, { defaultApp: 'true' })), false);
  assert.strictEqual(harnessModule.isDefaultAppHarnessEntry(Object.assign({}, exact, { versions: {} })), false);
  assert.strictEqual(harnessModule.isDefaultAppHarnessEntry(Object.assign({}, exact, { versions: { electron: '' } })), false);
  assert.strictEqual(harnessModule.isDefaultAppHarnessEntry(Object.assign({}, exact, { versions: undefined })), false);
  assert.strictEqual(harnessModule.isDefaultAppHarnessEntry(Object.assign({}, exact, { argv: ['/only-electron'] })), false);
  assert.strictEqual(harnessModule.isDefaultAppHarnessEntry(Object.assign({}, exact, { argv: ['/opt/Electron', '/tmp/other.cjs'] })), false);
  assert.strictEqual(harnessModule.isDefaultAppHarnessEntry(Object.assign({}, exact, { filename: '/tmp/other.cjs' })), false);
});

test('ER10B-C01-2: unevaluated run slots omit performance_state instead of null', () => {
  const notStarted = sup.makeSlot('run1', 'not-started', 'startup-aborted', 'not-acquired');
  assert.deepStrictEqual(Object.keys(notStarted).sort(),
    ['marker', 'marker_sha256', 'run_id', 'run_lock_state', 'run_reason', 'run_state']);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(notStarted, 'performance_state'), false);

  const failed = sup.makeSlot('run2', 'failed', 'child-exit-1', 'released-by-rollback', null, null);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(failed, 'performance_state'), false);

  const evaluated = sup.makeSlot('run1', 'passed', null, 'released', '/m.json', 'a'.repeat(64), 'PASS');
  assert.strictEqual(evaluated.performance_state, 'PASS');
});

test('ER10B-C01-3: early-failure records omit performance_state and validate', async () => {
  const expectedReason = {
    'fail-runs': 'child-exit-1',
    signal: 'child-signal-SIGTERM',
    nullcode: 'child-null-code',
    // Campaign02's exact failure path: an Electron child that exits 0 without
    // consuming the one-time handshake.
    'consume-only': 'handshake-not-consumed',
  };
  for (const mode of ['fail-runs', 'signal', 'nullcode', 'consume-only']) {
    const base = mkTemp();
    const map = syntheticMap(base);
    const result = await sup.runCampaign(runOpts(map, makeFakeSpawn(mode).spawn));
    assert.strictEqual(result.exitCode, 1, mode);
    const terminal = JSON.parse(fs.readFileSync(map.campaign.terminal_verdict, 'utf8'));
    assert.strictEqual(pf.validateVerdict(terminal), true, mode);
    assert.strictEqual(terminal.state, 'INVALID', mode);
    assert.strictEqual(terminal.runs[0].run_reason, expectedReason[mode], mode);
    const provisional = JSON.parse(fs.readFileSync(map.campaign.provisional_verdict, 'utf8'));
    assert.strictEqual(pf.validateVerdict(provisional), true, mode);
    assert.strictEqual(provisional.runs[0].run_state, 'failed', mode);
    for (const slot of terminal.runs.concat(provisional.runs)) {
      assert.strictEqual(Object.prototype.hasOwnProperty.call(slot, 'performance_state'), false,
        mode + ': an unevaluated run must not claim a performance verdict');
    }
  }
});

// ---------------------------------------------------------------------------
// HARNESS-01: isolated measurements cannot read an uninstalled event probe
// ---------------------------------------------------------------------------
test('HARNESS-01: one trusted-event predicate gates every main-frame probe consumer', () => {
  const src = fs.readFileSync(path.join(pf.REPO, 'e2e/er010_measure_inprocess.cjs'), 'utf8');

  assert.ok(/const TRUSTED_EVENT_PROBE = preflight\.trustedEventProbeEnabled\(STARTUP\.kind\);/.test(src),
    'predicate is derived once from STARTUP.kind');

  assert.ok(/if \(TRUSTED_EVENT_PROBE\) await installProbe\(view\);/.test(src), 'install gated by predicate');
  assert.ok(/if \(TRUSTED_EVENT_PROBE\) await resetProbe\(view\);/.test(src), 'click reset gated by predicate');
  assert.ok(/const snap = TRUSTED_EVENT_PROBE \? await snapshotProbe\(view\) : null;/.test(src), 'click snapshot gated by predicate');

  assert.ok(!/if \(FULL_BASELINE\) await installProbe/.test(src), 'no FULL_BASELINE-only install');
  assert.ok(!/if \(FULL_BASELINE\) await resetProbe/.test(src), 'no FULL_BASELINE-only reset');
  assert.ok(!/FULL_BASELINE \? await snapshotProbe/.test(src), 'no FULL_BASELINE-only snapshot');

  assert.ok(/if \(!TRUSTED_EVENT_PROBE\) throw new Error\('trusted-event probe disabled/.test(src),
    'disabled consumer fails closed');
  assert.ok(/const installProbe = \(view\) => \{ requireTrustedProbe\(\);/.test(src));
  assert.ok(/const resetProbe = \(view\) => \{ requireTrustedProbe\(\);/.test(src));
  assert.ok(/const snapshotProbe = \(view\) => \{ requireTrustedProbe\(\);/.test(src));

  // Every main-frame consumer remains present and goes through the guarded helpers:
  // click (1 install/1 reset/1 snapshot), six-cell sample (1 reset/2 snapshots),
  // wrapper overhead (1 reset/1 snapshot).
  assert.strictEqual((src.match(/await installProbe\(view\)/g) || []).length, 1);
  assert.strictEqual((src.match(/await resetProbe\(view\)/g) || []).length, 3);
  assert.strictEqual((src.match(/await snapshotProbe\(view\)/g) || []).length, 4);

  // S4 owning-frame probe and the diagnostic inline probe stay independent.
  assert.ok(/await frame\.executeJavaScript\(/.test(src), 'S4 frame probe retained');
  assert.ok(/const frameTrusted = trustedClickMark\(frameSnap, 'MARK-FRAME-BETA'\);/.test(src), 'S4 frame proof retained');
  assert.ok(/diag-cold/.test(src), 'diagnostic inline probe retained');
});

// ---------------------------------------------------------------------------
// F7 cleanup refuses a swapped fixture
// ---------------------------------------------------------------------------
test('F7: cleanup refuses a swapped fixture identity', () => {
  const dir = mkTemp();
  const rec = fixtures[fixtures.length - 1];
  const moved = dir + '-moved';
  let movedRec = null;
  let replacement = null;
  const identityOf = (p, label) => {
    const st = fs.lstatSync(p);
    assert.ok(st.isDirectory() && !st.isSymbolicLink(), label + ' must be a real directory');
    return { dir: p, dev: st.dev, ino: st.ino };
  };
  const matches = (id) => {
    let st;
    try { st = fs.lstatSync(id.dir); } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return false;
      throw e;
    }
    return st.isDirectory() && !st.isSymbolicLink() && st.dev === id.dev && st.ino === id.ino;
  };
  const strictlyAbsent = (p) => {
    try { fs.lstatSync(p); return false; } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return true;
      throw e;
    }
  };
  try {
    // Move the registered original aside and capture its exact identity at the new path.
    fs.renameSync(dir, moved);
    movedRec = identityOf(moved, 'moved original');
    fixtures.push(movedRec);

    // Plant a replacement at the registered path and capture its exact identity.
    fs.mkdirSync(dir);
    replacement = identityOf(dir, 'replacement');
    assert.notStrictEqual(replacement.dev + ':' + replacement.ino, rec.dev + ':' + rec.ino,
      'replacement identity must differ from the registered original');

    // The registry must refuse to delete the replacement using the original identity.
    assert.strictEqual(verifyAndRemove(rec), false, 'original identity must refuse the replacement');
    assert.ok(fs.existsSync(dir), 'replacement preserved');

    // Remove the replacement only after re-proving its exact identity; never recursive.
    assert.ok(matches(replacement), 'replacement identity stable before removal');
    fs.rmdirSync(dir);
    replacement = null;

    // Restore only after re-proving the moved original's exact identity and a strictly absent target.
    assert.ok(matches(movedRec), 'moved original identity stable before restore');
    assert.ok(strictlyAbsent(dir), 'restore target must be strictly absent');
    fs.renameSync(moved, dir);
    const movedIndex = fixtures.indexOf(movedRec);
    if (movedIndex >= 0) fixtures.splice(movedIndex, 1);
    movedRec = null;

    assert.strictEqual(verifyAndRemove(rec), true, 'original fixture removed after restore');
    const recIndex = fixtures.indexOf(rec);
    if (recIndex >= 0) fixtures.splice(recIndex, 1);
  } finally {
    // Identity-guarded recovery only. Anything unprovable is left registered so the
    // fixture sweep reports a residual instead of deleting an unverified path.
    try {
      if (replacement && matches(replacement)) {
        fs.rmdirSync(dir);
        replacement = null;
      }
    } catch (_) { /* residual remains registered or reported by the sweep */ }
    try {
      if (movedRec && matches(movedRec) && strictlyAbsent(dir)) {
        fs.renameSync(movedRec.dir, dir);
        const movedIndex = fixtures.indexOf(movedRec);
        if (movedIndex >= 0) fixtures.splice(movedIndex, 1);
        movedRec = null;
      }
    } catch (_) { /* residual remains registered or reported by the sweep */ }
  }
});

// ---------------------------------------------------------------------------
// write completeness (P1 correction 01): start reservation + provisional gate
// ---------------------------------------------------------------------------
function withShortWrites(limit, fn) {
  const orig = fs.writeSync;
  const calls = { count: 0 };
  fs.writeSync = function (fd, buffer, offset, length, position) {
    calls.count += 1;
    return orig.call(fs, fd, buffer, offset, Math.min(limit, length), position);
  };
  try {
    return fn(calls);
  } finally {
    fs.writeSync = orig;
  }
}

function withZeroWrites(fn) {
  const orig = fs.writeSync;
  const calls = { count: 0 };
  fs.writeSync = function () {
    calls.count += 1;
    return 0;
  };
  try {
    return fn(calls);
  } finally {
    fs.writeSync = orig;
  }
}

function withPartialThenZero(limit, fn) {
  const orig = fs.writeSync;
  const calls = { count: 0 };
  fs.writeSync = function (fd, buffer, offset, length, position) {
    calls.count += 1;
    if (calls.count > 1) return 0;
    return orig.call(fs, fd, buffer, offset, Math.min(limit, length), position);
  };
  try {
    return fn(calls);
  } finally {
    fs.writeSync = orig;
  }
}

test('writeAllSync: start reservation loops short writes to a confirmed full payload', () => {
  const base = mkTemp();
  const start = path.join(base, 'campaign.start');
  const payload = {
    schema: 'er010b-campaign-start/1',
    campaign_id: 'c1',
    profile_map_sha256: 'a'.repeat(64),
    campaign_attempt_id: 'b'.repeat(32),
    owner_token_hash: 'c'.repeat(64),
    started_at: 't',
  };
  const calls = withShortWrites(2, (counter) => {
    const result = sup.createStartReservation(start, payload);
    assert.strictEqual(result.state, 'confirmed');
    assert.strictEqual(result.close, 'ok');
    return counter;
  });
  assert.ok(calls.count > 1, 'the test must force more than one write call');
  const raw = fs.readFileSync(start, 'utf8');
  assert.deepStrictEqual(JSON.parse(raw), payload);
  assert.strictEqual(Buffer.byteLength(raw, 'utf8'), Buffer.byteLength(JSON.stringify(payload), 'utf8'));
});

test('writeAllSync: start reservation zero progress stays incomplete-visible', () => {
  const base = mkTemp();
  const start = path.join(base, 'campaign.start');
  let result;
  withZeroWrites(() => { result = sup.createStartReservation(start, { campaign_id: 'c1' }); });
  assert.strictEqual(result.state, 'incomplete-visible');
  assert.notStrictEqual(result.state, 'confirmed');
  assert.strictEqual(fs.readFileSync(start, 'utf8'), '');
});

test('writeAllSync: start reservation partial progress then zero stays incomplete-visible', () => {
  const base = mkTemp();
  const start = path.join(base, 'campaign.start');
  const payload = { campaign_id: 'c1', pad: 'x'.repeat(120) };
  const expected = JSON.stringify(payload);
  let result;
  let calls;
  withPartialThenZero(7, (counter) => { result = sup.createStartReservation(start, payload); calls = counter; });
  assert.strictEqual(calls.count, 2);
  assert.strictEqual(result.state, 'incomplete-visible');
  const raw = fs.readFileSync(start, 'utf8');
  assert.strictEqual(raw, expected.slice(0, 7));
  assert.ok(Buffer.byteLength(raw, 'utf8') < Buffer.byteLength(expected, 'utf8'));
});

test('writeAllSync: provisional failure leaves only PROVISIONAL-UNCONFIRMED and blocks the terminal', async () => {
  const base = mkTemp();
  const map = syntheticMap(base);
  const lock = map.campaign.lock;
  const owner = path.join(lock, 'owner.json');
  const id = pf.acquireLockDir(lock);
  const ownerId = pf.writeOwnerManifest(lock, owner, { owner_token: 'e'.repeat(32) });
  const origWrite = fs.writeSync;
  let result;
  fs.writeSync = () => 0;
  try {
    result = sup.finishCampaign({
      map, campaignLock: lock, campaignOwnerPath: owner, campaignToken: 'e'.repeat(32),
      campaignExpected: { lockDir: id, ownerFile: ownerId },
      startState: 'confirmed', startClose: 'ok',
      slots: [
        { run_id: 'run1', run_state: 'not-started', run_reason: 'x', marker: null, marker_sha256: null, run_lock_state: 'not-acquired' },
        { run_id: 'run2', run_state: 'not-started', run_reason: 'x', marker: null, marker_sha256: null, run_lock_state: 'not-acquired' },
      ],
      candidateState: 'INVALID', reason: 'x', now: NOW,
    });
  } finally {
    fs.writeSync = origWrite;
  }
  assert.strictEqual(result.exitCode, 1);
  assert.strictEqual(result.campaignState, 'PROVISIONAL-UNCONFIRMED');
  assert.strictEqual(fs.existsSync(map.campaign.provisional_verdict), false);
  assert.strictEqual(fs.existsSync(map.campaign.terminal_verdict), false, 'no terminal may be published');
  assert.strictEqual(fs.existsSync(lock), true, 'the campaign lock must not be released');
  assert.strictEqual(fs.existsSync(owner), true, 'the owner evidence must be retained');
  assert.strictEqual(pf.verifyOwnedDir(lock, owner, 'e'.repeat(32), { lockDir: id, ownerFile: ownerId }), true);
});

// ---------------------------------------------------------------------------
// signal unwind (P1 correction): fake emitters only, no OS signal, no Electron
// ---------------------------------------------------------------------------
function fakeEmitter() {
  const map = new Map();
  const obj = {
    on(name, fn) {
      if (!map.has(name)) map.set(name, []);
      map.get(name).push(fn);
      return obj;
    },
    once(name, fn) {
      const wrap = (...args) => { obj.removeListener(name, wrap); fn(...args); };
      return obj.on(name, wrap);
    },
    removeListener(name, fn) {
      const arr = map.get(name) || [];
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
      return obj;
    },
    emit(name, ...args) {
      for (const fn of (map.get(name) || []).slice()) fn(...args);
      return true;
    },
    listenerCount(name) { return (map.get(name) || []).length; },
  };
  return obj;
}

function fakeChild(pid) {
  const child = fakeEmitter();
  child.pid = pid;
  child.exitCode = null;
  child.signalCode = null;
  child.kills = [];
  child.kill = (signal) => { child.kills.push(signal); return true; };
  return child;
}

test('signal handler records the first signal, step and one forward to the owned child', () => {
  const proc = fakeEmitter();
  const child = fakeChild(4242);
  const state = sup.createSignalState();
  state.step = 'run1';
  state.child = child;
  const uninstall = sup.installSignalHandlers(state, proc);
  try {
    assert.strictEqual(proc.listenerCount('SIGINT'), 1);
    assert.strictEqual(proc.listenerCount('SIGTERM'), 1);
    assert.strictEqual(proc.emit('SIGINT'), true, 'the handler must return normally, never exit');
    assert.strictEqual(state.signal, 'SIGINT');
    assert.strictEqual(state.step, 'run1');
    assert.strictEqual(state.interruptedStep, 'run1');
    state.step = 'verdict';
    assert.strictEqual(state.interruptedStep, 'run1', 'later step transitions must not rewrite the interrupted stage');
    assert.strictEqual(state.forwarded, true);
    assert.deepStrictEqual(child.kills, ['SIGINT']);
    assert.strictEqual(sup.signalReason(state), 'interrupted-sigint');
  } finally {
    uninstall();
  }
  assert.strictEqual(proc.listenerCount('SIGINT'), 0);
  assert.strictEqual(proc.listenerCount('SIGTERM'), 0);
});

test('a second signal is ignored: first signal retained, no second forward', () => {
  const proc = fakeEmitter();
  const child = fakeChild(4243);
  const state = sup.createSignalState();
  state.child = child;
  const uninstall = sup.installSignalHandlers(state, proc);
  try {
    proc.emit('SIGTERM');
    proc.emit('SIGINT');
    proc.emit('SIGTERM');
    assert.strictEqual(state.signal, 'SIGTERM');
    assert.strictEqual(state.ignored, 2);
    assert.deepStrictEqual(child.kills, ['SIGTERM']);
    assert.strictEqual(state.interruptedStep, null, 'no step was set when the first signal arrived');
    assert.strictEqual(sup.signalReason(state), 'interrupted-sigterm');
  } finally {
    uninstall();
  }
  const idle = sup.createSignalState();
  const uninstallIdle = sup.installSignalHandlers(idle, proc);
  try {
    proc.emit('SIGINT');
    assert.strictEqual(idle.signal, 'SIGINT', 'no active child still records the stop request');
    assert.strictEqual(idle.forwarded, false, 'nothing may be killed when no child is owned');
  } finally {
    uninstallIdle();
  }
});

test('signal during run1 fails run1, never starts run2 and ends INVALID after provisional', async () => {
  const base = mkTemp();
  const map = syntheticMap(base);
  const proc = fakeEmitter();
  const state = sup.createSignalState();
  const uninstall = sup.installSignalHandlers(state, proc);
  const children = [];
  const spawn = () => {
    const child = fakeChild(5000 + children.length);
    child.kill = (signal) => {
      child.kills.push(signal);
      queueMicrotask(() => child.emit('close', null, signal));
      return true;
    };
    children.push(child);
    queueMicrotask(() => proc.emit('SIGINT'));
    return child;
  };
  let result;
  try {
    result = await sup.runCampaign(runOpts(map, spawn, { signalState: state }));
  } finally {
    uninstall();
  }
  assert.strictEqual(children.length, 1, 'run2 must never spawn');
  assert.deepStrictEqual(children[0].kills, ['SIGINT']);
  assert.strictEqual(result.exitCode, 1, 'a terminal INVALID campaign exits 1');
  assert.strictEqual(result.campaignState, 'INVALID');
  assert.strictEqual(result.reason, 'interrupted-sigint');
  const terminal = JSON.parse(fs.readFileSync(map.campaign.terminal_verdict, 'utf8'));
  assert.strictEqual(terminal.schema, 'er010b-campaign-verdict/2');
  assert.strictEqual(terminal.release_state, 'released');
  assert.strictEqual(terminal.state, 'INVALID');
  assert.strictEqual(terminal.reason, 'interrupted-sigint');
  assert.strictEqual(terminal.runs[0].run_state, 'failed');
  assert.strictEqual(terminal.runs[0].run_reason, 'child-signal-SIGINT');
  assert.strictEqual(terminal.runs[1].run_state, 'not-started');
  assert.strictEqual(fs.existsSync(map.campaign.provisional_verdict), true);
  assert.strictEqual(fs.existsSync(map.campaign.lock), false, 'verified release precedes the terminal');
  assert.strictEqual(fs.existsSync(map.runs.run2.root), false);
});

test('signal between run1 and run2 leaves run2 not-started and the campaign INVALID', async () => {
  const base = mkTemp();
  const map = syntheticMap(base);
  const proc = fakeEmitter();
  const state = sup.createSignalState();
  const uninstall = sup.installSignalHandlers(state, proc);
  const events = [];
  const yields = [];
  const fake = makeFakeSpawn(null, null, events);
  let result;
  try {
    result = await sup.runCampaign(runOpts(map, fake.spawn, {
      signalState: state,
      // The true gap: run1 has fully returned, so its marker exists and its run
      // lock is already released before the signal is emitted in this turn.
      yieldToSignals: async () => {
        yields.push(state.step);
        if (state.step === 'gap') {
          assert.ok(fs.existsSync(map.runs.run1.marker), 'run1 marker must be published before the gap signal');
          assert.strictEqual(fs.existsSync(map.runs.run1.run_lock), false, 'run1 lock must be released before the gap signal');
          proc.emit('SIGINT');
        }
      },
    }));
  } finally {
    uninstall();
  }
  assert.ok(yields.includes('gap'), 'the gap yield must be reached');
  assert.deepStrictEqual(events, ['spawn:run1'], 'run2 must never spawn');
  assert.strictEqual(result.campaignState, 'INVALID');
  assert.strictEqual(result.reason, 'interrupted-sigint');
  assert.strictEqual(state.interruptedStep, 'gap');
  assert.deepStrictEqual(state.child, null, 'no child may be owned in the gap');
  const terminal = JSON.parse(fs.readFileSync(map.campaign.terminal_verdict, 'utf8'));
  assert.strictEqual(terminal.runs[0].run_state, 'passed');
  assert.strictEqual(terminal.runs[0].run_lock_state, 'released');
  assert.strictEqual(terminal.runs[1].run_state, 'not-started');
  assert.strictEqual(terminal.runs[1].run_reason, 'interrupted-sigint');
  assert.strictEqual(fs.existsSync(map.runs.run2.root), false);
});

test('a queued stop request before run1 or before spawn launches no child', async () => {
  // Case A: the pre-run1 yield, after the start reservation.
  const baseA = mkTemp();
  const mapA = syntheticMap(baseA);
  const procA = fakeEmitter();
  const stateA = sup.createSignalState();
  const uninstallA = sup.installSignalHandlers(stateA, procA);
  const eventsA = [];
  const fakeA = makeFakeSpawn(null, null, eventsA);
  let resultA;
  try {
    resultA = await sup.runCampaign(runOpts(mapA, fakeA.spawn, {
      signalState: stateA,
      yieldToSignals: async () => {
        if (stateA.step === 'pre-run1') procA.emit('SIGINT');
      },
    }));
  } finally {
    uninstallA();
  }
  assert.deepStrictEqual(eventsA, [], 'no child may spawn before run1 admission');
  assert.strictEqual(stateA.interruptedStep, 'pre-run1');
  assert.strictEqual(resultA.campaignState, 'INVALID');
  assert.strictEqual(resultA.reason, 'interrupted-sigint');
  const terminalA = JSON.parse(fs.readFileSync(mapA.campaign.terminal_verdict, 'utf8'));
  assert.strictEqual(terminalA.runs[0].run_state, 'not-started');
  assert.strictEqual(terminalA.runs[0].run_reason, 'interrupted-sigint');
  assert.strictEqual(terminalA.runs[0].run_lock_state, 'not-acquired');
  assert.strictEqual(terminalA.runs[1].run_state, 'not-started');
  assert.strictEqual(fs.existsSync(mapA.runs.run1.root), false);
  assert.strictEqual(fs.existsSync(mapA.runs.run1.run_lock), false);

  // Case B: the pre-spawn yield inside executeRun, after lock/root/handshake.
  const baseB = mkTemp();
  const mapB = syntheticMap(baseB);
  const procB = fakeEmitter();
  const stateB = sup.createSignalState();
  const uninstallB = sup.installSignalHandlers(stateB, procB);
  const eventsB = [];
  const fakeB = makeFakeSpawn(null, null, eventsB);
  let resultB;
  try {
    resultB = await sup.runCampaign(runOpts(mapB, fakeB.spawn, {
      signalState: stateB,
      yieldToSignals: async () => {
        if (stateB.step === 'run1') {
          assert.ok(fs.existsSync(path.join(mapB.runs.run1.root, 'ER010B-PREFLIGHT.json')),
            'the pending handshake must exist before the pre-spawn stop');
          procB.emit('SIGTERM');
        }
      },
    }));
  } finally {
    uninstallB();
  }
  assert.deepStrictEqual(eventsB, [], 'no Electron child may be launched');
  assert.strictEqual(stateB.interruptedStep, 'run1');
  assert.strictEqual(resultB.campaignState, 'INVALID');
  assert.strictEqual(resultB.reason, 'interrupted-sigterm');
  const terminalB = JSON.parse(fs.readFileSync(mapB.campaign.terminal_verdict, 'utf8'));
  assert.strictEqual(terminalB.runs[0].run_state, 'not-started');
  assert.strictEqual(terminalB.runs[0].run_reason, 'interrupted-sigterm');
  assert.strictEqual(terminalB.runs[0].run_lock_state, 'released', 'the identity-bound pre-child unwind releases the lock');
  assert.strictEqual(terminalB.runs[1].run_state, 'not-started');
  assert.strictEqual(fs.existsSync(mapB.runs.run1.root), false, 'the reserved root is unwound');
  assert.strictEqual(fs.existsSync(mapB.runs.run1.run_lock), false);
});

test('signal during run2 can never produce VALID', async () => {
  const base = mkTemp();
  const map = syntheticMap(base);
  const proc = fakeEmitter();
  const state = sup.createSignalState();
  const uninstall = sup.installSignalHandlers(state, proc);
  const events = [];
  const fake = makeFakeSpawn(null, null, events);
  let result;
  try {
    result = await sup.runCampaign(runOpts(map, fake.spawn, {
      signalState: state,
      performanceEvaluator: async ({ runId }) => {
        if (runId === 'run2') proc.emit('SIGINT');
        return { state: 'PASS' };
      },
    }));
  } finally {
    uninstall();
  }
  assert.deepStrictEqual(events, ['spawn:run1', 'spawn:run2']);
  assert.strictEqual(result.campaignState, 'INVALID');
  assert.strictEqual(result.reason, 'interrupted-sigint');
  const terminal = JSON.parse(fs.readFileSync(map.campaign.terminal_verdict, 'utf8'));
  assert.strictEqual(terminal.state, 'INVALID');
  assert.strictEqual(terminal.runs[0].run_state, 'passed');
  assert.strictEqual(terminal.runs[1].run_state, 'passed');
  assert.strictEqual(terminal.reason, 'interrupted-sigint');
});

test('signal while inter-run adjudication is pending prevents VALID', async () => {
  const base = mkTemp();
  const map = syntheticMap(base);
  const proc = fakeEmitter();
  const state = sup.createSignalState();
  const uninstall = sup.installSignalHandlers(state, proc);
  const events = [];
  const fake = makeFakeSpawn(null, null, events);
  let result;
  try {
    result = await sup.runCampaign(runOpts(map, fake.spawn, {
      signalState: state,
      interRunEvaluator: async () => {
        proc.emit('SIGTERM');
        return { state: 'PASS' };
      },
    }));
  } finally {
    uninstall();
  }
  assert.strictEqual(result.campaignState, 'INVALID');
  assert.strictEqual(result.reason, 'interrupted-sigterm');
  const terminal = JSON.parse(fs.readFileSync(map.campaign.terminal_verdict, 'utf8'));
  assert.strictEqual(terminal.state, 'INVALID');
  assert.strictEqual(terminal.runs[1].performance_state, 'PASS');
});

test('signal listeners are removed after a normal campaign and successful ordering is unchanged', async () => {
  const base = mkTemp();
  const map = syntheticMap(base);
  const proc = fakeEmitter();
  const state = sup.createSignalState();
  const uninstall = sup.installSignalHandlers(state, proc);
  const events = [];
  const fake = makeFakeSpawn(null, null, events);
  let result;
  try {
    result = await sup.runCampaign(runOpts(map, fake.spawn, { signalState: state }));
    assert.strictEqual(proc.listenerCount('SIGINT'), 1);
    assert.strictEqual(proc.listenerCount('SIGTERM'), 1);
  } finally {
    uninstall();
  }
  assert.strictEqual(proc.listenerCount('SIGINT'), 0);
  assert.strictEqual(proc.listenerCount('SIGTERM'), 0);
  assert.strictEqual(result.campaignState, 'VALID');
  assert.strictEqual(result.reason, 'all-gates-passed');
  const terminal = JSON.parse(fs.readFileSync(map.campaign.terminal_verdict, 'utf8'));
  assert.strictEqual(terminal.state, 'VALID');
  assert.strictEqual(terminal.runs[0].run_lock_state, 'released');
  assert.strictEqual(terminal.runs[1].run_lock_state, 'released');
});

test('a child that never closes keeps the campaign pending with locks held and no terminal', async () => {
  const base = mkTemp();
  const map = syntheticMap(base);
  const proc = fakeEmitter();
  const state = sup.createSignalState();
  const uninstall = sup.installSignalHandlers(state, proc);
  const child = fakeChild(6000);
  const spawn = () => child;
  let settled = false;
  let result = null;
  const pending = sup.runCampaign(runOpts(map, spawn, {
    signalState: state,
    yieldToSignals: async () => { /* deterministic: no event-loop turn needed here */ },
  }));
  pending.then((r) => { settled = true; result = r; }, () => { settled = true; });
  const tick = async (n) => { for (let i = 0; i < n; i += 1) await Promise.resolve(); };
  try {
    await tick(12);
    assert.strictEqual(settled, false, 'the campaign must still be waiting for the child close');
    child.emit('error', Object.assign(new Error('kill failed while child remained active'), { code: 'EPERM' }));
    await tick(6);
    assert.strictEqual(settled, false, 'a child error is not proof that the process closed');
    assert.strictEqual(fs.existsSync(map.runs.run1.run_lock), true, 'the run lock stays held after child error');
    assert.strictEqual(fs.existsSync(map.campaign.terminal_verdict), false);
    assert.strictEqual(fs.existsSync(map.campaign.provisional_verdict), false);
    proc.emit('SIGTERM');
    await tick(6);
    assert.strictEqual(settled, false);
    assert.deepStrictEqual(child.kills, ['SIGTERM']);
    assert.strictEqual(fs.existsSync(map.runs.run1.run_lock), true, 'no lock is released without a close');
    child.emit('close', null, 'SIGTERM');
    await pending;
  } finally {
    uninstall();
  }
  assert.strictEqual(settled, true);
  assert.strictEqual(result.campaignState, 'INVALID');
  assert.strictEqual(result.reason, 'interrupted-sigterm');
  assert.strictEqual(fs.existsSync(map.campaign.terminal_verdict), true);
  assert.strictEqual(fs.existsSync(map.campaign.lock), false);
});


test('P5 real child SIGKILL/restart preserves all four fsynced campaign artifacts and blocks replay', async () => {
  const base = mkTemp();
  const map = syntheticMap(base);
  const runRoot = map.runs.run1.root;
  fs.mkdirSync(runRoot);

  const terminalPayload = {
    campaign_id: map.campaign_id,
    candidate_state: 'INVALID',
    reason: 'p5-worker-killed',
    start_reservation: map.campaign.start_reservation,
    start_reservation_state: 'unknown',
    start_reservation_close: 'unknown',
    runs: [
      { run_id: 'run1', run_state: 'not-started', run_reason: 'worker-stopped', marker: null, marker_sha256: null, run_lock_state: 'not-acquired' },
      { run_id: 'run2', run_state: 'not-started', run_reason: 'worker-stopped', marker: null, marker_sha256: null, run_lock_state: 'not-acquired' },
    ],
    created_at: 'p5-crash-test',
  };

  const pfPath = JSON.stringify(path.resolve('e2e/er010b_preflight.cjs'));
  const supPath = JSON.stringify(path.resolve('e2e/er010b_run.cjs'));
  const workerSource = [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const pf = require(" + pfPath + ");",
    "const sup = require(" + supPath + ");",
    "const mode = process.argv[1];",
    "const target = process.argv[2];",
    "const payload = JSON.parse(process.argv[3]);",
    "const targetDirSync = Number(process.env.P5_CRASH_AFTER_DIR_SYNC || 1);",
    "const originalFsync = fs.fsyncSync;",
    "let directorySyncs = 0;",
    "fs.fsyncSync = function (fd) {",
    "  const isDirectory = fs.fstatSync(fd).isDirectory();",
    "  const result = originalFsync.call(fs, fd);",
    "  if (isDirectory && ++directorySyncs === targetDirSync) process.kill(process.pid, 'SIGKILL');",
    "  return result;",
    "};",
    "if (mode === 'reservation') sup.createStartReservation(target, payload);",
    "else if (mode === 'provisional') pf.writeProvisional(target, payload);",
    "else if (mode === 'marker') pf.publishMarkerAtomic(path.dirname(target), target, payload, 'f'.repeat(32));",
    "else if (mode === 'terminal') pf.publishTerminalVerdict(target, payload);",
    "else throw new Error('unknown crash mode');",
  ].join('\n');

  function killAtDurableBoundary(mode, target, payload, dirSyncCount) {
    const child = spawnSync(process.execPath, ['-e', workerSource, mode, target, JSON.stringify(payload)], {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 15000,
      env: Object.assign({}, process.env, { P5_CRASH_AFTER_DIR_SYNC: String(dirSyncCount) }),
      maxBuffer: 1024 * 1024,
    });
    assert.strictEqual(child.error, undefined, mode + ' child spawn error: ' + String(child.error));
    assert.strictEqual(child.signal, 'SIGKILL', mode + ' child must be killed after its final directory fsync; stdout=' + child.stdout + ' stderr=' + child.stderr);
    assert.strictEqual(child.status, null);
  }

  // Reservation: file fsync + one parent-directory fsync.
  const reservationPayload = {
    schema: 'er010b-campaign-start/1',
    campaign_id: map.campaign_id,
    profile_map_sha256: pf.PROFILE_MAP_SHA256,
    campaign_attempt_id: 'p5-reservation-attempt',
    owner_token_hash: 'a'.repeat(64),
    started_at: 'p5-crash-test',
  };
  killAtDurableBoundary('reservation', map.campaign.start_reservation, reservationPayload, 1);
  const reservation = JSON.parse(fs.readFileSync(map.campaign.start_reservation, 'utf8'));
  assert.deepStrictEqual(reservation, reservationPayload);
  let reservationErr = null;
  try { sup.createStartReservation(map.campaign.start_reservation, reservationPayload); } catch (e) { reservationErr = e; }
  assert.ok(reservationErr && reservationErr.start_reservation_state === 'existing', 'restart must not create a second reservation');

  // Provisional verdict: content and parent entry survive SIGKILL; the same map
  // must remain non-replayable even though no terminal verdict exists yet.
  const provisionalPath = map.campaign.provisional_verdict;
  killAtDurableBoundary('provisional', provisionalPath, terminalPayload, 1);
  const provisional = JSON.parse(fs.readFileSync(provisionalPath, 'utf8'));
  assert.strictEqual(pf.validateVerdict(provisional), true);
  assert.strictEqual(provisional.state, 'PROVISIONAL');
  assert.strictEqual(fs.existsSync(map.campaign.terminal_verdict), false);

  // Marker: two directory syncs are expected — temp entry then final name
  // after atomic rename. The worker dies only after the second one completes.
  const markerPath = map.runs.run1.marker;
  const rawMarker = {
    run_id: 'run1', campaign_id: map.campaign_id, mode: 'isolated', profile: 'run1',
    paths: map.runs.run1, exit_code: 0, exit_signal: null,
    started_at: 'p5-start', ended_at: 'p5-end', owner_token_sha256: 'b'.repeat(64),
    candidate: map.runs.run1.candidate, candidate_sha256: 'c'.repeat(64),
    metrics: map.runs.run1.metrics, log: map.runs.run1.log, commands: map.runs.run1.commands,
    metrics_sha256: 'd'.repeat(64), commands_sha256: 'e'.repeat(64),
  };
  killAtDurableBoundary('marker', markerPath, rawMarker, 2);
  const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
  assert.strictEqual(pf.validateMarker(marker), true);
  assert.strictEqual(marker.publication, 'atomic-rename');
  assert.strictEqual(marker.durability, 'UNVERIFIED');

  // Terminal verdict: likewise require both the temp-entry sync and the final
  // post-rename directory sync before the child is considered fully published.
  const terminalPath = map.campaign.terminal_verdict;
  killAtDurableBoundary('terminal', terminalPath, terminalPayload, 2);
  const terminal = JSON.parse(fs.readFileSync(terminalPath, 'utf8'));
  assert.strictEqual(pf.validateVerdict(terminal), true);
  assert.strictEqual(terminal.terminal, true);
  assert.strictEqual(terminal.durability, 'UNVERIFIED');

  // A restart with any of these durable sentinels is rejected before spawning.
  let spawnCount = 0;
  const replayMap = syntheticMap(mkTemp());
  replayMap.campaign.start_reservation = map.campaign.start_reservation;
  replayMap.campaign.provisional_verdict = map.campaign.provisional_verdict;
  replayMap.campaign.terminal_verdict = map.campaign.terminal_verdict;
  const replay = await sup.runCampaign(runOpts(replayMap, () => {
    spawnCount += 1;
    return Promise.resolve({ code: 0, signal: null });
  }));
  assert.strictEqual(replay.exitCode, 2);
  assert.strictEqual(replay.reason, 'campaign start reservation exists',
    'the restart must be rejected by the durable campaign reservation itself');
  assert.strictEqual(spawnCount, 0, 'restart must not spawn either run');
});

// ---------------------------------------------------------------------------
// runner
// ---------------------------------------------------------------------------
(async () => {
  let passed = 0;
  let failed = 0;
  try {
    for (const t of tests) {
      try {
        await t.fn();
        passed += 1;
        console.log('ok - ' + t.name);
      } catch (e) {
        failed += 1;
        console.error('not ok - ' + t.name + ': ' + (e && (e.stack || e.message)));
      }
    }
  } finally {
    for (const residual of sweepFixtures()) {
      failed += 1;
      console.error('not ok - fixture cleanup residual: ' + residual);
    }
  }
  console.log('# supervisor: ' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
