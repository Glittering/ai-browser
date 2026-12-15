#!/usr/bin/env node
// e2e/er010b_run.cjs — the sole ER-010B campaign supervisor.
//
// It owns campaign/run locks, identity revalidation, root reservation, the
// whitelisted child environment, serial run1/run2 supervision, evidence/gate
// verification, per-run markers and the two-stage campaign verdict. It never
// performs measurement and never launches Electron outside a supervised child.
// Campaign durability remains UNVERIFIED.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const childProcess = require('node:child_process');

const pf = require('./er010b_preflight.cjs');
const output = require('./er010b_output.cjs');

const HARNESS = path.join(__dirname, 'er010_measure_inprocess.cjs');
const GATE_IDS = ['S2-ax-target', 'S4-axf-target', 'S8-keep-target', 'S10-dup-target'];

function strictAbsent(p) {
  try {
    fs.lstatSync(p);
    return 'present';
  } catch (e) {
    return (e.code === 'ENOENT' || e.code === 'ENOTDIR') ? 'absent' : 'unknown';
  }
}

// Fail-closed: only ENOENT/ENOTDIR prove absence; every other lstat error is
// treated as occupied/unknown so it can never be mistaken for a clean removal.
function existsSync(p) {
  return strictAbsent(p) !== 'absent';
}

function isElectronHost() {
  return Boolean(process.versions && process.versions.electron)
    && /electron/i.test(path.basename(process.execPath || ''));
}

function parseCampaignArgs(argv) {
  const args = argv.slice(2);
  const out = { campaign: null, runs: null };
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--campaign') {
      out.campaign = args[i + 1];
      i += 1;
    } else if (args[i] === '--runs') {
      out.runs = args[i + 1];
      i += 1;
    } else {
      return { ok: false, reason: 'unknown argument: ' + args[i] };
    }
  }
  if (!out.campaign) return { ok: false, reason: 'missing --campaign' };
  if (!out.runs) return { ok: false, reason: 'missing --runs' };
  if (out.runs !== 'run1,run2') return { ok: false, reason: 'runs must be run1,run2' };
  return { ok: true, campaign: out.campaign };
}

function droppedInherited(env) {
  const dropped = [];
  for (const key of Object.keys(env)) {
    if (pf.DENIED_CHILD_VARS.has(key)) dropped.push(key);
  }
  return dropped;
}

function makeSlot(runId, runState, runReason, lockState, marker, markerSha, performanceState) {
  const slot = {
    run_id: runId,
    run_state: runState,
    run_reason: runReason === undefined ? null : runReason,
    marker: marker || null,
    marker_sha256: markerSha || null,
    run_lock_state: lockState,
  };
  // No performance evaluation means the field is absent, never explicit null.
  // A supplied value is validated by validateVerdict before any publication.
  if (performanceState !== undefined) slot.performance_state = performanceState;
  return slot;
}

// Performance evaluation is injectable and fail-closed. Run_state remains
// technical-only; performance never upgrades a technical result.
async function evaluateRunPerformance(context, runId, run, verification) {
  const evaluator = context.performanceEvaluator;
  if (typeof evaluator !== 'function') return { state: 'INCONCLUSIVE', reason: 'performance-evaluator-missing' };
  try {
    const result = await evaluator({ runId, run, verification, map: context.map, protection: context.protection });
    if (result && (result.state === 'PASS' || result.state === 'FAIL' || result.state === 'INCONCLUSIVE')) {
      return { state: result.state, reason: typeof result.reason === 'string' ? result.reason : null };
    }
    return { state: 'INCONCLUSIVE', reason: 'performance-result-invalid' };
  } catch (_) {
    return { state: 'INCONCLUSIVE', reason: 'performance-evaluation-failed' };
  }
}

function classifyStartOpenError(err, startPath) {
  if (err && err.code === 'ENOENT') return 'absent';
  if (err && err.code === 'ENOTDIR') return 'absent';
  if (err && (err.code === 'EACCES' || err.code === 'EPERM')) {
    try {
      fs.lstatSync(startPath);
      return 'unknown';
    } catch (e) {
      if (e.code === 'ENOENT') return 'absent';
      return 'unknown';
    }
  }
  return 'unknown';
}

function createStartReservation(startPath, payload) {
  let fd;
  try {
    fd = fs.openSync(startPath, 'wx', 0o600);
  } catch (e) {
    const err = new Error('start-reservation-open-failed');
    err.code = e.code;
    err.start_reservation_state = e.code === 'EEXIST' ? 'existing' : classifyStartOpenError(e, startPath);
    throw err;
  }
  let fileId = null;
  try {
    const fst = fs.fstatSync(fd);
    fileId = { dev: fst.dev, ino: fst.ino };
  } catch (e) {
    try { fs.closeSync(fd); } catch (_) { /* best effort */ }
    const err = new Error('start-reservation-fstat-failed');
    err.start_reservation_state = 'unknown';
    throw err;
  }
  let writeOk = false;
  let fileFsyncOk = false;
  let parentFsyncOk = false;
  let closeFailed = false;
  try {
    pf.writeAllSync(fd, JSON.stringify(payload));
    writeOk = true;
    fs.fsyncSync(fd);
    fileFsyncOk = true;
    pf.fsyncDir(path.dirname(startPath));
    parentFsyncOk = true;
  } catch (_) {
    // classified below
  } finally {
    try { fs.closeSync(fd); } catch (_) { closeFailed = true; }
  }
  let state = 'confirmed';
  if (!writeOk) state = 'incomplete-visible';
  else if (!fileFsyncOk) state = 'fsync-unknown';
  else if (!parentFsyncOk) state = 'parent-fsync-unknown';
  return { state, close: closeFailed ? 'failed' : 'ok', fileId };
}

async function awaitChild(child) {
  if (!child) return { code: null, signal: null, spawnFailed: true, pid: null };
  const pid = child.pid || null;
  if (typeof child.then === 'function') {
    const result = await child;
    return Object.assign({ code: null, signal: null, pid }, result);
  }
  if (typeof child.once === 'function') {
    // 'close' guarantees stdio has been closed and the child has been reaped;
    // 'exit' alone is insufficient.
    return new Promise((resolve) => {
      let settled = false;
      let childError = null;
      // `error` is not an exit/reap event: for example, kill() can fail while
      // the child is still running. Preserve the error, but do not release any
      // run/campaign resource until the genuine `close` event is observed.
      child.once('error', (error) => {
        if (!childError) {
          childError = {
            message: String((error && error.message) || error || 'child-process-error'),
            code: error && typeof error.code === 'string' ? error.code : null,
          };
        }
      });
      child.once('close', (code, signal) => {
        if (settled) return;
        settled = true;
        resolve({ code, signal, pid, childError });
      });
    });
  }
  return { code: child.exitCode, signal: child.signalCode || null, pid };
}

// ---------------------------------------------------------------------------
// Signal unwind (Revision 20 section 13.14). The handler only records the first
// signal and the interrupted step, and forwards that same signal once to the
// currently owned direct Electron child. It never exits the process, never
// kills, and never cleans a lock. The campaign loop then performs the ordinary
// verified unwind through the existing release -> provisional -> terminal path.
// ---------------------------------------------------------------------------
function createSignalState() {
  return { signal: null, step: null, interruptedStep: null, child: null, forwarded: false, ignored: 0 };
}

function signalReason(state) {
  return state && state.signal ? 'interrupted-' + String(state.signal).toLowerCase() : null;
}

function installSignalHandlers(state, emitter) {
  const target = emitter || process;
  const onSignal = (signal) => {
    if (state.signal) {
      state.ignored += 1;
      return;
    }
    state.signal = signal;
    // The interrupted stage is historical evidence: captured once, never
    // overwritten by later step transitions (including step='verdict').
    state.interruptedStep = state.step;
    const child = state.child;
    if (child && !state.forwarded && typeof child.kill === 'function') {
      state.forwarded = true;
      try {
        child.kill(signal);
      } catch (_) {
        // The forwarded signal is best effort; the authoritative evidence is the
        // child's real close/reaping, which the campaign loop already awaits.
      }
    }
  };
  const onInt = () => onSignal('SIGINT');
  const onTerm = () => onSignal('SIGTERM');
  target.on('SIGINT', onInt);
  target.on('SIGTERM', onTerm);
  return function uninstall() {
    target.removeListener('SIGINT', onInt);
    target.removeListener('SIGTERM', onTerm);
  };
}

function scanOrphans(pid, userData, execFileSyncImpl) {
  // The main Electron process has already emitted close when this is called.
  // Chromium helpers may therefore have been reparented to launchd/PID 1 and
  // are no longer discoverable from the old PPID tree. The unique run userData
  // argv binding is the durable process identity used for the post-close scan.
  if (!pid || typeof userData !== 'string' || !path.isAbsolute(userData)) return 'UNKNOWN';
  try {
    const exec = typeof execFileSyncImpl === 'function' ? execFileSyncImpl : childProcess.execFileSync;
    const out = exec('ps', ['-ww', '-axo', 'pid=,ppid=,stat=,command='], { encoding: 'utf8' });
    const rows = [];
    for (const line of String(out).split(/\r?\n/)) {
      if (!line.trim()) continue;
      const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/);
      if (!match) return 'UNKNOWN';
      rows.push({
        pid: Number(match[1]),
        ppid: Number(match[2]),
        command: match[4],
      });
    }
    if (rows.length === 0) return 'UNKNOWN';

    const expectedUserData = userData;
    const userDataArg = /(?:^|\s)--user-data-dir(?:=|\s+)(?:"([^"]*)"|'([^']*)'|(\S+))/;
    for (const row of rows) {
      const match = row.command.match(userDataArg);
      const boundPath = match && (match[1] || match[2] || match[3]);
      if (boundPath === expectedUserData && row.pid !== Number(pid)) {
        return 'OBSERVED_PIDS';
      }
    }

    const alive = new Set(rows.map((row) => row.pid));
    const children = new Map();
    for (const row of rows) {
      if (!children.has(row.ppid)) children.set(row.ppid, []);
      children.get(row.ppid).push(row.pid);
    }
    if (alive.has(Number(pid))) return 'OBSERVED_PIDS';

    // Supplementary PPID evidence is useful if a process table snapshot catches
    // the parent/descendant during teardown. It is not the primary identity.
    const seen = new Set();
    const stack = [Number(pid)];
    while (stack.length) {
      const current = stack.pop();
      for (const child of (children.get(current) || [])) {
        if (!seen.has(child)) {
          seen.add(child);
          stack.push(child);
        }
      }
    }
    for (const candidate of seen) {
      if (alive.has(candidate)) return 'OBSERVED_PIDS';
    }
    return 'OBSERVED_NONE';
  } catch (_) {
    return 'UNKNOWN';
  }
}

function countLogRecords(file) {
  const text = fs.readFileSync(file, 'utf8');
  return text.split('\n').filter((line) => line.length > 0).length;
}

function countCommandRows(file) {
  const text = fs.readFileSync(file, 'utf8');
  const lines = text.split('\n').filter((line) => line.length > 0);
  for (const line of lines) JSON.parse(line);
  return lines.length;
}

function requireInsideRoot(root, p, label) {
  if (!pf.isInsideOrEqual(root, p)) throw new pf.IsolationError(label + '-outside-root');
}

function verifyCandidate(run, campaignId, nonceHash) {
  let record;
  let metrics;
  let metricsSha;
  let logSha;
  let commandsSha;
  try {
    record = JSON.parse(fs.readFileSync(run.candidate, 'utf8'));
  } catch (_) {
    return { ok: false, reason: 'candidate-invalid' };
  }
  try {
    if (record.status !== 'finished') throw new pf.IsolationError('candidate-not-finished');
    pf.validateCandidate(record, {
      run_id: run.run_id,
      campaign_id: campaignId,
      profile: run.run_id,
      metrics: run.metrics,
      log: run.log,
      commands: run.commands,
    });
    if (record.candidate !== run.candidate) throw new pf.IsolationError('candidate-path-mismatch');
    if (record.nonce_sha256 !== nonceHash) throw new pf.IsolationError('candidate-nonce-mismatch');
    for (const field of ['metrics', 'log', 'commands', 'candidate']) {
      if (record[field] !== run[field]) throw new pf.IsolationError('candidate-path-mismatch');
      requireInsideRoot(run.root, record[field], field);
    }
    metricsSha = pf.sha256File(run.metrics);
    logSha = pf.sha256File(run.log);
    commandsSha = pf.sha256File(run.commands);
    if (record.metrics_sha256 !== metricsSha) throw new pf.IsolationError('candidate metrics hash mismatch');
    if (record.log_sha256 !== logSha) throw new pf.IsolationError('candidate log hash mismatch');
    if (record.commands_sha256 !== commandsSha) throw new pf.IsolationError('candidate commands hash mismatch');

    const logCount = countLogRecords(run.log);
    const commandCount = countCommandRows(run.commands);
    if (record.log_count !== logCount) throw new pf.IsolationError('candidate log count mismatch');
    if (record.commands_count !== commandCount) throw new pf.IsolationError('candidate command count mismatch');
    if (record.metrics_count !== 1) throw new pf.IsolationError('candidate metrics count mismatch');

    metrics = JSON.parse(fs.readFileSync(run.metrics, 'utf8'));
    if (!metrics.cellMatrix || metrics.cellMatrix.status !== 'MEASURED') throw new pf.IsolationError('cell matrix not measured');
    if (!metrics.commandEvidence || metrics.commandEvidence.reconciled !== true) throw new pf.IsolationError('command evidence unreconciled');
    const cellKeys = Object.keys(record.cells);
    if (cellKeys.length !== 6) throw new pf.IsolationError('cell count mismatch');
    for (const cell of cellKeys) {
      const value = record.cells[cell];
      if (value.status !== 'VALID') throw new pf.IsolationError('cell not valid: ' + cell);
      if (!(value.warm_valid_count >= 30)) throw new pf.IsolationError('cell warm count below 30: ' + cell);
      if (!value.cold_present || !value.warmup_present) throw new pf.IsolationError('cold/warmup not separate: ' + cell);
      if (value.warm_failures !== 0) throw new pf.IsolationError('cell warm failures: ' + cell);
      const metricCell = metrics.cells && metrics.cells[cell];
      if (!metricCell || metricCell.status !== 'VALID') throw new pf.IsolationError('metrics cell missing: ' + cell);
      if (!metricCell.warm || metricCell.warm.n !== value.warm_valid_count) throw new pf.IsolationError('metrics warm count mismatch: ' + cell);
    }
    if (record.invalid_target_count !== 0) throw new pf.IsolationError('invalid target count nonzero');
    for (const gate of GATE_IDS) {
      if (record.gate_markers[gate] !== 'PASS') throw new pf.IsolationError('gate not PASS: ' + gate);
      const row = (metrics.scenarios || []).find((s) => s.id === gate);
      if (!row || row.status !== 'PASS') throw new pf.IsolationError('metrics gate not PASS: ' + gate);
    }
    if (!record.accepted_hashes || record.accepted_hashes.equal !== true) throw new pf.IsolationError('accepted-hash comparison not empty');
    for (const key of ['before_file', 'after_file']) {
      const f = record.accepted_hashes[key];
      if (typeof f !== 'string') throw new pf.IsolationError('accepted-hash file missing');
      requireInsideRoot(run.root, f, key);
      if (!fs.existsSync(f)) throw new pf.IsolationError('accepted-hash file absent');
    }
    const beforeText = fs.readFileSync(record.accepted_hashes.before_file, 'utf8');
    const afterText = fs.readFileSync(record.accepted_hashes.after_file, 'utf8');
    if (beforeText !== afterText) throw new pf.IsolationError('accepted-hash lists differ');
    if (pf.sha256Text(beforeText) !== record.accepted_hashes.before_sha256) throw new pf.IsolationError('accepted-hash before digest mismatch');
    if (pf.sha256Text(afterText) !== record.accepted_hashes.after_sha256) throw new pf.IsolationError('accepted-hash after digest mismatch');
  } catch (e) {
    return { ok: false, reason: e.reason || 'candidate-invalid' };
  }
  return { ok: true, record, metrics, metricsSha, logSha, commandsSha };
}

function assertIdentity(p, expected, label) {
  const st = pf.lstatOrNull(p);
  if (!st || st.isSymbolicLink()) throw new pf.IsolationError(label + '-identity-unverified');
  if (!expected || st.dev !== expected.dev || st.ino !== expected.ino) {
    throw new pf.IsolationError(label + '-identity-changed');
  }
}

function preLockRevalidate(run, protection) {
  for (const field of ['root', 'userData', 'metrics', 'log', 'commands', 'candidate', 'marker', 'preflight', 'run_lock']) {
    pf.canonicalize(run[field]);
  }
  if (existsSync(run.root)) throw new pf.IsolationError('root-reservation-conflict');
  if (existsSync(run.run_lock)) throw new pf.IsolationError('run-lock-held');
  for (const field of ['metrics', 'log', 'commands', 'candidate', 'marker', 'preflight']) {
    if (existsSync(run[field])) throw new pf.IsolationError('output-already-exists');
  }
  if (protection) {
    const root = pf.canonicalize(run.root);
    for (const protectedPath of protection.fsPaths) {
      const p = pf.canonicalize(protectedPath);
      if (pf.isInsideOrEqual(p, root) || pf.isInsideOrEqual(root, p)) throw new pf.IsolationError('protected-path-overlap');
    }
  }
}

function postLockRevalidate(run, protection, ctx) {
  // Campaign identities captured at creation/reservation time.
  assertIdentity(ctx.map.campaign.lock, ctx.campaignIdentity.lockDir, 'campaign-lock');
  const campaignOwner = path.join(ctx.map.campaign.lock, 'owner.json');
  assertIdentity(campaignOwner, ctx.campaignIdentity.ownerFile, 'campaign-owner');
  if (!pf.verifyOwnedDir(ctx.map.campaign.lock, campaignOwner, ctx.campaignIdentity.token, {
    lockDir: ctx.campaignIdentity.lockDir, ownerFile: ctx.campaignIdentity.ownerFile,
  })) {
    throw new pf.IsolationError('campaign-owner-token-mismatch');
  }
  assertIdentity(ctx.map.campaign.start_reservation, ctx.campaignIdentity.startFile, 'campaign-start');

  // Run lock and owner identities.
  const runOwner = path.join(run.run_lock, 'owner.json');
  assertIdentity(run.run_lock, ctx.runIdentity.lockDir, 'run-lock');
  assertIdentity(runOwner, ctx.runIdentity.ownerFile, 'run-owner');
  if (!pf.verifyOwnedDir(run.run_lock, runOwner, ctx.runIdentity.token, {
    lockDir: ctx.runIdentity.lockDir, ownerFile: ctx.runIdentity.ownerFile,
  })) {
    throw new pf.IsolationError('run-owner-token-mismatch');
  }

  // Root parent identity, canonical paths, frozen outputs absent, partition.
  assertIdentity(path.dirname(run.root), ctx.rootParentId, 'root-parent');
  for (const field of ['root', 'userData', 'metrics', 'log', 'commands', 'candidate', 'marker', 'preflight', 'run_lock']) {
    pf.canonicalize(run[field]);
  }
  if (run.partition !== ctx.expectedPartition) throw new pf.IsolationError('partition-changed');
  if (existsSync(run.root)) throw new pf.IsolationError('root-reservation-conflict');
  for (const field of ['userData', 'metrics', 'log', 'commands', 'candidate', 'marker', 'preflight']) {
    if (existsSync(run[field])) throw new pf.IsolationError('output-already-exists');
  }
  if (protection) {
    const root = pf.canonicalize(run.root);
    for (const protectedPath of protection.fsPaths) {
      const p = pf.canonicalize(protectedPath);
      if (pf.isInsideOrEqual(p, root) || pf.isInsideOrEqual(root, p)) throw new pf.IsolationError('protected-path-overlap');
    }
  }
}

async function executeRun(runId, context) {
  const { map, protection, campaignId, spawnImpl, ownerToken, now, scanOrphansImpl, signalState } = context;
  const yieldToSignals = typeof context.yieldToSignals === 'function' ? context.yieldToSignals : () => Promise.resolve();
  const run = map.runs[runId];
  const lockDir = run.run_lock;
  const ownerPath = path.join(lockDir, 'owner.json');
  const startedAt = now();

  // A stop request observed before any resource is acquired prevents this run
  // (and therefore its child) from ever starting.
  if (signalState) {
    signalState.step = runId;
    if (signalState.signal) {
      return makeSlot(runId, 'not-started', signalReason(signalState), 'not-acquired');
    }
  }

  try {
    preLockRevalidate(run, protection);
  } catch (e) {
    return makeSlot(runId, 'not-started', e.reason || 'path-identity-changed', 'not-acquired');
  }

  let lockId;
  try {
    lockId = pf.acquireLockDir(lockDir);
  } catch (e) {
    return makeSlot(runId, 'not-started', 'run-lock-held', 'not-acquired');
  }

  const runToken = crypto.randomBytes(16).toString('hex');
  let ownerId = null;
  try {
    ownerId = pf.writeOwnerManifest(lockDir, ownerPath, {
      schema: 'er010b-lock-owner/1',
      campaign_id: campaignId,
      run_id: runId,
      mode: 'isolated',
      pid: process.pid,
      hostname: pf.os.hostname(),
      process_start_time: pf.processStartTime(process.pid),
      owner_token: runToken,
      created_at: startedAt,
      profile_root: run.root,
    });
  } catch (e) {
    const state = pf.rollbackRunLock(lockDir, ownerPath, {
      lockDir: lockId, ownerFile: e.ownerFile || null,
    });
    return makeSlot(runId, 'not-started', 'owner-write-failed:' + e.stage, state);
  }
  const expected = { lockDir: lockId, ownerFile: ownerId };

  // Mandatory post-lock identity revalidation BEFORE root creation (§13.14 7–9).
  try {
    postLockRevalidate(run, protection, Object.assign({}, context, {
      runIdentity: { lockDir: lockId, ownerFile: ownerId, token: runToken },
    }));
  } catch (e) {
    const state = pf.rollbackRunLock(lockDir, ownerPath, expected);
    return makeSlot(runId, 'not-started', e.reason || 'path-identity-changed', state);
  }

  try {
    fs.mkdirSync(run.root);
  } catch (e) {
    const state = pf.releaseOwnedDir(lockDir, ownerPath, runToken, expected);
    return makeSlot(runId, 'not-started', 'root-reservation-failed', state);
  }

  const nonce = pf.newNonce();
  const nonceHash = pf.sha256Text(nonce);
  try {
    pf.writeHandshake(run, {
      schema: 'er010b-preflight/1',
      campaign_id: campaignId,
      run_id: runId,
      profile: runId,
      run_root: run.root,
      run_lock: run.run_lock,
      nonce,
      supervisor_pid: process.pid,
      created_at: now(),
    });
  } catch (e) {
    try { fs.unlinkSync(run.preflight); } catch (_) { /* our own partial */ }
    try { fs.rmdirSync(run.root); } catch (_) { /* keep residual */ }
    const state = pf.releaseOwnedDir(lockDir, ownerPath, runToken, expected);
    return makeSlot(runId, 'not-started', 'handshake-write-failed:' + e.stage, state);
  }

  // Point 5: after the run lock, root and handshake exist but before any child
  // is spawned. A pending stop request must never launch Electron; the pending
  // resources are unwound with the existing identity-bound lock release.
  if (signalState) {
    await yieldToSignals();
    if (signalState.signal) {
      try { fs.unlinkSync(run.preflight); } catch (_) { /* our own partial */ }
      try { fs.rmdirSync(run.root); } catch (_) { /* keep residual */ }
      const preChildState = pf.releaseOwnedDir(lockDir, ownerPath, runToken, expected);
      return makeSlot(runId, 'not-started', signalReason(signalState), preChildState);
    }
  }

  const env = pf.buildChildEnv(process.env, run, campaignId, nonce);
  let files;
  try {
    files = output.createHarnessOutputFiles(run.root);
  } catch (_) {
    // Output creation is part of run admission: fail closed through the same
    // identity-bound run-lock unwind used by every other pre-child failure.
    const state = pf.releaseOwnedDir(lockDir, ownerPath, runToken, expected);
    return makeSlot(runId, 'failed', 'harness-output-open-failed', state);
  }

  let exit;
  let childPid = null;
  let child = null;
  let closeError = null;
  try {
    child = spawnImpl(process.execPath, [HARNESS], { env, stdio: files.stdio });
  } catch (_) {
    exit = { code: null, signal: null, spawnFailed: true, pid: null };
  } finally {
    // spawn() duplicates the descriptors into the child; the Supervisor's own
    // copies are closed immediately, including the synchronous spawn-throw path.
    try { files.close(); } catch (e) { closeError = e; }
  }

  if (!exit) {
    childPid = child && child.pid ? child.pid : null;
    if (signalState) {
      signalState.child = child;
      // A stop request that arrived between the pre-spawn guard and this child
      // becoming owned is forwarded now, exactly once.
      if (signalState.signal && !signalState.forwarded && child && typeof child.kill === 'function') {
        signalState.forwarded = true;
        try {
          child.kill(signalState.signal);
        } catch (_) { /* evidence remains the awaited close */ }
      }
    }
    try {
      exit = awaitChild(child);
      exit = await exit;
    } catch (_) {
      exit = { code: null, signal: null, spawnFailed: true, pid: childPid };
    }
  }
  if (signalState && signalState.child === child) signalState.child = null;

  let failedReason = null;
  // A descriptor-close error never abandons an already-spawned child: the child
  // above is always awaited and reaped first, then the run is classified failed.
  if (closeError) failedReason = 'harness-output-close-failed';
  else if (exit.childError) failedReason = 'child-error';
  else if (exit.spawnFailed) failedReason = 'spawn-failed';
  else if (exit.signal) failedReason = 'child-signal-' + exit.signal;
  else if (exit.code === null || exit.code === undefined) failedReason = 'child-null-code';
  else if (exit.code !== 0) failedReason = 'child-exit-' + exit.code;

  if (failedReason) {
    const state = pf.releaseOwnedDir(lockDir, ownerPath, runToken, expected);
    return makeSlot(runId, 'failed', failedReason, state);
  }

  const consumed = pf.consumedHandshakePath(run, nonce);
  if (!existsSync(consumed) || existsSync(run.preflight)) {
    const state = pf.releaseOwnedDir(lockDir, ownerPath, runToken, expected);
    return makeSlot(runId, 'failed', 'handshake-not-consumed', state);
  }

  const verification = verifyCandidate(run, campaignId, nonceHash);
  if (!verification.ok) {
    const state = pf.releaseOwnedDir(lockDir, ownerPath, runToken, expected);
    return makeSlot(runId, 'failed', verification.reason, state);
  }

  const orphanState = scanOrphansImpl(childPid, run.userData);
  if (orphanState === 'OBSERVED_PIDS') {
    const state = pf.releaseOwnedDir(lockDir, ownerPath, runToken, expected);
    return makeSlot(runId, 'failed', 'orphan-observed', state);
  }
  if (orphanState === 'UNKNOWN' || orphanState === 'UNOBSERVABLE') {
    const state = pf.releaseOwnedDir(lockDir, ownerPath, runToken, expected);
    return makeSlot(runId, 'failed', 'orphan-unknown', state);
  }

  // Performance gate after the technical candidate is verified and before the
  // run marker is published. Fail/inconclusive never changes run_state.
  const performance = await evaluateRunPerformance(context, runId, run, verification);
  const performanceState = performance.state;
  const performanceEvidence = {
    state: performanceState,
    reason: performance.reason,
    metrics_sha256: verification.metricsSha,
    commands_sha256: verification.commandsSha,
  };

  let markerSha = null;
  try {
    const marker = pf.publishMarkerAtomic(run.root, run.marker, {
      run_id: runId,
      campaign_id: campaignId,
      mode: 'isolated',
      profile: runId,
      paths: run,
      exit_code: exit.code,
      exit_signal: exit.signal,
      started_at: startedAt,
      ended_at: now(),
      owner_token_sha256: pf.sha256Text(runToken),
      candidate: run.candidate,
      candidate_sha256: pf.sha256File(run.candidate),
      metrics: run.metrics,
      log: run.log,
      commands: run.commands,
      metrics_sha256: verification.metricsSha,
      log_sha256: verification.logSha,
      commands_sha256: verification.commandsSha,
      metrics_count: 1,
      log_count: countLogRecords(run.log),
      commands_count: countCommandRows(run.commands),
      cells: verification.record.cells,
      invalid_target_count: verification.record.invalid_target_count,
      gate_markers: verification.record.gate_markers,
      accepted_hashes: verification.record.accepted_hashes,
      orphan_state: orphanState,
      performance_state: performanceState,
      performance_evidence: performanceEvidence,
      supervisor_pid: process.pid,
      hostname: pf.os.hostname(),
      created_at: now(),
    }, ownerToken);
    markerSha = marker.content_sha256;
  } catch (e) {
    const state = pf.releaseOwnedDir(lockDir, ownerPath, runToken, expected);
    return makeSlot(runId, 'failed', 'marker-publish-failed:' + e.stage, state);
  }

  const releaseState = pf.releaseOwnedDir(lockDir, ownerPath, runToken, expected);
  if (releaseState !== 'released') {
    return makeSlot(runId, 'failed', 'run-lock-release', 'release-failed', run.marker, markerSha, performanceState);
  }
  return makeSlot(runId, 'passed', null, 'released', run.marker, markerSha, performanceState);
}

function finishCampaign(context) {
  const { map, campaignLock, campaignOwnerPath, campaignToken, campaignExpected, startState, startClose, slots, candidateState, reason, now } = context;

  let provisionalRecord = null;
  let provisionalError = null;
  try {
    provisionalRecord = pf.writeProvisional(map.campaign.provisional_verdict, {
      campaign_id: map.campaign_id,
      candidate_state: candidateState,
      reason,
      start_reservation: map.campaign.start_reservation,
      start_reservation_state: startState,
      start_reservation_close: startClose,
      runs: slots,
      created_at: now(),
    });
  } catch (e) {
    provisionalError = e.message;
  }

  if (provisionalError) {
    return { exitCode: 1, campaignState: 'PROVISIONAL-UNCONFIRMED', reason: provisionalError };
  }

  // Stage B: verify ownership, release, independently verify.
  let owned = false;
  try {
    owned = pf.verifyOwnedDir(campaignLock, campaignOwnerPath, campaignToken, campaignExpected);
  } catch (_) {
    owned = false;
  }
  let releaseState = 'unknown';
  if (owned) {
    try {
      releaseState = pf.releaseOwnedDir(campaignLock, campaignOwnerPath, campaignToken, campaignExpected);
    } catch (_) {
      releaseState = 'unknown';
    }
  }
  // A terminal verdict of ANY state needs an explicit verified release, or strict
  // lstat proof that BOTH the lock directory and owner path are ENOENT/ENOTDIR.
  // Unknown/other errors never collapse into absence and leave only the provisional.
  let releaseOk = releaseState === 'released';
  if (!releaseOk) {
    releaseOk = strictAbsent(campaignLock) === 'absent' && strictAbsent(campaignOwnerPath) === 'absent';
  }

  if (!releaseOk) {
    return { exitCode: 1, campaignState: 'PROVISIONAL', reason: 'campaign-lock-release-unverified' };
  }

  try {
    const terminal = pf.publishTerminalVerdict(map.campaign.terminal_verdict, {
      campaign_id: map.campaign_id,
      candidate_state: candidateState,
      reason,
      start_reservation: map.campaign.start_reservation,
      start_reservation_state: startState,
      start_reservation_close: startClose,
      runs: slots,
      created_at: now(),
    });
    return { exitCode: candidateState === 'VALID' ? 0 : 1, campaignState: terminal.state, reason };
  } catch (e) {
    return { exitCode: 1, campaignState: 'PROVISIONAL', reason: 'terminal-publish-failed' };
  }
}

async function runCampaign(options) {
  const opts = options || {};
  const deps = opts.deps || {};
  const spawnImpl = deps.spawn || childProcess.spawn;
  const scanOrphansImpl = deps.scanOrphans || scanOrphans;
  const now = deps.now || (() => new Date().toISOString());
  const signalState = opts.signalState || createSignalState();
  // One real event-loop turn so an already queued SIGINT/SIGTERM handler cannot
  // be skipped by Promise microtask ordering. Tests inject this deterministically.
  const yieldToSignals = typeof opts.yieldToSignals === 'function'
    ? opts.yieldToSignals
    : () => new Promise((resolve) => setImmediate(resolve));
  // Source identity is verified before any campaign resource is opened. The
  // production CLI passes the verified result; programmatic callers must inject
  // it explicitly, otherwise the campaign fails closed with no side effects.
  const sourceIdentity = opts.sourceIdentity
    || (typeof deps.verifySourceIdentity === 'function' ? deps.verifySourceIdentity() : null);
  if (!sourceIdentity || sourceIdentity.ok !== true) {
    return { exitCode: 2, campaignState: 'NONE', reason: 'source-identity-required' };
  }
  const map = opts.profileMap || pf.loadFrozenProfileMap();
  const protection = opts.protection || pf.loadAcceptedProtection();
  const campaignId = map.campaign_id;

  let rootParentId = null;
  try {
    pf.validateCampaignStartup(map, protection);
    rootParentId = pf.lstatOrNull(path.dirname(map.runs.run1.root));
    if (!rootParentId || !rootParentId.isDirectory()) throw new pf.IsolationError('root-parent-invalid');
  } catch (e) {
    return { exitCode: 2, campaignState: 'NONE', reason: e.reason || 'preflight-failed' };
  }

  const campaignLock = map.campaign.lock;
  const campaignOwnerPath = path.join(campaignLock, 'owner.json');
  let campaignLockId;
  try {
    campaignLockId = pf.acquireLockDir(campaignLock);
  } catch (e) {
    return { exitCode: 2, campaignState: 'NONE', reason: 'campaign-lock-held' };
  }

  const campaignToken = crypto.randomBytes(16).toString('hex');
  const ownerToken = campaignToken;
  let campaignOwnerId;
  try {
    campaignOwnerId = pf.writeOwnerManifest(campaignLock, campaignOwnerPath, {
      schema: 'er010b-lock-owner/1',
      campaign_id: campaignId,
      run_id: 'campaign',
      mode: 'supervisor',
      pid: process.pid,
      hostname: pf.os.hostname(),
      process_start_time: pf.processStartTime(process.pid),
      owner_token: campaignToken,
      created_at: now(),
      profile_root: campaignLock,
    });
  } catch (e) {
    pf.rollbackRunLock(campaignLock, campaignOwnerPath, { lockDir: campaignLockId, ownerFile: e.ownerFile || null });
    return { exitCode: 2, campaignState: 'NONE', reason: 'campaign-owner-write-failed:' + e.stage };
  }
  const campaignExpected = { lockDir: campaignLockId, ownerFile: campaignOwnerId };

  if (existsSync(map.campaign.start_reservation) || existsSync(map.campaign.provisional_verdict) || existsSync(map.campaign.terminal_verdict)) {
    const release = pf.releaseOwnedDir(campaignLock, campaignOwnerPath, campaignToken, campaignExpected);
    return { exitCode: 2, campaignState: 'NONE', reason: 'campaign-already-reserved', campaignLockState: release };
  }

  let start;
  if (signalState) signalState.step = 'start-reservation';
  try {
    start = createStartReservation(map.campaign.start_reservation, {
      schema: 'er010b-campaign-start/1',
      campaign_id: campaignId,
      profile_map_sha256: pf.PROFILE_MAP_SHA256,
      campaign_attempt_id: crypto.randomBytes(16).toString('hex'),
      owner_token_hash: pf.sha256Text(campaignToken),
      started_at: now(),
    });
  } catch (e) {
    if (e.start_reservation_state === 'existing') {
      const release = pf.releaseOwnedDir(campaignLock, campaignOwnerPath, campaignToken, campaignExpected);
      return { exitCode: 2, campaignState: 'NONE', reason: 'campaign-already-reserved', campaignLockState: release };
    }
    const slots = [
      makeSlot('run1', 'not-started', 'startup-aborted', 'not-acquired'),
      makeSlot('run2', 'not-started', 'campaign-stopped', 'not-acquired'),
    ];
    return finishCampaign({
      map, campaignLock, campaignOwnerPath, campaignToken, campaignExpected,
      startState: e.start_reservation_state || 'unknown', startClose: 'unknown',
      slots, candidateState: 'INVALID', reason: 'start-reservation-open-failed', now,
    });
  }

  // F1: a confirmed reservation is necessary but not sufficient — the close must
  // also be ok before any run lock, root, handshake, child or Electron can start.
  if (start.state !== 'confirmed' || start.close !== 'ok') {
    const reason = start.state !== 'confirmed'
      ? 'start-reservation-' + start.state
      : 'start-reservation-close-failed';
    const slots = [
      makeSlot('run1', 'not-started', 'startup-aborted', 'not-acquired'),
      makeSlot('run2', 'not-started', 'campaign-stopped', 'not-acquired'),
    ];
    return finishCampaign({
      map, campaignLock, campaignOwnerPath, campaignToken, campaignExpected,
      startState: start.state, startClose: start.close,
      slots, candidateState: 'INVALID', reason, now,
    });
  }

  const context = {
    map, protection, campaignId, spawnImpl, ownerToken, now, scanOrphansImpl,
    performanceEvaluator: opts.performanceEvaluator,
    campaignIdentity: { lockDir: campaignLockId, ownerFile: campaignOwnerId, token: campaignToken, startFile: start.fileId },
    rootParentId,
    expectedPartition: map.runs.run1.partition,
    signalState,
    yieldToSignals,
  };

  // Point 1: one event-loop turn after the campaign start reservation and
  // before run1 admission. A queued stop request prevents run1 entirely.
  signalState.step = 'pre-run1';
  await yieldToSignals();
  if (signalState.signal) {
    const stoppedSlots = [
      makeSlot('run1', 'not-started', signalReason(signalState), 'not-acquired'),
      makeSlot('run2', 'not-started', 'campaign-stopped', 'not-acquired'),
    ];
    signalState.step = 'verdict';
    return finishCampaign({
      map, campaignLock, campaignOwnerPath, campaignToken, campaignExpected,
      startState: start.state, startClose: start.close,
      slots: stoppedSlots, candidateState: 'INVALID', reason: signalReason(signalState), now,
    });
  }

  signalState.step = 'run1';
  const run1 = await executeRun('run1', context);
  signalState.step = 'gap';
  // Point 2: the true gap. run1 has fully returned, so its marker is published
  // and its run lock released before this turn is yielded.
  await yieldToSignals();
  // A stop request that arrives before run2 is eligible leaves run2 entirely
  // not-started: no lock, no root, no handshake, no child.
  const interruptedAfterRun1 = signalReason(signalState);
  if (interruptedAfterRun1 || run1.run_state !== 'passed' || run1.performance_state !== 'PASS') {
    const reason = interruptedAfterRun1 || (run1.run_state !== 'passed'
      ? (run1.run_reason || 'run1-failed')
      : 'run1-performance-' + String(run1.performance_state || 'inconclusive').toLowerCase());
    const slots = [run1, makeSlot('run2', 'not-started', interruptedAfterRun1 || 'run1-not-eligible', 'not-acquired')];
    if (signalState) signalState.step = 'verdict';
    return finishCampaign({
      map, campaignLock, campaignOwnerPath, campaignToken, campaignExpected,
      startState: start.state, startClose: start.close,
      slots, candidateState: 'INVALID', reason, now,
    });
  }

  signalState.step = 'run2';
  const run2 = await executeRun('run2', Object.assign({}, context, { expectedPartition: map.runs.run2.partition }));
  signalState.step = 'inter-run';
  // Point 3: after run2 fully returned, before inter-run/VALID adjudication.
  await yieldToSignals();
  const allPassed = run1.run_state === 'passed' && run2.run_state === 'passed'
    && run1.performance_state === 'PASS' && run2.performance_state === 'PASS';

  // Inter-run stability is a separate explicit gate evaluated only after both
  // runs are technically and performance eligible.
  let interRunState = 'INCONCLUSIVE';
  if (allPassed && !signalReason(signalState) && typeof opts.interRunEvaluator === 'function') {
    try {
      const result = await opts.interRunEvaluator({ run1, run2, map, protection });
      if (result && (result.state === 'PASS' || result.state === 'FAIL' || result.state === 'INCONCLUSIVE')) {
        interRunState = result.state;
      }
    } catch (_) {
      interRunState = 'INCONCLUSIVE';
    }
  }
  // Point 4: after the awaited inter-run evaluator, before the final decision.
  await yieldToSignals();
  // A signal received while run2 or the inter-run adjudication was pending can
  // never be ignored: an interrupted campaign is never VALID.
  const interrupted = signalReason(signalState);
  const valid = allPassed && interRunState === 'PASS' && !interrupted;
  const slots = [run1, run2];
  let reason;
  if (valid) reason = 'all-gates-passed';
  else if (interrupted) reason = interrupted;
  else if (run2.run_state !== 'passed') reason = run2.run_reason || 'run2-failed';
  else if (run2.performance_state !== 'PASS') reason = 'run2-performance-' + String(run2.performance_state || 'inconclusive').toLowerCase();
  else reason = 'inter-run-' + interRunState.toLowerCase();
  if (signalState) signalState.step = 'verdict';
  return finishCampaign({
    map, campaignLock, campaignOwnerPath, campaignToken, campaignExpected,
    startState: start.state, startClose: start.close,
    slots, candidateState: valid ? 'VALID' : 'INVALID', reason, now,
  });
}

module.exports = {
  parseCampaignArgs,
  droppedInherited,
  createSignalState,
  signalReason,
  installSignalHandlers,
  makeSlot,
  createStartReservation,
  awaitChild,
  scanOrphans,
  strictAbsent,
  isElectronHost,
  verifyCandidate,
  preLockRevalidate,
  postLockRevalidate,
  executeRun,
  finishCampaign,
  runCampaign,
  productionInterRunEvaluator,
  buildChildEnv: pf.buildChildEnv,
  HARNESS,
  GATE_IDS,
};

// ---------------------------------------------------------------------------
// production performance wiring (lazy gate require, after source identity)
// ---------------------------------------------------------------------------
function readCommandRowsFile(file) {
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function productionPerformanceEvaluator(protection, cache) {
  return async ({ run, verification }) => {
    try {
      const gate = require('./er010b_performance_gates.cjs');
      if (!cache.baseline) cache.baseline = gate.loadVerifiedBaseline(protection);
      if (!cache.baseline.ok) return { state: 'INCONCLUSIVE', reason: cache.baseline.reason };
      if (!cache.builders) cache.builders = await gate.loadExpressionBuilders();
      const rows = readCommandRowsFile(run.commands);
      const result = gate.evaluateRun({
        metrics: verification.metrics,
        rows,
        baselineCells: cache.baseline.cells,
        builders: cache.builders,
        allowPageEnableCold: true,
      });
      const cells = {};
      for (const cell of gate.CELLS) cells[cell] = gate.runCellStats(verification.metrics, cell);
      return { state: result.state, reason: result.reason, detail: result.detail, cells };
    } catch (_) {
      return { state: 'INCONCLUSIVE', reason: 'performance-evaluation-failed' };
    }
  };
}

function productionInterRunEvaluator(cache) {
  return async ({ run1, run2, map }) => {
    try {
      const gate = require('./er010b_performance_gates.cjs');
      if (!cache.baseline || !cache.baseline.ok) return { state: 'INCONCLUSIVE', reason: 'baseline-unavailable' };
      if (!run1 || typeof run1 !== 'object') return { state: 'INCONCLUSIVE', reason: 'run1-slot-missing' };
      if (!run2 || typeof run2 !== 'object') return { state: 'INCONCLUSIVE', reason: 'run2-slot-missing' };
      if (run1.run_id !== 'run1') return { state: 'INCONCLUSIVE', reason: 'run1-slot-id-mismatch' };
      if (run2.run_id !== 'run2') return { state: 'INCONCLUSIVE', reason: 'run2-slot-id-mismatch' };
      if (!map || typeof map !== 'object' || !map.runs || typeof map.runs !== 'object') {
        return { state: 'INCONCLUSIVE', reason: 'profile-map-missing' };
      }
      const profileRun1 = map.runs.run1;
      const profileRun2 = map.runs.run2;
      if (!profileRun1 || profileRun1.run_id !== 'run1'
        || typeof profileRun1.metrics !== 'string' || !path.isAbsolute(profileRun1.metrics)) {
        return { state: 'INCONCLUSIVE', reason: 'run1-profile-metrics-path-invalid' };
      }
      if (!profileRun2 || profileRun2.run_id !== 'run2'
        || typeof profileRun2.metrics !== 'string' || !path.isAbsolute(profileRun2.metrics)) {
        return { state: 'INCONCLUSIVE', reason: 'run2-profile-metrics-path-invalid' };
      }
      const cellsOf = (metrics) => Object.fromEntries(gate.CELLS.map((cell) => [cell, gate.runCellStats(metrics, cell)]));
      const run1Metrics = JSON.parse(fs.readFileSync(profileRun1.metrics, 'utf8'));
      const run2Metrics = JSON.parse(fs.readFileSync(profileRun2.metrics, 'utf8'));
      return gate.evaluateCampaign({
        baselineCells: cache.baseline.cells,
        run1: { state: 'PASS', cells: cellsOf(run1Metrics) },
        run2: { state: 'PASS', cells: cellsOf(run2Metrics) },
      });
    } catch (_) {
      return { state: 'INCONCLUSIVE', reason: 'inter-run-evaluation-failed' };
    }
  };
}

if (require.main === module) {
  // EPIPE-only guards must be in place before the first CLI log line: a closed
  // RemoteCommander output reader must never abort the Supervisor itself.
  output.installEpipeGuards([process.stdout, process.stderr]);
  const parsed = parseCampaignArgs(process.argv);
  if (!parsed.ok) {
    console.error('[supervisor] FATAL: ' + parsed.reason);
    process.exit(2);
  }
  if (!isElectronHost()) {
    console.error('[supervisor] FATAL: campaign must be launched by the Electron host (process.execPath must be Electron)');
    process.exit(2);
  }
  // Source identity is the first verification, before any campaign file is read.
  const sourceIdentity = pf.verifySourceIdentityManifest(
    Object.assign({ root: pf.REPO }, pf.SOURCE_IDENTITY_EXPECTED || {}),
  );
  if (!sourceIdentity.ok) {
    console.error('[supervisor] FATAL: ' + sourceIdentity.reason);
    process.exit(2);
  }
  let map;
  let protection;
  try {
    map = pf.loadFrozenProfileMap();
    protection = pf.loadAcceptedProtection();
  } catch (e) {
    console.error('[supervisor] FATAL: ' + (e.reason || e.message));
    process.exit(2);
  }
  if (parsed.campaign !== map.campaign_id) {
    console.error('[supervisor] FATAL: invalid campaign id');
    process.exit(2);
  }
  // Revision 20 section 13.14: SIGINT/SIGTERM handlers exist only after every
  // read-only preflight check has passed, and are removed once the campaign
  // operation settles (success, refusal or fatal).
  const signalState = createSignalState();
  const uninstallSignalHandlers = installSignalHandlers(signalState, process);
  const settle = (code) => {
    uninstallSignalHandlers();
    process.exit(code);
  };
  const dropped = droppedInherited(process.env);
  if (dropped.length) console.log('[supervisor] ignored inherited: ' + dropped.join(','));
  const performanceCache = {};
  runCampaign({
    profileMap: map,
    protection,
    sourceIdentity,
    signalState,
    performanceEvaluator: productionPerformanceEvaluator(protection, performanceCache),
    interRunEvaluator: productionInterRunEvaluator(performanceCache),
  })
    .then((result) => settle(result.exitCode))
    .catch((e) => {
      console.error('[supervisor] FATAL: ' + (e.reason || e.message));
      settle(3);
    });
}
