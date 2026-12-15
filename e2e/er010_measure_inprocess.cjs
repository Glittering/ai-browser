// e2e/er010_measure_inprocess.cjs — ER-010A Phase-A baseline measurement harness.
//
// ER-010A-CORRECTION-01: measurement/evidence-only corrections. No optimization,
// no production edits. Real in-process Electron, real PageManager, local loopback
// fixtures, hidden BrowserWindow (show:false). All scenarios go through product
// paths; no gate is bypassed. Missing evidence is reported INCONCLUSIVE/UNKNOWN.
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

// Close the complete PageManager, not just the scenario tabs the Harness opened.
// closeTab() intentionally creates a replacement human tab when the last tab is
// closed while PageManager is still live. Register every remaining WebContents
// first, then use PageManager.close() so its _closed guard prevents that behavior.
//
// ER-010B-HARNESS-UNWRAP-01: PageManager.close() destroys the tab WebContents and
// clears pm.tabs, so after it returns there is no way to reach a wrapped debugger
// through the tab map. Every measured view (residual views included) must
// therefore be unwrapped here, while its exact debugger reference is still
// available, and the close/wait/collection sequence may only run once every
// unwrap is proved. A callback that throws, returns non-true, or leaves the
// debugger wrapped aborts before any WebContents is destroyed.
// ER-010B-HARNESS-UNWRAP-01: every return path of the close helper carries the
// same fields, so callers (including the lifecycle log) can read the evidence
// without shape guards. ok/reason stay the only verdict-bearing fields.
function closureResult(fields) {
  return Object.assign({
    ok: false,
    reason: null,
    registry_error: null,
    residual_tab_ids: [],
    registered_tab_ids: [],
    debugger_unwrap: { attempted: 0, unwrapped_tab_ids: [], failure: null },
    closure: null,
    close_error: null,
    wait_error: null,
    collect_error: null,
  }, fields);
}

async function closePageManagerForEvidence(options) {
  const opts = options || {};
  const pm = opts.pm;
  const measuredViews = opts.measuredViews;
  const waitForMeasuredClosure = opts.waitForMeasuredClosure;
  const collectMeasuredViewClosure = opts.collectMeasuredViewClosure;
  const unwrapMeasuredDebugger = opts.unwrapMeasuredDebugger;
  const deadlineMs = Number.isFinite(opts.deadlineMs) ? opts.deadlineMs : 2000;
  if (!pm || !(pm.tabs instanceof Map) || !(measuredViews instanceof Map)
    || typeof waitForMeasuredClosure !== 'function'
    || typeof collectMeasuredViewClosure !== 'function') {
    return closureResult({ reason: 'page-manager-closure-input-invalid' });
  }
  if (typeof unwrapMeasuredDebugger !== 'function') {
    return closureResult({
      reason: 'debugger-unwrapping-callback-missing',
      registered_tab_ids: Array.from(measuredViews.keys()),
      debugger_unwrap: { attempted: 0, unwrapped_tab_ids: [], failure: { tab_id: null, detail: 'callback-missing' } },
    });
  }

  const residualTabIds = [];
  let registryError = null;
  try {
    for (const [tid, view] of pm.tabs.entries()) {
      const wc = view && view.webContents;
      if (!Number.isInteger(tid) || !wc || typeof wc.isDestroyed !== 'function') {
        registryError = registryError || 'page-manager-residual-view-invalid';
        continue;
      }
      const existing = measuredViews.get(tid);
      if (existing) {
        if (existing.wc !== wc) registryError = registryError || 'page-manager-view-identity-mismatch';
        continue;
      }
      // Capture the exact debugger reference now: once the WebContents is
      // destroyed it can no longer be read from the record's webContents.
      let residualDbg = null;
      try { residualDbg = wc.debugger || null; } catch (_) { residualDbg = null; }
      measuredViews.set(tid, {
        wc,
        dbg: residualDbg,
        tag: 'residual-' + String(wc.id === undefined ? tid : wc.id),
        residual: true,
      });
      residualTabIds.push(tid);
    }
  } catch (error) {
    registryError = registryError || ('page-manager-registry-failed:' + String((error && error.message) || error));
  }

  // An unaccountable residual view has an unknown debugger identity: it can be
  // neither unwrapped nor safely destroyed, and the closure proof cannot be
  // completed. Stop before the unwrap pass, PageManager.close(), the wait and
  // the collection instead of closing over a view that is not fully described.
  if (registryError) {
    return closureResult({
      reason: registryError,
      registry_error: registryError,
      residual_tab_ids: residualTabIds,
      registered_tab_ids: Array.from(measuredViews.keys()),
    });
  }

  // Unwrap pass: runs over the final registry, so residual tabs are included,
  // and completes before PageManager.close() destroys anything.
  const unwrappedTabIds = [];
  let unwrapFailure = null;
  for (const [tid, rec] of measuredViews.entries()) {
    let unwrapOk = false;
    let detail = null;
    try {
      unwrapOk = unwrapMeasuredDebugger(rec, tid) === true;
    } catch (error) {
      detail = String((error && error.message) || error);
    }
    if (unwrapOk) {
      unwrappedTabIds.push(tid);
      continue;
    }
    if (!unwrapFailure) {
      unwrapFailure = { tab_id: tid, detail: detail || 'debugger-still-wrapped' };
    }
  }
  const debuggerUnwrap = {
    attempted: measuredViews.size,
    unwrapped_tab_ids: unwrappedTabIds,
    failure: unwrapFailure,
  };
  if (unwrapFailure) {
    return closureResult({
      reason: 'debugger-unwrapping-failed',
      residual_tab_ids: residualTabIds,
      registered_tab_ids: Array.from(measuredViews.keys()),
      debugger_unwrap: debuggerUnwrap,
    });
  }

  let closeError = null;
  try {
    if (typeof pm.close !== 'function') throw new Error('PageManager.close is unavailable');
    pm.close();
  } catch (error) {
    closeError = String((error && error.message) || error);
  }

  let waitError = null;
  try {
    await waitForMeasuredClosure(deadlineMs);
  } catch (error) {
    waitError = String((error && error.message) || error);
  }

  let closure = null;
  let collectError = null;
  try {
    closure = collectMeasuredViewClosure();
  } catch (error) {
    collectError = String((error && error.message) || error);
  }

  let reason = null;
  if (closeError) reason = 'page-manager-close-failed';
  if (!reason && waitError) reason = 'measured-view-wait-failed';
  if (!reason && collectError) reason = 'measured-view-collection-failed';
  if (!reason && (!closure || closure.ok !== true)) {
    reason = (closure && closure.reason) || 'measured-view-closure-inconclusive';
  }

  return closureResult({
    ok: reason === null,
    reason,
    registry_error: registryError,
    residual_tab_ids: residualTabIds,
    registered_tab_ids: Array.from(measuredViews.keys()),
    debugger_unwrap: debuggerUnwrap,
    closure,
    close_error: closeError,
    wait_error: waitError,
    collect_error: collectError,
  });
}

// ER-010B entry contract: the installed Electron 45.5.0 default-app loader
// dynamically imports this file as its positional application after setting
// process.defaultApp = true. In that invocation require.main !== module, so the
// export-only guard below would silently skip the Harness. This predicate is the
// exact, fail-closed distinction between that one invocation and an ordinary
// Node require() of this file as a helper module. Every leg is required; there is
// no environment override, timer, fallback or broad "any Electron process" mode.
function isDefaultAppHarnessEntry(runtime) {
  const rt = runtime || process;
  const versions = rt && rt.versions;
  if (!versions || typeof versions.electron !== 'string' || versions.electron === '') return false;
  if (rt.defaultApp !== true) return false;
  const argv = rt.argv;
  const filename = rt.filename === undefined ? __filename : rt.filename;
  if (!Array.isArray(argv) || typeof argv[1] !== 'string' || typeof filename !== 'string' || filename === '') return false;
  try {
    return path.resolve(argv[1]) === path.resolve(filename);
  } catch (_) {
    return false;
  }
}

// ER-010B-SAMPLE-ID-01: pure projection of one measured sample into the persisted
// evidence record. The sample identity is its own already-computed scenario string,
// so it is copied verbatim and never synthesized. No clock read, await or CDP call
// is involved; every previously persisted field is retained unchanged.
function describeMeasuredSample(sample) {
  const s = sample || {};
  return {
    id: s.id,
    ref: s.ref,
    viewTag: s.viewTag,
    scenario: s.scenario,
    commandWindow: s.commandWindow,
    pointerCenter: s.pointerCenter,
    readyBefore: s.readyBefore,
    readyAfter: s.readyAfter,
    readyPair: s.readyPair,
    readyOk: s.readyOk,
    navOk: s.navOk,
    main_frame_navigation_observed: s.main_frame_navigation_observed,
    actionMs: s.actionMs,
    prepMs: s.prepMs,
    commandCount: s.commandCount,
    histogram: s.histogram,
    order: s.order,
    success: s.success,
    clickedVia: s.clickedVia,
    page_changed: s.page_changed,
    error: s.error,
    expectedMarker: s.expectedMarker,
    actualTarget: s.actualTarget,
    targetReached: s.targetReached,
    trustedClickDelivered: s.trustedClickDelivered,
    visibilityPre: s.visibilityPre,
    visibilityPost: s.visibilityPost,
    hasFocusPre: s.hasFocusPre,
    hasFocusPost: s.hasFocusPost,
    events: s.events,
    valid: s.valid,
  };
}

if (require.main !== module && !isDefaultAppHarnessEntry()) {
  module.exports = { closePageManagerForEvidence, isDefaultAppHarnessEntry, describeMeasuredSample };
} else {
// ER-010B-OUTPUT-PIPE-ISOLATION-01: every actual Harness entry mode installs
// EPIPE-only guards before its first console write, including startup/isolation
// failures. Importing this file as a plain-Node helper returns above and never
// mutates the importer's streams.
const output = require('./er010b_output.cjs');
output.installEpipeGuards([process.stdout, process.stderr]);

const REPO = '/Users/Zhuanz/Documents/trae_projects/ai-browser-element-pipeline';

// ER-010A-HIDDEN-WINDOW-PROBE-01: diagnostic-only mode. Activated exclusively by
// AI_BROWSER_HIDDEN_WINDOW_DIAGNOSTIC=1. The ordinary full harness is preserved for
// any future separately authorized task and is never triggered by this flag.
//
// ER-010A-FULL-BASELINE-01: full six-cell baseline mode, selected by the explicit
// compatibility path ER010A_COMPAT_REPRO=1 AND AI_BROWSER_FULL_BASELINE=1.
//
// ER-010B-MODE-01: isolated supervised mode. Mode resolution is a total, default-reject
// function in the pure preflight module. The one-time handshake is verified and consumed
// here, before require('electron'); every path is bound from the frozen profile. The
// validate-only selector performs read-only checks and exits with no side effects.
// No measurement function, sampling rule, click path, target proof or metric changes.
const preflight = require('./er010b_preflight.cjs');

let STARTUP;
try {
  STARTUP = preflight.resolveMode(process.env, preflight.FROZEN_CAMPAIGN_ID);
} catch (e) {
  console.error('[isolation] FATAL: ' + (e.reason || e.message));
  process.exit(2);
}

const DIAGNOSTIC_ONLY = STARTUP.kind === 'diagnostic';
const FULL_BASELINE = STARTUP.kind === 'compat';
const ER010B_MODE = STARTUP.kind === 'isolated' || STARTUP.kind === 'validate-only';
// One immutable policy for the main-document trusted-event probe. Actual
// measurement modes (compat, isolated) require it; diagnostic installs its own
// inline probe and validate-only exits before Electron.
const TRUSTED_EVENT_PROBE = preflight.trustedEventProbeEnabled(STARTUP.kind);
let ER010B_PROFILE_MAP = null;
let ER010B_PROTECTION = null;
let ER010B_RUN = null;
let ER010B_NONCE_HASH = null;
let ER010B_STARTED_AT = null;
let ER010B_ACCEPTED_BEFORE = null;
let ER010B_ACCEPTED_BEFORE_FILE = null;
if (ER010B_MODE) {
  try {
    ER010B_PROFILE_MAP = preflight.loadFrozenProfileMap();
    ER010B_PROTECTION = preflight.loadAcceptedProtection();
    if (STARTUP.kind === 'validate-only') {
      const summary = preflight.runValidateOnly(process.env, ER010B_PROFILE_MAP, ER010B_PROTECTION);
      console.log('[isolation] validate-only OK run=' + summary.runId + ' campaign=' + summary.campaignId);
      process.exit(0);
    }
    const handshake = preflight.verifyAndConsumeHandshake(process.env, ER010B_PROFILE_MAP);
    ER010B_RUN = handshake.runProfile;
    ER010B_NONCE_HASH = handshake.nonceHash;
    preflight.validateChildIsolated(ER010B_RUN, ER010B_PROFILE_MAP, ER010B_PROTECTION);
    // Source identity is verified before Electron or any product module loads.
    const sourceIdentity = preflight.verifySourceIdentityManifest(
      Object.assign({ root: REPO }, preflight.SOURCE_IDENTITY_EXPECTED || {}),
    );
    if (!sourceIdentity.ok) throw new Error('source identity: ' + sourceIdentity.reason);
    ER010B_STARTED_AT = new Date().toISOString();
    ER010B_ACCEPTED_BEFORE = preflight.buildAcceptedHashList(ER010B_PROTECTION);
    ER010B_ACCEPTED_BEFORE_FILE = path.join(
      ER010B_RUN.root,
      'ER010B-ACCEPTED-HASHES-BEFORE-' + ER010B_RUN.run_id + '.txt',
    );
    preflight.writeFileChecked(
      ER010B_ACCEPTED_BEFORE_FILE,
      preflight.serializeHashList(ER010B_ACCEPTED_BEFORE),
      0o600,
      'accepted-before',
    );
  } catch (e) {
    console.error('[isolation] FATAL: ' + (e.reason || e.message));
    process.exit(2);
  }
}

const DIAG_USER_DATA = '/private/tmp/er010a-hidden-probe01-userdata-20261208';
const DIAG_PARTITION = 'er010a-hidden-probe01-memory-20261208';
const FULL_USER_DATA = '/private/tmp/er010a-full-baseline-userdata-20261208';
const FULL_PARTITION = 'er010a-full-baseline-memory-20261208';
const DIAG_SWITCHES = [
  'disable-backgrounding-occluded-windows',
  'disable-renderer-backgrounding',
  'disable-background-timer-throttling',
];
const OUT_LOG = ER010B_MODE ? ER010B_RUN.log : (DIAGNOSTIC_ONLY
  ? '/private/tmp/er010a-hidden-probe01-measure.log'
  : '/private/tmp/er010a-full-baseline-measure.log');
const OUT_METRICS = ER010B_MODE ? ER010B_RUN.metrics : (DIAGNOSTIC_ONLY
  ? '/private/tmp/er010a-hidden-probe01-metrics.json'
  : '/private/tmp/er010a-full-baseline-metrics.json');
const OUT_COMMANDS = ER010B_MODE ? ER010B_RUN.commands : (DIAGNOSTIC_ONLY
  ? '/private/tmp/er010a-hidden-probe01-commands.jsonl'
  : '/private/tmp/er010a-full-baseline-commands.jsonl');

const EXPECT_USER_DATA = ER010B_MODE ? ER010B_RUN.userData : (DIAGNOSTIC_ONLY ? DIAG_USER_DATA : FULL_USER_DATA);
const EXPECT_PARTITION = ER010B_MODE ? ER010B_RUN.partition : (DIAGNOSTIC_ONLY ? DIAG_PARTITION : FULL_PARTITION);

// ---------------------------------------------------------------------------
// env contract (before app.whenReady)
// ---------------------------------------------------------------------------
const envChecks = {
  userData: process.env.AI_BROWSER_USER_DATA === EXPECT_USER_DATA,
  partition: process.env.AI_BROWSER_VIEW_PARTITION === EXPECT_PARTITION,
  partitionNonPersistent: !String(process.env.AI_BROWSER_VIEW_PARTITION || '').startsWith('persist:'),
  networkCaptureOff: process.env.AI_BROWSER_NETWORK_CAPTURE === '0',
  identityOff: process.env.AI_BROWSER_IDENTITY === '0',
  ci: process.env.CI === '1',
  runAsNodeRemoved: process.env.ELECTRON_RUN_AS_NODE === undefined,
};
for (const [k, v] of Object.entries(envChecks)) {
  console.log(`[env] ${k}=${v}`);
  if (!v) { console.error(`[env] FATAL: ${k} assertion failed`); process.exit(2); }
}
const { app, BrowserWindow } = require('electron');
// In diagnostic and full-baseline modes, append the product's exact anti-backgrounding
// switches (mirroring src/main/index.js:542-544) BEFORE app readiness. Production
// source and global launch behavior are untouched.
if (DIAGNOSTIC_ONLY || FULL_BASELINE || ER010B_MODE) {
  for (const sw of DIAG_SWITCHES) app.commandLine.appendSwitch(sw);
}
app.setPath('userData', EXPECT_USER_DATA);

// ---------------------------------------------------------------------------
// metrics
// ---------------------------------------------------------------------------
const hr = () => Number(process.hrtime.bigint() / 1000n) / 1000; // ms float
const commandRows = [];   // every CDP command: persisted to JSONL
const lifecycle = [];     // attach/detach with awaited durations
const prepSpans = [];     // _ensureAxHandles intervals
const scenarios = [];     // per-scenario records
const directEH = [];      // direct ensureHandles captures
const inconclusive = [];  // scenarios not genuinely exercised
let PORT = 0;
let PORT2 = 0;

// Graceful partial persistence: on controller SIGINT/SIGTERM, write command rows
// and partial metrics so evidence survives an interrupted run. Never rewrites a
// prior .exit marker; the process exit code reflects the signal.
let persistedPartial = false;
function persistPartial(reason) {
  if (persistedPartial) return;
  persistedPartial = true;
  // Never write or rename into the final OUT_COMMANDS/metrics path.
  writePartialEvidence(reason);
}
process.on('SIGINT', () => { console.error('[signal] SIGINT — persisting partial evidence'); persistPartial('SIGINT'); process.exit(130); });
process.on('SIGTERM', () => { console.error('[signal] SIGTERM — persisting partial evidence'); persistPartial('SIGTERM'); process.exit(143); });

const state = {
  wrapping: false,
  viewTag: null,
  scenario: 'init',
  hook: null,        // async (method) => void, awaited before forwarding
  failMethod: null,  // method name to throw (harness fault injection)
};

// ER-010B command-evidence/2 accounting. Per-view sequence counters persist
// across wrap/unwrap toggles (the overhead block re-wraps the same view many
// times); the module-wide counter spans every wrapped view.
const viewSeqByTag = new Map();
function viewCounter(tag) {
  let counter = viewSeqByTag.get(tag);
  if (!counter) { counter = { seq: 0, inFlight: 0 }; viewSeqByTag.set(tag, counter); }
  return counter;
}
const INSTRUMENT = {
  globalInvocationSeq: 0,
  globalInFlight: 0,
  sealed: false,
  sealedGlobalInvocationCount: null,
  sealedInvocationsByView: null,
  postSealInvocationCount: 0,
  expressionDigestsFinalized: false,
  evidenceAborted: false,
  runtimeEvaluateExpressionCount: 0,
  retainedExpressionUtf8BytesTotal: 0,
  retainedExpressionUtf8BytesMax: 0,
};
const expressionByRow = new WeakMap();
// Loaded lazily only when a sample first needs the pure shared rules. In
// isolated mode this is after the pre-Electron source-identity verification.
let gateModule = null;
function getGateModule() {
  if (!gateModule) gateModule = require('./er010b_performance_gates.cjs');
  return gateModule;
}
// Every measured fixture/correctness/overhead/lifecycle tab ever created.
const measuredViews = new Map();

function sha256Text(text) {
  return crypto.createHash('sha256').update(Buffer.from(String(text), 'utf8')).digest('hex');
}

// Runtime.evaluate failures never serialize protocol/exception text.
function sanitizeCommandError(method, err) {
  if (method !== 'Runtime.evaluate') return { error: String((err && err.message) || err) };
  const cls = err && typeof err.name === 'string' && /^[A-Za-z][A-Za-z0-9_.-]{0,40}$/.test(err.name)
    ? err.name : null;
  const code = err && typeof err.code === 'string' && /^[A-Za-z0-9_.-]{1,40}$/.test(err.code)
    ? err.code : null;
  return { error: 'CDP_RUNTIME_EVALUATE_FAILED', error_class: cls, error_code: code };
}

function classifyParams(method, params) {
  if (!params || typeof params !== 'object') return null;
  if (method === 'DOM.resolveNode') return { backendNodeId: params.backendNodeId };
  if (method === 'Runtime.callFunctionOn') {
    const a = Array.isArray(params.arguments) && params.arguments[0];
    return { objectId: params.objectId, argValue: a ? a.value : undefined };
  }
  if (method === 'DOM.getDocument') return { depth: params.depth };
  if (method === 'Input.dispatchMouseEvent') {
    // Sanitized pointer summary: coordinates and button state only, no page payload.
    // Fields the product does not send for a given event type are recorded as null.
    const s = {
      type: params.type, x: params.x, y: params.y,
      button: params.button === undefined ? null : params.button,
      buttons: params.buttons === undefined ? null : params.buttons,
      clickCount: params.clickCount === undefined ? null : params.clickCount,
    };
    if (params.modifiers != null) s.modifiers = params.modifiers;
    if (params.pointerType != null) s.pointerType = params.pointerType;
    return s;
  }
  return null;
}

function wrapDebugger(view, tag) {
  const dbg = view.webContents.debugger;
  if (wrappedDbgs.has(dbg)) return;
  const origSend = dbg.sendCommand;
  const origDesc = Object.getOwnPropertyDescriptor(dbg, 'sendCommand');
  // NOTE: attach/detach are NOT wrapped here. Replacing their native (void)
  // return with a Promise changes PageManager's synchronous attach contract and
  // crashed Electron in an earlier run. They are measured by a dedicated probe.
  dbg.sendCommand = function (method, params) {
    if (INSTRUMENT.sealed) {
      // One-way post-seal guard: reject before forwarding, never append a row.
      INSTRUMENT.postSealInvocationCount += 1;
      const err = new Error('er010b-post-seal-invocation');
      err.code = 'ER010B_POST_SEAL_INVOCATION';
      throw err;
    }
    const scenario = state.scenario;
    const counter = viewCounter(tag);
    const seq = counter.seq++;
    const globalSeq = INSTRUMENT.globalInvocationSeq++;
    counter.inFlight += 1;
    INSTRUMENT.globalInFlight += 1;
    const t0 = hr();
    const paramsSummary = method === 'Input.dispatchMouseEvent' ? classifyParams(method, params) : undefined;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      counter.inFlight -= 1;
      INSTRUMENT.globalInFlight -= 1;
    };
    const appendCommandRow = (row, expression) => {
      // A late completion after a timeout must not mutate partial evidence.
      if (INSTRUMENT.evidenceAborted) return;
      if (INSTRUMENT.expressionDigestsFinalized) {
        INSTRUMENT.postSealInvocationCount += 1;
        throw new Error('er010b-post-finalization-append');
      }
      if (method === 'Runtime.evaluate' && typeof expression === 'string') expressionByRow.set(row, expression);
      commandRows.push(row);
    };
    const buildRow = (t1, ok) => ({
      scenario, view: tag, seq, invocation_seq_global: globalSeq, method, t0, t1,
      durMs: t1 - t0, ok, params: classifyParams(method, params), paramsSummary,
    });
    const proceed = () => {
      if (!state.wrapping) {
        // Defensive pass-through: allocated sequence has no row and must fail
        // closed at seal time; release the in-flight counters regardless.
        release();
        return origSend.call(dbg, method, params);
      }
      // Capture the exact expression after the hook settles and immediately
      // before the forced-failure branch or the real send boundary.
      const expression = method === 'Runtime.evaluate' && params && typeof params.expression === 'string'
        ? params.expression : null;
      if (state.failMethod && method === state.failMethod) {
        const err = new Error('er010a-forced: ' + method + ' failure');
        appendCommandRow(Object.assign(buildRow(hr(), false), { error: 'forced-failure', forced: true }), expression);
        release();
        return Promise.reject(err);
      }
      let ret;
      try {
        ret = origSend.call(dbg, method, params);
      } catch (err) {
        // Preserve the caller-visible synchronous exception unchanged.
        appendCommandRow(Object.assign(buildRow(hr(), false), sanitizeCommandError(method, err)), expression);
        release();
        throw err;
      }
      return Promise.resolve(ret).then(
        (res) => {
          const t1 = hr();
          let raw;
          if (method === 'Runtime.callFunctionOn') raw = String(res && res.result && res.result.value);
          let extra = null;
          if (method === 'Accessibility.getFullAXTree') extra = { nodeCount: (res && res.nodes && res.nodes.length) || 0 };
          if (method === 'DOM.resolveNode') extra = { hasObjectId: !!(res && res.object && res.object.objectId) };
          appendCommandRow(Object.assign(buildRow(t1, true), { raw, extra }), expression);
          release();
          return res;
        },
        (err) => {
          appendCommandRow(Object.assign(buildRow(hr(), false), sanitizeCommandError(method, err)), expression);
          release();
          throw err;
        }
      );
    };
    // Deterministic harness coordination (S13 mutation / S12 stale snapshot)
    if (state.hook) {
      const h = state.hook;
      let hookValue;
      try {
        hookValue = h(method, params);
      } catch (e) {
        // P3: synchronous hook throw releases the counters but allocates a
        // sequence with no row, so the missing sequence fails the run closed.
        release();
        throw e;
      }
      return Promise.resolve(hookValue).then(proceed, (e) => { console.error('[hook]', e && e.message); return proceed(); })
        .catch((e) => { release(); throw e; });
    }
    try {
      return proceed();
    } catch (e) {
      release();
      throw e;
    }
  };

  // attach/detach: NOT wrapped (see note above); measured by the dedicated probe.
  dbg.__er010a_origDesc = origDesc;
  state.wrapping = true;
  wrappedDbgs.add(dbg);
}

const wrappedDbgs = new Set();

// ER-010B-HARNESS-UNWRAP-01: accept either a view ({webContents}) or the exact
// debugger object captured when the view was measured. The captured object stays
// valid after the WebContents is destroyed; re-reading webContents.debugger is not.
function debuggerOf(viewOrDbg) {
  if (!viewOrDbg) return null;
  if (viewOrDbg.webContents) return viewOrDbg.webContents.debugger || null;
  // A bare debugger object is identified by its own sendCommand member.
  return typeof viewOrDbg.sendCommand === 'function' ? viewOrDbg : null;
}

function unwrapDebugger(viewOrDbg) {
  const dbg = debuggerOf(viewOrDbg);
  if (!dbg || !wrappedDbgs.has(dbg)) return false;
  // Restore exact own-property descriptor when one existed; otherwise delete the
  // own override so the inherited method is used. Never delete attach/detach:
  // they are native own/inherited members and are not wrapped.
  const desc = dbg.__er010a_origDesc;
  try {
    if (desc) Object.defineProperty(dbg, 'sendCommand', desc);
    else delete dbg.sendCommand;
  } catch (_) { try { delete dbg.sendCommand; } catch (_) {} }
  delete dbg.__er010a_origDesc;
  delete dbg.__er010a_origSend;
  wrappedDbgs.delete(dbg);
  state.wrapping = false;
  state.hook = null;
  state.failMethod = null;
  return true;
}

let origEnsure = null;
function wrapPrep(pm) {
  origEnsure = pm._ensureAxHandles;
  pm._ensureAxHandles = function (view, tabId) {
    const scenario = state.scenario;
    const t0 = hr();
    return Promise.resolve(origEnsure.call(pm, view, tabId)).then(
      (r) => { prepSpans.push({ scenario, t0, t1: hr(), view: view && view.webContents && view.webContents.id }); return r; },
      (e) => { prepSpans.push({ scenario, t0, t1: hr(), view: view && view.webContents && view.webContents.id, error: String((e && e.message) || e) }); throw e; }
    );
  };
}
function unwrapPrep(pm) { delete pm._ensureAxHandles; origEnsure = null; }

// ---------------------------------------------------------------------------
// Ready snapshots, navigation marker, bounded drain and digest finalization
// ---------------------------------------------------------------------------
function captureReadySnapshot(pm, view, tid, navState) {
  const snapshot = { serialized: null, refs: null, ready: false };
  try {
    const wc = view && view.webContents;
    const entry = pm._cdpTabs.get(tid);
    const record = pm._dialogWatched.get(tid);
    const listenerFn = entry ? entry.listenerFn : null;
    let wcAlive = false;
    let debuggerAttached = null;
    try { wcAlive = !!wc && !wc.isDestroyed(); } catch (_) { wcAlive = false; }
    try { debuggerAttached = wc ? wc.debugger.isAttached() : null; } catch (_) { debuggerAttached = null; }
    const ready = !!(entry && wc && pm._isArmingComplete(entry, wc, tid));
    snapshot.serialized = {
      viewTag: wc ? 'v' + wc.id : null,
      wcId: wc ? wc.id : null,
      wcAlive,
      currentViewOwnsWc: !!(pm._getView(tid) === view && view && view.webContents === wc),
      entry_present: !!entry,
      entry_generation: entry ? entry.generation : null,
      entry_wc_id: entry ? entry.wcId : null,
      entry_owner_matches: !!(entry && pm._cdpTabs.get(tid) === entry && entry.wc === wc
        && entry.wcId === wc.id && pm._cdpEntriesByWc.get(wc) === entry),
      entry_in_strong_registry: !!(entry && pm._allCdpEntries.has(entry)),
      listener_installed: !!(entry && entry.listener === true && entry.listenerState === 'installed'
        && entry.rollbackPending !== true && entry.listenerFn != null),
      listener_fn_present: !!(entry && entry.listenerFn != null),
      page_acked: !!(entry && entry.acked.has('Page')),
      page_pending: !!(entry && entry.pending.has('Page')),
      page_poisoned: !!(entry && entry.poisoned.has('Page')),
      watch_record_present: !!record,
      watch_record_wc_id: record ? record.wcId : null,
      watch_record_entry_generation: record && record.entry ? record.entry.generation : null,
      watch_record_hooked: !!(record && record.hooked === true),
      watch_record_owner_matches: !!(record && entry && record.entry === entry && record.wc === wc
        && record.wcId === wc.id && record.hooked === true && pm._cdpTabs.get(tid) === entry),
      dialog_watched: !!(pm._isDialogWatched(tid, view)),
      debugger_attached: debuggerAttached,
      ready,
      main_frame_navigation_observed: !!(navState && navState.observed === true),
      main_frame_navigation_unknown: !!(navState && (navState.unknown === true || navState.attached !== true)),
    };
    snapshot.refs = { view, wc, entry: entry || null, listenerFn: listenerFn || null, watchRecord: record || null };
    snapshot.ready = ready;
  } catch (_) {
    snapshot.serialized = {
      ready: false, snapshot_error: 'snapshot-failed',
      main_frame_navigation_observed: !!(navState && navState.observed === true),
      main_frame_navigation_unknown: true,
    };
    snapshot.refs = { view: null, wc: null, entry: null, listenerFn: null, watchRecord: null };
    snapshot.ready = false;
  }
  return snapshot;
}

function compareReadyPair(before, after, kind) {
  const b = before.refs;
  const a = after.refs;
  // Serialized Ready rules (including the cold after.ready requirement) are
  // shared with the pure gate; object identity is additionally checked here.
  const serialized = getGateModule().validateReadySnapshots(before.serialized, after.serialized, kind);
  const checks = {
    view_same: !!b.view && b.view === a.view,
    wc_same: !!b.wc && b.wc === a.wc,
    entry_same: b.entry ? a.entry === b.entry : true,
    listener_fn_same: b.listenerFn ? a.listenerFn === b.listenerFn : true,
    watch_record_same: b.watchRecord ? a.watchRecord === b.watchRecord : true,
    nav_false: before.serialized.main_frame_navigation_observed === false
      && after.serialized.main_frame_navigation_observed === false
      && before.serialized.main_frame_navigation_unknown === false
      && after.serialized.main_frame_navigation_unknown === false,
  };
  const ok = serialized.ok === true && checks.view_same && checks.wc_same && checks.entry_same
    && checks.listener_fn_same && checks.watch_record_same && checks.nav_false;
  return {
    ok, kind, before_ready: before.ready, after_ready: after.ready, checks,
    serialized_reason: serialized.reason,
  };
}

function attachNavigationCounter(wc) {
  const marker = { attached: false, removed: false, observed: false, unknown: false };
  const onStartNavigation = (details) => {
    try {
      if (!details || typeof details.isMainFrame !== 'boolean') { marker.unknown = true; return; }
      if (details.isMainFrame === true) marker.observed = true;
    } catch (_) { marker.unknown = true; }
  };
  const onNavigateInPage = (event, url, isMainFrame) => {
    try {
      if (typeof isMainFrame !== 'boolean') { marker.unknown = true; return; }
      if (isMainFrame === true) marker.observed = true;
    } catch (_) { marker.unknown = true; }
  };
  try {
    wc.on('did-start-navigation', onStartNavigation);
    wc.on('did-navigate-in-page', onNavigateInPage);
    marker.attached = true;
  } catch (_) { marker.unknown = true; }
  marker.detach = () => {
    try {
      wc.removeListener('did-start-navigation', onStartNavigation);
      wc.removeListener('did-navigate-in-page', onNavigateInPage);
      marker.removed = true;
    } catch (_) { marker.removed = false; }
    return marker.removed;
  };
  return marker;
}

async function waitFixtureStable(wc) {
  try {
    if (!wc || wc.isDestroyed() || wc.isLoading()) return false;
    const first = wc.getURL();
    await new Promise((resolve) => setTimeout(resolve, 40));
    return !wc.isDestroyed() && !wc.isLoading() && wc.getURL() === first;
  } catch (_) { return false; }
}

async function drainInFlight() {
  const drain = new Promise((resolve) => {
    const check = () => {
      let allZero = INSTRUMENT.globalInFlight === 0;
      if (allZero) {
        for (const counter of viewSeqByTag.values()) {
          if (counter.inFlight !== 0) { allZero = false; break; }
        }
      }
      if (allZero) resolve();
      else setTimeout(check, 10);
    };
    check();
  });
  const deadline = await import(REPO + '/src/shared/deadline.js');
  await deadline.withDeadline(drain, deadline.DEFAULT_ACTION_DEADLINE_MS, 'ER010B command evidence drain');
}

function sealInstrumentation() {
  INSTRUMENT.sealed = true;
  INSTRUMENT.sealedGlobalInvocationCount = INSTRUMENT.globalInvocationSeq;
  const counts = {};
  for (const [tag, counter] of viewSeqByTag) counts[tag] = counter.seq;
  INSTRUMENT.sealedInvocationsByView = counts;
}

function verifySealedCoverage() {
  const total = INSTRUMENT.sealedGlobalInvocationCount;
  if (INSTRUMENT.postSealInvocationCount !== 0) return 'post-seal-invocation';
  if (INSTRUMENT.globalInFlight !== 0) return 'global-in-flight';
  for (const counter of viewSeqByTag.values()) if (counter.inFlight !== 0) return 'view-in-flight';
  if (commandRows.length !== total) return 'row-count';
  const seenGlobal = new Uint8Array(total);
  for (const row of commandRows) {
    const g = row.invocation_seq_global;
    if (!Number.isInteger(g) || g < 0 || g >= total || seenGlobal[g]) return 'global-sequence';
    seenGlobal[g] = 1;
  }
  for (const [tag, expected] of Object.entries(INSTRUMENT.sealedInvocationsByView)) {
    const viewRows = commandRows.filter((r) => r.view === tag);
    const seqs = viewRows.map((r) => r.seq);
    if (seqs.length !== expected) return 'view-count:' + tag;
    const seenView = new Uint8Array(expected);
    for (const seq of seqs) {
      if (!Number.isInteger(seq) || seq < 0 || seq >= expected || seenView[seq]) return 'view-sequence:' + tag;
      seenView[seq] = 1;
    }
    // Preserve raw JSONL order: per-view seq/t0 strictly increase and t1 does
    // not decrease. The pure gate independently re-checks the persisted file.
    for (let i = 0; i < viewRows.length; i += 1) {
      const row = viewRows[i];
      if (!Number.isFinite(row.t0) || !Number.isFinite(row.t1) || row.t1 < row.t0) return 'row-time:' + tag;
      if (i > 0) {
        if (!(row.seq > viewRows[i - 1].seq)) return 'view-seq-order:' + tag;
        if (!(row.t0 > viewRows[i - 1].t0)) return 'view-t0-order:' + tag;
        if (row.t1 < viewRows[i - 1].t1) return 'view-t1-order:' + tag;
      }
    }
  }
  return null;
}

function finalizeExpressionDigests() {
  if (INSTRUMENT.expressionDigestsFinalized) throw new Error('er010b-double-finalization');
  for (const row of commandRows) {
    if (row.method !== 'Runtime.evaluate') continue;
    const expression = expressionByRow.get(row);
    if (typeof expression === 'string') {
      row.expression_sha256 = sha256Text(expression);
      INSTRUMENT.runtimeEvaluateExpressionCount += 1;
      const bytes = Buffer.byteLength(expression, 'utf8');
      INSTRUMENT.retainedExpressionUtf8BytesTotal += bytes;
      if (bytes > INSTRUMENT.retainedExpressionUtf8BytesMax) INSTRUMENT.retainedExpressionUtf8BytesMax = bytes;
    } else {
      row.expression_sha256 = null;
    }
    expressionByRow.delete(row);
  }
  INSTRUMENT.expressionDigestsFinalized = true;
}

function partialCommandPath() {
  return OUT_COMMANDS.endsWith('.jsonl')
    ? OUT_COMMANDS.slice(0, -'.jsonl'.length) + '.partial.jsonl'
    : OUT_COMMANDS + '.partial';
}

function writePartialEvidence(reason) {
  const rows = commandRows.slice();
  const partialCommands = partialCommandPath();
  try {
    fs.writeFileSync(partialCommands, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''));
  } catch (_) { /* partial best effort */ }
  try {
    fs.writeFileSync(OUT_METRICS.replace(/\.json$/, '.partial.json'), JSON.stringify({
      complete: false,
      candidate_eligible: false,
      expression_digest_state: 'NOT_FINALIZED',
      interrupted: true,
      reason,
      generatedAt: new Date().toISOString(),
      invocation_count_observed: INSTRUMENT.globalInvocationSeq,
      rows_present: rows.length,
      envChecks, scenarios, directEnsureHandles: directEH, inconclusive,
      commandEvidence: {
        file: partialCommands, total: rows.length, complete: false,
        candidate_eligible: false, expression_digest_state: 'NOT_FINALIZED',
      },
    }, null, 2));
  } catch (_) { /* partial best effort */ }
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------
function summarize(fromT, toT, viewTag, scenario) {
  const rows = commandRows.filter((r) => r.view === viewTag && r.t0 >= fromT && r.t0 < toT && (!scenario || r.scenario === scenario));
  const hist = {};
  for (const r of rows) hist[r.method] = (hist[r.method] || 0) + 1;
  return {
    commandCount: rows.length,
    histogram: hist,
    order: rows.map((r) => r.method + (r.ok === false ? '!' : '')),
    rawStamps: rows.filter((r) => r.method === 'Runtime.callFunctionOn').map((r) => (r.ok ? r.raw : 'ERR')),
    prepMs: prepSpans.filter((p) => p.t0 >= fromT && p.t0 < toT).reduce((a, p) => a + (p.t1 - p.t0), 0),
    rows,
  };
}

function quantile(sorted, p) {
  if (!sorted.length) return null;
  const pos = (sorted.length - 1) * p;
  const lo = Math.floor(pos); const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}
function stats(samples) {
  if (!samples.length) return { samples: 0, min: null, max: null, p50: null, p95: null, iqr: null };
  const s = [...samples].sort((a, b) => a - b);
  return {
    samples: s.length,
    min: s[0], max: s[s.length - 1],
    p50: quantile(s, 0.5), p95: quantile(s, 0.95),
    iqr: quantile(s, 0.75) - quantile(s, 0.25),
  };
}

function record(entry) {
  scenarios.push(entry);
  const bits = [`[scen] ${entry.id}`, entry.fixture || '', entry.rep != null ? `rep=${entry.rep}` : '', `success=${entry.success}`, entry.clickedVia ? `via=${entry.clickedVia}` : '', entry.actionMs != null ? `ms=${entry.actionMs.toFixed(1)}` : '', entry.commandCount != null ? `cmds=${entry.commandCount}` : '', entry.actualTarget !== undefined ? `target=${JSON.stringify(entry.actualTarget)}` : ''];
  console.log(bits.filter(Boolean).join(' '));
}

async function waitLoad(wc, urlPart, timeoutMs = 8000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      if (String(wc.getURL() || '').includes(urlPart) && !wc.isLoading()) return true;
    } catch (_) { /* destroyed */ }
    await new Promise((r) => setTimeout(r, 60));
  }
  return false;
}

function walk(tree, fn) {
  if (!tree) return;
  fn(tree);
  for (const c of tree.children || []) walk(c, fn);
}
function findNodes(tree, pred) { const out = []; walk(tree, (n) => { if (pred(n)) out.push(n); }); return out; }

function markerFor(tag, i) { return `MARK-${tag}-${i}`; }

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------
function densityPage(n, dense, tag) {
  const row = (i) => (dense || i % 10 === 0)
    ? `<div class="row"><button data-mark="${markerFor(tag, i)}">按钮${i}</button><input value="值${i}"></div>`
    : `<div class="row"><p>纯文本行 ${i}</p></div>`;
  return `<!doctype html><html><head><meta charset="utf-8"></head><body><h1>${tag}</h1><div id="wrap">${Array.from({ length: n }, (_, i) => row(i)).join('')}</div>
<script>window.__lastClick=null;document.addEventListener('click',function(e){var el=e.target.closest('[data-mark]');window.__lastClick=el?el.getAttribute('data-mark'):('no-mark:'+(e.target.id||e.target.tagName));},true);</script></body></html>`;
}
const CELLS = {
  'small-sparse': { n: 20, dense: false },
  'small-dense': { n: 20, dense: true },
  'med-sparse': { n: 100, dense: false },
  'med-dense': { n: 100, dense: true },
  'large-sparse': { n: 400, dense: false },
  'large-dense': { n: 400, dense: true },
};

const FIXTURES = {
  '/plain.html': '<!doctype html><html><body><span id="s">纯文本片段，无交互控件。</span></body></html>',
  '/id-ax.html': `<!doctype html><html><body>
<button aria-label="AX-ALPHA" data-mark="MARK-AX-ALPHA">甲</button>
<button aria-label="AX-BRAVO" data-mark="MARK-AX-BRAVO">乙</button>
<button aria-label="AX-CHARLIE" data-mark="MARK-AX-CHARLIE">丙</button>
<script>window.__lastClick=null;document.addEventListener('click',function(e){var el=e.target.closest('[data-mark]');window.__lastClick=el?el.getAttribute('data-mark'):('no-mark:'+(e.target.id||e.target.tagName));},true);</script></body></html>`,
  '/id-frame.html': `<!doctype html><html><body><button aria-label="FRAME-BETA" data-mark="MARK-FRAME-BETA">帧内目标</button>
<script>window.__lastClick=null;document.addEventListener('click',function(e){var el=e.target.closest('[data-mark]');window.__lastClick=el?el.getAttribute('data-mark'):('no-mark:'+(e.target.id||e.target.tagName));},true);</script></body></html>`,
  '/id-conflict.html': `<!doctype html><html><body><button id="c1" data-mark="MARK-CONFLICT">冲突目标</button>
<script>window.__lastClick=null;document.addEventListener('click',function(e){var el=e.target.closest('[data-mark]');window.__lastClick=el?el.getAttribute('data-mark'):('no-mark:'+(e.target.id||e.target.tagName));},true);</script></body></html>`,
  '/id-dup.html': `<!doctype html><html><body><div id="host"><button id="orig" data-mark="MARK-ORIG">重复目标</button></div>
<script>window.__lastClick=null;document.addEventListener('click',function(e){var el=e.target.closest('[data-mark]');window.__lastClick=el?el.getAttribute('data-mark'):('no-mark:'+(e.target.id||e.target.tagName));},true);</script></body></html>`,
  '/navA.html': `<!doctype html><html><body><button id="a1" aria-label="NAV-A" data-mark="MARK-NAV-A">A页</button>
<script>window.__lastClick=null;document.addEventListener('click',function(e){var el=e.target.closest('[data-mark]');window.__lastClick=el?el.getAttribute('data-mark'):('no-mark:'+(e.target.id||e.target.tagName));},true);</script></body></html>`,
  '/navB.html': '<!doctype html><html><body><h1>B页（已导航）</h1><p>无目标。</p></body></html>',
  '/mut.html': `<!doctype html><html><body><div id="wrap"><button data-mark="MARK-MUT-0">突变目标</button><button data-mark="MARK-MUT-1">突变目标2</button></div>
<script>window.__lastClick=null;document.addEventListener('click',function(e){var el=e.target.closest('[data-mark]');window.__lastClick=el?el.getAttribute('data-mark'):('no-mark:'+(e.target.id||e.target.tagName));},true);</script></body></html>`,
};
function buildServer() {
  return http.createServer((req, res) => {
    const p = new URL(req.url, 'http://x').pathname;
    const send = (b) => { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(b); };
    if (p === '/id-frame-outer.html') return send(`<!doctype html><html><body><h1>outer (127.0.0.1)</h1><iframe src="http://127.0.0.1:${PORT2}/id-frame.html" width="600" height="300"></iframe></body></html>`);
    if (FIXTURES[p]) return send(FIXTURES[p]);
    const m = /^\/fx\/([a-z-]+)\.html$/.exec(p);
    if (m && CELLS[m[1]]) { const c = CELLS[m[1]]; return send(densityPage(c.n, c.dense, m[1])); }
    res.writeHead(404); res.end('not found');
  });
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------
(async () => {
  let server = null;
  let server2 = null;
  let pm = null;
  let win = null;
  const tabs = [];
  try {
    // The standalone Harness is a separate Electron main process; initialize the
    // shared logger before app readiness and before PageManager can emit errors.
    if (ER010B_MODE) {
      const errorLogMod = await import(REPO + '/src/main/error_log.js');
      const expectedErrorLog = path.join(path.dirname(OUT_LOG), 'error.jsonl');
      const actualErrorLog = errorLogMod.initErrorLog({
        dir: path.dirname(OUT_LOG),
        meta: {
          harness: 'ER-010B',
          campaign_id: ER010B_PROFILE_MAP.campaign_id,
          run_id: ER010B_RUN.run_id,
          user_data: ER010B_RUN.userData,
        },
      });
      if (actualErrorLog !== expectedErrorLog) {
        throw new Error('run-local error log initialization failed');
      }
    }
    await app.whenReady();
    const pmMod = await import(REPO + '/src/main/page_manager.js');
    const PageManager = pmMod.PageManager;
    const cfgMod = await import(REPO + '/src/shared/config.js');
    const config = cfgMod.config;
    const axMod = await import(REPO + '/src/main/axExtractor.js');
    const ensureHandles = axMod.ensureHandles;

    if (app.getPath('userData') !== EXPECT_USER_DATA) throw new Error('userData assertion failed: ' + app.getPath('userData'));
    if (!String(config.viewPartition || '').includes(EXPECT_PARTITION) || String(config.viewPartition).startsWith('persist:')) throw new Error('partition assertion failed: ' + config.viewPartition);
    console.log('[assert] userData=', app.getPath('userData'), 'partition=', config.viewPartition);

    server = buildServer();
    PORT = await new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
    server2 = buildServer();
    PORT2 = await new Promise((r) => server2.listen(0, '127.0.0.1', () => r(server2.address().port)));
    console.log('[server] http://127.0.0.1:' + PORT, 'frame-origin http://127.0.0.1:' + PORT2);

    win = new BrowserWindow({ show: false, width: 1100, height: 800 });
    pm = new PageManager(win);
    wrapPrep(pm);
    const structuralInconclusive = [
      { id: 'S3', reason: 'no reliably constructible real-Chromium unignored interactive AX node without backendDOMNodeId on local fixtures; classification is unit-proven (ER10A-AX-7)' },
      { id: 'S9', reason: 'no reliable way to make DOM.resolveNode return a non-element object on real local fixtures; keep/nonel is unit-proven (ER10A-AX-4) and S13 captures detached-node nonel' },
      { id: 'S15', reason: 'input[type=file] is not exposed as an actionable ref by the DOM tree in this harness; upload remains unexercised' },
    ];
    for (const entry of structuralInconclusive) {
      // Retain the detailed side-list record, and also surface an explicit
      // scenario entry classified INCONCLUSIVE so the metrics are self-contained.
      inconclusive.push(entry);
      scenarios.push({ id: entry.id, status: 'INCONCLUSIVE', reason: entry.reason, detail: 'see inconclusive[] for the retained detailed record' });
    }

    // Full-baseline per-action evidence: capture-phase listeners on the fixture
    // document. window.__lastClick and the event list are reset before EVERY action
    // so each sample's target identity is independent, never cumulative.
    const PROBE_INSTALL = `(function(){
      window.__er010aEvents = window.__er010aEvents || [];
      window.__er010aProbeInstalled = (window.__er010aProbeInstalled || 0) + 1;
      if (window.__er010aProbeInstalled === 1) {
        ['pointerdown','mousedown','click'].forEach(function(t){
          document.addEventListener(t, function(e){
            var el = e.target; var mark = null;
            try { var m = (el && el.closest) ? el.closest('[data-mark]') : null; mark = m ? m.getAttribute('data-mark') : null; } catch (_) {}
            (window.__er010aEvents = window.__er010aEvents || []).push({ type: e.type, isTrusted: e.isTrusted === true, tag: (el && el.tagName) || null, id: (el && el.id) || null, mark: mark });
          }, true);
        });
      }
      return 'ok';
    })()`;
    const PROBE_RESET = `window.__lastClick = null; window.__er010aEvents = []; 'ok'`;
    const PROBE_SNAPSHOT = `(function(){
      return {
        visibility: String(document.visibilityState),
        hasFocus: document.hasFocus() === true,
        lastClick: (typeof window.__lastClick === 'undefined') ? null : window.__lastClick,
        events: (window.__er010aEvents || []).slice(),
      };
    })()`;
    const requireTrustedProbe = () => {
      if (!TRUSTED_EVENT_PROBE) throw new Error('trusted-event probe disabled for startup kind ' + STARTUP.kind);
    };
    const installProbe = (view) => { requireTrustedProbe(); return view.webContents.executeJavaScript(PROBE_INSTALL, true); };
    const resetProbe = (view) => { requireTrustedProbe(); return view.webContents.executeJavaScript(PROBE_RESET, true); };
    const snapshotProbe = (view) => { requireTrustedProbe(); return view.webContents.executeJavaScript(PROBE_SNAPSHOT, true); };
    const trustedClickMark = (snap, expected) => !!(snap && Array.isArray(snap.events)
      && snap.events.some((e) => e.type === 'click' && e.isTrusted === true && e.mark === expected));

    const newTabAt = async (path) => {
      const tid = pm.newTab('http://127.0.0.1:' + PORT + path, { show: false });
      const view = pm.tabs.get(tid);
      measuredViews.set(tid, { wc: view.webContents, dbg: view.webContents.debugger, tag: 'v' + view.webContents.id });
      wrapDebugger(view, 'v' + view.webContents.id);
      tabs.push(tid);
      state.viewTag = 'v' + view.webContents.id;
      await waitLoad(view.webContents, path);
      await new Promise((r) => setTimeout(r, 350));
      if (TRUSTED_EVENT_PROBE) await installProbe(view);
      return { tid, view };
    };
    const closeTabSafe = async (tid) => {
      try { const r = pm.closeTab(tid); if (r && typeof r.then === 'function') await r; }
      catch (_) {
        const rec = measuredViews.get(tid);
        if (rec) rec.close_error = true;
      }
    };
    const waitForMeasuredClosure = async (deadlineMs) => {
      const end = Date.now() + deadlineMs;
      while (Date.now() < end) {
        let allDestroyed = true;
        for (const rec of measuredViews.values()) {
          try {
            if (rec.wc && !rec.wc.isDestroyed()) { allDestroyed = false; break; }
          } catch (_) { allDestroyed = false; break; }
        }
        if (allDestroyed) return;
        await new Promise((r) => setTimeout(r, 25));
      }
    };
    const collectMeasuredViewClosure = () => {
      const items = [];
      for (const [tid, rec] of measuredViews) {
        const wc = rec.wc;
        let destroyed = false;
        let attached = null;
        let unwrapped = false;
        try { destroyed = !wc || wc.isDestroyed(); } catch (_) { destroyed = false; }
        try { attached = (wc && !wc.isDestroyed()) ? wc.debugger.isAttached() : false; } catch (_) { attached = null; }
        // The proof is membership of the exact debugger object captured when this
        // view was measured (falling back to the live debugger). A destroyed
        // WebContents must never be treated as evidence of unwrapping.
        try {
          const dbg = rec.dbg || (wc && wc.debugger) || null;
          unwrapped = !(dbg && wrappedDbgs.has(dbg));
        } catch (_) { unwrapped = false; }
        items.push({
          tid,
          destroyed,
          attached,
          unwrapped,
          close_error: rec.close_error === true,
          current_view_present: !!(pm._getView && pm._getView(tid)),
          in_tabs: !!(pm.tabs && pm.tabs.has(tid)),
          cdp_tab_present: !!(pm._cdpTabs && pm._cdpTabs.has(tid)),
          cdp_entry_present: !!(wc && pm._cdpEntriesByWc && pm._cdpEntriesByWc.has(wc)),
        });
      }
      return getGateModule().verifyMeasuredViewClosure(items, pm.tabs ? pm.tabs.size : -1);
    };
    const js = (view, code) => view.webContents.executeJavaScript(code, true);

    const click = async (tid, view, ref, id, extra = {}) => {
      state.scenario = id;
      if (TRUSTED_EVENT_PROBE) await resetProbe(view);
      const t0 = hr();
      let r;
      try { r = await pm.executeAction('click', ref, {}, tid); } catch (e) { r = { success: false, error: String((e && e.message) || e) }; }
      const t1 = hr();
      const s = summarize(t0, t1, state.viewTag, id);
      const snap = TRUSTED_EVENT_PROBE ? await snapshotProbe(view) : null;
      const target = snap ? snap.lastClick : await js(view, 'window.__lastClick').catch(() => null);
      const expected = extra.expected || null;
      const targetReached = expected ? target === expected : null;
      const trusted = expected ? trustedClickMark(snap, expected) : null;
      const entry = { id, fixture: extra.fixture || null, rep: extra.rep, ref, success: !!(r && r.success), clickedVia: r && r.clicked_via, error: r && r.error, actualTarget: target, expectedTarget: expected, targetReached, trustedClickDelivered: trusted, probe: snap, actionMs: t1 - t0, prepMs: s.prepMs, commandCount: s.commandCount, histogram: s.histogram, order: s.order, rawStamps: s.rawStamps };
      record(entry);
      return { r, target, snap, expected, targetReached, trusted, s, entry };
    };

    // =====================================================================
    // ER-010A-HIDDEN-WINDOW-PROBE-01: diagnostic-only two-probe mode.
    // Runs exactly one cold and one warm real cdp-click on small-sparse, records
    // capture-phase pointerdown/mousedown/click plus visibility/focus/lastClick
    // before/after each probe, then stops. No 30-sample loop, six-cell matrix,
    // S2-S16, overhead or fallback substitute is ever entered in this mode.
    // =====================================================================
    if (DIAGNOSTIC_ONLY) {
      const EXPECTED_MARKER = 'MARK-small-sparse-0';
      const { tid, view } = await newTabAt('/fx/small-sparse.html');
      const tr = await pm.getTree(false, tid);
      const btn = findNodes(tr.tree, (n) => typeof n.id === 'string' && n.role === 'button')[0];
      const ref = btn ? btn.id : null;
      let diag;
      if (!ref) {
        diag = { fixture: 'small-sparse', ref: null, expectedMarker: EXPECTED_MARKER, cold: null, warm: null, outcome: 'DIAGNOSTIC_INCONCLUSIVE', reason: 'no button ref found in DOM tree for small-sparse' };
      } else {
        await js(view, `(function(){
          window.__er010aEvents = [];
          ['pointerdown','mousedown','click'].forEach(function(t){
            document.addEventListener(t, function(e){
              var el = e.target; var mark = null;
              try { var m = (el && el.closest) ? el.closest('[data-mark]') : null; mark = m ? m.getAttribute('data-mark') : null; } catch (_) {}
              window.__er010aEvents.push({ type: e.type, isTrusted: e.isTrusted === true, tag: (el && el.tagName) || null, id: (el && el.id) || null, mark: mark });
            }, true);
          });
          return 'ok';
        })()`);
        const snap = () => js(view, `(function(){
          return {
            visibility: String(document.visibilityState),
            hasFocus: document.hasFocus() === true,
            lastClick: (typeof window.__lastClick === 'undefined') ? null : window.__lastClick,
            events: (window.__er010aEvents || []).slice(),
          };
        })()`);
        const resetEvents = () => js(view, `window.__er010aEvents = []; 'ok'`);
        const doProbe = async (id) => {
          await resetEvents();
          const pre = await snap();
          state.scenario = id;
          const t0 = hr(); let r;
          try { r = await pm.executeAction('click', ref, {}, tid); } catch (e) { r = { success: false, error: String((e && e.message) || e) }; }
          const t1 = hr();
          const post = await snap();
          return {
            id,
            receipt: { success: !!(r && r.success), clickedVia: r && r.clicked_via, error: r && r.error, actionMs: t1 - t0 },
            pre, post,
            targetReached: !!(post && post.lastClick === EXPECTED_MARKER),
            trustedClickDelivered: !!(post && (post.events || []).some((e) => e.type === 'click' && e.isTrusted === true && e.mark === EXPECTED_MARKER)),
          };
        };
        const cold = await doProbe('diag-cold');
        const warm = await doProbe('diag-warm');
        const confirmed = cold.targetReached && cold.trustedClickDelivered && warm.targetReached && warm.trustedClickDelivered;
        diag = {
          fixture: 'small-sparse', ref, expectedMarker: EXPECTED_MARKER, cold, warm,
          outcome: confirmed ? 'DIAGNOSTIC_CONFIRMED_INPUT_DELIVERY' : 'DIAGNOSTIC_INCONCLUSIVE',
          reason: confirmed
            ? 'both cold and warm cdp-click probes produced trusted click events reaching the exact fixture marker'
            : 'at least one probe did not produce a trusted click event on the exact fixture marker; CDP command success alone is not accepted as delivery',
        };
      }
      const perMethod = {};
      for (const r of commandRows) {
        const mm = perMethod[r.method] || (perMethod[r.method] = { count: 0, durations: [], errors: 0 });
        mm.count++; mm.durations.push(r.durMs); if (!r.ok) mm.errors++;
      }
      const perMethodSummary = {};
      for (const [mm, v] of Object.entries(perMethod)) {
        const st = stats(v.durations);
        perMethodSummary[mm] = { count: v.count, errors: v.errors, totalMs: v.durations.reduce((a, b) => a + b, 0), p50Ms: st.p50, p95Ms: st.p95, minMs: st.min, maxMs: st.max };
      }
      const diagMetrics = {
        generatedAt: new Date().toISOString(),
        diagnosticOnly: true,
        performanceBaseline: false,
        sixCellBenchmark: 'NOT_RUN_DIAGNOSTIC_ONLY',
        diagnosticFlag: DIAGNOSTIC_ONLY,
        switches: DIAG_SWITCHES.slice(),
        envChecks,
        userData: app.getPath('userData'),
        partition: config.viewPartition,
        windowShown: win.isVisible(),
        windowConstructedWith: 'show:false',
        diagnostic: diag,
        commandEvidence: { file: OUT_COMMANDS, total: commandRows.length, perMethod: perMethodSummary },
      };
      fs.writeFileSync(OUT_COMMANDS, commandRows.map((r) => JSON.stringify(r)).join('\n') + (commandRows.length ? '\n' : ''));
      fs.writeFileSync(OUT_METRICS, JSON.stringify(diagMetrics, null, 2));
      console.log('[diagnostic] outcome=', diag.outcome);
      console.log('[diagnostic] ref=', ref, 'expected=', EXPECTED_MARKER);
      console.log('[diagnostic] cold target=', diag.cold && diag.cold.post && diag.cold.post.lastClick, 'trusted=', !!(diag.cold && diag.cold.trustedClickDelivered));
      console.log('[diagnostic] warm target=', diag.warm && diag.warm.post && diag.warm.post.lastClick, 'trusted=', !!(diag.warm && diag.warm.trustedClickDelivered));
      console.log('[diagnostic] switches=', JSON.stringify(DIAG_SWITCHES));
      console.log('[diagnostic] commands=', commandRows.length);
      console.log('[probe] ER010A-HIDDEN-WINDOW-PROBE-01-OK');
      return;
    }

    // =====================================================================
    // Cells: six fixtures × (1 cold + 1 warm-up + >=30 warm), fresh tab each.
    // Every action must prove the exact fixture marker and a trusted click event;
    // window.__lastClick and event records are reset before EACH action. A failed
    // identity aborts the cell honestly instead of counting a false PASS sample.
    // =====================================================================
    const cellResults = {};
    let cellMatrix = { status: 'NOT_RUN' };
    for (const cell of Object.keys(CELLS)) {
      const expectedMarker = 'MARK-' + cell + '-0';
      const { tid, view } = await newTabAt('/fx/' + cell + '.html');
      const tr = await pm.getTree(false, tid);
      const btn = findNodes(tr.tree, (n) => typeof n.id === 'string' && n.role === 'button')[0];
      if (!btn) {
        inconclusive.push({ id: 'cell:' + cell, reason: 'no button ref in DOM tree' });
        cellResults[cell] = { ref: null, expectedMarker, status: 'INCONCLUSIVE', reason: 'no button ref in DOM tree', warm: { n: 0 } };
        await closeTabSafe(tid);
        continue;
      }
      const ref = btn.id;
      // Attach the sticky main-frame navigation marker only after the initial
      // fixture load/settle and before cold. A true/unknown result is
      // INCONCLUSIVE for the cell.
      if (!(await waitFixtureStable(view.webContents))) {
        inconclusive.push({ id: 'cell:' + cell, reason: 'fixture did not settle before navigation-marker attachment' });
        cellResults[cell] = {
          ref, expectedMarker, status: 'INCONCLUSIVE',
          reason: 'fixture did not settle before navigation-marker attachment',
          navigation_marker: { attached: false, removed: false, observed: false, unknown: true },
          warm: { n: 0 },
        };
        await closeTabSafe(tid);
        continue;
      }
      const navState = attachNavigationCounter(view.webContents);

      const runCellSample = async (id) => {
        state.scenario = id;
        await resetProbe(view);
        const pre = await snapshotProbe(view);
        const readyBefore = captureReadySnapshot(pm, view, tid, navState);
        const t0 = hr();
        let r;
        try { r = await pm.executeAction('click', ref, {}, tid); } catch (e) { r = { success: false, error: String((e && e.message) || e) }; }
        const t1 = hr();
        const post = await snapshotProbe(view);
        const readyAfter = captureReadySnapshot(pm, view, tid, navState);
        const sm = summarize(t0, t1, state.viewTag, id);
        const targetReached = !!(post && post.lastClick === expectedMarker);
        const trusted = trustedClickMark(post, expectedMarker);
        const clickedVia = r && r.clicked_via;
        // Distinct Ready-pair kind per scenario: cold:<cell>, warmup:<cell>,
        // warm:<cell>. The pure gate validates the persisted kind exactly, so a
        // warm-up sample must never be labelled as steady-state warm.
        const kind = id.indexOf('cold:') === 0 ? 'cold' : (id.indexOf('warmup:') === 0 ? 'warmup' : 'warm');
        const readyPair = compareReadyPair(readyBefore, readyAfter, kind);
        const navOk = navState.attached === true && navState.observed !== true && navState.unknown !== true;
        const pointerRow = sm.rows.find((row) => row.method === 'Input.dispatchMouseEvent' && row.params && row.params.type === 'mouseMoved');
        const pointerCenter = pointerRow && pointerRow.params
          ? { x: pointerRow.params.x, y: pointerRow.params.y } : null;
        const valid = !!(r && r.success && clickedVia === 'cdp-click' && targetReached && trusted
          && readyPair.ok && navOk);
        return {
          id, ref, viewTag: state.viewTag, scenario: id,
          commandWindow: { startT0: t0, endT0: t1 }, pointerCenter,
          readyBefore: readyBefore.serialized, readyAfter: readyAfter.serialized,
          readyPair, readyOk: readyPair.ok, navOk,
          main_frame_navigation_observed: navState.observed === true,
          actionMs: t1 - t0, prepMs: sm.prepMs, commandCount: sm.commandCount,
          histogram: sm.histogram, order: sm.order, success: !!(r && r.success), clickedVia,
          // The exact branch precondition for wrapper_hint (success &&
          // page_changed === false && target) is persisted from the normal
          // action result. No timer, CDP call or work is added to the action.
          page_changed: r ? r.page_changed : undefined,
          error: r && r.error, expectedMarker, actualTarget: post && post.lastClick,
          targetReached, trustedClickDelivered: trusted,
          visibilityPre: pre && pre.visibility, visibilityPost: post && post.visibility,
          hasFocusPre: pre && pre.hasFocus, hasFocusPost: post && post.hasFocus,
          events: post && post.events, valid,
        };
      };
      // ER-010B-SAMPLE-ID-01: cold, warm-up and every warm sample go through the
      // same pure serializer, which now persists the sample identity as well.

      // 1) cold — first attach/enable in this view, reported separately.
      const cold = await runCellSample('cold:' + cell);
      record({ id: 'cold:' + cell, fixture: cell, rep: 0, ref, cold: true, success: cold.success, clickedVia: cold.clickedVia, actualTarget: cold.actualTarget, expectedTarget: expectedMarker, targetReached: cold.targetReached, trustedClickDelivered: cold.trustedClickDelivered, actionMs: cold.actionMs, prepMs: cold.prepMs, commandCount: cold.commandCount, histogram: cold.histogram, status: cold.valid ? 'TARGET_VERIFIED' : 'TARGET_FAILED' });

      // 2) warm-up — excluded from warm statistics.
      const warmup = await runCellSample('warmup:' + cell);
      record({ id: 'warmup:' + cell, fixture: cell, rep: 1, ref, warmup: true, success: warmup.success, clickedVia: warmup.clickedVia, actualTarget: warmup.actualTarget, expectedTarget: expectedMarker, targetReached: warmup.targetReached, trustedClickDelivered: warmup.trustedClickDelivered, actionMs: warmup.actionMs, prepMs: warmup.prepMs, commandCount: warmup.commandCount, histogram: warmup.histogram, status: warmup.valid ? 'TARGET_VERIFIED' : 'TARGET_FAILED' });

      // 3) >=30 steady-state warm samples on the same real ref.
      const warm = []; const failures = []; const via = {};
      let aborted = null;
      for (let i = 0; i < 30; i++) {
        const s = await runCellSample('warm:' + cell);
        via[s.clickedVia || 'none'] = (via[s.clickedVia || 'none'] || 0) + 1;
        if (!s.valid) {
          failures.push({ index: i, ...describeMeasuredSample(s) });
          aborted = 'warm sample #' + i + ' failed target/event identity or did not use the same cdp-click mechanism; cell aborted instead of accumulating an unverified sample';
          break;
        }
        warm.push(s);
      }
      // Immediately after the final warm sample: detach the exact listeners and
      // require the sticky marker to have stayed false for the whole cell.
      const navigationRemoved = typeof navState.detach === 'function' ? navState.detach() : false;
      const navValid = !!(navState.attached && navigationRemoved
        && navState.observed !== true && navState.unknown !== true);
      const actionTimes = warm.map((s) => s.actionMs);
      const prepTimes = warm.map((s) => s.prepMs);
      const totalAction = actionTimes.reduce((a, b) => a + b, 0);
      const totalPrep = prepTimes.reduce((a, b) => a + b, 0);
      const commandCounts = warm.map((s) => s.commandCount);
      const statusDecision = getGateModule().cellStatus({
        coldValid: cold.valid,
        warmupValid: warmup.valid,
        warmCount: warm.length,
        failureCount: failures.length,
        navValid,
      });
      const status = statusDecision.status;
      cellResults[cell] = {
        ref, expectedMarker,
        navigation_marker: {
          attached: navState.attached === true,
          removed: navigationRemoved === true,
          observed: navState.observed === true,
          unknown: navState.unknown === true,
        },
        cold: describeMeasuredSample(cold),
        warmup: describeMeasuredSample(warmup),
        warm: {
          n: warm.length,
          stats: stats(actionTimes),
          prepStats: stats(prepTimes),
          failures: failures.length,
          failureDetails: failures,
          aborted,
          clickedVia: via,
          mechanism: 'cdp-click',
          totalActionMs: totalAction,
          totalPrepMs: totalPrep,
          prepShare: totalAction > 0 ? totalPrep / totalAction : null,
          commandCount: { min: commandCounts.length ? Math.min(...commandCounts) : null, max: commandCounts.length ? Math.max(...commandCounts) : null, bySample: commandCounts },
          commandOrder: warm.map((s) => s.order),
          samples: warm.map(describeMeasuredSample),
        },
        status,
        reason: status === 'VALID'
          ? 'valid cold, valid warm-up, exactly 30 valid warm cdp-click samples with exact marker/trusted click, and a false sticky navigation marker'
          : (aborted || statusDecision.reason || 'cell did not satisfy the exact sample matrix'),
      };
      record({ id: 'cell-summary:' + cell, fixture: cell, success: status === 'VALID', expectedTarget: expectedMarker, stats: stats(actionTimes), prepStats: stats(prepTimes), prepShare: totalAction > 0 ? totalPrep / totalAction : null, failures: failures.length, clickedVia: via, status });
      await closeTabSafe(tid);
    }
    const validatedCells = Object.keys(CELLS).filter((c) => cellResults[c] && cellResults[c].status === 'VALID');
    const allCellsValid = validatedCells.length === Object.keys(CELLS).length;
    cellMatrix = {
      status: allCellsValid ? 'MEASURED' : 'INCOMPLETE',
      expectedCells: Object.keys(CELLS),
      validatedCells,
      reason: allCellsValid
        ? 'all six cells have >=30 valid warm cdp-click samples with per-action exact-marker and trusted-click evidence; cold and warm-up are separate'
        : 'one or more cells did not reach 30 valid warm samples with verified target identity',
    };
    if (!allCellsValid) inconclusive.push({ id: 'six-cell-matrix', ...cellMatrix });
    record({
      id: 'S1-repeated-e-ref', fixture: 'six cells', status: allCellsValid ? 'PASS' : 'INCONCLUSIVE',
      reps: validatedCells.reduce((a, c) => a + cellResults[c].warm.n, 0),
      cells: Object.fromEntries(Object.keys(CELLS).map((c) => [c, { ref: (cellResults[c] || {}).ref || null, warmN: (cellResults[c] && cellResults[c].warm && cellResults[c].warm.n) || 0 }])),
      detail: 'every warm cell sample is a repeated PageManager click on the same e: ref; each required the exact fixture marker and a trusted click event',
    });

    // =====================================================================
    // S2: AX ref target identity (unique aria-label + data-mark)
    // =====================================================================
    {
      const { tid, view } = await newTabAt('/id-ax.html');
      const ax = await pm.getTreeViaAx(tid);
      const node = findNodes(ax.tree, (n) => n.label === 'AX-ALPHA')[0];
      if (!node) { inconclusive.push({ id: 'S2', reason: 'AX-ALPHA not found in AX tree' }); await closeTabSafe(tid); }
      else {
        const out = await click(tid, view, node.id, 'S2-ax-target', { fixture: 'id-ax', expected: 'MARK-AX-ALPHA' });
        const e = scenarios[scenarios.length - 1];
        e.refPrefixOk = String(node.id).startsWith('ax-');
        e.status = (e.refPrefixOk && out.targetReached && out.trusted && out.entry.clickedVia === 'cdp-click') ? 'PASS' : 'INCONCLUSIVE';
        if (e.status !== 'PASS') inconclusive.push({ id: 'S2', reason: 'AX tap did not prove MARK-AX-ALPHA with a trusted click event', ref: node.id, observed: out.target, targetReached: out.targetReached, trustedClickDelivered: !!out.trusted, success: out.entry.success, clickedVia: out.entry.clickedVia });
        await closeTabSafe(tid);
      }
    }

    // =====================================================================
    // S4: OOPIF axf target identity (frame-local marker)
    // =====================================================================
    {
      const { tid, view } = await newTabAt('/id-frame-outer.html');
      await new Promise((r) => setTimeout(r, 700));
      const tr = await pm.getTree(false, tid);
      const axf = findNodes(tr.tree, (n) => typeof n.id === 'string' && n.id.startsWith('axf-') && n.role === 'button' && /FRAME-BETA/.test(String(n.label || n.name || '')))[0]
        || findNodes(tr.tree, (n) => typeof n.id === 'string' && n.id.startsWith('axf-') && n.role === 'button')[0]
        || findNodes(tr.tree, (n) => typeof n.id === 'string' && n.id.startsWith('axf-'))[0];
      if (!axf) { inconclusive.push({ id: 'S4', reason: 'no axf- ref in main tree' }); await closeTabSafe(tid); }
      else {
        const frame = view.webContents.mainFrame.framesInSubtree.find((f) => f !== view.webContents.mainFrame && String(f.url).includes('id-frame.html'));
        if (!frame) {
          inconclusive.push({ id: 'S4', reason: 'owning child frame not found for axf- ref', frameRef: axf.id });
          await closeTabSafe(tid);
        } else {
          // Install the same capture-phase probe inside the owning child frame so the
          // trusted event proof is taken where the target actually lives.
          await frame.executeJavaScript(`(function(){
            window.__lastClick = null; window.__er010aEvents = [];
            ['pointerdown','mousedown','click'].forEach(function(t){
              document.addEventListener(t, function(e){
                var el = e.target; var mark = null;
                try { var m = (el && el.closest) ? el.closest('[data-mark]') : null; mark = m ? m.getAttribute('data-mark') : null; } catch (_) {}
                window.__er010aEvents.push({ type: e.type, isTrusted: e.isTrusted === true, tag: (el && el.tagName) || null, id: (el && el.id) || null, mark: mark });
              }, true);
            });
            return 'ok';
          })()`, true);
          const out = await click(tid, view, axf.id, 'S4-axf-target', { fixture: 'id-frame-outer', expected: 'MARK-FRAME-BETA' });
          const frameSnap = await frame.executeJavaScript(`(function(){return { lastClick: (typeof window.__lastClick === 'undefined') ? null : window.__lastClick, events: (window.__er010aEvents || []).slice() };})()`, true).catch(() => null);
          const mainSnap = out.snap;
          const frameTarget = frameSnap && frameSnap.lastClick;
          const mainTarget = mainSnap && mainSnap.lastClick;
          const frameTrusted = trustedClickMark(frameSnap, 'MARK-FRAME-BETA');
          const e = scenarios[scenarios.length - 1];
          e.frameTarget = frameTarget; e.mainTarget = mainTarget; e.frameRef = axf.id; e.frameUrl = frame.url;
          e.frameTargetReached = frameTarget === 'MARK-FRAME-BETA';
          e.frameTrustedClickDelivered = frameTrusted;
          // Top-level target/trust fields describe the owning frame target; the
          // main-frame lastClick is reported separately and must stay null.
          e.targetReached = e.frameTargetReached;
          e.trustedClickDelivered = frameTrusted;
          e.refPrefixOk = String(axf.id).startsWith('axf-');
          e.status = (e.refPrefixOk && e.frameTargetReached && frameTrusted && mainTarget === null && out.entry.clickedVia === 'cdp-click') ? 'PASS' : 'INCONCLUSIVE';
          if (e.status !== 'PASS') inconclusive.push({ id: 'S4', reason: 'frame target identity not proven by a trusted click inside the owning child frame', frameTarget, mainTarget, frameTrusted, clickedVia: out.entry.clickedVia, frame: true });
          await closeTabSafe(tid);
        }
      }
      await closeTabSafe(tid);
    }

    // =====================================================================
    // S8: conflicting existing data-ai-id -> keep, then identity
    // =====================================================================
    {
      const { tid, view } = await newTabAt('/id-conflict.html');
      const tr = await pm.getTree(false, tid);
      const btn = findNodes(tr.tree, (n) => typeof n.id === 'string' && n.role === 'button')[0];
      if (!btn) { inconclusive.push({ id: 'S8', reason: 'no button ref' }); await closeTabSafe(tid); }
      else {
        const originalRef = btn.id;
        await js(view, `document.getElementById('c1').setAttribute('data-ai-id','CONFLICT-OVERRIDE'); 'ok'`);
        state.scenario = 'S8-direct-eh';
        const c0 = hr(); const out = await ensureHandles(view.webContents.debugger); const c1 = hr();
        const s = summarize(c0, c1, state.viewTag, 'S8-direct-eh');
        directEH.push({ fixture: 'id-conflict', call: 1, outcome: out, rawStamps: s.rawStamps, commands: s.histogram, order: s.order, durMs: c1 - c0 });
        const conflicts = await js(view, `document.querySelectorAll('[data-ai-id="CONFLICT-OVERRIDE"]').length`);
        // click by the kept (conflicting) id -> must hit MARK-CONFLICT
        const keep = await click(tid, view, 'CONFLICT-OVERRIDE', 'S8-keep-target', { fixture: 'id-conflict', expected: 'MARK-CONFLICT' });
        // click by the stale original ref -> should miss (reported, never used as keep PASS)
        const stale = await click(tid, view, originalRef, 'S8-stale-ref', { fixture: 'id-conflict', expected: null });
        const e = keep.entry;
        e.ehOutcome = out; e.rawStamps = s.rawStamps; e.duplicates = conflicts; e.originalRef = originalRef;
        e.keepOutcome = out.kept >= 1 ? 'keep' : 'not-keep';
        e.staleRefResult = { success: stale.entry.success, error: stale.entry.error, actualTarget: stale.target, clickedVia: stale.entry.clickedVia };
        e.status = (out.kept >= 1 && s.rawStamps.includes('keep') && keep.targetReached && keep.trusted && keep.entry.clickedVia === 'cdp-click') ? 'PASS' : 'INCONCLUSIVE';
        if (e.status !== 'PASS') inconclusive.push({ id: 'S8', reason: 'keep identity not proven by a trusted click on MARK-CONFLICT', keepTarget: keep.target, keepOutcome: e.keepOutcome, rawStamps: s.rawStamps, trusted: !!keep.trusted, clickedVia: keep.entry.clickedVia });
        console.log('[S8] duplicates=', conflicts, 'keepOutcome=', e.keepOutcome, 'keepTarget=', keep.target, 'staleSuccess=', stale.entry.success, 'staleError=', stale.entry.error);
        await closeTabSafe(tid);
      }
    }

    // =====================================================================
    // S10: duplicate data-ai-id via clone, actual target identity (hard gate)
    // =====================================================================
    {
      const { tid, view } = await newTabAt('/id-dup.html');
      const tr = await pm.getTree(false, tid);
      const btn = findNodes(tr.tree, (n) => typeof n.id === 'string' && n.role === 'button')[0];
      if (!btn) { inconclusive.push({ id: 'S10', reason: 'no button ref' }); await closeTabSafe(tid); }
      else {
        const ref = btn.id;
        // clone after the tree read; clone copies data-ai-id -> duplicate
        await js(view, `var c=document.getElementById('orig').cloneNode(true);c.id='clone';c.setAttribute('data-mark','MARK-CLONE');c.setAttribute('aria-label','CLONE-TARGET');document.getElementById('host').appendChild(c);window.__cloned=true;`);
        const dupCount = await js(view, `document.querySelectorAll('[data-ai-id=${JSON.stringify(ref)}]').length`);
        const out = await click(tid, view, ref, 'S10-dup-target', { fixture: 'id-dup', expected: 'MARK-ORIG' });
        const e = out.entry;
        e.dupCount = dupCount;
        e.originalMarker = 'MARK-ORIG';
        e.cloneMarker = 'MARK-CLONE';
        if (dupCount >= 2 && out.targetReached && out.trusted && out.entry.clickedVia === 'cdp-click') e.status = 'PASS';
        else if (out.target === 'MARK-CLONE') e.status = 'FAIL';
        else e.status = 'INCONCLUSIVE';
        if (e.status !== 'PASS') inconclusive.push({ id: 'S10', reason: e.status === 'FAIL' ? 'duplicate-ID click landed on the clone target instead of the original' : 'original duplicate-ID target not proven by a trusted click event', dupCount, actualTarget: out.target, targetReached: out.targetReached, trustedClickDelivered: !!out.trusted, clickedVia: out.entry.clickedVia, success: out.entry.success });
        console.log('[S10] dupCount=', dupCount, 'target=', out.target, 'status=', e.status);
        await closeTabSafe(tid);
      }
    }

    // =====================================================================
    // S5: missing ref + get_value miss/hit (preserved)
    // =====================================================================
    {
      const { tid, view } = await newTabAt('/fx/small-sparse.html');
      await click(tid, view, 'e:999999', 'S5-missing-ref', { fixture: 'small-sparse' });
      state.scenario = 'S5-get-value-miss';
      const g0 = hr(); let gv; try { gv = await pm.executeAction('get_value', 'e:999999', {}, tid); } catch (e) { gv = { success: false, error: String((e && e.message) || e) }; } const g1 = hr();
      const gs = summarize(g0, g1, state.viewTag, 'S5-get-value-miss');
      record({ id: 'S5-get-value-miss', fixture: 'small-sparse', success: !!(gv && gv.success), error: gv && gv.error, actionMs: g1 - g0, prepMs: gs.prepMs, commandCount: gs.commandCount, histogram: gs.histogram });
      const tr = await pm.getTree(false, tid);
      const inp = findNodes(tr.tree, (n) => typeof n.id === 'string' && (n.role === 'textbox' || n.role === 'searchbox'))[0];
      if (inp) {
        state.scenario = 'S5-get-value-hit';
        const h0 = hr(); const hv = await pm.executeAction('get_value', inp.id, {}, tid); const h1 = hr();
        const hs = summarize(h0, h1, state.viewTag, 'S5-get-value-hit');
        record({ id: 'S5-get-value-hit', fixture: 'small-sparse', ref: inp.id, success: !!(hv && hv.success), value: hv && hv.value, actionMs: h1 - h0, prepMs: hs.prepMs, commandCount: hs.commandCount, histogram: hs.histogram });
      }
      // S7 same: second direct ensureHandles on this tab
      state.scenario = 'S7-direct-eh';
      const c0 = hr(); const out2 = await ensureHandles(view.webContents.debugger); const c1 = hr();
      const s2 = summarize(c0, c1, state.viewTag, 'S7-direct-eh');
      directEH.push({ fixture: 'small-sparse', call: 2, outcome: out2, rawStamps: s2.rawStamps, commands: s2.histogram });
      record({ id: 'S7-existing-id-same', fixture: 'small-sparse', outcome: out2, commandCount: s2.commandCount, histogram: s2.histogram });
      await closeTabSafe(tid);
    }

    // =====================================================================
    // S6: debugger genuinely unavailable -> preload fallback + target
    // =====================================================================
    {
      const { tid, view } = await newTabAt('/id-conflict.html');
      const tr = await pm.getTree(false, tid);
      const btn = findNodes(tr.tree, (n) => typeof n.id === 'string' && n.role === 'button')[0];
      const desc = Object.getOwnPropertyDescriptor(view.webContents, 'debugger');
      Object.defineProperty(view.webContents, 'debugger', { configurable: true, get: () => undefined });
      try {
        if (btn) {
          const out = await click(tid, view, btn.id, 'S6-debugger-unavailable', { fixture: 'id-conflict', expected: 'MARK-CONFLICT' });
          const e = scenarios[scenarios.length - 1];
          const s6PrepMethods = ['Accessibility.enable', 'Accessibility.getFullAXTree', 'DOM.getDocument', 'DOM.resolveNode', 'Runtime.callFunctionOn'];
          const s6PrepCommands = Object.entries(e.histogram || {}).filter(([m]) => s6PrepMethods.includes(m)).reduce((a, [, n]) => a + n, 0);
          e.debuggerAvailable = false; e.prepCommands = s6PrepCommands; e.prepSkipped = (s6PrepCommands === 0);
          e.status = (out.entry.success && out.entry.clickedVia === 'preload-click' && out.target === 'MARK-CONFLICT') ? 'PASS' : 'INCONCLUSIVE';
          if (!out.entry.success || out.entry.clickedVia !== 'preload-click' || out.target !== 'MARK-CONFLICT') {
            inconclusive.push({ id: 'S6', reason: 'debugger-unavailable fallback not proven', success: out.entry.success, clickedVia: out.entry.clickedVia, target: out.target });
          }
        }
      } finally {
        if (desc) Object.defineProperty(view.webContents, 'debugger', desc); else delete view.webContents.debugger;
      }
      await closeTabSafe(tid);
    }

    // =====================================================================
    // S11: real zero-interactive / empty-tree path
    // =====================================================================
    {
      const { tid, view } = await newTabAt('/plain.html');
      state.scenario = 'S11-direct-eh';
      const c0 = hr(); const out = await ensureHandles(view.webContents.debugger); const c1 = hr();
      const s = summarize(c0, c1, state.viewTag, 'S11-direct-eh');
      directEH.push({ fixture: 'plain', call: 1, outcome: out, commands: s.histogram, order: s.order, durMs: c1 - c0 });
      const axNodes = commandRows.filter((r) => r.scenario === 'S11-direct-eh' && r.method === 'Accessibility.getFullAXTree').map((r) => (r.extra && r.extra.nodeCount));
      const zeroReal = out.handled === 0 && s.histogram['DOM.resolveNode'] == null;
      record({ id: 'S11-zero-interactive', fixture: 'plain', outcome: out, commandCount: s.commandCount, histogram: s.histogram, order: s.order, axNodeCount: axNodes, status: zeroReal ? 'PASS' : 'INCONCLUSIVE' });
      if (!zeroReal) inconclusive.push({ id: 'S11', reason: 'real Chromium AX tree still exposes an interactive/stampable node on the plain fixture', outcome: out, histogram: s.histogram, axNodeCount: axNodes });
      inconclusive.push({ id: 'S11-empty-tree', reason: 'real Chromium Accessibility.getFullAXTree never returns zero nodes for a loaded document; empty-tree early exit remains unit-proven (ER10A-AX-2) only' });
      await closeTabSafe(tid);
    }

    // =====================================================================
    // S12: stale backendDOMNodeId after navigation (deterministic hook)
    // =====================================================================
    {
      const { tid, view } = await newTabAt('/navA.html');
      await waitLoad(view.webContents, 'navA');
      await new Promise((r) => setTimeout(r, 300));
      let done = false; let navApplied = false;
      state.hook = async (method) => {
        if (method === 'DOM.resolveNode' && !done) {
          done = true;
          await view.webContents.loadURL('http://127.0.0.1:' + PORT + '/navB.html');
          await waitLoad(view.webContents, 'navB');
          navApplied = true;
        }
      };
      state.scenario = 'S12-stale-backend';
      const c0 = hr(); let out; try { out = await ensureHandles(view.webContents.debugger); } catch (e) { out = { error: String((e && e.message) || e) }; } const c1 = hr();
      state.hook = null;
      const s = summarize(c0, c1, state.viewTag, 'S12-stale-backend');
      const resolveRows = s.rows.filter((r) => r.method === 'DOM.resolveNode');
      directEH.push({ fixture: 'navA→navB', call: 'stale-backend', outcome: out, commands: s.histogram, resolveOutcomes: resolveRows.map((r) => ({ backendNodeId: r.params && r.params.backendNodeId, ok: r.ok, error: r.error })), navApplied });
      record({ id: 'S12-stale-backend', fixture: 'navA→navB', outcome: out, resolveOutcomes: resolveRows.map((r) => ({ id: r.params && r.params.backendNodeId, ok: r.ok, error: r.error })), commandCount: s.commandCount, histogram: s.histogram, navApplied, status: navApplied && resolveRows.some((r) => !r.ok) ? 'PASS' : 'INCONCLUSIVE' });
      if (!(navApplied && resolveRows.some((r) => !r.ok))) inconclusive.push({ id: 'S12', reason: 'stale backendDOMNodeId did not produce a resolve failure', navApplied, resolveRows: resolveRows.length });
      await closeTabSafe(tid);
    }

    // =====================================================================
    // S13: deterministic mutation between snapshot and stamping
    // =====================================================================
    {
      const { tid, view } = await newTabAt('/mut.html');
      await waitLoad(view.webContents, 'mut');
      await new Promise((r) => setTimeout(r, 300));
      // warm stamp so data-ai-id exists
      await ensureHandles(view.webContents.debugger);
      let done = false; let mutationApplied = false;
      state.hook = async (method) => {
        if (method === 'DOM.resolveNode' && !done) {
          done = true;
          await view.webContents.executeJavaScript("document.getElementById('wrap').innerHTML='<p>replaced</p>'; 'ok'", true);
          mutationApplied = true;
        }
      };
      state.scenario = 'S13-mutation';
      const c0 = hr(); const out = await ensureHandles(view.webContents.debugger); const c1 = hr();
      state.hook = null;
      const s = summarize(c0, c1, state.viewTag, 'S13-mutation');
      directEH.push({ fixture: 'mut', call: 'post-mutation', outcome: out, rawStamps: s.rawStamps, commands: s.histogram, mutationApplied });
      const raceProven = mutationApplied && (out.kept > 0 || s.rawStamps.includes('nonel') || s.rows.some((r) => r.method === 'DOM.resolveNode' && !r.ok));
      record({ id: 'S13-mutation', fixture: 'mut', outcome: out, rawStamps: s.rawStamps, commandCount: s.commandCount, histogram: s.histogram, mutationApplied, status: raceProven ? 'PASS' : 'INCONCLUSIVE' });
      if (!raceProven) inconclusive.push({ id: 'S13', reason: 'mutation applied but no nonel/resolve failure observed', outcome: out, rawStamps: s.rawStamps });
      await closeTabSafe(tid);
    }

    // =====================================================================
    // S14: negative controls (zero handle-prep commands)
    // =====================================================================
    {
      const { tid, view } = await newTabAt('/fx/small-sparse.html');
      const tr = await pm.getTree(false, tid);
      const btn = findNodes(tr.tree, (n) => typeof n.id === 'string' && n.role === 'button')[0];
      const inp = findNodes(tr.tree, (n) => typeof n.id === 'string' && (n.role === 'textbox' || n.role === 'searchbox'))[0];
      const prepMethods = ['Accessibility.enable', 'Accessibility.getFullAXTree', 'DOM.getDocument', 'DOM.resolveNode', 'Runtime.callFunctionOn'];
      const run = async (id, action, target, params) => {
        state.scenario = 'S14-' + id;
        const a0 = hr(); let r; try { r = await pm.executeAction(action, target, params || {}, tid); } catch (e) { r = { success: false, error: String((e && e.message) || e) }; } const a1 = hr();
        const s = summarize(a0, a1, state.viewTag, 'S14-' + id);
        const prepCmds = Object.entries(s.histogram).filter(([m]) => prepMethods.includes(m)).reduce((a, [, n]) => a + n, 0);
        record({ id: 'S14-' + id, fixture: 'small-sparse', action, target, success: !!(r && r.success), error: r && r.error, actionMs: a1 - a0, prepMs: s.prepMs, commandCount: s.commandCount, prepCommands: prepCmds, histogram: s.histogram, zeroPrep: prepCmds === 0 });
      };
      if (btn) {
        await run('focus', 'focus', btn.id);
        await run('drag', 'drag', btn.id, { from: { x: 10, y: 10 }, to: { x: 60, y: 60 } });
        await run('wheel', 'wheel', btn.id, { dx: 0, dy: 120 });
        await run('press', 'press', btn.id, { key: 'Enter' });
      }
      if (inp) await run('get-value-hit', 'get_value', inp.id);
      await closeTabSafe(tid);
    }

    // =====================================================================
    // S16: pointer dispatch failure -> preload fallback + target
    // =====================================================================
    {
      const { tid, view } = await newTabAt('/id-conflict.html');
      const tr = await pm.getTree(false, tid);
      const btn = findNodes(tr.tree, (n) => typeof n.id === 'string' && n.role === 'button')[0];
      state.failMethod = 'Input.dispatchMouseEvent';
      try {
        if (btn) {
          const out = await click(tid, view, btn.id, 'S16-pointer-failure', { fixture: 'id-conflict', expected: 'MARK-CONFLICT' });
          const e16 = scenarios[scenarios.length - 1];
          e16.status = out.target === 'MARK-CONFLICT' ? 'PASS' : 'INCONCLUSIVE';
          if (out.target !== 'MARK-CONFLICT') inconclusive.push({ id: 'S16', reason: 'preload fallback did not reach MARK-CONFLICT', observed: out.target, success: out.entry.success, clickedVia: out.entry.clickedVia });
        }
      } finally { state.failMethod = null; }
      await closeTabSafe(tid);
    }

    // =====================================================================
    // Equivalent wrapper overhead: paired/interleaved instrumented vs
    // uninstrumented samples on the SAME small-sparse view, ref, warm state and
    // PageManager cdp-click mechanism. Only the temporary per-instance
    // sendCommand wrapper is toggled; the debugger stays attached. Both sides
    // must prove the exact marker and a trusted click. Otherwise UNKNOWN.
    // =====================================================================
    let overhead = { status: 'UNKNOWN', reason: 'not executed' };
    {
      const { tid, view } = await newTabAt('/fx/small-sparse.html');
      const dbg = view.webContents.debugger;
      const expectedMarker = 'MARK-small-sparse-0';
      const tr = await pm.getTree(false, tid);
      const btn = findNodes(tr.tree, (n) => typeof n.id === 'string' && n.role === 'button')[0];
      if (!btn) {
        inconclusive.push({ id: 'overhead', reason: 'no button ref on small-sparse for wrapper overhead' });
        record({ id: 'overhead', fixture: 'small-sparse', status: 'UNKNOWN', reason: 'no button ref' });
      } else {
        const ref = btn.id;
        const sampleOnce = async (instrumented, id) => {
          if (instrumented) { if (!wrappedDbgs.has(dbg)) wrapDebugger(view, state.viewTag); }
          else if (wrappedDbgs.has(dbg)) { unwrapDebugger(view); }
          state.scenario = id;
          await resetProbe(view);
          const t0 = hr();
          let r;
          try { r = await pm.executeAction('click', ref, {}, tid); } catch (e) { r = { success: false, error: String((e && e.message) || e) }; }
          const t1 = hr();
          const post = await snapshotProbe(view);
          const targetReached = !!(post && post.lastClick === expectedMarker);
          const trusted = trustedClickMark(post, expectedMarker);
          const clickedVia = r && r.clicked_via;
          const valid = !!(r && r.success && clickedVia === 'cdp-click' && targetReached && trusted);
          return { instrumented, actionMs: t1 - t0, success: !!(r && r.success), clickedVia, expectedMarker, actualTarget: post && post.lastClick, targetReached, trustedClickDelivered: trusted, error: r && r.error, valid };
        };
        // warm-up one sample per side (excluded from both aggregates)
        const warmups = [];
        warmups.push(await sampleOnce(true, 'overhead-warmup-instrumented'));
        warmups.push(await sampleOnce(false, 'overhead-warmup-uninstrumented'));
        const inst = []; const unin = []; const failures = [];
        for (let i = 0; i < 30; i++) {
          const a = await sampleOnce(true, 'overhead-instrumented');
          if (!a.valid) { failures.push({ side: 'instrumented', index: i, ...a }); break; }
          inst.push(a);
          const b = await sampleOnce(false, 'overhead-uninstrumented');
          if (!b.valid) { failures.push({ side: 'uninstrumented', index: i, ...b }); break; }
          unin.push(b);
        }
        // Restore the native path and prove it is the unwrapped/inherited method.
        if (wrappedDbgs.has(dbg)) unwrapDebugger(view);
        const ownAfterUnwrap = Object.getOwnPropertyDescriptor(dbg, 'sendCommand');
        let nativeOk = false; let nativeErr = null;
        try { await dbg.sendCommand('Runtime.enable'); nativeOk = true; } catch (e) { nativeErr = String((e && e.message) || e); }
        const proven = inst.length >= 30 && unin.length >= 30 && failures.length === 0;
        const instStats = stats(inst.map((s) => s.actionMs));
        const uninStats = stats(unin.map((s) => s.actionMs));
        overhead = {
          status: proven ? 'MEASURED' : 'UNKNOWN',
          fixture: 'small-sparse', ref, expectedMarker, mechanism: 'cdp-click', paired: true,
          instrumentedN: inst.length, uninstrumentedN: unin.length,
          instrumented: { stats: instStats, samples: inst },
          uninstrumented: { stats: uninStats, samples: unin },
          warmups: warmups.map((w) => ({ instrumented: w.instrumented, valid: w.valid, actionMs: w.actionMs })),
          deltaMs: proven ? { p50: instStats.p50 - uninStats.p50, p95: instStats.p95 - uninStats.p95 } : null,
          failures,
          wrapperRestore: { unwrapped: !wrappedDbgs.has(dbg), ownSendCommandAfterUnwrap: !!ownAfterUnwrap, nativeCommandAfterUnwrap: { ok: nativeOk, error: nativeErr } },
          reason: proven
            ? '>=30 paired interleaved instrumented and uninstrumented warm samples on the same view/ref/state with target marker and trusted click verified on both sides'
            : 'instrumented/uninstrumented equivalence not proven for >=30 valid samples per side; overhead remains UNKNOWN',
        };
        record({ id: 'overhead', fixture: 'small-sparse', status: overhead.status, instrumentedN: inst.length, uninstrumentedN: unin.length, deltaP50: proven ? instStats.p50 - uninStats.p50 : null });
        if (!proven) inconclusive.push({ id: 'overhead', reason: overhead.reason, failures });
      }
      await closeTabSafe(tid);
    }

    // =====================================================================
    // Lifecycle: PROBE_ONLY attach/detach probe + wrapper-restore proof.
    // PageManager product attach/detach totals remain UNKNOWN.
    // =====================================================================
    {
      const { tid, view } = await newTabAt('/plain.html');
      const dbg = view.webContents.debugger;
      wrapDebugger(view, state.viewTag);
      const unwrapped = unwrapDebugger(view);
      let preDetachOk = null;
      try { if (dbg.isAttached()) { const p = dbg.detach(); if (p && typeof p.then === 'function') await p; } preDetachOk = dbg.isAttached() === false; } catch (e) { preDetachOk = String((e && e.message) || e); }
      let attachMs = null; let attachOk = false; let attachErr = null; let attachedAfter = false;
      try {
        const a0 = hr(); const ra = dbg.attach('1.3'); if (ra && typeof ra.then === 'function') await ra; attachMs = hr() - a0; attachedAfter = dbg.isAttached() === true; attachOk = true;
        lifecycle.push({ view: state.viewTag, event: 'attach', durMs: attachMs, ok: attachedAfter });
      } catch (e) { attachErr = String((e && e.message) || e); lifecycle.push({ view: state.viewTag, event: 'attach', ok: false, error: attachErr }); }
      let nativeOk = false; let nativeErr = null;
      try { await dbg.sendCommand('Runtime.enable'); nativeOk = true; } catch (e) { nativeErr = String((e && e.message) || e); }
      let detachMs = null; let detachOk = null; let detachErr = null;
      try {
        const d0 = hr(); const rd = dbg.detach(); if (rd && typeof rd.then === 'function') await rd; detachMs = hr() - d0; detachOk = dbg.isAttached() === false;
        lifecycle.push({ view: state.viewTag, event: 'detach', durMs: detachMs, ok: detachOk });
      } catch (e) { detachErr = String((e && e.message) || e); detachOk = false; lifecycle.push({ view: state.viewTag, event: 'detach', ok: false, error: detachErr }); }
      const lifecycleKnown = attachMs != null && detachMs != null;
      record({
        id: 'lifecycle-probe', fixture: 'plain', status: lifecycleKnown ? 'PROBE_ONLY' : 'UNKNOWN',
        wrapperRestore: { unwrapped, nativeCommandAfterDelete: { ok: nativeOk, error: nativeErr } },
        lifecycle: { scope: 'PROBE_ONLY', pageManagerProductAttachDetachCounts: 'UNKNOWN', preDetachOk, attach: { ok: attachOk, ms: attachMs, attachedAfter, error: attachErr }, detach: { ok: detachOk, ms: detachMs, detachedAfter: detachOk, error: detachErr }, durations: lifecycleKnown ? 'measured-after-completion' : 'UNKNOWN (non-invasive probe could not complete)', counts: { attach: attachOk ? 1 : 0, detach: detachOk ? 1 : 0 } },
      });
      if (!lifecycleKnown) inconclusive.push({ id: 'lifecycle-durations', reason: 'attach/detach could not be measured without altering semantics; counts retained' });
      await closeTabSafe(tid);
    }

    // ---------------------------------------------------------------------
    // ER-010B: bounded drain -> one-way seal -> coverage -> digest finalization.
    // Runs after every cell/correctness/overhead/lifecycle view and tab close and
    // immediately before the aggregates. Isolated mode only.
    // ---------------------------------------------------------------------
    if (ER010B_MODE) {
      let abortReason = null;
      try {
        await drainInFlight();
      } catch (e) {
        abortReason = e && e.__deadline ? 'drain-timeout' : 'drain-failed';
      }
      if (!abortReason) {
        // ER-010B-HARNESS-UNWRAP-01: restore each measured/residual debugger by its
        // exact captured reference while PageManager is still live, and prove the
        // wrapped set no longer holds it. The close helper only destroys the
        // WebContents after every unwrap is confirmed.
        const unwrapMeasuredDebugger = (record) => {
          const rec = record || {};
          const dbg = rec.dbg || debuggerOf({ webContents: rec.wc });
          if (!dbg) return false;
          if (wrappedDbgs.has(dbg)) unwrapDebugger(dbg);
          return !wrappedDbgs.has(dbg);
        };
        const closure = await closePageManagerForEvidence({
          pm,
          measuredViews,
          waitForMeasuredClosure,
          collectMeasuredViewClosure,
          unwrapMeasuredDebugger,
          deadlineMs: 2000,
        });
        if (!closure.ok) abortReason = 'measured-view-closure:' + closure.reason;
        console.log('[lifecycle] PageManager final close ok=' + closure.ok
          + ' residualTabs=' + JSON.stringify(closure.residual_tab_ids)
          + ' registeredTabs=' + JSON.stringify(closure.registered_tab_ids)
          + ' unwrappedTabs=' + JSON.stringify(closure.debugger_unwrap.unwrapped_tab_ids)
          + ' reason=' + (closure.reason || 'none'));
      }
      if (!abortReason) {
        sealInstrumentation();
        const coverageFailure = verifySealedCoverage();
        if (coverageFailure) abortReason = 'sealed-coverage:' + coverageFailure;
      }
      if (abortReason) {
        INSTRUMENT.evidenceAborted = true;
        for (const t of tabs) {
          try { const r = pm.closeTab(t); if (r && typeof r.then === 'function') await r; } catch (_) { /* best effort */ }
        }
        writePartialEvidence(abortReason);
        console.error('[evidence] INCONCLUSIVE: ' + abortReason);
        process.exitCode = 4;
        return;
      }
      finalizeExpressionDigests();
    }

    // ---------------------------------------------------------------------
    // command evidence aggregates
    // ---------------------------------------------------------------------
    const perMethod = {};
    for (const r of commandRows) {
      const m = perMethod[r.method] || (perMethod[r.method] = { count: 0, durations: [], errors: 0 });
      m.count++; m.durations.push(r.durMs); if (!r.ok) m.errors++;
    }
    const perMethodSummary = {};
    for (const [m, v] of Object.entries(perMethod)) {
      const st = stats(v.durations);
      perMethodSummary[m] = { count: v.count, errors: v.errors, totalMs: v.durations.reduce((a, b) => a + b, 0), p50Ms: st.p50, p95Ms: st.p95, minMs: st.min, maxMs: st.max };
    }
    const pooledWarmAction = Object.values(cellResults).flatMap((c) => ((c.warm && c.warm.samples) ? c.warm.samples.map((s) => s.actionMs) : []));
    const viewSeq = new Set();
    let duplicateViewSeq = 0;
    for (const r of commandRows) {
      const k = r.view + '|' + r.seq;
      if (viewSeq.has(k)) duplicateViewSeq++; else viewSeq.add(k);
    }
    const perMethodSum = Object.values(perMethodSummary).reduce((a, v) => a + v.count, 0);
    const metrics = {
      generatedAt: new Date().toISOString(),
      mode: ER010B_MODE ? 'ISOLATED' : (DIAGNOSTIC_ONLY ? 'DIAGNOSTIC_ONLY' : 'FULL_BASELINE'),
      fullBaselineMode: FULL_BASELINE,
      switches: (DIAGNOSTIC_ONLY || FULL_BASELINE || ER010B_MODE) ? DIAG_SWITCHES.slice() : [],
      envChecks,
      userData: app.getPath('userData'),
      partition: config.viewPartition,
      windowShown: win.isVisible(),
      windowConstructedWith: 'show:false',
      cellMatrix,
      cells: cellResults,
      scenarios,
      directEnsureHandles: directEH,
      inconclusive,
      overhead,
      commandEvidence: Object.assign({
        file: OUT_COMMANDS,
        total: commandRows.length,
        perMethodSum,
        uniqueViewSeq: viewSeq.size,
        duplicateViewSeq,
        reconciled: perMethodSum === commandRows.length && duplicateViewSeq === 0,
        perMethod: perMethodSummary,
      }, ER010B_MODE ? {
        schema: 'er010b-command-evidence/2',
        sealed_global_invocation_count: INSTRUMENT.sealedGlobalInvocationCount,
        sealed_invocations_by_view: INSTRUMENT.sealedInvocationsByView,
        post_seal_invocation_count: INSTRUMENT.postSealInvocationCount,
        expression_digest_state: INSTRUMENT.expressionDigestsFinalized ? 'FINALIZED' : 'NOT_FINALIZED',
        global_in_flight: INSTRUMENT.globalInFlight,
        runtime_evaluate_expression_count: INSTRUMENT.runtimeEvaluateExpressionCount,
        retained_expression_utf8_bytes_total: INSTRUMENT.retainedExpressionUtf8BytesTotal,
        retained_expression_utf8_bytes_max: INSTRUMENT.retainedExpressionUtf8BytesMax,
        bounded_drain_ms: 15000,
      } : {}),
      lifecycle: {
        scope: 'PROBE_ONLY',
        pageManagerProductAttachDetachCounts: 'UNKNOWN',
        note: 'Manual end-of-run attach/detach probe only; this pair is not a count of all PageManager product attach/detach calls.',
        probe: { count: lifecycle.length, events: lifecycle },
      },
      sampling: {
        sixCells: Object.fromEntries(Object.entries(cellResults).map(([k, v]) => [k, { ref: v.ref, expectedMarker: v.expectedMarker, status: v.status, cold: v.cold, warmup: v.warmup, warm: v.warm }])),
        status: cellMatrix.status,
        warmAggregate: pooledWarmAction.length ? stats(pooledWarmAction) : null,
      },
    };
    fs.writeFileSync(OUT_COMMANDS, commandRows.map((r) => JSON.stringify(r)).join('\n') + '\n');
    fs.writeFileSync(OUT_METRICS, JSON.stringify(metrics, null, 2));
    console.log('[metrics] written', OUT_METRICS, 'commands=', commandRows.length, 'rowsFile=', OUT_COMMANDS, 'bytes=', fs.statSync(OUT_COMMANDS).size);
    console.log('[proof] commandReconcile=', JSON.stringify(metrics.commandEvidence), 'overhead=', overhead.status);
    const statuses = Object.fromEntries(scenarios.filter((s) => ['S2-ax-target', 'S4-axf-target', 'S8-keep-target', 'S10-dup-target'].includes(s.id)).map((s) => [s.id, s.status]));
    console.log('[proof] hardIdentity=', JSON.stringify(statuses));
    console.log('[probe] ER010A-FULL-BASELINE-MEASURE-OK');
    if (ER010B_MODE) {
      const logText = [
        '[er010b] mode=isolated',
        'run_id=' + ER010B_RUN.run_id,
        'campaign_id=' + ER010B_PROFILE_MAP.campaign_id,
        'envChecks=' + JSON.stringify(envChecks),
        'scenarios=' + scenarios.length,
        'commands=' + commandRows.length,
        'generatedAt=' + new Date().toISOString(),
        '',
      ].join('\n');
      fs.writeFileSync(OUT_LOG, logText);

      const cells = {};
      let invalidTargetCount = 0;
      for (const cell of Object.keys(cellResults)) {
        const v = cellResults[cell];
        const warmValid = v.warm ? v.warm.n : 0;
        if (v.warm && v.warm.failures) invalidTargetCount += v.warm.failures;
        cells[cell] = {
          status: v.status,
          warm_valid_count: warmValid,
          cold_present: !!v.cold,
          warmup_present: !!v.warmup,
          warm_failures: v.warm ? v.warm.failures : 0,
        };
      }
      const gateMarkers = {};
      for (const id of ['S2-ax-target', 'S4-axf-target', 'S8-keep-target', 'S10-dup-target']) {
        const s = scenarios.find((x) => x.id === id);
        gateMarkers[id] = s ? s.status : 'MISSING';
      }

      const acceptedAfter = preflight.buildAcceptedHashList(ER010B_PROTECTION);
      const afterFile = path.join(
        ER010B_RUN.root,
        'ER010B-ACCEPTED-HASHES-AFTER-' + ER010B_RUN.run_id + '.txt',
      );
      preflight.writeFileChecked(afterFile, preflight.serializeHashList(acceptedAfter), 0o600, 'accepted-after');
      const acceptedEqual = preflight.compareHashLists(ER010B_ACCEPTED_BEFORE, acceptedAfter);

      const candidate = preflight.buildCandidate({
        run_id: ER010B_RUN.run_id,
        campaign_id: ER010B_PROFILE_MAP.campaign_id,
        profile: ER010B_RUN.run_id,
        metrics: OUT_METRICS,
        log: OUT_LOG,
        commands: OUT_COMMANDS,
        candidate: ER010B_RUN.candidate,
        metrics_sha256: preflight.sha256File(OUT_METRICS),
        log_sha256: preflight.sha256File(OUT_LOG),
        commands_sha256: preflight.sha256File(OUT_COMMANDS),
        metrics_count: 1,
        log_count: logText.split('\n').filter((line) => line.length > 0).length,
        commands_count: commandRows.length,
        cells,
        invalid_target_count: invalidTargetCount,
        gate_markers: gateMarkers,
        command_evidence: {
          file: OUT_COMMANDS,
          total: commandRows.length,
          reconciled: metrics.commandEvidence.reconciled === true,
        },
        accepted_hashes: {
          before_file: ER010B_ACCEPTED_BEFORE_FILE,
          after_file: afterFile,
          before_sha256: preflight.sha256File(ER010B_ACCEPTED_BEFORE_FILE),
          after_sha256: preflight.sha256File(afterFile),
          equal: acceptedEqual,
        },
        env_profile: {
          mode: 'isolated',
          run_id: ER010B_RUN.run_id,
          campaign_id: ER010B_PROFILE_MAP.campaign_id,
          user_data: ER010B_RUN.userData,
          partition: ER010B_RUN.partition,
          env_checks: envChecks,
          nonce_sha256: ER010B_NONCE_HASH,
        },
        nonce_sha256: ER010B_NONCE_HASH,
        harness_pid: process.pid,
        started_at: ER010B_STARTED_AT,
        ended_at: new Date().toISOString(),
      });
      preflight.writeCandidateAtomic(ER010B_RUN.root, ER010B_RUN.candidate, candidate);
      console.log('[candidate] written ' + ER010B_RUN.candidate);
    }
  } catch (e) {
    console.error('[fatal]', e && e.stack);
    // Fatal evidence is always distinct: never the final OUT_COMMANDS/metrics.
    INSTRUMENT.evidenceAborted = true;
    const fatalCommands = partialCommandPath().replace('.partial.jsonl', '.fatal.jsonl');
    try { fs.writeFileSync(fatalCommands, commandRows.map((r) => JSON.stringify(r)).join('\n') + (commandRows.length ? '\n' : '')); } catch (_) {}
    try {
      fs.writeFileSync(OUT_METRICS.replace(/\.json$/, '.fatal.json'), JSON.stringify({
        complete: false,
        candidate_eligible: false,
        expression_digest_state: 'NOT_FINALIZED',
        fatal: true,
        reason: 'fatal',
        fatal_message: String((e && e.stack) || e),
        rows_present: commandRows.length,
        invocation_count_observed: INSTRUMENT.globalInvocationSeq,
        envChecks, scenarios, directEnsureHandles: directEH, inconclusive,
        commandEvidence: {
          file: fatalCommands, total: commandRows.length, complete: false,
          candidate_eligible: false, expression_digest_state: 'NOT_FINALIZED',
        },
      }, null, 2));
    } catch (_) {}
    process.exitCode = 3;
  } finally {
    try { if (pm) unwrapPrep(pm); } catch (_) {}
    // Defense-in-depth only: the primary unwrap path runs inside
    // closePageManagerForEvidence before PageManager.close() clears pm.tabs.
    try { for (const rec of measuredViews.values()) { if (rec && rec.dbg) unwrapDebugger(rec.dbg); } } catch (_) {}
    try { for (const view of pm ? pm.tabs.values() : []) unwrapDebugger(view); } catch (_) {}
    try {
      await preflight.shutdownHarnessResources({
        closeTabs: async () => {
          // After the one-way seal every measured view/tab is already closed by
          // the cell, overhead and lifecycle blocks. Do not issue any further
          // wrapped command from cleanup in that state.
          if (ER010B_MODE && INSTRUMENT.sealed) return;
          if (!pm) return;
          for (const tid of tabs) {
            const result = pm.closeTab(tid);
            if (result && typeof result.then === 'function') await result;
          }
        },
        window: win,
        servers: [server, server2],
        app,
        userData: EXPECT_USER_DATA,
      });
    } catch (error) {
      console.error('[teardown-failed]', error && error.stack ? error.stack : error);
      process.exitCode = 3;
    }
  }
})().catch((e) => { console.error('[top]', e && e.stack); process.exit(3); });
}
