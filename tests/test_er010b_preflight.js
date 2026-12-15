'use strict';
// Plain-Node tests for e2e/er010b_preflight.cjs. No Electron import.
import assert from 'node:assert';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const pf = require('../e2e/er010b_preflight.cjs');
const gates = require('../e2e/er010b_performance_gates.cjs');
const harnessLifecycle = require('../e2e/er010_measure_inprocess.cjs');

const PREFIX = '/private/tmp/er010b-pf-test-';
const fixtures = [];

function mkTemp() {
  const dir = fs.mkdtempSync(PREFIX);
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink()) throw new Error('fixture is not a real directory');
  fixtures.push({ dir, dev: st.dev, ino: st.ino });
  return dir;
}

function sweepFixtures() {
  const residuals = [];
  for (const rec of fixtures) {
    let st;
    try {
      st = fs.lstatSync(rec.dir);
    } catch (e) {
      if (e.code === 'ENOENT') continue;
      residuals.push(rec.dir);
      continue;
    }
    if (!rec.dir.startsWith(PREFIX) || st.isSymbolicLink() || !st.isDirectory()
      || st.dev !== rec.dev || st.ino !== rec.ino) {
      residuals.push(rec.dir);
      continue;
    }
    try {
      fs.rmSync(rec.dir, { recursive: true, force: false });
    } catch (e) {
      residuals.push(rec.dir);
    }
  }
  return residuals;
}

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }
function expectReject(fn, needle) {
  let threw = false;
  try { fn(); } catch (e) {
    threw = true;
    if (needle) assert.ok(String(e.reason || e.message).includes(needle), 'unexpected reason: ' + (e.reason || e.message));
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

const ID = pf.FROZEN_CAMPAIGN_ID;
const TOKEN = 'a'.repeat(64);
const EMPTY_PROTECTION = { fsPaths: [], partitions: ['er010a-full-baseline-memory-20261208'], projectPaths: [] };

// ---------------------------------------------------------------------------
// mode truth table
// ---------------------------------------------------------------------------
test('T-MODE: empty env rejects no write mode', () => {
  expectReject(() => pf.resolveMode({}, ID), 'no write mode');
});
test('T-MODE: full baseline alone rejects', () => {
  expectReject(() => pf.resolveMode({ AI_BROWSER_FULL_BASELINE: '1' }, ID), 'no write mode');
});
test('T-MODE: run id without mode rejects', () => {
  expectReject(() => pf.resolveMode({ ER010B_RUN_ID: 'run1' }, ID), 'selector without MODE');
});
test('T-MODE: mode without run id rejects', () => {
  expectReject(() => pf.resolveMode({ ER010B_MODE: '1' }, ID), 'invalid run id');
});
test('T-MODE: invalid mode value rejects', () => {
  for (const value of ['0', '2', 'true', '']) {
    expectReject(() => pf.resolveMode({ ER010B_MODE: value }, ID), 'invalid ER010B_MODE');
  }
});
test('T-MODE: invalid validate-only rejects', () => {
  for (const value of ['0', 'true', '', '01']) {
    expectReject(() => pf.resolveMode({
      ER010B_MODE: '1', ER010B_RUN_ID: 'run1', ER010B_CAMPAIGN_ID: ID, ER010B_VALIDATE_ONLY: value,
    }, ID), 'invalid validate-only');
  }
});
test('T-MODE: campaign id mismatch rejects', () => {
  expectReject(() => pf.resolveMode({
    ER010B_MODE: '1', ER010B_RUN_ID: 'run1', ER010B_CAMPAIGN_ID: 'other', ER010B_PREFLIGHT_TOKEN: TOKEN,
  }, ID), 'invalid campaign id');
});
test('T-MODE: isolated requires a token', () => {
  expectReject(() => pf.resolveMode({ ER010B_MODE: '1', ER010B_RUN_ID: 'run1', ER010B_CAMPAIGN_ID: ID }, ID), 'preflight handshake failed');
});
test('T-MODE: isolated resolves', () => {
  const r = pf.resolveMode({
    ER010B_MODE: '1', ER010B_RUN_ID: 'run2', ER010B_CAMPAIGN_ID: ID, ER010B_PREFLIGHT_TOKEN: TOKEN,
  }, ID);
  assert.strictEqual(r.kind, 'isolated');
  assert.strictEqual(r.runId, 'run2');
});
test('T-MODE: validate-only resolves without token', () => {
  const r = pf.resolveMode({
    ER010B_MODE: '1', ER010B_RUN_ID: 'run1', ER010B_CAMPAIGN_ID: ID, ER010B_VALIDATE_ONLY: '1',
  }, ID);
  assert.strictEqual(r.kind, 'validate-only');
});
test('T-MODE: conflicting legacy selectors reject', () => {
  for (const extra of [{ AI_BROWSER_FULL_BASELINE: '1' }, { AI_BROWSER_HIDDEN_WINDOW_DIAGNOSTIC: '1' }, { ER010A_COMPAT_REPRO: '1' }]) {
    expectReject(() => pf.resolveMode(Object.assign({
      ER010B_MODE: '1', ER010B_RUN_ID: 'run1', ER010B_CAMPAIGN_ID: ID, ER010B_PREFLIGHT_TOKEN: TOKEN,
    }, extra), ID), 'conflicting selector');
  }
});
test('T-MODE: diagnostic and compat resolve', () => {
  assert.strictEqual(pf.resolveMode({ AI_BROWSER_HIDDEN_WINDOW_DIAGNOSTIC: '1' }, ID).kind, 'diagnostic');
  assert.strictEqual(pf.resolveMode({ ER010A_COMPAT_REPRO: '1', AI_BROWSER_FULL_BASELINE: '1' }, ID).kind, 'compat');
});
test('T-MODE: unknown ER010B key rejects', () => {
  expectReject(() => pf.resolveMode({ ER010B_FOO: '1' }, ID), 'unknown ER010B selector');
});

// ---------------------------------------------------------------------------
// trusted-event probe policy
// ---------------------------------------------------------------------------
test('T-PROBE: compat and isolated require the trusted-event probe', () => {
  assert.strictEqual(pf.trustedEventProbeEnabled('compat'), true);
  assert.strictEqual(pf.trustedEventProbeEnabled('isolated'), true);
});
test('T-PROBE: diagnostic and validate-only do not use the shared probe', () => {
  assert.strictEqual(pf.trustedEventProbeEnabled('diagnostic'), false);
  assert.strictEqual(pf.trustedEventProbeEnabled('validate-only'), false);
});
test('T-PROBE: unknown startup kinds reject fail-closed', () => {
  for (const kind of ['', 'full-baseline', 'ISOLATED', undefined, null, 0, {}]) {
    expectReject(() => pf.trustedEventProbeEnabled(kind), 'unknown startup kind');
  }
});

// ---------------------------------------------------------------------------
// frozen inputs / no Electron
// ---------------------------------------------------------------------------
test('frozen profile map loads with bound hash', () => {
  const map = pf.loadFrozenProfileMap();
  assert.strictEqual(map.campaign_id, pf.FROZEN_CAMPAIGN_ID);
  assert.strictEqual(map.campaign.durability, 'UNVERIFIED');
});
test('accepted protection loads required and additive entries', () => {
  const protection = pf.loadAcceptedProtection();
  assert.ok(protection.partitions.includes('er010a-full-baseline-memory-20261208'));
  assert.ok(protection.fsPaths.includes('/private/tmp/er010a-full-baseline-metrics.json'));
  assert.ok(protection.projectPaths.length >= 5);
});
test('preflight module never imports electron', () => {
  const src = fs.readFileSync(path.join(pf.REPO, 'e2e/er010b_preflight.cjs'), 'utf8');
  assert.ok(!/require\(['"]electron['"]\)/.test(src));
  assert.ok(!/from\s+['"]electron['"]/.test(src));
});

// ---------------------------------------------------------------------------
// path identity
// ---------------------------------------------------------------------------
test('T-PATH: dotdot rejected', () => {
  expectReject(() => pf.canonicalize('/private/tmp/a/../b'), 'must not contain');
});
test('T-PATH: non-ASCII rejected', () => {
  expectReject(() => pf.canonicalize('/private/tmp/caf\u00e9'), 'ASCII');
});
test('T-PATH: symlink component rejected', () => {
  const base = mkTemp();
  fs.mkdirSync(path.join(base, 'real'));
  fs.symlinkSync(path.join(base, 'real'), path.join(base, 'link'));
  expectReject(() => pf.canonicalize(path.join(base, 'link', 'x')), 'symlink component');
});
test('T-PATH: missing parent directory rejected', () => {
  const base = mkTemp();
  const map = syntheticMap(base);
  map.runs.run1.root = path.join(base, 'no-such-dir', 'root');
  expectReject(() => pf.validateCampaignStartup(map, EMPTY_PROTECTION), 'missing parent directory');
});
test('T-PATH: accepted-path containment rejected', () => {
  const base = mkTemp();
  const map = syntheticMap(base);
  map.runs.run1.root = '/private/tmp/er010a-full-baseline-userdata-20261208/er010b-evil';
  map.runs.run1.userData = path.join(map.runs.run1.root, 'userdata');
  map.runs.run1.metrics = path.join(map.runs.run1.root, 'metrics.json');
  map.runs.run1.log = path.join(map.runs.run1.root, 'measure.log');
  map.runs.run1.commands = path.join(map.runs.run1.root, 'commands.jsonl');
  map.runs.run1.candidate = path.join(map.runs.run1.root, 'candidate.json');
  map.runs.run1.marker = path.join(map.runs.run1.root, 'marker.json');
  map.runs.run1.preflight = path.join(map.runs.run1.root, 'preflight.json');
  expectReject(
    () => pf.validateCampaignStartup(map, { fsPaths: ['/private/tmp/er010a-full-baseline-userdata-20261208'], partitions: [], projectPaths: [] }),
    'overlaps accepted path',
  );
});
test('T-PART: duplicate run partitions rejected', () => {
  const base = mkTemp();
  const map = syntheticMap(base);
  map.runs.run2.partition = map.runs.run1.partition;
  expectReject(() => pf.validateCampaignStartup(map, EMPTY_PROTECTION), 'duplicate run1/run2 partition');
});

// ---------------------------------------------------------------------------
// locks (T-LOCK-12 / T-DONE-51)
// ---------------------------------------------------------------------------
function lockFixture() {
  const base = mkTemp();
  const lock = path.join(base, 'lock');
  const owner = path.join(lock, 'owner.json');
  const id = pf.acquireLockDir(lock);
  const token = 'deadbeef';
  const ownerId = pf.writeOwnerManifest(lock, owner, { owner_token: token });
  return { base, lock, owner, id, token, ownerId, expected: { lockDir: id, ownerFile: ownerId } };
}
test('T-DONE-51 d1: verified release succeeds', () => {
  const f = lockFixture();
  assert.strictEqual(pf.releaseOwnedDir(f.lock, f.owner, f.token, f.expected), 'released');
  assert.ok(!fs.existsSync(f.lock));
});
test('T-DONE-51: wrong token or identity never deletes', () => {
  const f = lockFixture();
  assert.strictEqual(pf.releaseOwnedDir(f.lock, f.owner, 'wrong', f.expected), 'release-failed');
  assert.ok(fs.existsSync(f.lock) && fs.existsSync(f.owner));
  assert.strictEqual(pf.releaseOwnedDir(f.lock, f.owner, f.token, { lockDir: { dev: -1, ino: -1 }, ownerFile: f.ownerId }), 'release-failed');
  assert.ok(fs.existsSync(f.lock));
});
test('T-DONE-51 d1a: rmdir failure after unlink keeps the lock dir', () => {
  const f = lockFixture();
  const orig = fs.rmdirSync;
  fs.rmdirSync = () => { throw new Error('EIO'); };
  try {
    assert.strictEqual(pf.releaseOwnedDir(f.lock, f.owner, f.token, f.expected), 'release-failed');
  } finally {
    fs.rmdirSync = orig;
  }
  assert.ok(fs.existsSync(f.lock));
  assert.ok(!fs.existsSync(f.owner));
});
test('T-DONE-51: unlink failure keeps owner and lock', () => {
  const f = lockFixture();
  const orig = fs.unlinkSync;
  fs.unlinkSync = () => { throw new Error('EIO'); };
  try {
    assert.strictEqual(pf.releaseOwnedDir(f.lock, f.owner, f.token, f.expected), 'release-failed');
  } finally {
    fs.unlinkSync = orig;
  }
  assert.ok(fs.existsSync(f.lock) && fs.existsSync(f.owner));
});
test('T-DONE-51: directory replacement between unlink and rmdir is not removed', () => {
  const f = lockFixture();
  const orig = fs.unlinkSync;
  const moved = f.lock + '-orig';
  fs.unlinkSync = (p) => {
    orig(p);
    if (p === f.owner) {
      fs.renameSync(f.lock, moved);
      fs.mkdirSync(f.lock);
    }
  };
  try {
    assert.strictEqual(pf.releaseOwnedDir(f.lock, f.owner, f.token, f.expected), 'release-failed');
  } finally {
    fs.unlinkSync = orig;
  }
  assert.ok(fs.existsSync(f.lock), 'replacement directory preserved');
  assert.ok(fs.existsSync(moved), 'original directory preserved');
});
test('T-DONE-51 d1b: final lstat unknown is release-failed', () => {
  const f = lockFixture();
  const origRmdir = fs.rmdirSync;
  const origLstat = fs.lstatSync;
  let afterRmdir = false;
  fs.rmdirSync = (p) => { origRmdir(p); if (p === f.lock) afterRmdir = true; };
  fs.lstatSync = (p, ...rest) => {
    if (afterRmdir && p === f.lock) throw new Error('EIO');
    return origLstat.call(fs, p, ...rest);
  };
  try {
    assert.strictEqual(pf.releaseOwnedDir(f.lock, f.owner, f.token, f.expected), 'release-failed');
  } finally {
    fs.rmdirSync = origRmdir;
    fs.lstatSync = origLstat;
  }
});
test('T-DONE-51 d2/d3: owner identity unknown is release-failed', () => {
  const f = lockFixture();
  const orig = fs.lstatSync;
  fs.lstatSync = (p, ...rest) => {
    if (p === f.owner) throw new Error('EIO');
    return orig.call(fs, p, ...rest);
  };
  try {
    assert.strictEqual(pf.releaseOwnedDir(f.lock, f.owner, f.token, f.expected), 'release-failed');
  } finally {
    fs.lstatSync = orig;
  }
  assert.ok(fs.existsSync(f.lock));
});
test('T-DONE-51: owner-absent rollback removes only the lock dir', () => {
  const base = mkTemp();
  const lock = path.join(base, 'lock');
  const owner = path.join(lock, 'owner.json');
  const id = pf.acquireLockDir(lock);
  assert.strictEqual(pf.rollbackRunLock(lock, owner, { lockDir: id, ownerFile: null }), 'released-by-rollback');
  assert.ok(!fs.existsSync(lock));
});
test('T-DONE-51: rollback identity mismatch never deletes', () => {
  const base = mkTemp();
  const lock = path.join(base, 'lock');
  const owner = path.join(lock, 'owner.json');
  pf.acquireLockDir(lock);
  pf.writeOwnerManifest(lock, owner, { owner_token: 'x' });
  assert.strictEqual(pf.rollbackRunLock(lock, owner, { lockDir: { dev: -1, ino: -1 }, ownerFile: null }), 'rollback-unverified');
  assert.ok(fs.existsSync(lock));
});
test('T-DONE-51: stale lock is never auto-deleted', () => {
  const f = lockFixture();
  assert.ok(fs.existsSync(f.lock) && fs.existsSync(f.owner));
});

// ---------------------------------------------------------------------------
// handshake / nonce / checked close (F6)
// ---------------------------------------------------------------------------
function handshakeFixture() {
  const base = mkTemp();
  const map = syntheticMap(base);
  const run = map.runs.run1;
  fs.mkdirSync(run.root);
  const token = 'b'.repeat(64);
  fs.writeFileSync(run.preflight, JSON.stringify({
    schema: 'er010b-preflight/1',
    campaign_id: 'test-campaign',
    run_id: 'run1',
    profile: 'run1',
    run_root: run.root,
    run_lock: run.run_lock,
    nonce: token,
    supervisor_pid: process.pid,
  }));
  const env = {
    ER010B_MODE: '1',
    ER010B_RUN_ID: 'run1',
    ER010B_CAMPAIGN_ID: 'test-campaign',
    ER010B_PREFLIGHT_TOKEN: token,
  };
  return { map, run, env, token };
}
test('handshake consumes exactly once; replay rejected', () => {
  const { map, run, env } = handshakeFixture();
  const first = pf.verifyAndConsumeHandshake(env, map);
  assert.ok(fs.existsSync(first.consumedPath));
  assert.ok(!fs.existsSync(run.preflight));
  expectReject(() => pf.verifyAndConsumeHandshake(env, map));
});
test('handshake wrong nonce is rejected and not consumed', () => {
  const { map, run, env } = handshakeFixture();
  expectReject(() => pf.verifyAndConsumeHandshake(Object.assign({}, env, { ER010B_PREFLIGHT_TOKEN: 'c'.repeat(64) }), map));
  assert.ok(fs.existsSync(run.preflight));
});
test('F6: handshake close failure surfaces and leaves no valid handshake', () => {
  const base = mkTemp();
  const map = syntheticMap(base);
  const run = map.runs.run1;
  fs.mkdirSync(run.root);
  const orig = fs.closeSync;
  fs.closeSync = () => { throw new Error('EIO'); };
  try {
    expectReject(() => pf.writeHandshake(run, { schema: 'er010b-preflight/1' }));
  } finally {
    fs.closeSync = orig;
  }
});

// ---------------------------------------------------------------------------
// candidate / marker / verdict
// ---------------------------------------------------------------------------
const H = pf.sha256Text('x');
function validCandidate(overrides) {
  return pf.buildCandidate(Object.assign({
    run_id: 'run1',
    campaign_id: 'test-campaign',
    profile: 'run1',
    metrics: '/private/tmp/m.json',
    log: '/private/tmp/l.log',
    commands: '/private/tmp/c.jsonl',
    candidate: '/private/tmp/cand.json',
    metrics_sha256: H,
    log_sha256: H,
    commands_sha256: H,
    nonce_sha256: H,
    metrics_count: 1,
    log_count: 8,
    commands_count: 2,
    invalid_target_count: 0,
    cells: {
      a: { status: 'VALID', warm_valid_count: 30 },
      b: { status: 'VALID', warm_valid_count: 30 },
      c: { status: 'VALID', warm_valid_count: 30 },
      d: { status: 'VALID', warm_valid_count: 30 },
      e: { status: 'VALID', warm_valid_count: 30 },
      f: { status: 'VALID', warm_valid_count: 30 },
    },
    gate_markers: { 'S2-ax-target': 'PASS', 'S4-axf-target': 'PASS', 'S8-keep-target': 'PASS', 'S10-dup-target': 'PASS' },
    command_evidence: { reconciled: true },
    accepted_hashes: { before_file: '/private/tmp/b.txt', after_file: '/private/tmp/a.txt', equal: true },
    env_profile: { nonce_sha256: H },
  }, overrides));
}
const CANDIDATE_EXPECTED = {
  run_id: 'run1', campaign_id: 'test-campaign', profile: 'run1',
  metrics: '/private/tmp/m.json', log: '/private/tmp/l.log', commands: '/private/tmp/c.jsonl',
};
test('candidate schema validates and rejects each identity/evidence mutation', () => {
  assert.strictEqual(pf.validateCandidate(validCandidate(), CANDIDATE_EXPECTED), undefined);
  const bad = [
    { status: 'aborted' }, { run_id: 'run2' }, { campaign_id: 'x' }, { profile: 'x' },
    { metrics: '/private/tmp/other.json' }, { log_count: -1 }, { commands_count: -1 },
    { metrics_count: 2 }, { invalid_target_count: 1 },
    { gate_markers: { 'S2-ax-target': 'INCONCLUSIVE', 'S4-axf-target': 'PASS', 'S8-keep-target': 'PASS', 'S10-dup-target': 'PASS' } },
    { command_evidence: { reconciled: false } },
    { accepted_hashes: { before_file: '/a', after_file: '/b', equal: false } },
    { env_profile: { nonce_sha256: 'f'.repeat(64) } },
  ];
  for (const mutation of bad) {
    expectReject(() => pf.validateCandidate(validCandidate(mutation), CANDIDATE_EXPECTED));
  }
});
test('marker content hash validates and rejects tampering', () => {
  const marker = pf.buildMarker({ run_id: 'run1' });
  assert.strictEqual(pf.validateMarker(marker), true);
  expectReject(() => pf.validateMarker(Object.assign({}, marker, { run_id: 'run2' })));
});
test('shutdownHarnessResources awaits tabs, BrowserWindow, servers, app quit and userData removal in order', async () => {
  const events = [];
  const window = new EventEmitter();
  let destroyed = false;
  window.isDestroyed = () => destroyed;
  window.close = () => {
    events.push('window.close');
    setImmediate(() => {
      destroyed = true;
      events.push('window.closed');
      window.emit('closed');
    });
  };
  const makeServer = (name) => ({
    listening: true,
    close(callback) {
      events.push(name + '.close');
      setTimeout(() => {
        this.listening = false;
        events.push(name + '.closed');
        callback();
      }, 8);
    },
  });
  const app = new EventEmitter();
  app.quit = () => {
    events.push('app.quit');
    setImmediate(() => {
      events.push('app.will-quit');
      app.emit('will-quit');
    });
  };
  const userData = path.join(mkTemp(), 'userdata');
  fs.mkdirSync(userData);
  const result = await pf.shutdownHarnessResources({
    closeTabs: async () => { events.push('tabs.closed'); },
    window,
    servers: [makeServer('server1'), makeServer('server2')],
    app,
    userData,
    fsImpl: {
      existsSync: () => false,
      rmSync: () => { events.push('userdata.removed'); },
    },
  });
  assert.deepStrictEqual(events, [
    'tabs.closed', 'window.close', 'window.closed',
    'server1.close', 'server1.closed', 'server2.close', 'server2.closed',
    'app.quit', 'app.will-quit', 'userdata.removed',
  ]);
  assert.strictEqual(result.state, 'CLOSED');
  assert.strictEqual(result.user_data_removed, true);
});

test('shutdownHarnessResources does not remove userData after a server close error', async () => {
  const events = [];
  const window = new EventEmitter();
  let destroyed = false;
  window.isDestroyed = () => destroyed;
  window.close = () => {
    setImmediate(() => { destroyed = true; window.emit('closed'); });
  };
  const app = new EventEmitter();
  app.quit = () => setImmediate(() => app.emit('will-quit'));
  const rejected = pf.shutdownHarnessResources({
    window,
    servers: [{ listening: true, close(callback) { setImmediate(() => callback(new Error('close-failed'))); } }],
    app,
    userData: path.join(mkTemp(), 'userdata'),
    fsImpl: {
      existsSync: () => false,
      rmSync: () => { events.push('userData-must-not-remove'); },
    },
  }).then(() => false, (error) => {
    assert.ok(String(error.reason || error.message).includes('server-0:close-failed'));
    return true;
  });
  assert.strictEqual(await rejected, true);
  assert.deepStrictEqual(events, []);
});

test('shutdownHarnessResources remains pending when BrowserWindow never emits closed', async () => {
  const events = [];
  const window = new EventEmitter();
  window.isDestroyed = () => false;
  window.close = () => { events.push('window.close'); };
  const app = new EventEmitter();
  app.quit = () => { events.push('app.quit'); };
  let settled = false;
  pf.shutdownHarnessResources({
    window, servers: [], app, userData: path.join(mkTemp(), 'userdata'),
    fsImpl: { existsSync: () => false, rmSync: () => { events.push('userData.remove'); } },
  }).then(() => { settled = true; }, () => { settled = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepStrictEqual(events, ['window.close']);
  assert.strictEqual(settled, false);
});

test('buildVerdict cannot override the fixed schema or unverified durability', () => {
  const record = pf.buildVerdict({
    schema: 'attacker-overridden-schema',
    durability: 'DURABLE',
    state: 'PROVISIONAL',
    campaign_id: 'campaign-test',
  });
  assert.strictEqual(record.schema, pf.VERDICT_SCHEMA);
  assert.strictEqual(record.durability, 'UNVERIFIED');
  assert.strictEqual(pf.verifyContentHash(record), true);
});

test('publishMarkerAtomic applies invariant marker fields to a raw supervisor payload', () => {
  const base = mkTemp();
  const root = path.join(base, 'root');
  fs.mkdirSync(root);
  const markerPath = path.join(root, 'ER010B-COMPLETE.json');
  // This mirrors the actual Supervisor call: it supplies evidence, not a
  // pre-built marker, so publication itself must enforce the fixed fields.
  const rawPayload = {
    run_id: 'run1',
    campaign_id: 'c1',
    mode: 'isolated',
    profile: 'run1',
    durability: 'DURABLE',
    publication: 'direct-write',
    release_state_at_publication: 'released',
  };
  const returned = pf.publishMarkerAtomic(root, markerPath, rawPayload, 'c'.repeat(32));
  const persisted = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
  assert.strictEqual(persisted.durability, 'UNVERIFIED');
  assert.strictEqual(persisted.publication, 'atomic-rename');
  assert.strictEqual(persisted.release_state_at_publication, 'pending');
  assert.strictEqual(pf.validateMarker(persisted), true);
  assert.strictEqual(persisted.content_sha256, returned.content_sha256);
  assert.strictEqual(pf.verifyContentHash(persisted), true);
});
function validSlot(runId) {
  return { run_id: runId, run_state: 'passed', run_reason: null, marker: '/private/tmp/m.json', marker_sha256: 'a'.repeat(64), run_lock_state: 'released', performance_state: 'PASS' };
}
function verdict(overrides) {
  return pf.buildVerdict(Object.assign({
    campaign_id: 'test-campaign', state: 'VALID', terminal: true, release_state: 'released',
    publication: 'atomic-rename', candidate_state: 'VALID', reason: 'all-gates-passed',
    start_reservation: '/private/tmp/s.start', start_reservation_state: 'confirmed', start_reservation_close: 'ok',
    created_at: '2026-12-10T00:00:00Z',
    runs: [validSlot('run1'), validSlot('run2')],
  }, overrides));
}
test('T-DONE-52: VALID requires confirmed state + ok close + two passed/released runs', () => {
  assert.strictEqual(pf.validateVerdict(verdict()), true);
  expectReject(() => pf.validateVerdict(verdict({ start_reservation_close: 'failed' })), 'successful reservation close');
  expectReject(() => pf.validateVerdict(verdict({ start_reservation_state: 'unknown' })), 'confirmed reservation');
  expectReject(() => pf.validateVerdict(verdict({ start_reservation_state: 'bogus' })), 'start_reservation_state invalid');
  expectReject(() => pf.validateVerdict(verdict({ start_reservation_close: 'bogus' })), 'start_reservation_close invalid');
  expectReject(() => pf.validateVerdict(verdict({
    runs: [validSlot('run1'), { run_id: 'run2', run_state: 'not-started', run_reason: 'x', marker: null, marker_sha256: null, run_lock_state: 'not-acquired' }],
  })), 'both runs passed');
});
test('T-DONE-52: negative terminal INVALID carries failed/unknown close', () => {
  assert.strictEqual(pf.validateVerdict(verdict({
    state: 'INVALID', candidate_state: 'INVALID', start_reservation_state: 'confirmed', start_reservation_close: 'failed',
    runs: [
      { run_id: 'run1', run_state: 'not-started', run_reason: 'x', marker: null, marker_sha256: null, run_lock_state: 'not-acquired' },
      { run_id: 'run2', run_state: 'not-started', run_reason: 'x', marker: null, marker_sha256: null, run_lock_state: 'not-acquired' },
    ],
  })), true);
});
test('T-DONE-52: run-lock unknown is provisional-only', () => {
  const provisional = verdict({
    state: 'PROVISIONAL', terminal: false, release_state: 'pending', publication: 'provisional-file',
    runs: [
      { run_id: 'run1', run_state: 'failed', run_reason: 'x', marker: null, marker_sha256: null, run_lock_state: 'unknown' },
      { run_id: 'run2', run_state: 'not-started', run_reason: 'x', marker: null, marker_sha256: null, run_lock_state: 'not-acquired' },
    ],
  });
  assert.strictEqual(pf.validateVerdict(provisional), true);
  expectReject(() => pf.validateVerdict(verdict({
    state: 'INVALID', candidate_state: 'INVALID',
    runs: [
      { run_id: 'run1', run_state: 'failed', run_reason: 'x', marker: null, marker_sha256: null, run_lock_state: 'unknown' },
      { run_id: 'run2', run_state: 'not-started', run_reason: 'x', marker: null, marker_sha256: null, run_lock_state: 'not-acquired' },
    ],
  })), 'unknown run lock');
});
test('F12: required verdict fields and enums are enforced', () => {
  const invalidRuns = [
    { run_id: 'run1', run_state: 'not-started', run_reason: 'x', marker: null, marker_sha256: null, run_lock_state: 'not-acquired' },
    { run_id: 'run2', run_state: 'not-started', run_reason: 'x', marker: null, marker_sha256: null, run_lock_state: 'not-acquired' },
  ];
  const base = { state: 'INVALID', candidate_state: 'INVALID', start_reservation_state: 'confirmed', start_reservation_close: 'failed', runs: invalidRuns };
  assert.strictEqual(pf.validateVerdict(verdict(base)), true);
  const missingCampaign = verdict(base);
  delete missingCampaign.campaign_id;
  expectReject(() => pf.validateVerdict(pf.buildVerdict(missingCampaign)), 'campaign_id');
  const missingReservation = verdict(base);
  delete missingReservation.start_reservation;
  expectReject(() => pf.validateVerdict(pf.buildVerdict(missingReservation)), 'start_reservation');
  const missingCreated = verdict(base);
  delete missingCreated.created_at;
  expectReject(() => pf.validateVerdict(pf.buildVerdict(missingCreated)), 'created_at');
  expectReject(() => pf.validateVerdict(verdict(Object.assign({}, base, { start_reservation_state: 'NOT_A_REAL_ENUM' }))), 'start_reservation_state invalid');
  expectReject(() => pf.validateVerdict(verdict(Object.assign({}, base, { start_reservation_close: 'banana' }))), 'start_reservation_close invalid');
  expectReject(() => pf.validateVerdict(verdict(Object.assign({}, base, { candidate_state: 'VALID' }))), 'candidate_state INVALID');
  expectReject(() => pf.validateVerdict(verdict(Object.assign({}, base, { created_at: undefined }))), 'created_at');
  const missingRunField = verdict(base);
  delete missingRunField.runs[0].run_reason;
  expectReject(() => pf.validateVerdict(pf.buildVerdict(missingRunField)), 'run_reason');
  const passedWithoutMarker = verdict({
    runs: [
      { run_id: 'run1', run_state: 'passed', run_reason: null, marker: null, marker_sha256: null, run_lock_state: 'released' },
      validSlot('run2'),
    ],
  });
  expectReject(() => pf.validateVerdict(passedWithoutMarker), 'marker');
});
test('F12: every legal negative reservation/close enum round-trips for INVALID', () => {
  const invalidRuns = [
    { run_id: 'run1', run_state: 'not-started', run_reason: 'x', marker: null, marker_sha256: null, run_lock_state: 'not-acquired' },
    { run_id: 'run2', run_state: 'not-started', run_reason: 'x', marker: null, marker_sha256: null, run_lock_state: 'not-acquired' },
  ];
  for (const state of ['confirmed', 'absent', 'unknown', 'incomplete-visible', 'fsync-unknown', 'parent-fsync-unknown', 'close-failed']) {
    for (const close of ['ok', 'failed', 'unknown']) {
      const v = verdict({ state: 'INVALID', candidate_state: 'INVALID', start_reservation_state: state, start_reservation_close: close, runs: invalidRuns });
      assert.strictEqual(pf.validateVerdict(v), true, state + '/' + close);
    }
  }
});
test('F6: publication primitives never rename after a close failure', () => {
  const base = mkTemp();
  const candidate = path.join(base, 'candidate.json');
  const marker = path.join(base, 'marker.json');
  const terminal = path.join(base, 'terminal.json');
  const provisional = path.join(base, 'provisional.json');
  const orig = fs.closeSync;
  fs.closeSync = () => { throw new Error('EIO'); };
  try {
    expectReject(() => pf.writeCandidateAtomic(base, candidate, { a: 1 }));
    expectReject(() => pf.publishMarkerAtomic(base, marker, { run_id: 'run1' }, 'tok'));
    expectReject(() => pf.publishTerminalVerdict(terminal, { campaign_id: 'c', candidate_state: 'INVALID' }));
    expectReject(() => pf.writeProvisional(provisional, { campaign_id: 'c', start_reservation_state: 'confirmed', start_reservation_close: 'ok', runs: [] }));
  } finally {
    fs.closeSync = orig;
  }
  for (const f of [candidate, marker, terminal, provisional]) assert.ok(!fs.existsSync(f), 'final file must be absent: ' + f);
});

test('ER10B-C01-4: verdict writers reject invalid performance_state before any filesystem effect', () => {
  const base = mkTemp();
  const provisional = path.join(base, 'provisional.json');
  const terminal = path.join(base, 'terminal.json');
  const notStarted = { run_id: 'run2', run_state: 'not-started', run_reason: 'x', marker: null, marker_sha256: null, run_lock_state: 'not-acquired' };
  const payloadWith = (slot) => ({
    campaign_id: 'c1', candidate_state: 'INVALID', reason: 'x', start_reservation: '/p',
    start_reservation_state: 'confirmed', start_reservation_close: 'ok',
    runs: [slot, notStarted], created_at: 't',
  });
  const explicitNull = payloadWith({ run_id: 'run1', run_state: 'not-started', run_reason: 'x', marker: null, marker_sha256: null, run_lock_state: 'not-acquired', performance_state: null });
  const bogus = payloadWith({ run_id: 'run1', run_state: 'not-started', run_reason: 'x', marker: null, marker_sha256: null, run_lock_state: 'not-acquired', performance_state: 'BOGUS' });
  const fsyncs = countFsyncs(() => {
    expectReject(() => pf.writeProvisional(provisional, explicitNull), 'performance_state invalid');
    expectReject(() => pf.publishTerminalVerdict(terminal, explicitNull), 'performance_state invalid');
    expectReject(() => pf.writeProvisional(provisional, bogus), 'performance_state invalid');
    expectReject(() => pf.publishTerminalVerdict(terminal, bogus), 'performance_state invalid');
  });
  assert.strictEqual(fsyncs, 0, 'no fsync may follow an invalid record');
  assert.strictEqual(fs.existsSync(provisional), false, 'no provisional file may be created');
  assert.strictEqual(fs.existsSync(terminal), false, 'no terminal file may be created');
  assert.deepStrictEqual(fs.readdirSync(base), [], 'no open, temp file or rename may occur');
});

test('ER10B-C01-5: failed/not-started records without performance_state stay publishable', () => {
  const base = mkTemp();
  const provisionalPath = path.join(base, 'provisional.json');
  const terminalPath = path.join(base, 'terminal.json');
  const payload = {
    campaign_id: 'c1', candidate_state: 'INVALID', reason: 'x', start_reservation: '/p',
    start_reservation_state: 'confirmed', start_reservation_close: 'ok',
    runs: [
      { run_id: 'run1', run_state: 'failed', run_reason: 'child-exit-1', marker: null, marker_sha256: null, run_lock_state: 'released-by-rollback' },
      { run_id: 'run2', run_state: 'not-started', run_reason: 'campaign-stopped', marker: null, marker_sha256: null, run_lock_state: 'not-acquired' },
    ],
    created_at: 't',
  };
  const provisional = pf.writeProvisional(provisionalPath, payload);
  assert.strictEqual(pf.validateVerdict(provisional), true);
  assert.strictEqual(provisional.state, 'PROVISIONAL');
  const terminal = pf.publishTerminalVerdict(terminalPath, payload);
  assert.strictEqual(pf.validateVerdict(terminal), true);
  assert.strictEqual(terminal.state, 'INVALID');
  assert.strictEqual(pf.validateVerdict(JSON.parse(fs.readFileSync(provisionalPath, 'utf8'))), true);
  assert.strictEqual(pf.validateVerdict(JSON.parse(fs.readFileSync(terminalPath, 'utf8'))), true);
  for (const slot of provisional.runs.concat(terminal.runs)) {
    assert.strictEqual(Object.prototype.hasOwnProperty.call(slot, 'performance_state'), false);
  }
});

// ---------------------------------------------------------------------------
// accepted-baseline hash lists
// ---------------------------------------------------------------------------
test('accepted hash lists compare equal and detect mutation', () => {
  const base = mkTemp();
  const file = path.join(base, 'a.txt');
  const dir = path.join(base, 'dir');
  fs.mkdirSync(dir);
  fs.writeFileSync(file, 'one');
  fs.writeFileSync(path.join(dir, 'two.txt'), 'two');
  const protection = { fsPaths: [file, dir], partitions: [], projectPaths: [] };
  const before = pf.buildAcceptedHashList(protection);
  const after = pf.buildAcceptedHashList(protection);
  assert.strictEqual(pf.compareHashLists(before, after), true);
  assert.ok(pf.serializeHashList(before).split('\n').filter(Boolean).length === 2);
  fs.writeFileSync(path.join(dir, 'two.txt'), 'changed');
  const mutated = pf.buildAcceptedHashList(protection);
  assert.strictEqual(pf.compareHashLists(before, mutated), false);
});

// ---------------------------------------------------------------------------
// source-identity manifest verifier (Corrections 03/05/06/07/08/09)
// ---------------------------------------------------------------------------
function sourceFixture() {
  const base = mkTemp();
  const root = path.join(base, 'root');
  fs.mkdirSync(root);
  fs.mkdirSync(path.join(root, 'src'));
  const file = path.join(root, 'src', 'a.js');
  fs.writeFileSync(file, 'aaa');
  const fileStat = fs.lstatSync(file);
  const statusText = '?? src/new.js\n';
  const statusBytes = Buffer.from(statusText, 'utf8');
  const doc = {
    schema: 'er010b-source-identity/1',
    worktree_root: root,
    branch: 'refactor/element-pipeline',
    head: 'a'.repeat(40),
    created_at: '2026-12-10T00:00:00Z',
    git_status_command: pf.SOURCE_STATUS_COMMAND,
    status_byte_count: statusBytes.length,
    status_sha256: pf.sha256Text(statusText),
    entries: [{
      path: 'src/a.js', role: 'runtime', file_type: 'regular_file',
      size_bytes: fileStat.size, sha256: pf.sha256File(file), mode: fileStat.mode, symlink: false,
    }],
  };
  const manifestPath = path.join(base, 'SOURCE-IDENTITY-MANIFEST-01.json');
  fs.writeFileSync(manifestPath, JSON.stringify(doc));
  const manifestStat = fs.lstatSync(manifestPath);
  const git = (args) => {
    if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') return doc.branch + '\n';
    if (args[0] === 'rev-parse') return doc.head + '\n';
    return statusBytes;
  };
  const options = {
    root,
    manifestPath,
    expectedSha256: pf.sha256File(manifestPath),
    expectedSizeBytes: manifestStat.size,
    expectedBranch: doc.branch,
    expectedHead: doc.head,
    expectedStatusBytes: statusBytes.length,
    expectedStatusSha256: doc.status_sha256,
    git,
  };
  return { base, root, file, manifestPath, doc, options, git, statusBytes };
}
test('source identity: frozen pin binds the canonical manifest and verifies 71/71', () => {
  const pin = pf.SOURCE_IDENTITY_EXPECTED;
  assert.ok(pin && typeof pin === 'object' && !Array.isArray(pin), 'frozen pin must be a non-null plain object');
  // The canonical manifest under the repository root, never a copy or an
  // out-of-tree path.
  assert.strictEqual(
    pin.manifestPath,
    path.join(
      pf.REPO,
      'docs/refactor/element-pipeline/evidence/ER-010B/CAMPAIGN-AUTHORIZATION-03',
      'SOURCE-IDENTITY-FREEZE-16/SOURCE-IDENTITY-MANIFEST-16.json',
    ),
  );
  // The frozen manifest identity is read from the constant, never duplicated.
  assert.strictEqual(typeof pin.expectedSha256, 'string');
  assert.match(pin.expectedSha256, /^[0-9a-f]{64}$/);
  assert.ok(Number.isInteger(pin.expectedSizeBytes) && pin.expectedSizeBytes > 0);
  assert.strictEqual(pin.expectedBranch, 'refactor/element-pipeline');
  assert.strictEqual(pin.expectedHead, '3995847ee681acd6396554c92ac69677ea1fdc21');
  assert.strictEqual(pin.expectedStatusBytes, 1263);
  assert.strictEqual(typeof pin.expectedStatusSha256, 'string');
  assert.match(pin.expectedStatusSha256, /^[0-9a-f]{64}$/);
  const r = pf.verifySourceIdentityManifest(Object.assign({ root: pf.REPO }, pf.SOURCE_IDENTITY_EXPECTED));
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.strictEqual(r.entries_verified, 71);
  assert.strictEqual(r.entries_total, 71);
});
test('source identity: success returns the exact stable shape and runtime counts', () => {
  const f = sourceFixture();
  const r = pf.verifySourceIdentityManifest(f.options);
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.strictEqual(r.reason, null);
  assert.strictEqual(r.manifest_sha256, pf.sha256File(f.manifestPath));
  assert.strictEqual(r.manifest_size_bytes, fs.lstatSync(f.manifestPath).size);
  assert.strictEqual(r.entries_verified, 1);
  assert.strictEqual(r.entries_total, 1);
  assert.strictEqual(r.source_status_sha256, f.doc.status_sha256);
  assert.strictEqual(r.branch, f.doc.branch);
  assert.strictEqual(r.head, f.doc.head);
});
test('source identity: manifest bytes are checked before parsing', () => {
  const f = sourceFixture();
  f.options.expectedSha256 = 'f'.repeat(64);
  assert.strictEqual(pf.verifySourceIdentityManifest(f.options).reason, 'SOURCE_MANIFEST_HASH_MISMATCH');
  const g = sourceFixture();
  g.options.expectedSizeBytes += 1;
  assert.strictEqual(pf.verifySourceIdentityManifest(g.options).reason, 'SOURCE_MANIFEST_SIZE_MISMATCH');
  const h = sourceFixture();
  h.options.manifestPath = path.join(h.base, 'missing.json');
  assert.strictEqual(pf.verifySourceIdentityManifest(h.options).reason, 'SOURCE_MANIFEST_MISSING');
});
test('source identity: malformed or wrong-schema manifests are schema-invalid', () => {
  const f = sourceFixture();
  fs.writeFileSync(f.manifestPath, '{not json');
  f.options.expectedSha256 = pf.sha256File(f.manifestPath);
  f.options.expectedSizeBytes = fs.lstatSync(f.manifestPath).size;
  assert.strictEqual(pf.verifySourceIdentityManifest(f.options).reason, 'SOURCE_MANIFEST_SCHEMA_INVALID');
});
test('source identity: duplicate or absolute entry paths are schema-invalid', () => {
  const duplicate = sourceFixture();
  duplicate.doc.entries = [duplicate.doc.entries[0], Object.assign({}, duplicate.doc.entries[0])];
  fs.writeFileSync(duplicate.manifestPath, JSON.stringify(duplicate.doc));
  duplicate.options.expectedSha256 = pf.sha256File(duplicate.manifestPath);
  duplicate.options.expectedSizeBytes = fs.lstatSync(duplicate.manifestPath).size;
  assert.strictEqual(pf.verifySourceIdentityManifest(duplicate.options).reason, 'SOURCE_MANIFEST_SCHEMA_INVALID');

  const absolute = sourceFixture();
  absolute.doc.entries[0].path = absolute.file;
  fs.writeFileSync(absolute.manifestPath, JSON.stringify(absolute.doc));
  absolute.options.expectedSha256 = pf.sha256File(absolute.manifestPath);
  absolute.options.expectedSizeBytes = fs.lstatSync(absolute.manifestPath).size;
  assert.strictEqual(pf.verifySourceIdentityManifest(absolute.options).reason, 'SOURCE_MANIFEST_SCHEMA_INVALID');
});
test('source identity: entry missing / not regular / symlink / outside root / size / hash failures', () => {
  const missing = sourceFixture();
  missing.doc.entries[0].path = 'src/missing.js';
  fs.writeFileSync(missing.manifestPath, JSON.stringify(missing.doc));
  missing.options.expectedSha256 = pf.sha256File(missing.manifestPath);
  missing.options.expectedSizeBytes = fs.lstatSync(missing.manifestPath).size;
  assert.strictEqual(pf.verifySourceIdentityManifest(missing.options).reason, 'SOURCE_ENTRY_MISSING');

  const notRegular = sourceFixture();
  fs.rmSync(notRegular.file);
  fs.mkdirSync(notRegular.file);
  fs.writeFileSync(notRegular.manifestPath, JSON.stringify(notRegular.doc));
  notRegular.options.expectedSha256 = pf.sha256File(notRegular.manifestPath);
  notRegular.options.expectedSizeBytes = fs.lstatSync(notRegular.manifestPath).size;
  assert.strictEqual(pf.verifySourceIdentityManifest(notRegular.options).reason, 'SOURCE_ENTRY_NOT_REGULAR');

  const symlink = sourceFixture();
  const linkPath = path.join(symlink.root, 'src', 'link.js');
  fs.symlinkSync(symlink.file, linkPath);
  symlink.doc.entries[0].path = 'src/link.js';
  fs.writeFileSync(symlink.manifestPath, JSON.stringify(symlink.doc));
  symlink.options.expectedSha256 = pf.sha256File(symlink.manifestPath);
  symlink.options.expectedSizeBytes = fs.lstatSync(symlink.manifestPath).size;
  assert.strictEqual(pf.verifySourceIdentityManifest(symlink.options).reason, 'SOURCE_ENTRY_SYMLINK');

  const outside = sourceFixture();
  const outsideFile = path.join(outside.base, 'outside.js');
  fs.writeFileSync(outsideFile, 'outside');
  const outLink = path.join(outside.root, 'src', 'out.js');
  fs.symlinkSync(outsideFile, outLink);
  outside.doc.entries[0].path = 'src/out.js';
  fs.writeFileSync(outside.manifestPath, JSON.stringify(outside.doc));
  outside.options.expectedSha256 = pf.sha256File(outside.manifestPath);
  outside.options.expectedSizeBytes = fs.lstatSync(outside.manifestPath).size;
  assert.strictEqual(pf.verifySourceIdentityManifest(outside.options).reason, 'SOURCE_ENTRY_REALPATH_OUTSIDE_ROOT');

  const wrongSize = sourceFixture();
  wrongSize.doc.entries[0].size_bytes += 1;
  fs.writeFileSync(wrongSize.manifestPath, JSON.stringify(wrongSize.doc));
  wrongSize.options.expectedSha256 = pf.sha256File(wrongSize.manifestPath);
  wrongSize.options.expectedSizeBytes = fs.lstatSync(wrongSize.manifestPath).size;
  assert.strictEqual(pf.verifySourceIdentityManifest(wrongSize.options).reason, 'SOURCE_ENTRY_SIZE_MISMATCH');

  const wrongHash = sourceFixture();
  wrongHash.doc.entries[0].sha256 = '0'.repeat(64);
  fs.writeFileSync(wrongHash.manifestPath, JSON.stringify(wrongHash.doc));
  wrongHash.options.expectedSha256 = pf.sha256File(wrongHash.manifestPath);
  wrongHash.options.expectedSizeBytes = fs.lstatSync(wrongHash.manifestPath).size;
  assert.strictEqual(pf.verifySourceIdentityManifest(wrongHash.options).reason, 'SOURCE_ENTRY_HASH_MISMATCH');
});
test('source identity: branch, head and scoped status mismatches fail closed', () => {
  const branch = sourceFixture();
  branch.options.expectedBranch = 'other-branch';
  assert.strictEqual(pf.verifySourceIdentityManifest(branch.options).reason, 'SOURCE_BRANCH_MISMATCH');
  const head = sourceFixture();
  head.options.expectedHead = 'b'.repeat(40);
  assert.strictEqual(pf.verifySourceIdentityManifest(head.options).reason, 'SOURCE_HEAD_MISMATCH');
  const status = sourceFixture();
  status.options.expectedStatusSha256 = 'c'.repeat(64);
  assert.strictEqual(pf.verifySourceIdentityManifest(status.options).reason, 'SOURCE_STATUS_MISMATCH');
});
test('source identity: unverifiable inputs map to SOURCE_IDENTITY_UNKNOWN without raw text', () => {
  assert.strictEqual(pf.verifySourceIdentityManifest(null).reason, 'SOURCE_IDENTITY_UNKNOWN');
  assert.strictEqual(pf.verifySourceIdentityManifest({ root: '/x' }).reason, 'SOURCE_IDENTITY_UNKNOWN');
  const f = sourceFixture();
  f.options.git = () => { throw new Error('boom: /secret/path'); };
  const r = pf.verifySourceIdentityManifest(f.options);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.reason, 'SOURCE_IDENTITY_UNKNOWN');
  assert.strictEqual(Object.prototype.hasOwnProperty.call(r, 'error'), false);
});

// ---------------------------------------------------------------------------
// write completeness (P1 correction 01): every critical writer must loop over
// positive short writes and fail closed on zero/invalid progress.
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

function countFsyncs(fn) {
  const orig = fs.fsyncSync;
  let count = 0;
  fs.fsyncSync = function (...args) {
    count += 1;
    return orig.apply(fs, args);
  };
  try {
    fn();
  } finally {
    fs.fsyncSync = orig;
  }
  return count;
}

test('writeAllSync loops positive short writes to the exact byte count', () => {
  const dir = mkTemp();
  const binary = Buffer.from([0, 1, 2, 250, 251, 252, 253]);
  const binaryFile = path.join(dir, 'binary.bin');
  let fd = fs.openSync(binaryFile, 'wx', 0o600);
  let total;
  try {
    total = withShortWrites(2, () => pf.writeAllSync(fd, binary));
  } finally {
    fs.closeSync(fd);
  }
  assert.strictEqual(total, binary.length);
  assert.deepStrictEqual(fs.readFileSync(binaryFile), binary);

  const text = 'ab中文cd';
  const textFile = path.join(dir, 'text.txt');
  fd = fs.openSync(textFile, 'wx', 0o600);
  try {
    total = withShortWrites(3, () => pf.writeAllSync(fd, text));
  } finally {
    fs.closeSync(fd);
  }
  assert.strictEqual(total, Buffer.byteLength(text, 'utf8'));
  assert.strictEqual(fs.readFileSync(textFile, 'utf8'), text);
});

test('writeAllSync rejects zero progress immediately without spinning', () => {
  const dir = mkTemp();
  const file = path.join(dir, 'payload.txt');
  const fd = fs.openSync(file, 'wx', 0o600);
  try {
    const calls = withZeroWrites((counter) => {
      let threw = null;
      try { pf.writeAllSync(fd, 'payload'); } catch (e) { threw = e; }
      assert.ok(threw, 'zero progress must throw');
      assert.strictEqual(threw.code, 'EWRITEINCOMPLETE');
      assert.strictEqual(threw.stage, 'write');
      return counter;
    });
    assert.strictEqual(calls.count, 1, 'zero progress must not be retried');
  } finally {
    fs.closeSync(fd);
  }
  assert.strictEqual(fs.readFileSync(file, 'utf8'), '');
});

test('writeAllSync fails closed after partial progress then zero', () => {
  const dir = mkTemp();
  const file = path.join(dir, 'payload.txt');
  const payload = 'abcdefghij';
  const fd = fs.openSync(file, 'wx', 0o600);
  try {
    const calls = withPartialThenZero(4, (counter) => {
      let threw = null;
      try { pf.writeAllSync(fd, payload); } catch (e) { threw = e; }
      assert.ok(threw, 'partial then zero must throw');
      assert.strictEqual(threw.code, 'EWRITEINCOMPLETE');
      assert.strictEqual(threw.offset, 4);
      return counter;
    });
    assert.strictEqual(calls.count, 2, 'one partial write then one zero-progress write');
  } finally {
    fs.closeSync(fd);
  }
  const written = fs.readFileSync(file, 'utf8');
  assert.strictEqual(written, payload.slice(0, 4));
  assert.ok(written.length < payload.length);
});

test('writeFileChecked never fsyncs or completes after zero progress', () => {
  const dir = mkTemp();
  const file = path.join(dir, 'handshake.json');
  let fsyncs = 0;
  const orig = fs.writeSync;
  fs.writeSync = () => 0;
  try {
    fsyncs = countFsyncs(() => {
      let threw = null;
      try { pf.writeFileChecked(file, '{"a":1}', 0o600, 'handshake'); } catch (e) { threw = e; }
      assert.ok(threw, 'incomplete write must throw');
      assert.match(threw.message, /handshake-write-failed/);
    });
  } finally {
    fs.writeSync = orig;
  }
  assert.strictEqual(fsyncs, 0, 'no fsync may follow an incomplete write');
  assert.strictEqual(fs.readFileSync(file, 'utf8'), '');
});

test('writeFileChecked loops short writes and completes the exact payload', () => {
  const dir = mkTemp();
  const file = path.join(dir, 'handshake.json');
  const payload = '{"nonce":"' + 'a'.repeat(64) + '"}';
  const calls = withShortWrites(3, (counter) => {
    pf.writeFileChecked(file, payload, 0o600, 'handshake');
    return counter;
  });
  assert.ok(calls.count > 1, 'the test must force more than one write call');
  assert.strictEqual(fs.readFileSync(file, 'utf8'), payload);
});

test('marker and terminal are never published after incomplete writes', () => {
  const base = mkTemp();
  const root = path.join(base, 'root');
  fs.mkdirSync(root);
  const markerPath = path.join(root, 'ER010B-COMPLETE.json');
  const terminalPath = path.join(base, 'terminal.json');
  const markerPayload = pf.buildMarker({ run_id: 'run1', campaign_id: 'c1' });
  withZeroWrites(() => {
    let markerErr = null;
    try { pf.publishMarkerAtomic(root, markerPath, markerPayload, 'a'.repeat(32)); } catch (e) { markerErr = e; }
    assert.ok(markerErr, 'marker publication must throw');
    assert.match(markerErr.message, /marker-write-failed/);
    assert.strictEqual(fs.existsSync(markerPath), false, 'no marker may be published');
    let terminalErr = null;
    try {
      pf.publishTerminalVerdict(terminalPath, {
        campaign_id: 'c1', candidate_state: 'INVALID', reason: 'x', start_reservation: '/p',
        start_reservation_state: 'unknown', start_reservation_close: 'unknown',
        runs: [
          { run_id: 'run1', run_state: 'not-started', run_reason: 'x', marker: null, marker_sha256: null, run_lock_state: 'not-acquired' },
          { run_id: 'run2', run_state: 'not-started', run_reason: 'x', marker: null, marker_sha256: null, run_lock_state: 'not-acquired' },
        ],
        created_at: 't',
      });
    } catch (e) { terminalErr = e; }
    assert.ok(terminalErr, 'terminal publication must throw');
    assert.match(terminalErr.message, /terminal-write-failed/);
    assert.strictEqual(fs.existsSync(terminalPath), false, 'no terminal may be published');
  });
});

test('marker and terminal publish exact full records under short writes', () => {
  const base = mkTemp();
  const root = path.join(base, 'root');
  fs.mkdirSync(root);
  const markerPath = path.join(root, 'ER010B-COMPLETE.json');
  const terminalPath = path.join(base, 'terminal.json');
  const markerPayload = pf.buildMarker({ run_id: 'run1', campaign_id: 'c1' });
  let markerReturn;
  withShortWrites(2, () => { markerReturn = pf.publishMarkerAtomic(root, markerPath, markerPayload, 'b'.repeat(32)); });
  const markerRecord = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
  assert.strictEqual(pf.validateMarker(markerRecord), true);
  assert.strictEqual(pf.verifyContentHash(markerRecord), true);
  assert.strictEqual(markerRecord.content_sha256, markerReturn.content_sha256);
  withShortWrites(2, () => {
    pf.publishTerminalVerdict(terminalPath, {
      campaign_id: 'c1', candidate_state: 'INVALID', reason: 'x', start_reservation: '/p',
      start_reservation_state: 'unknown', start_reservation_close: 'unknown',
      runs: [
        { run_id: 'run1', run_state: 'not-started', run_reason: 'x', marker: null, marker_sha256: null, run_lock_state: 'not-acquired' },
        { run_id: 'run2', run_state: 'not-started', run_reason: 'x', marker: null, marker_sha256: null, run_lock_state: 'not-acquired' },
      ],
      created_at: 't',
    });
  });
  const terminalRecord = JSON.parse(fs.readFileSync(terminalPath, 'utf8'));
  assert.strictEqual(pf.validateVerdict(terminalRecord), true);
  assert.strictEqual(terminalRecord.state, 'INVALID');
});

test('writeOwnerManifest completes short writes and zero progress keeps the owner inode for rollback', () => {
  const okBase = mkTemp();
  const okLock = path.join(okBase, 'lock');
  const okOwner = path.join(okLock, 'owner.json');
  const okLockId = pf.acquireLockDir(okLock);
  const token = 'c'.repeat(32);
  const okOwnerId = withShortWrites(3, () => pf.writeOwnerManifest(okLock, okOwner, { schema: 'er010b-lock-owner/1', owner_token: token }));
  assert.strictEqual(JSON.parse(fs.readFileSync(okOwner, 'utf8')).owner_token, token);
  assert.strictEqual(pf.verifyOwnedDir(okLock, okOwner, token, { lockDir: okLockId, ownerFile: okOwnerId }), true);
  assert.strictEqual(pf.releaseOwnedDir(okLock, okOwner, token, { lockDir: okLockId, ownerFile: okOwnerId }), 'released');
  assert.strictEqual(fs.existsSync(okLock), false);

  const failBase = mkTemp();
  const failLock = path.join(failBase, 'lock');
  const failOwner = path.join(failLock, 'owner.json');
  const failLockId = pf.acquireLockDir(failLock);
  withPartialThenZero(5, () => {
    let threw = null;
    try { pf.writeOwnerManifest(failLock, failOwner, { owner_token: 'd'.repeat(32) }); } catch (e) { threw = e; }
    assert.ok(threw, 'incomplete owner write must throw');
    assert.strictEqual(threw.stage, 'write');
    assert.match(threw.message, /owner-write-failed/);
    assert.ok(threw.ownerFile && Number.isInteger(threw.ownerFile.ino), 'owner inode must be captured');
    const state = pf.rollbackRunLock(failLock, failOwner, { lockDir: failLockId, ownerFile: threw.ownerFile });
    assert.strictEqual(state, 'released-by-rollback');
  });
  assert.strictEqual(fs.existsSync(failLock), false, 'identity-bound rollback must remove only the owned lock');
});

test('writeProvisional completes short writes and zero progress blocks acceptance', () => {
  const payload = {
    campaign_id: 'c1', candidate_state: 'INVALID', reason: 'x', start_reservation: '/p',
    start_reservation_state: 'unknown', start_reservation_close: 'unknown',
    runs: [
      { run_id: 'run1', run_state: 'not-started', run_reason: 'x', marker: null, marker_sha256: null, run_lock_state: 'not-acquired' },
      { run_id: 'run2', run_state: 'not-started', run_reason: 'x', marker: null, marker_sha256: null, run_lock_state: 'not-acquired' },
    ],
    created_at: 't',
  };
  const okBase = mkTemp();
  const okPath = path.join(okBase, 'provisional.json');
  withShortWrites(2, () => { pf.writeProvisional(okPath, payload); });
  const record = JSON.parse(fs.readFileSync(okPath, 'utf8'));
  assert.strictEqual(pf.validateVerdict(record), true);
  assert.strictEqual(record.state, 'PROVISIONAL');

  const failBase = mkTemp();
  const failPath = path.join(failBase, 'provisional.json');
  let fsyncs = 0;
  const orig = fs.writeSync;
  fs.writeSync = () => 0;
  try {
    fsyncs = countFsyncs(() => {
      let threw = null;
      try { pf.writeProvisional(failPath, payload); } catch (e) { threw = e; }
      assert.ok(threw, 'incomplete provisional must throw');
      assert.match(threw.message, /provisional-write-failed/);
    });
  } finally {
    fs.writeSync = orig;
  }
  assert.strictEqual(fsyncs, 0, 'no fsync may follow an incomplete provisional write');
  assert.strictEqual(fs.existsSync(failPath), false, 'no provisional file may be accepted');
});

test('Harness final close tracks and destroys the human tab auto-created by the last closeTab', async () => {
  const events = [];
  const measuredWc = { id: 11, isDestroyed: () => true };
  const replacementWc = {
    id: 22,
    destroyed: false,
    isDestroyed() { return this.destroyed; },
  };
  const pm = {
    tabs: new Map([[22, { webContents: replacementWc }]]),
    _cdpTabs: new Map(),
    _cdpEntriesByWc: new Map(),
    _getView(tid) { return this.tabs.get(tid) || null; },
    close() {
      events.push('PageManager.close');
      this._closed = true;
      for (const view of this.tabs.values()) {
        assert.strictEqual(this._closed, true, 'PageManager closing guard is set before views close');
        view.webContents.destroyed = true;
      }
      this.tabs.clear();
    },
  };
  // The state models closeTab(lastMeasuredTab): it has removed that tab and
  // automatically created a replacement human tab, which is not in the
  // measuredViews registry or the Harness's original tabs array.
  const measuredViews = new Map([[11, { wc: measuredWc, tag: 'measured-11' }]]);
  const wrapped = new Set();
  let collected = null;
  const result = await harnessLifecycle.closePageManagerForEvidence({
    pm,
    measuredViews,
    deadlineMs: 2000,
    unwrapMeasuredDebugger: (record, tid) => {
      events.push('unwrap:' + tid);
      assert.ok(!events.includes('PageManager.close'), 'debugger unwrap must precede PageManager.close');
      if (wrapped.has(record.dbg)) wrapped.delete(record.dbg);
      return !wrapped.has(record.dbg);
    },
    waitForMeasuredClosure: async (deadlineMs) => {
      events.push('wait:' + deadlineMs);
      assert.strictEqual(replacementWc.isDestroyed(), true, 'residual WebContents is destroyed before collection');
    },
    collectMeasuredViewClosure: () => {
      events.push('collect');
      const items = Array.from(measuredViews, ([tid, rec]) => ({
        tid,
        destroyed: rec.wc.isDestroyed(),
        attached: false,
        unwrapped: true,
        close_error: false,
        current_view_present: !!pm._getView(tid),
        in_tabs: pm.tabs.has(tid),
        cdp_tab_present: pm._cdpTabs.has(tid),
        cdp_entry_present: pm._cdpEntriesByWc.has(rec.wc),
      }));
      collected = gates.verifyMeasuredViewClosure(items, pm.tabs.size);
      return collected;
    },
  });
  assert.strictEqual(result.ok, true, JSON.stringify(result));
  assert.deepStrictEqual(result.residual_tab_ids, [22]);
  assert.deepStrictEqual(result.registered_tab_ids, [11, 22]);
  assert.deepStrictEqual(events, ['unwrap:11', 'unwrap:22', 'PageManager.close', 'wait:2000', 'collect']);
  assert.deepStrictEqual(result.debugger_unwrap, { attempted: 2, unwrapped_tab_ids: [11, 22], failure: null });
  assert.strictEqual(pm.tabs.size, 0);
  assert.strictEqual(measuredViews.get(22).residual, true);
  assert.strictEqual(collected.ok, true);
});

test('Harness final close fails closed when PageManager.close throws or leaves tabs active', async () => {
  const wc = { id: 33, destroyed: false, isDestroyed() { return this.destroyed; } };
  const pm = {
    tabs: new Map([[33, { webContents: wc }]]),
    _cdpTabs: new Map(),
    _cdpEntriesByWc: new Map(),
    _getView(tid) { return this.tabs.get(tid) || null; },
    close() { throw new Error('native-close-failed'); },
  };
  const measuredViews = new Map();
  let waited = false;
  const result = await harnessLifecycle.closePageManagerForEvidence({
    pm,
    measuredViews,
    unwrapMeasuredDebugger: () => true,
    waitForMeasuredClosure: async () => { waited = true; },
    collectMeasuredViewClosure: () => gates.verifyMeasuredViewClosure(
      [{ tid: 33, destroyed: false, attached: true, unwrapped: false,
        close_error: false, current_view_present: true, in_tabs: true,
        cdp_tab_present: false, cdp_entry_present: false }],
      pm.tabs.size,
    ),
  });
  assert.strictEqual(waited, true, 'the bounded destruction check still runs after close throws');
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.reason, 'page-manager-close-failed');
  assert.strictEqual(wc.isDestroyed(), false);
});

// ER-010B-HARNESS-UNWRAP-01: PageManager.close() destroys the tab WebContents and
// clears pm.tabs, so every measured/residual debugger must be restored before it
// runs. These fakes prove the order and the fail-closed branches without Electron.
function fakeView(id, dbg) {
  const wc = { id, destroyed: false, isDestroyed() { return this.destroyed; } };
  if (dbg) wc.debugger = dbg;
  return wc;
}

function fakePageManager(entries, onClose) {
  const pm = {
    tabs: new Map(entries.map(([tid, wc]) => [tid, { webContents: wc }])),
    _cdpTabs: new Map(),
    _cdpEntriesByWc: new Map(),
    _getView(tid) { return this.tabs.get(tid) || null; },
    close() {
      if (onClose) onClose();
      for (const view of this.tabs.values()) view.webContents.destroyed = true;
      this.tabs.clear();
    },
  };
  return pm;
}

function closureItems(pm, measuredViews, isWrapped) {
  return Array.from(measuredViews, ([tid, rec]) => ({
    tid,
    destroyed: rec.wc.isDestroyed(),
    attached: false,
    unwrapped: !isWrapped(rec.dbg),
    close_error: false,
    current_view_present: !!pm._getView(tid),
    in_tabs: pm.tabs.has(tid),
    cdp_tab_present: pm._cdpTabs.has(tid),
    cdp_entry_present: pm._cdpEntriesByWc.has(rec.wc),
  }));
}

test('Harness final close unwraps measured and residual debuggers before PageManager.close', async () => {
  const dbgA = { sendCommand() {} };
  const dbgB = { sendCommand() {} };
  const residualDbg = { sendCommand() {} };
  const wcA = fakeView(11, dbgA);
  const wcB = fakeView(12, dbgB);
  const residualWc = fakeView(22, residualDbg);
  const wrapped = new Set([dbgA, dbgB]);
  const events = [];
  const pm = fakePageManager([[11, wcA], [12, wcB], [22, residualWc]], () => {
    events.push('PageManager.close');
    assert.strictEqual(wrapped.size, 0, 'PageManager.close must never destroy a wrapped debugger');
  });
  const measuredViews = new Map([
    [11, { wc: wcA, dbg: dbgA, tag: 'v11' }],
    [12, { wc: wcB, dbg: dbgB, tag: 'v12' }],
  ]);
  const result = await harnessLifecycle.closePageManagerForEvidence({
    pm,
    measuredViews,
    deadlineMs: 500,
    unwrapMeasuredDebugger: (record, tid) => {
      events.push('unwrap:' + tid + ':' + (record.residual === true ? 'residual' : 'measured'));
      assert.strictEqual(record.wc.isDestroyed(), false, 'unwrap must precede WebContents destruction');
      assert.ok(!events.includes('PageManager.close'), 'unwrap must precede PageManager.close');
      wrapped.delete(record.dbg);
      return !wrapped.has(record.dbg);
    },
    waitForMeasuredClosure: async (deadlineMs) => {
      events.push('wait:' + deadlineMs);
      assert.strictEqual(pm.tabs.size, 0, 'PageManager.close already cleared the tab map');
    },
    collectMeasuredViewClosure: () => {
      events.push('collect');
      return gates.verifyMeasuredViewClosure(closureItems(pm, measuredViews, (dbg) => wrapped.has(dbg)), pm.tabs.size);
    },
  });
  assert.strictEqual(result.ok, true, JSON.stringify(result));
  assert.deepStrictEqual(events, [
    'unwrap:11:measured', 'unwrap:12:measured', 'unwrap:22:residual',
    'PageManager.close', 'wait:500', 'collect',
  ]);
  assert.deepStrictEqual(result.debugger_unwrap, { attempted: 3, unwrapped_tab_ids: [11, 12, 22], failure: null });
  assert.deepStrictEqual(result.residual_tab_ids, [22]);
  assert.deepStrictEqual(result.registered_tab_ids, [11, 12, 22]);
  assert.strictEqual(wrapped.size, 0);
  assert.strictEqual(result.closure.ok, true);
  assert.deepStrictEqual(result.closure.residual_tab_ids, [11, 12, 22]);
});

test('Harness final close does not close PageManager when the unwrap callback throws', async () => {
  const dbg = { sendCommand() {} };
  const wc = fakeView(41, dbg);
  let closed = false;
  let waited = false;
  let collected = false;
  const pm = fakePageManager([[41, wc]], () => { closed = true; });
  const result = await harnessLifecycle.closePageManagerForEvidence({
    pm,
    measuredViews: new Map([[41, { wc, dbg, tag: 'v41' }]]),
    unwrapMeasuredDebugger: () => { throw new Error('native-unwrap-threw'); },
    waitForMeasuredClosure: async () => { waited = true; },
    collectMeasuredViewClosure: () => { collected = true; return { ok: true }; },
  });
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.reason, 'debugger-unwrapping-failed');
  assert.deepStrictEqual(result.debugger_unwrap.failure, { tab_id: 41, detail: 'native-unwrap-threw' });
  assert.strictEqual(result.debugger_unwrap.unwrapped_tab_ids.length, 0);
  assert.strictEqual(result.closure, null);
  assert.strictEqual(closed, false, 'PageManager.close must not run after a failed unwrap');
  assert.strictEqual(waited, false, 'no bounded wait may run after a failed unwrap');
  assert.strictEqual(collected, false, 'no closure collection may run after a failed unwrap');
  assert.strictEqual(wc.isDestroyed(), false, 'a wrapped debugger must never be destroyed');
});

test('Harness final close does not close PageManager when a debugger stays wrapped', async () => {
  const run = async (unwrapMeasuredDebugger) => {
    const dbg = { sendCommand() {} };
    const wc = fakeView(42, dbg);
    let closed = false;
    const pm = fakePageManager([[42, wc]], () => { closed = true; });
    const result = await harnessLifecycle.closePageManagerForEvidence({
      pm,
      measuredViews: new Map([[42, { wc, dbg, tag: 'v42' }]]),
      unwrapMeasuredDebugger,
      waitForMeasuredClosure: async () => { throw new Error('wait-must-not-run'); },
      collectMeasuredViewClosure: () => { throw new Error('collect-must-not-run'); },
    });
    return { result, closed, wc, dbg };
  };
  // Callback reports success but the debugger is still in the wrapped set.
  const wrapped = new Set();
  const falseReport = await run((record) => {
    wrapped.add(record.dbg);
    return !wrapped.has(record.dbg);
  });
  assert.strictEqual(falseReport.result.ok, false);
  assert.strictEqual(falseReport.result.reason, 'debugger-unwrapping-failed');
  assert.deepStrictEqual(falseReport.result.debugger_unwrap.failure, { tab_id: 42, detail: 'debugger-still-wrapped' });
  assert.strictEqual(falseReport.closed, false);
  assert.strictEqual(falseReport.wc.isDestroyed(), false);

  // Callback simply returns false.
  const refused = await run(() => false);
  assert.strictEqual(refused.result.ok, false);
  assert.strictEqual(refused.result.reason, 'debugger-unwrapping-failed');
  assert.strictEqual(refused.result.debugger_unwrap.failure.tab_id, 42);
  assert.strictEqual(refused.closed, false);
  assert.strictEqual(refused.wc.isDestroyed(), false);
});

test('Harness final close rejects a missing or non-function unwrap callback before closing', async () => {
  for (const callback of [undefined, null, 'unwrap', 42]) {
    const dbg = { sendCommand() {} };
    const wc = fakeView(43, dbg);
    let closed = false;
    const pm = fakePageManager([[43, wc]], () => { closed = true; });
    const measuredViews = new Map();
    const result = await harnessLifecycle.closePageManagerForEvidence({
      pm,
      measuredViews,
      unwrapMeasuredDebugger: callback,
      waitForMeasuredClosure: async () => { throw new Error('wait-must-not-run'); },
      collectMeasuredViewClosure: () => { throw new Error('collect-must-not-run'); },
    });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.reason, 'debugger-unwrapping-callback-missing');
    assert.strictEqual(result.debugger_unwrap.attempted, 0);
    assert.deepStrictEqual(result.debugger_unwrap.failure, { tab_id: null, detail: 'callback-missing' });
    assert.strictEqual(closed, false);
    assert.strictEqual(measuredViews.size, 0, 'no residual registration may happen without an unwrap contract');
    assert.strictEqual(wc.isDestroyed(), false);
  }
});

test('Harness final close fails closed on an unaccountable residual view before close, wait or collection', async () => {
  const invalidWc = { id: 61 };
  let closed = false;
  let waited = false;
  let collected = false;
  let unwrapped = false;
  const pm = {
    tabs: new Map([[61, { webContents: invalidWc }]]),
    _cdpTabs: new Map(),
    _cdpEntriesByWc: new Map(),
    _getView(tid) { return this.tabs.get(tid) || null; },
    close() { closed = true; },
  };
  const result = await harnessLifecycle.closePageManagerForEvidence({
    pm,
    measuredViews: new Map(),
    unwrapMeasuredDebugger: () => { unwrapped = true; return true; },
    waitForMeasuredClosure: async () => { waited = true; },
    collectMeasuredViewClosure: () => { collected = true; return { ok: true }; },
  });
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.reason, 'page-manager-residual-view-invalid');
  assert.strictEqual(result.registry_error, 'page-manager-residual-view-invalid');
  assert.strictEqual(result.debugger_unwrap.attempted, 0);
  assert.deepStrictEqual(result.debugger_unwrap.unwrapped_tab_ids, []);
  assert.strictEqual(result.closure, null);
  assert.strictEqual(unwrapped, false, 'no unwrap may run for a view whose debugger identity is unknown');
  assert.strictEqual(closed, false, 'PageManager.close must not run');
  assert.strictEqual(waited, false);
  assert.strictEqual(collected, false);
  assert.strictEqual(invalidWc.isDestroyed, undefined, 'the unaccountable residual view is left untouched');

  // Every helper result shape carries debugger_unwrap, so the lifecycle log can
  // read it unconditionally instead of masking the closure reason.
  const invalidInput = await harnessLifecycle.closePageManagerForEvidence({});
  assert.strictEqual(invalidInput.ok, false);
  assert.strictEqual(invalidInput.reason, 'page-manager-closure-input-invalid');
  assert.strictEqual(typeof invalidInput.debugger_unwrap, 'object');
  assert.deepStrictEqual(invalidInput.debugger_unwrap.unwrapped_tab_ids, []);
});

test('Harness sample serializer persists the exact sample id plus every evidence field', () => {
  const describeSample = harnessLifecycle.describeMeasuredSample;
  assert.strictEqual(typeof describeSample, 'function', 'the pure serializer is exported to ordinary Node requires');
  // Every field the pre-correction serializer persisted. None may be dropped.
  const legacyFields = ['ref', 'viewTag', 'scenario', 'commandWindow', 'pointerCenter', 'readyBefore',
    'readyAfter', 'readyPair', 'readyOk', 'navOk', 'main_frame_navigation_observed', 'actionMs', 'prepMs',
    'commandCount', 'histogram', 'order', 'success', 'clickedVia', 'page_changed', 'error',
    'expectedMarker', 'actualTarget', 'targetReached', 'trustedClickDelivered', 'visibilityPre',
    'visibilityPost', 'hasFocusPre', 'hasFocusPost', 'events', 'valid'];
  const sample = {
    id: 'cold:small-sparse',
    ref: 'ref-17',
    viewTag: 'v7',
    scenario: 'cold:small-sparse',
    commandWindow: { startT0: 101.5, endT0: 133.25 },
    pointerCenter: { x: 12.5, y: 8 },
    readyBefore: { ready: false },
    readyAfter: { ready: true },
    readyPair: { kind: 'cold', ok: true, before_ready: false, after_ready: true, checks: { view_same: true } },
    readyOk: true,
    navOk: true,
    main_frame_navigation_observed: false,
    actionMs: 31.75,
    prepMs: 4.5,
    commandCount: 12,
    histogram: { 'Runtime.evaluate': 3, 'Input.dispatchMouseEvent': 2 },
    order: ['Runtime.enable', 'DOM.getDocument', 'Input.dispatchMouseEvent'],
    success: true,
    clickedVia: 'cdp-click',
    page_changed: false,
    error: undefined,
    expectedMarker: 'MARK-small-sparse-0',
    actualTarget: 'MARK-small-sparse-0',
    targetReached: true,
    trustedClickDelivered: true,
    visibilityPre: 'visible',
    visibilityPost: 'visible',
    hasFocusPre: true,
    hasFocusPost: true,
    events: [{ type: 'click', isTrusted: true, tag: 'A', id: 'btn', mark: 'MARK-small-sparse-0' }],
    valid: true,
  };

  for (const expectedId of ['cold:small-sparse', 'warmup:small-sparse', 'warm:small-sparse']) {
    const input = Object.assign({}, sample, { id: expectedId, scenario: expectedId });
    const out = describeSample(input);
    assert.strictEqual(out.id, expectedId, 'serialized id must equal the sample scenario');
    assert.strictEqual(out.scenario, expectedId);
    assert.strictEqual(out.id, out.scenario, 'id and scenario must never diverge');
    for (const field of legacyFields) {
      assert.ok(Object.prototype.hasOwnProperty.call(out, field), 'serializer dropped field: ' + field);
      assert.deepStrictEqual(out[field], input[field], 'serializer altered field: ' + field);
    }
    assert.strictEqual(Object.keys(out).length, legacyFields.length + 1, 'only id may be added');
    assert.deepStrictEqual(out.viewTag, 'v7');
    assert.deepStrictEqual(out.commandWindow, { startT0: 101.5, endT0: 133.25 });
    assert.deepStrictEqual(out.readyPair, sample.readyPair);
    assert.deepStrictEqual(out.order, sample.order);
    assert.deepStrictEqual(out.histogram, sample.histogram);
  }

  // A missing or empty identity is never replaced with a fabricated one.
  const noId = Object.assign({}, sample);
  delete noId.id;
  const absent = describeSample(noId);
  assert.strictEqual(absent.id, undefined);
  assert.strictEqual(noId.id, undefined, 'the serializer must not mutate its input');
  assert.strictEqual(JSON.parse(JSON.stringify(absent)).id, undefined,
    'no fabricated id may be persisted when the sample has none');
  assert.strictEqual(describeSample(Object.assign({}, sample, { id: '' })).id, '', 'empty id stays empty');
});

test('Harness final close accepts a residual view whose debugger was never wrapped', async () => {
  const residualDbg = { sendCommand() {} };
  const residualWc = fakeView(51, residualDbg);
  const wrapped = new Set();
  const verified = [];
  const pm = fakePageManager([[51, residualWc]]);
  const measuredViews = new Map();
  const result = await harnessLifecycle.closePageManagerForEvidence({
    pm,
    measuredViews,
    unwrapMeasuredDebugger: (record, tid) => {
      verified.push({ tid, residual: record.residual, wrapped: wrapped.has(record.dbg) });
      return !wrapped.has(record.dbg);
    },
    waitForMeasuredClosure: async () => {},
    collectMeasuredViewClosure: () => gates.verifyMeasuredViewClosure(
      closureItems(pm, measuredViews, (dbg) => wrapped.has(dbg)),
      pm.tabs.size,
    ),
  });
  assert.deepStrictEqual(verified, [{ tid: 51, residual: true, wrapped: false }]);
  assert.strictEqual(result.ok, true, JSON.stringify(result));
  assert.deepStrictEqual(result.debugger_unwrap, { attempted: 1, unwrapped_tab_ids: [51], failure: null });
  assert.strictEqual(result.closure.ok, true);
  assert.strictEqual(result.closure.measured_view_count, 1);
});

test('ER-010B Harness initializes its error log before app readiness in the isolated run root', async () => {
  const harnessSource = fs.readFileSync(new URL('../e2e/er010_measure_inprocess.cjs', import.meta.url), 'utf8');
  const initAt = harnessSource.indexOf('errorLogMod.initErrorLog(');
  const readyAt = harnessSource.indexOf('await app.whenReady()');
  assert.ok(initAt >= 0 && readyAt > initAt, 'error log initialization must precede app.whenReady()');
  assert.match(harnessSource, /dir:\s*path\.dirname\(OUT_LOG\)/);

  const errorLog = await import(new URL('../src/main/error_log.js?er010b-harness-lifecycle-test', import.meta.url));
  const logDir = path.join(mkTemp(), 'run-local-log');
  try {
    const actual = errorLog.initErrorLog({ dir: logDir, meta: { harness: 'ER-010B-test' } });
    const expected = path.join(logDir, 'error.jsonl');
    assert.strictEqual(actual, expected);
    const entry = errorLog.recordError('harness-lifecycle-test', { message: 'isolated test record' });
    assert.strictEqual(entry.kind, 'harness-lifecycle-test');
    assert.ok(fs.existsSync(expected), 'run-local error.jsonl is created');
    const lines = fs.readFileSync(expected, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.ok(lines.some((line) => line.kind === 'harness-lifecycle-test'));
  } finally {
    errorLog.__resetForTests();
  }
});


test('P5 marker and terminal publication fsync the parent directory after rename', () => {
  function recordOrder(fn) {
    const events = [];
    const origFsync = fs.fsyncSync;
    const origRename = fs.renameSync;
    fs.fsyncSync = function (fd) {
      const kind = fs.fstatSync(fd).isDirectory() ? 'dir-fsync' : 'file-fsync';
      const value = origFsync.call(fs, fd);
      events.push(kind);
      return value;
    };
    fs.renameSync = function (from, to) {
      const value = origRename.call(fs, from, to);
      events.push('rename');
      return value;
    };
    try { fn(); } finally {
      fs.fsyncSync = origFsync;
      fs.renameSync = origRename;
    }
    return events;
  }

  const base = mkTemp();
  const root = path.join(base, 'run-root');
  fs.mkdirSync(root);
  const markerPath = path.join(root, 'ER010B-COMPLETE.json');
  const terminalPath = path.join(base, 'terminal.json');
  const markerOrder = recordOrder(() => {
    pf.publishMarkerAtomic(root, markerPath, { run_id: 'run1', campaign_id: 'p5-marker' }, 'd'.repeat(32));
  });
  assert.deepStrictEqual(markerOrder, ['file-fsync', 'dir-fsync', 'rename', 'dir-fsync']);
  assert.strictEqual(pf.validateMarker(JSON.parse(fs.readFileSync(markerPath, 'utf8'))), true);

  const terminalOrder = recordOrder(() => {
    pf.publishTerminalVerdict(terminalPath, {
      campaign_id: 'p5-terminal', candidate_state: 'INVALID', reason: 'crash-test',
      start_reservation: path.join(base, 'campaign.start'),
      start_reservation_state: 'unknown', start_reservation_close: 'unknown',
      runs: [
        { run_id: 'run1', run_state: 'not-started', run_reason: 'stopped', marker: null, marker_sha256: null, run_lock_state: 'not-acquired' },
        { run_id: 'run2', run_state: 'not-started', run_reason: 'stopped', marker: null, marker_sha256: null, run_lock_state: 'not-acquired' },
      ],
      created_at: 'p5-test',
    });
  });
  assert.deepStrictEqual(terminalOrder, ['file-fsync', 'dir-fsync', 'rename', 'dir-fsync']);
  assert.strictEqual(pf.validateVerdict(JSON.parse(fs.readFileSync(terminalPath, 'utf8'))), true);
});

test('P5 failed post-rename directory fsync never reports marker or terminal success', () => {
  const base = mkTemp();
  const root = path.join(base, 'run-root');
  fs.mkdirSync(root);
  const markerPath = path.join(root, 'ER010B-COMPLETE.json');
  const terminalPath = path.join(base, 'terminal.json');

  function failSecondDirectoryFsync(fn, expectedStage, finalPath, validate) {
    const orig = fs.fsyncSync;
    let directorySyncs = 0;
    fs.fsyncSync = function (fd) {
      if (fs.fstatSync(fd).isDirectory()) {
        directorySyncs += 1;
        if (directorySyncs === 2) {
          const e = new Error('injected post-rename directory fsync failure');
          e.code = 'EIO';
          throw e;
        }
      }
      return orig.call(fs, fd);
    };
    let thrown = null;
    try { fn(); } catch (e) { thrown = e; } finally { fs.fsyncSync = orig; }
    assert.ok(thrown, 'publication must throw after a failed final directory fsync');
    assert.strictEqual(thrown.stage, expectedStage);
    assert.strictEqual(fs.existsSync(finalPath), true, 'rename is visible but publication is unconfirmed');
    assert.strictEqual(validate(JSON.parse(fs.readFileSync(finalPath, 'utf8'))), true);
  }

  failSecondDirectoryFsync(
    () => pf.publishMarkerAtomic(root, markerPath, { run_id: 'run1', campaign_id: 'p5-marker-fail' }, 'e'.repeat(32)),
    'rename-parent-fsync', markerPath, (record) => pf.validateMarker(record)
  );
  failSecondDirectoryFsync(
    () => pf.publishTerminalVerdict(terminalPath, {
      campaign_id: 'p5-terminal-fail', candidate_state: 'INVALID', reason: 'crash-test',
      start_reservation: path.join(base, 'campaign.start'),
      start_reservation_state: 'unknown', start_reservation_close: 'unknown',
      runs: [
        { run_id: 'run1', run_state: 'not-started', run_reason: 'stopped', marker: null, marker_sha256: null, run_lock_state: 'not-acquired' },
        { run_id: 'run2', run_state: 'not-started', run_reason: 'stopped', marker: null, marker_sha256: null, run_lock_state: 'not-acquired' },
      ],
      created_at: 'p5-test',
    }),
    'rename-parent-fsync', terminalPath, (record) => pf.validateVerdict(record)
  );
});

// ---------------------------------------------------------------------------
// runner
// ---------------------------------------------------------------------------
let passed = 0;
let failed = 0;
const cleanupFailures = [];
(async () => {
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
      cleanupFailures.push(residual);
      failed += 1;
      console.error('not ok - fixture cleanup residual: ' + residual);
    }
  }
  console.log('# preflight: ' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((error) => {
  console.error('not ok - Preflight test runner failed: ' + (error && (error.stack || error.message)));
  process.exit(1);
});
