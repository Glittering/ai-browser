'use strict';
// e2e/er010b_performance_gates.cjs — pure ER-010B command-evidence and
// performance gate. No Electron, no BrowserWindow, no measurement, no mutation.
//
// This module reconstructs and independently validates the accepted Command
// Evidence Contract (Corrections 01–09) and Implementation Correction 02
// behavior from persisted evidence only:
//   * er010b-command-evidence/2 schema identity;
//   * baseline bytes verified against the accepted-path protection manifest
//     before any parsing;
//   * exact viewTag + scenario + half-open [startT0,endT0) sample
//     reconstruction in original JSONL order, with global [0,N) and per-view
//     [0,n) sequence coverage and no sorting/repair;
//   * whole-view per-view seq/t0/t1 ordering across sample boundaries and
//     overhead/lifecycle rows;
//   * exact expression-family digests derived from the hash-pinned helpers;
//   * Ready / navigation continuity and the persisted correctness fields;
//   * per-cell performance formulas with inclusive, full-precision comparisons;
//   * inter-run bands from the accepted baseline IQR and P95-P50 spread.
//
// Missing, malformed, unknown or ambiguous evidence is INCONCLUSIVE. A proved
// contract violation is FAIL. INCONCLUSIVE is never upgraded to PASS.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const REPO = path.resolve(__dirname, '..');

const CELLS = Object.freeze([
  'small-sparse',
  'small-dense',
  'med-sparse',
  'med-dense',
  'large-sparse',
  'large-dense',
]);

const SCHEMA = 'er010b-command-evidence/2';
const PROTECTION_SCHEMA = 'er010b-accepted-path-protection/1';
const TOKEN_RE = /^[0-9a-f]{64}$/;

const BASELINE_METRICS_BASENAME = 'er010a-full-baseline-metrics.json';
const BASELINE_COMMANDS_BASENAME = 'er010a-full-baseline-commands.jsonl';

const PREP_SAVINGS_CELLS = Object.freeze(['med-dense', 'large-sparse', 'large-dense']);
// Only these two cells owe a strict P50 improvement. small-sparse keeps the
// inclusive no-regression comparison and the noise annotation only.
const STRICT_P50_CELLS = Object.freeze(['small-dense', 'med-sparse']);
const NOISE_ANNOTATION_CELL = 'small-sparse';

// The six same-process identity proofs persisted by compareReadyPair()'s
// serialized checks object. Only these booleans are trusted; no Electron
// object/function identity is reconstructed here.
const READY_PAIR_CHECK_FIELDS = Object.freeze([
  'view_same',
  'wc_same',
  'entry_same',
  'listener_fn_same',
  'watch_record_same',
  'nav_false',
]);

// Refusals that prove a navigation contract violation rather than missing or
// contradictory evidence.
const NAVIGATION_FAIL_REASONS = new Set(['navigation-observed', 'ready-pair-navigation-observed']);

const EXPECTED_SAMPLE_MATRIX = Object.freeze({ cold: 1, warmup: 1, warm: 30 });

// Exact product expression templates (source-pinned, byte-for-byte). These are
// reconstructed from the hash-verified helpers/source; no whitespace
// normalization or re-quoting is performed.
const VISIBILITY_EXPR = '(function(){try{return String(document.visibilityState);}catch(e){return null;}})()';

const PASS = 'PASS';
const FAIL = 'FAIL';
const INCONCLUSIVE = 'INCONCLUSIVE';
const STATES = new Set([PASS, FAIL, INCONCLUSIVE]);

function decision(state, reason, detail) {
  return { state, reason: reason === undefined ? null : reason, detail: detail || null };
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function sha256Text(text) {
  return crypto.createHash('sha256').update(Buffer.from(String(text), 'utf8')).digest('hex');
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

// ---------------------------------------------------------------------------
// file verification
// ---------------------------------------------------------------------------
// An integer expected size is required before any size/hash disposition, so a
// missing/undefined expectation can never degenerate into "accept anything".
function verifyBytes(file, expected) {
  const exp = expected || {};
  if (typeof file !== 'string' || !file) return { ok: false, reason: 'expected-invalid' };
  if (!Number.isInteger(exp.size_bytes) || exp.size_bytes < 0
    || typeof exp.sha256 !== 'string' || !TOKEN_RE.test(exp.sha256)) {
    return { ok: false, reason: 'expected-invalid' };
  }
  let st;
  try {
    st = fs.lstatSync(file);
  } catch (e) {
    return { ok: false, reason: e && e.code === 'ENOENT' ? 'file-missing' : 'file-unknown' };
  }
  if (st.isSymbolicLink()) return { ok: false, reason: 'file-symlink' };
  if (!st.isFile()) return { ok: false, reason: 'file-not-regular' };
  if (st.size !== exp.size_bytes) {
    return { ok: false, reason: 'size-mismatch', observed_size: st.size, expected_size: exp.size_bytes };
  }
  let observed;
  try {
    observed = sha256File(file);
  } catch (_) {
    return { ok: false, reason: 'file-unreadable' };
  }
  if (observed !== exp.sha256) {
    return { ok: false, reason: 'hash-mismatch', observed_sha256: observed, expected_sha256: exp.sha256 };
  }
  return { ok: true, reason: null, size_bytes: st.size, sha256: observed };
}

// The accepted-path protection manifest is byte-verified against the frozen
// Preflight constant before any entry is trusted. Preflight already performs
// this on its own path; doing it again here keeps the gate fail-closed even if
// a caller hands it a plain parsed object.
function verifyProtectionManifest(protection) {
  let pf;
  try {
    pf = require('./er010b_preflight.cjs');
  } catch (_) {
    return { ok: false, reason: 'protection-manifest-unverifiable' };
  }
  const manifestPath = isNonEmptyString(protection && protection.manifestPath)
    ? protection.manifestPath : pf.ACCEPTED_PATHS_PATH;
  const expectedSha256 = isNonEmptyString(protection && protection.manifestSha256)
    ? protection.manifestSha256 : pf.ACCEPTED_PATHS_SHA256;
  if (!isNonEmptyString(manifestPath) || !isNonEmptyString(expectedSha256) || !TOKEN_RE.test(expectedSha256)) {
    return { ok: false, reason: 'protection-manifest-unverifiable' };
  }
  let st;
  try {
    st = fs.lstatSync(manifestPath);
  } catch (_) {
    return { ok: false, reason: 'protection-manifest-missing' };
  }
  if (st.isSymbolicLink() || !st.isFile()) return { ok: false, reason: 'protection-manifest-not-regular' };
  let observed;
  try {
    observed = sha256File(manifestPath);
  } catch (_) {
    return { ok: false, reason: 'protection-manifest-unreadable' };
  }
  if (observed !== expectedSha256) return { ok: false, reason: 'protection-manifest-hash-mismatch' };
  return { ok: true, reason: null, manifest_path: manifestPath, manifest_sha256: observed };
}

function collectFileEntries(manifest) {
  const entries = [];
  for (const key of ['required_11_entries', 'additional_filesystem_protection']) {
    const list = manifest && manifest[key];
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (!entry || typeof entry.path !== 'string') continue;
      if (entry.kind !== 'file') continue;
      entries.push(entry);
    }
  }
  return entries;
}

// Resolve the two accepted baseline files from the protection manifest. The
// manifest entries are authoritative; no substitute constant is accepted.
function resolveBaselineEntries(manifest) {
  const entries = collectFileEntries(manifest);
  const find = (basename) => entries.filter((e) => path.basename(e.path) === basename);
  const metrics = find(BASELINE_METRICS_BASENAME);
  const commands = find(BASELINE_COMMANDS_BASENAME);
  if (metrics.length === 0 || commands.length === 0) {
    return { ok: false, reason: 'baseline-entry-missing' };
  }
  if (metrics.length > 1 || commands.length > 1) {
    return { ok: false, reason: 'baseline-entry-ambiguous' };
  }
  return { ok: true, metrics: metrics[0], commands: commands[0] };
}

function normalizeBaselineCell(cellMetrics) {
  const warm = cellMetrics && cellMetrics.warm;
  const stats = warm && warm.stats;
  const prep = warm && warm.prepStats;
  if (!stats || !prep) return null;
  if (!isFiniteNumber(stats.p50) || !isFiniteNumber(stats.p95) || !isFiniteNumber(stats.iqr)
    || !isFiniteNumber(prep.p50)) {
    return null;
  }
  return { p50: stats.p50, p95: stats.p95, iqr: stats.iqr, prepP50: prep.p50 };
}

// loadVerifiedBaseline(protection): synchronous, fail-closed. The accepted
// caller shape is exactly the object returned by
// pf.loadAcceptedProtection(): {fsPaths, partitions, projectPaths, manifest}.
// The embedded (already byte-verified) manifest is the only entry source. The
// manifest bytes are re-verified against the frozen Preflight hash, then BOTH
// baseline files are resolved from the manifest and byte-verified before either
// is parsed. Returns a stable {ok, reason, cells} record.
function loadVerifiedBaseline(protection) {
  try {
    const manifestCheck = verifyProtectionManifest(protection || {});
    if (!manifestCheck.ok) return { ok: false, reason: manifestCheck.reason, cells: null };
    const manifest = protection && protection.manifest ? protection.manifest : null;
    if (!manifest || manifest.schema !== PROTECTION_SCHEMA) {
      return { ok: false, reason: 'protection-manifest-schema-invalid', cells: null };
    }
    const resolved = resolveBaselineEntries(manifest);
    if (!resolved.ok) return { ok: false, reason: resolved.reason, cells: null };
    const metricsExpected = { size_bytes: resolved.metrics.size_bytes, sha256: resolved.metrics.sha256 };
    const commandsExpected = { size_bytes: resolved.commands.size_bytes, sha256: resolved.commands.sha256 };
    const metricsCheck = verifyBytes(resolved.metrics.path, metricsExpected);
    if (!metricsCheck.ok) return { ok: false, reason: 'baseline-metrics-' + metricsCheck.reason, cells: null };
    const commandsCheck = verifyBytes(resolved.commands.path, commandsExpected);
    if (!commandsCheck.ok) return { ok: false, reason: 'baseline-commands-' + commandsCheck.reason, cells: null };
    // Only now, after both byte checks, is parsing allowed.
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(resolved.metrics.path, 'utf8'));
    } catch (_) {
      return { ok: false, reason: 'baseline-metrics-unparseable', cells: null };
    }
    if (!parsed || typeof parsed !== 'object' || !parsed.cells || typeof parsed.cells !== 'object') {
      return { ok: false, reason: 'baseline-metrics-schema-invalid', cells: null };
    }
    const cells = {};
    for (const cell of CELLS) {
      const normalized = normalizeBaselineCell(parsed.cells[cell]);
      if (!normalized) return { ok: false, reason: 'baseline-cell-invalid:' + cell, cells: null };
      cells[cell] = normalized;
    }
    return {
      ok: true,
      reason: null,
      cells,
      metrics_path: resolved.metrics.path,
      metrics_sha256: metricsCheck.sha256,
      commands_path: resolved.commands.path,
      commands_sha256: commandsCheck.sha256,
    };
  } catch (_) {
    return { ok: false, reason: 'baseline-verification-failed', cells: null };
  }
}

// ---------------------------------------------------------------------------
// expression builders (source-derived, byte-exact)
// ---------------------------------------------------------------------------
function loadHelperModules() {
  // CJS helpers can be required directly; ESM helpers are imported lazily.
  const findRef = require(path.join(REPO, 'src/shared/find_ref.cjs'));
  const hitPoint = require(path.join(REPO, 'src/shared/hit_point.cjs'));
  return { findRef, hitPoint };
}

function centerExpr(findRefExpr, ref) {
  return '(function(){var el=' + findRefExpr(JSON.stringify(ref)) + ';if(!el)return null;'
    + "el.scrollIntoView({block:'center',inline:'center',behavior:'instant'});"
    + 'var r=el.getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)};})()';
}

function targetIsLinkExpr(findRefExpr, ref) {
  return '(function(){var el=' + findRefExpr(JSON.stringify(String(ref))) + ';'
    + "return el?String(el.tagName||'').toUpperCase():null;})()";
}

function owningFrameExpr(findRefExpr, ref) {
  return '!!' + findRefExpr(JSON.stringify(ref));
}

async function loadExpressionBuilders() {
  const { findRef, hitPoint } = loadHelperModules();
  const pageProbeModule = await import(path.join(REPO, 'src/shared/page_probe.js'));
  const wrapperHintModule = await import(path.join(REPO, 'src/shared/wrapper_hint.js'));
  const pageProbeJs = pageProbeModule.PAGE_PROBE_JS
    || (pageProbeModule.default && pageProbeModule.default.PAGE_PROBE_JS);
  const wrapperHintFn = wrapperHintModule.wrapperHintExpr
    || (wrapperHintModule.default && wrapperHintModule.default.wrapperHintExpr);
  if (!isNonEmptyString(pageProbeJs) || typeof wrapperHintFn !== 'function') {
    throw new Error('er010b-expression-helpers-unavailable');
  }

  const builders = {
    probeRefExpr: findRef.probeRefExpr,
    findRefExpr: findRef.findRefExpr,
    hitTestExpr: hitPoint.hitTestExpr,
    wrapperHintExpr: wrapperHintFn,
    pageProbeJs,
    visibilityExpr: VISIBILITY_EXPR,
  };

  builders.ref = {
    targetProbe(ref) { return findRef.probeRefExpr(JSON.stringify(ref)); },
    owningFrame(ref) { return owningFrameExpr(findRef.findRefExpr, ref); },
    center(ref) { return centerExpr(findRef.findRefExpr, ref); },
    targetIsLink(ref) { return targetIsLinkExpr(findRef.findRefExpr, ref); },
    hitTest(ref, x, y) { return hitPoint.hitTestExpr(JSON.stringify(ref), String(x), String(y)); },
    wrapperHint(ref) { return wrapperHintFn(ref); },
  };

  // The eight accepted source-verified expression families for the top-frame,
  // canvas-hook-disabled click fixture.
  builders.familiesFor = function familiesFor(ref, x, y) {
    return {
      target_probe: sha256Text(builders.ref.targetProbe(ref)),
      owning_frame_top: sha256Text(builders.ref.owningFrame(ref)),
      center: sha256Text(builders.ref.center(ref)),
      target_is_link: sha256Text(builders.ref.targetIsLink(ref)),
      hit_test: sha256Text(builders.ref.hitTest(ref, x, y)),
      page_probe: sha256Text(pageProbeJs),
      visibility: sha256Text(VISIBILITY_EXPR),
      wrapper_hint: sha256Text(builders.ref.wrapperHint(ref)),
    };
  };
  return builders;
}

// ---------------------------------------------------------------------------
// Ready snapshots and cell status (shared with the Harness)
// ---------------------------------------------------------------------------
const SNAPSHOT_BOOL_FIELDS = Object.freeze([
  'wcAlive',
  'currentViewOwnsWc',
  'entry_present',
  'entry_owner_matches',
  'entry_in_strong_registry',
  'listener_installed',
  'listener_fn_present',
  'page_acked',
  'page_pending',
  'page_poisoned',
  'watch_record_present',
  'watch_record_hooked',
  'watch_record_owner_matches',
  'dialog_watched',
  'ready',
  'main_frame_navigation_observed',
  'main_frame_navigation_unknown',
]);

// The accepted Ready predicate (_isArmingComplete) expressed over the exact
// serialized audit facts. A contradiction between raw facts and `ready` is not
// evidence; it fails closed.
function deriveReady(snapshot) {
  return snapshot.wcAlive === true
    && snapshot.currentViewOwnsWc === true
    && snapshot.entry_present === true
    && snapshot.entry_owner_matches === true
    && snapshot.entry_in_strong_registry === true
    && snapshot.listener_installed === true
    && snapshot.listener_fn_present === true
    && snapshot.page_acked === true
    && snapshot.page_pending === false
    && snapshot.page_poisoned === false
    && snapshot.watch_record_present === true
    && snapshot.watch_record_hooked === true
    && snapshot.watch_record_owner_matches === true
    && snapshot.dialog_watched === true
    && snapshot.debugger_attached === true;
}

function validateSnapshotShape(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return 'snapshot-missing';
  if (snapshot.snapshot_error) return 'snapshot-error';
  for (const field of SNAPSHOT_BOOL_FIELDS) {
    if (typeof snapshot[field] !== 'boolean') return 'snapshot-field-unknown:' + field;
  }
  if (typeof snapshot.debugger_attached !== 'boolean') return 'snapshot-field-unknown:debugger_attached';
  if (snapshot.main_frame_navigation_observed !== false) return 'main-frame-navigation-observed';
  if (snapshot.main_frame_navigation_unknown !== false) return 'main-frame-navigation-unknown';
  if (snapshot.ready !== deriveReady(snapshot)) return 'ready-contradicts-facts';
  return null;
}

function sameIdentity(before, after) {
  if (before.entry_present) {
    if (!after.entry_present) return 'entry-lost';
    if (before.entry_wc_id !== after.entry_wc_id) return 'entry-replaced';
    if (before.entry_generation !== after.entry_generation) return 'entry-generation-changed';
  }
  if (before.listener_fn_present && !after.listener_fn_present) return 'listener-fn-lost';
  if (before.watch_record_present) {
    if (!after.watch_record_present) return 'watch-record-lost';
    if (before.watch_record_wc_id !== after.watch_record_wc_id) return 'watch-record-replaced';
  }
  return null;
}

// validateReadySnapshots(before, after, kind) -> {ok, reason}
// kind is exactly 'cold' | 'warmup' | 'warm'.
function validateReadySnapshots(before, after, kind) {
  const beforeShape = validateSnapshotShape(before);
  if (beforeShape) return { ok: false, reason: 'before-' + beforeShape };
  const afterShape = validateSnapshotShape(after);
  if (afterShape) return { ok: false, reason: 'after-' + afterShape };
  if (kind !== 'cold' && kind !== 'warmup' && kind !== 'warm') {
    return { ok: false, reason: 'ready-kind-unknown' };
  }
  if (kind === 'cold') {
    // A cold view may be navigation-armed (ready before) or action-armed (not
    // ready before, Ready after). Either way it must end Ready and any existing
    // object must survive the action unchanged.
    if (after.ready !== true) return { ok: false, reason: 'cold-after-not-ready' };
    const identity = sameIdentity(before, after);
    if (identity) return { ok: false, reason: identity };
    if (before.ready === true && after.ready !== true) return { ok: false, reason: 'cold-ready-lost' };
    return { ok: true, reason: null };
  }
  // Warm-up and warm samples must remain Ready across the whole action with
  // stable entry/listener/watcher identity.
  if (before.ready !== true) return { ok: false, reason: kind + '-before-not-ready' };
  if (after.ready !== true) return { ok: false, reason: kind + '-after-not-ready' };
  if (!before.entry_present || !after.entry_present) return { ok: false, reason: kind + '-entry-missing' };
  if (!before.listener_fn_present || !after.listener_fn_present) return { ok: false, reason: kind + '-listener-missing' };
  if (!before.watch_record_present || !after.watch_record_present) return { ok: false, reason: kind + '-watch-missing' };
  const identity = sameIdentity(before, after);
  if (identity) return { ok: false, reason: identity };
  return { ok: true, reason: null };
}

// cellStatus: a cell can only be VALID with a valid cold sample, a valid
// warm-up sample, exactly 30 valid warm samples, zero failures and a false
// sticky navigation marker.
function cellStatus(input) {
  const o = input || {};
  if (o.coldValid !== true) return { status: INCONCLUSIVE, reason: 'cold-not-valid' };
  if (o.warmupValid !== true) return { status: INCONCLUSIVE, reason: 'warmup-not-valid' };
  if (!Number.isInteger(o.warmCount) || o.warmCount !== EXPECTED_SAMPLE_MATRIX.warm) {
    return { status: INCONCLUSIVE, reason: 'warm-sample-count' };
  }
  if (o.failureCount !== 0) return { status: INCONCLUSIVE, reason: 'warm-failures' };
  if (o.navValid !== true) return { status: INCONCLUSIVE, reason: 'navigation-marker-invalid' };
  return { status: 'VALID', reason: null };
}

// ---------------------------------------------------------------------------
// measured view closure
// ---------------------------------------------------------------------------
function verifyMeasuredViewClosure(items, totalTabCount) {
  if (!Array.isArray(items)) return { ok: false, reason: 'closure-items-invalid' };
  if (!Number.isInteger(totalTabCount) || totalTabCount < 0) {
    return { ok: false, reason: 'tab-count-unknown' };
  }
  const seen = new Set();
  const registered = [];
  const residual = [];
  const boolFields = ['destroyed', 'unwrapped', 'close_error', 'current_view_present', 'in_tabs',
    'cdp_tab_present', 'cdp_entry_present'];
  for (const item of items) {
    if (!item || !Number.isInteger(item.tid)) return { ok: false, reason: 'closure-item-invalid' };
    if (seen.has(item.tid)) return { ok: false, reason: 'closure-duplicate-tid' };
    seen.add(item.tid);
    for (const field of boolFields) {
      if (typeof item[field] !== 'boolean') return { ok: false, reason: 'closure-field-unknown:' + field };
    }
    if (typeof item.attached !== 'boolean') {
      return { ok: false, reason: 'closure-field-unknown:attached' };
    }
    // Only destroyed:true+attached:false or destroyed:false+attached:false (a
    // definitively detached WebContents) are acceptable. A destroyed
    // WebContents recorded as attached is contradictory and can never pass.
    if (item.attached !== false) return { ok: false, reason: 'view-still-attached' };
    if (item.close_error !== false) return { ok: false, reason: 'view-close-error' };
    if (item.unwrapped !== true) return { ok: false, reason: 'debugger-not-unwrapped' };
    if (item.current_view_present !== false) return { ok: false, reason: 'current-view-present' };
    if (item.cdp_tab_present !== false) return { ok: false, reason: 'cdp-tab-present' };
    if (item.cdp_entry_present !== false) return { ok: false, reason: 'cdp-entry-present' };
    if (item.in_tabs !== false) return { ok: false, reason: 'view-still-registered' };
    residual.push(item.tid);
  }
  if (registered.length !== totalTabCount) {
    return { ok: false, reason: 'registered-tab-count-mismatch' };
  }
  return {
    ok: true,
    reason: null,
    measured_view_count: items.length,
    tab_count: totalTabCount,
    registered_tab_ids: registered.slice().sort((a, b) => a - b),
    residual_tab_ids: residual.slice().sort((a, b) => a - b),
  };
}

// ---------------------------------------------------------------------------
// sample matrix / evidence identity
// ---------------------------------------------------------------------------
function sampleRefusal(sample, kind, cell) {
  if (!sample || typeof sample !== 'object') return 'sample-missing';
  const scenario = kind + ':' + cell;
  if (sample.scenario !== scenario) return 'scenario-label-mismatch';
  if (sample.id !== scenario) return 'sample-id-mismatch';
  if (!isNonEmptyString(sample.ref)) return 'sample-ref-missing';
  if (!isNonEmptyString(sample.viewTag)) return 'sample-view-missing';
  if (!sample.commandWindow || !isFiniteNumber(sample.commandWindow.startT0)
    || !isFiniteNumber(sample.commandWindow.endT0)) return 'sample-window-missing';
  if (!(sample.commandWindow.endT0 > sample.commandWindow.startT0)) return 'sample-window-invalid';
  if (!sample.pointerCenter || !isFiniteNumber(sample.pointerCenter.x)
    || !isFiniteNumber(sample.pointerCenter.y)) return 'pointer-center-missing';
  if (!Number.isInteger(sample.commandCount) || sample.commandCount < 1) return 'command-count-invalid';
  if (!Array.isArray(sample.order)) return 'command-order-missing';
  if (!sample.histogram || typeof sample.histogram !== 'object') return 'command-histogram-missing';
  if (!sample.readyPair || typeof sample.readyPair !== 'object') return 'ready-pair-missing';
  if (sample.readyPair.kind !== kind) return 'ready-pair-kind';
  if (sample.readyPair.ok !== true) return 'ready-pair-not-ok';
  // The Ready pair is only trustworthy when all six persisted same-process
  // identity proofs are boolean true. A false identity proof is contradictory
  // or unproved continuity (INCONCLUSIVE); a false nav_false is an observed
  // navigation and therefore FAIL.
  const checks = sample.readyPair.checks;
  if (!checks || typeof checks !== 'object' || Array.isArray(checks)) {
    return 'ready-pair-checks-missing';
  }
  for (const field of READY_PAIR_CHECK_FIELDS) {
    const value = checks[field];
    if (typeof value !== 'boolean') return 'ready-pair-check-unknown:' + field;
    if (value !== true) {
      if (field === 'nav_false') return 'ready-pair-navigation-observed';
      return 'ready-pair-check-false:' + field;
    }
  }
  // The pair's Ready booleans must be the exact persisted snapshot values.
  if (typeof sample.readyPair.before_ready !== 'boolean') return 'ready-pair-before-ready-unknown';
  if (typeof sample.readyPair.after_ready !== 'boolean') return 'ready-pair-after-ready-unknown';
  if (!sample.readyBefore || sample.readyBefore.ready !== sample.readyPair.before_ready) {
    return 'ready-pair-before-ready-mismatch';
  }
  if (!sample.readyAfter || sample.readyAfter.ready !== sample.readyPair.after_ready) {
    return 'ready-pair-after-ready-mismatch';
  }
  const snapshots = validateReadySnapshots(sample.readyBefore, sample.readyAfter, kind);
  if (!snapshots.ok) return snapshots.reason;
  if (sample.readyOk !== true) return 'ready-ok-false';
  if (sample.navOk !== true) return 'nav-ok-false';
  if (sample.main_frame_navigation_observed !== false) return 'navigation-observed';
  // Persisted trusted-event probe evidence must be complete. Its shape is the
  // accepted snapshot probe: visibility strings, boolean focus and an array of
  // {type, isTrusted, tag, id, mark} events.
  if (!isNonEmptyString(sample.visibilityPre)) return 'visibility-pre-missing';
  if (!isNonEmptyString(sample.visibilityPost)) return 'visibility-post-missing';
  if (typeof sample.hasFocusPre !== 'boolean') return 'has-focus-pre-missing';
  if (typeof sample.hasFocusPost !== 'boolean') return 'has-focus-post-missing';
  if (!Array.isArray(sample.events)) return 'events-missing';
  for (const event of sample.events) {
    if (!event || typeof event !== 'object') return 'event-invalid';
    if (!isNonEmptyString(event.type)) return 'event-type-invalid';
    if (typeof event.isTrusted !== 'boolean') return 'event-trusted-invalid';
    if (!(event.tag === null || typeof event.tag === 'string')) return 'event-tag-invalid';
    if (!(event.id === null || typeof event.id === 'string')) return 'event-id-invalid';
    if (!(event.mark === null || typeof event.mark === 'string')) return 'event-mark-invalid';
  }
  // Persisted correctness fields must all be mutually consistent.
  if (sample.success !== true) return 'success-not-true';
  if (sample.clickedVia !== 'cdp-click') return 'clicked-via-not-cdp-click';
  if (sample.targetReached !== true) return 'target-not-reached';
  if (sample.trustedClickDelivered !== true) return 'trusted-click-missing';
  if (!isNonEmptyString(sample.expectedMarker)) return 'expected-marker-missing';
  const trustedEventPersisted = sample.events.some((event) => event.type === 'click'
    && event.isTrusted === true && event.mark === sample.expectedMarker);
  if (!trustedEventPersisted) return 'trusted-event-not-persisted';
  if (sample.actualTarget !== sample.expectedMarker) return 'target-marker-mismatch';
  if (sample.valid !== true) return 'sample-not-valid';
  return null;
}

function validateSampleMatrix(metrics) {
  if (!metrics || typeof metrics !== 'object') return { state: INCONCLUSIVE, reason: 'metrics-missing' };
  const evidence = metrics.commandEvidence;
  if (!evidence || typeof evidence !== 'object') return { state: INCONCLUSIVE, reason: 'command-evidence-missing' };
  if (evidence.schema !== SCHEMA) return { state: INCONCLUSIVE, reason: 'command-evidence-schema-invalid' };
  if (evidence.expression_digest_state !== 'FINALIZED') {
    return { state: INCONCLUSIVE, reason: 'expression-digest-not-finalized' };
  }
  if (!Number.isInteger(evidence.sealed_global_invocation_count)
    || evidence.sealed_global_invocation_count < 1) {
    return { state: INCONCLUSIVE, reason: 'sealed-invocation-count-invalid' };
  }
  if (evidence.post_seal_invocation_count !== 0) {
    return { state: FAIL, reason: 'post-seal-invocation' };
  }
  if (!evidence.sealed_invocations_by_view || typeof evidence.sealed_invocations_by_view !== 'object') {
    return { state: INCONCLUSIVE, reason: 'sealed-view-counts-missing' };
  }
  if (evidence.reconciled !== true) return { state: INCONCLUSIVE, reason: 'command-evidence-not-reconciled' };
  const cells = metrics.cells;
  if (!cells || typeof cells !== 'object') return { state: INCONCLUSIVE, reason: 'cells-missing' };

  const samples = [];
  const viewCell = new Map();
  const viewsPerCell = new Map();
  for (const cell of CELLS) {
    const record = cells[cell];
    if (!record || typeof record !== 'object') return { state: INCONCLUSIVE, reason: 'cell-missing:' + cell };
    if (!isNonEmptyString(record.ref)) return { state: INCONCLUSIVE, reason: 'cell-ref-missing:' + cell };
    if (!record.cold || !record.warmup || !record.warm || !Array.isArray(record.warm.samples)) {
      return { state: INCONCLUSIVE, reason: 'cell-samples-missing:' + cell };
    }
    if (record.status !== 'VALID') return { state: FAIL, reason: 'cell-not-valid:' + cell };
    const warmSamples = record.warm.samples;
    if (warmSamples.length !== EXPECTED_SAMPLE_MATRIX.warm) {
      return { state: FAIL, reason: 'warm-sample-count:' + cell };
    }
    if (record.warm.n !== EXPECTED_SAMPLE_MATRIX.warm) {
      return { state: FAIL, reason: 'warm-count-field:' + cell };
    }
    if (record.warm.failures !== 0) return { state: FAIL, reason: 'warm-failures:' + cell };
    // Sticky main-frame navigation evidence must be complete: the exact marker
    // object with attached/removed true and observed/unknown false. Missing or
    // unknown listener evidence is INCONCLUSIVE; an observed navigation is a
    // proved violation.
    const marker = record.navigation_marker;
    if (!marker || typeof marker !== 'object') {
      return { state: INCONCLUSIVE, reason: 'navigation-marker-missing:' + cell };
    }
    for (const key of ['attached', 'removed', 'observed', 'unknown']) {
      if (typeof marker[key] !== 'boolean') {
        return { state: INCONCLUSIVE, reason: 'navigation-marker-unknown:' + key + ':' + cell };
      }
    }
    if (marker.attached !== true || marker.removed !== true) {
      return { state: INCONCLUSIVE, reason: 'navigation-listener-incomplete:' + cell };
    }
    if (marker.observed === true) return { state: FAIL, reason: 'cell-navigation-observed:' + cell };
    if (marker.unknown === true) {
      return { state: INCONCLUSIVE, reason: 'navigation-marker-uncertain:' + cell };
    }
    const list = [
      { kind: 'cold', sample: record.cold },
      { kind: 'warmup', sample: record.warmup },
    ];
    for (const warm of warmSamples) list.push({ kind: 'warm', sample: warm });
    for (const item of list) {
      const refusal = sampleRefusal(item.sample, item.kind, cell);
      if (refusal) {
        const state = NAVIGATION_FAIL_REASONS.has(refusal) ? FAIL : INCONCLUSIVE;
        return { state, reason: refusal + ':' + cell + ':' + item.kind };
      }
      if (item.sample.ref !== record.ref) {
        return { state: FAIL, reason: 'sample-ref-mismatch:' + cell + ':' + item.kind };
      }
      const known = viewCell.get(item.sample.viewTag);
      if (known !== undefined && known !== cell) {
        return { state: FAIL, reason: 'view-tag-reused-across-cells' };
      }
      viewCell.set(item.sample.viewTag, cell);
      if (!viewsPerCell.has(cell)) viewsPerCell.set(cell, new Set());
      viewsPerCell.get(cell).add(item.sample.viewTag);
      samples.push({ cell, kind: item.kind, sample: item.sample });
    }
    // Exactly one measured view per cell: a second view emitting this cell's
    // scenario labels is out of contract.
    if (viewsPerCell.get(cell).size !== 1) {
      return { state: FAIL, reason: 'multiple-views-per-cell:' + cell };
    }
  }
  const cellViews = new Set(CELLS.map((cell) => cells[cell].cold.viewTag));
  if (cellViews.size !== CELLS.length) return { state: FAIL, reason: 'cell-views-not-distinct' };
  // Per-view windows must be valid, ordered and non-overlapping.
  for (const cell of CELLS) {
    const record = cells[cell];
    const ordered = [record.cold, record.warmup].concat(record.warm.samples);
    for (let i = 1; i < ordered.length; i += 1) {
      const prev = ordered[i - 1].commandWindow;
      const next = ordered[i].commandWindow;
      if (!(next.startT0 > prev.startT0)) return { state: INCONCLUSIVE, reason: 'sample-window-order:' + cell };
      if (!(next.startT0 >= prev.endT0)) return { state: FAIL, reason: 'sample-window-overlap:' + cell };
    }
  }
  return { state: PASS, reason: null, samples };
}

// ---------------------------------------------------------------------------
// reconstruction and whole-trace ordering
// ---------------------------------------------------------------------------
function rowShapeRefusal(row) {
  if (!row || typeof row !== 'object') return 'row-invalid';
  if (!isNonEmptyString(row.view)) return 'row-view-invalid';
  if (!isNonEmptyString(row.scenario)) return 'row-scenario-invalid';
  if (!isNonEmptyString(row.method)) return 'row-method-invalid';
  if (!Number.isInteger(row.seq) || row.seq < 0) return 'row-seq-invalid';
  if (!Number.isInteger(row.invocation_seq_global) || row.invocation_seq_global < 0) {
    return 'row-global-seq-invalid';
  }
  if (!isFiniteNumber(row.t0) || !isFiniteNumber(row.t1)) return 'row-time-invalid';
  if (row.t1 < row.t0) return 'row-time-inverted';
  if (typeof row.ok !== 'boolean') return 'row-ok-invalid';
  return null;
}

function sameOrder(observed, recorded) {
  if (!Array.isArray(recorded)) return false;
  if (observed.length !== recorded.length) return false;
  for (let i = 0; i < observed.length; i += 1) {
    if (observed[i] !== recorded[i]) return false;
  }
  return true;
}

function sameHistogram(observed, recorded) {
  const keys = new Set(Object.keys(observed).concat(Object.keys(recorded)));
  for (const key of keys) {
    if ((observed[key] || 0) !== (recorded[key] || 0)) return false;
  }
  return true;
}

function reconstructSamples(rows, samples, evidence) {
  if (!Array.isArray(rows) || rows.length === 0) return { state: INCONCLUSIVE, reason: 'rows-missing' };
  for (const row of rows) {
    const refusal = rowShapeRefusal(row);
    if (refusal) return { state: INCONCLUSIVE, reason: refusal };
  }
  const total = evidence.sealed_global_invocation_count;
  if (rows.length !== total) return { state: INCONCLUSIVE, reason: 'global-row-count' };
  const globalSeen = new Uint8Array(total);
  for (const row of rows) {
    const seq = row.invocation_seq_global;
    if (seq >= total) return { state: INCONCLUSIVE, reason: 'global-seq-range' };
    if (globalSeen[seq]) return { state: INCONCLUSIVE, reason: 'global-seq-duplicate' };
    globalSeen[seq] = 1;
  }
  // Duplicate (view, seq) is never acceptable.
  const pairSeen = new Set();
  for (const row of rows) {
    const key = row.view + '|' + row.seq;
    if (pairSeen.has(key)) return { state: INCONCLUSIVE, reason: 'duplicate-view-seq' };
    pairSeen.add(key);
  }
  // Whole-view trace: per-view sequence coverage and raw JSONL ordering,
  // including overhead/lifecycle rows and across sample boundaries.
  const byView = new Map();
  for (const row of rows) {
    if (!byView.has(row.view)) byView.set(row.view, []);
    byView.get(row.view).push(row);
  }
  for (const [view, viewRows] of byView) {
    const expected = evidence.sealed_invocations_by_view[view];
    if (!Number.isInteger(expected) || expected < 1) {
      return { state: INCONCLUSIVE, reason: 'view-count-missing:' + view };
    }
    if (viewRows.length !== expected) return { state: INCONCLUSIVE, reason: 'view-row-count:' + view };
    const seen = new Uint8Array(expected);
    for (const row of viewRows) {
      if (row.seq >= expected) return { state: INCONCLUSIVE, reason: 'view-seq-range:' + view };
      if (seen[row.seq]) return { state: INCONCLUSIVE, reason: 'view-seq-duplicate:' + view };
      seen[row.seq] = 1;
    }
    for (let i = 1; i < viewRows.length; i += 1) {
      const prev = viewRows[i - 1];
      const cur = viewRows[i];
      if (!(cur.seq > prev.seq)) return { state: INCONCLUSIVE, reason: 'view-seq-order:' + view };
      if (!(cur.t0 > prev.t0)) return { state: INCONCLUSIVE, reason: 'view-t0-order:' + view };
      if (cur.t1 < prev.t1) return { state: INCONCLUSIVE, reason: 'view-t1-order:' + view };
    }
  }
  for (const view of Object.keys(evidence.sealed_invocations_by_view)) {
    if (!byView.has(view)) return { state: INCONCLUSIVE, reason: 'view-rows-missing:' + view };
  }
  // Exact window attribution in original JSONL order.
  const windowIndex = new Map();
  for (const entry of samples) {
    const s = entry.sample;
    const key = s.viewTag + '|' + s.scenario;
    if (!windowIndex.has(key)) windowIndex.set(key, []);
    windowIndex.get(key).push(s);
  }
  const assigned = new Map();
  for (const entry of samples) {
    const s = entry.sample;
    const start = s.commandWindow.startT0;
    const end = s.commandWindow.endT0;
    const slice = rows.filter((row) => row.view === s.viewTag && row.scenario === s.scenario
      && row.t0 >= start && row.t0 < end);
    if (slice.length !== s.commandCount) {
      return { state: INCONCLUSIVE, reason: 'sample-command-count:' + entry.cell + ':' + entry.kind };
    }
    const order = slice.map((row) => row.method + (row.ok === false ? '!' : ''));
    if (!sameOrder(order, s.order)) {
      return { state: INCONCLUSIVE, reason: 'sample-command-order:' + entry.cell + ':' + entry.kind };
    }
    const histogram = {};
    for (const row of slice) histogram[row.method] = (histogram[row.method] || 0) + 1;
    if (!sameHistogram(histogram, s.histogram)) {
      return { state: INCONCLUSIVE, reason: 'sample-command-histogram:' + entry.cell + ':' + entry.kind };
    }
    for (let i = 1; i < slice.length; i += 1) {
      if (!(slice[i].seq > slice[i - 1].seq)) {
        return { state: INCONCLUSIVE, reason: 'sample-seq-order:' + entry.cell + ':' + entry.kind };
      }
      if (!(slice[i].t0 > slice[i - 1].t0)) {
        return { state: INCONCLUSIVE, reason: 'sample-t0-order:' + entry.cell + ':' + entry.kind };
      }
      if (slice[i].t1 < slice[i - 1].t1) {
        return { state: INCONCLUSIVE, reason: 'sample-t1-order:' + entry.cell + ':' + entry.kind };
      }
    }
    for (const row of slice) {
      const rowKey = row.view + '|' + row.seq;
      if (assigned.has(rowKey)) {
        return { state: INCONCLUSIVE, reason: 'row-assigned-twice' };
      }
      assigned.set(rowKey, s);
    }
    entry.rows = slice;
  }
  // Exact union coverage: every row carrying a recorded sample (view, scenario)
  // pair must belong to exactly one sample window; unassigned rows block the run.
  for (const row of rows) {
    const key = row.view + '|' + row.scenario;
    const windows = windowIndex.get(key);
    if (!windows) continue;
    let matches = 0;
    for (const s of windows) {
      if (row.t0 >= s.commandWindow.startT0 && row.t0 < s.commandWindow.endT0) matches += 1;
    }
    if (matches !== 1) return { state: INCONCLUSIVE, reason: 'unassigned-command-row' };
  }
  return { state: PASS, reason: null };
}

// ---------------------------------------------------------------------------
// per-sample command grammar
// ---------------------------------------------------------------------------
function evaluatePointerRows(inputRows) {
  if (inputRows.length !== 3) return 'pointer-count';
  const types = inputRows.map((row) => row.params && row.params.type);
  if (types[0] !== 'mouseMoved' || types[1] !== 'mousePressed' || types[2] !== 'mouseReleased') {
    return 'pointer-order';
  }
  for (const row of inputRows) {
    if (row.ok !== true) return 'pointer-failed';
  }
  const moved = inputRows[0].params;
  if (moved.button !== null || moved.buttons !== null || moved.clickCount !== null) return 'pointer-move-semantics';
  const pressed = inputRows[1].params;
  if (pressed.button !== 'left' || pressed.buttons !== 1 || pressed.clickCount !== 1) {
    return 'pointer-pressed-semantics';
  }
  const released = inputRows[2].params;
  if (released.button !== 'left' || released.buttons !== 0 || released.clickCount !== 1) {
    return 'pointer-released-semantics';
  }
  return null;
}

function validateSampleGrammar(entry, builders, allowPageEnableCold) {
  const sample = entry.sample;
  const rows = entry.rows;
  const center = sample.pointerCenter;
  const digests = builders.familiesFor(sample.ref, center.x, center.y);
  const familyByDigest = new Map();
  for (const family of Object.keys(digests)) familyByDigest.set(digests[family], family);

  for (const row of rows) {
    if (row.method !== 'Runtime.evaluate' && row.method !== 'Input.dispatchMouseEvent'
      && row.method !== 'Page.enable') {
      return { state: FAIL, reason: 'forbidden-method:' + row.method };
    }
  }
  // Every accepted command must succeed; a failed Runtime.evaluate row is not a
  // substitute for a valid target probe.
  for (const row of rows) {
    if (row.ok !== true) return { state: FAIL, reason: 'command-failed:' + row.method };
  }

  const pageEnableRows = rows.filter((row) => row.method === 'Page.enable');
  if (pageEnableRows.length > 1) return { state: FAIL, reason: 'page-enable-duplicate' };
  if (pageEnableRows.length === 1) {
    if (entry.kind !== 'cold') return { state: FAIL, reason: 'page-enable-in-warm' };
    if (allowPageEnableCold !== true) return { state: FAIL, reason: 'page-enable-not-allowed' };
  }

  const inputRows = rows.filter((row) => row.method === 'Input.dispatchMouseEvent');
  const pointer = evaluatePointerRows(inputRows);
  if (pointer) return { state: FAIL, reason: pointer };
  const moved = inputRows[0];
  if (moved.params.x !== center.x || moved.params.y !== center.y) {
    return { state: FAIL, reason: 'pointer-center-mismatch' };
  }
  if (inputRows[1].params.x !== center.x || inputRows[1].params.y !== center.y
    || inputRows[2].params.x !== center.x || inputRows[2].params.y !== center.y) {
    return { state: FAIL, reason: 'pointer-center-mismatch' };
  }
  const trioStart = rows.indexOf(inputRows[0]);
  const trioEnd = rows.indexOf(inputRows[2]);

  const evalRows = [];
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (row.method !== 'Runtime.evaluate') continue;
    const digest = row.expression_sha256;
    if (!isNonEmptyString(digest) || !TOKEN_RE.test(digest)) {
      return { state: INCONCLUSIVE, reason: 'expression-digest-missing' };
    }
    const family = familyByDigest.get(digest);
    if (!family) return { state: INCONCLUSIVE, reason: 'expression-digest-unknown' };
    evalRows.push({ index: i, family, row });
  }
  const indicesOf = (family) => evalRows.filter((e) => e.family === family).map((e) => e.index);

  const probeIndices = indicesOf('target_probe');
  if (probeIndices.length !== 1) return { state: FAIL, reason: 'target-probe-count' };
  const probeIndex = probeIndices[0];
  if (!(probeIndex < trioStart)) return { state: FAIL, reason: 'target-probe-after-pointer' };
  if (pageEnableRows.length === 1) {
    const enableIndex = rows.indexOf(pageEnableRows[0]);
    if (!(rows[enableIndex].t1 <= rows[probeIndex].t0)) {
      return { state: FAIL, reason: 'page-enable-after-target-probe' };
    }
  }

  const pageProbeIndices = indicesOf('page_probe');
  if (pageProbeIndices.length < 2 || pageProbeIndices.length > 3) {
    return { state: FAIL, reason: 'page-probe-count' };
  }
  if (!pageProbeIndices.some((index) => index < trioStart)) {
    return { state: FAIL, reason: 'page-probe-missing-before-pointer' };
  }
  if (!pageProbeIndices.some((index) => index > trioEnd)) {
    return { state: FAIL, reason: 'page-probe-missing-after-pointer' };
  }

  const visibilityIndices = indicesOf('visibility');
  if (visibilityIndices.length < 1 || visibilityIndices.length > 2) {
    return { state: FAIL, reason: 'visibility-count' };
  }

  const owningIndices = indicesOf('owning_frame_top');
  if (owningIndices.length < 1 || owningIndices.length > 2) {
    return { state: FAIL, reason: 'owning-frame-count' };
  }
  if (owningIndices.length === 2 && !(owningIndices[1] > trioEnd)) {
    return { state: FAIL, reason: 'second-owning-frame-before-pointer' };
  }

  const centerIndices = indicesOf('center');
  if (centerIndices.length !== 1) return { state: FAIL, reason: 'center-count' };
  const hitIndices = indicesOf('hit_test');
  if (hitIndices.length !== 1) return { state: FAIL, reason: 'hit-test-count' };
  if (!(owningIndices[0] < centerIndices[0])) return { state: FAIL, reason: 'owning-frame-after-center' };
  if (!(centerIndices[0] < hitIndices[0])) return { state: FAIL, reason: 'center-after-hit-test' };
  if (!(hitIndices[0] < trioStart)) return { state: FAIL, reason: 'hit-test-after-pointer' };

  const linkIndices = indicesOf('target_is_link');
  if (linkIndices.length > 1) return { state: FAIL, reason: 'target-is-link-count' };
  if (linkIndices.length === 1) {
    if (!(linkIndices[0] > trioEnd)) return { state: FAIL, reason: 'target-is-link-before-pointer' };
    if (owningIndices.length !== 2) return { state: FAIL, reason: 'target-is-link-without-second-owning-frame' };
    if (linkIndices[0] !== owningIndices[1] + 1) {
      return { state: FAIL, reason: 'target-is-link-not-adjacent-to-owning-frame' };
    }
  }

  const wrapperIndices = indicesOf('wrapper_hint');
  if (wrapperIndices.length > 1) return { state: FAIL, reason: 'wrapper-hint-count' };
  if (wrapperIndices.length === 1) {
    const wrapperIndex = wrapperIndices[0];
    const postProbe = pageProbeIndices.filter((index) => index > trioEnd);
    if (!postProbe.some((index) => index < wrapperIndex)) {
      return { state: FAIL, reason: 'wrapper-hint-before-post-probe' };
    }
    if (wrapperIndex !== evalRows[evalRows.length - 1].index) {
      return { state: FAIL, reason: 'wrapper-hint-not-terminal' };
    }
    // Exact PageManager source branch:
    // action === 'click' && out.success && out.page_changed === false && target
    if (sample.success !== true) return { state: FAIL, reason: 'wrapper-hint-branch-success' };
    if (sample.page_changed !== false) return { state: FAIL, reason: 'wrapper-hint-branch-page-changed' };
    if (!isNonEmptyString(sample.ref)) return { state: FAIL, reason: 'wrapper-hint-branch-target' };
    if (sample.targetReached !== true || sample.trustedClickDelivered !== true) {
      return { state: FAIL, reason: 'wrapper-hint-branch-proof' };
    }
  }
  return { state: PASS, reason: null };
}

// ---------------------------------------------------------------------------
// per-cell performance
// ---------------------------------------------------------------------------
function runCellStats(metrics, cell) {
  const record = metrics && metrics.cells ? metrics.cells[cell] : null;
  const warm = record && record.warm ? record.warm : null;
  const stats = warm && warm.stats ? warm.stats : {};
  const prep = warm && warm.prepStats ? warm.prepStats : {};
  const num = (value) => (isFiniteNumber(value) ? value : null);
  return {
    cell,
    n: Number.isInteger(warm && warm.n) ? warm.n : null,
    status: record && typeof record.status === 'string' ? record.status : null,
    p50: num(stats.p50),
    p95: num(stats.p95),
    iqr: num(stats.iqr),
    prep_p50: num(prep.p50),
    prep_p95: num(prep.p95),
  };
}

function evaluateCellPerformance(cell, runStats, baseline) {
  if (!baseline) return { state: INCONCLUSIVE, reason: 'baseline-cell-missing:' + cell };
  if (!isFiniteNumber(baseline.p50) || !isFiniteNumber(baseline.p95)
    || !isFiniteNumber(baseline.iqr) || !isFiniteNumber(baseline.prepP50)) {
    return { state: INCONCLUSIVE, reason: 'baseline-cell-invalid:' + cell };
  }
  if (!runStats || !isFiniteNumber(runStats.p50) || !isFiniteNumber(runStats.p95)
    || !isFiniteNumber(runStats.prep_p50)) {
    return { state: INCONCLUSIVE, reason: 'run-stats-invalid:' + cell };
  }
  // Inclusive, full-precision action no-regression for every cell.
  if (runStats.p50 > baseline.p50) return { state: FAIL, reason: 'action-p50-regression:' + cell };
  if (runStats.p95 > baseline.p95) return { state: FAIL, reason: 'action-p95-regression:' + cell };
  if (PREP_SAVINGS_CELLS.indexOf(cell) !== -1) {
    const saving = baseline.prepP50 - runStats.prep_p50;
    if (!(saving >= 0.5 * baseline.prepP50)) {
      return { state: FAIL, reason: 'prep-p50-saving:' + cell };
    }
  }
  const strict = STRICT_P50_CELLS.indexOf(cell) !== -1;
  if (strict && !(runStats.p50 < baseline.p50)) {
    return { state: FAIL, reason: 'strict-p50-improvement:' + cell };
  }
  let improvementWithinNoise = null;
  if (cell === NOISE_ANNOTATION_CELL) {
    improvementWithinNoise = (baseline.p50 - runStats.p50) <= baseline.iqr;
  }
  return {
    state: PASS,
    reason: null,
    cell,
    improvement_within_noise: improvementWithinNoise,
    detail: { run_p50: runStats.p50, run_p95: runStats.p95, baseline_p50: baseline.p50, baseline_p95: baseline.p95 },
  };
}

// ---------------------------------------------------------------------------
// evaluateRun
// ---------------------------------------------------------------------------
function evaluateRun(input) {
  const options = input || {};
  const metrics = options.metrics;
  const rows = options.rows;
  const baselineCells = options.baselineCells;
  const builders = options.builders;
  const allowPageEnableCold = options.allowPageEnableCold === true;
  if (!builders || typeof builders.familiesFor !== 'function') {
    return decision(INCONCLUSIVE, 'expression-builders-missing');
  }
  if (!baselineCells || typeof baselineCells !== 'object') {
    return decision(INCONCLUSIVE, 'baseline-cells-missing');
  }
  const matrix = validateSampleMatrix(metrics);
  if (matrix.state !== PASS) return decision(matrix.state, matrix.reason);
  const reconstruction = reconstructSamples(rows, matrix.samples, metrics.commandEvidence);
  if (reconstruction.state !== PASS) return decision(reconstruction.state, reconstruction.reason);

  const cells = {};
  let state = PASS;
  let reason = null;
  for (const entry of matrix.samples) {
    const grammar = validateSampleGrammar(entry, builders, allowPageEnableCold);
    if (grammar.state === FAIL) return decision(FAIL, grammar.reason);
    if (grammar.state === INCONCLUSIVE) {
      state = INCONCLUSIVE;
      reason = reason || grammar.reason;
    }
  }
  for (const cell of CELLS) {
    const stats = runCellStats(metrics, cell);
    const result = evaluateCellPerformance(cell, stats, baselineCells[cell]);
    if (result.state === FAIL) return decision(FAIL, result.reason);
    if (result.state === INCONCLUSIVE) {
      state = INCONCLUSIVE;
      reason = reason || result.reason;
    }
    cells[cell] = {
      p50: stats.p50,
      p95: stats.p95,
      prep_p50: stats.prep_p50,
      improvement_within_noise: result.improvement_within_noise === undefined
        ? null : result.improvement_within_noise,
    };
  }
  const detail = {
    cells,
    commands: rows.length,
    samples: matrix.samples.length,
    sealed_global_invocation_count: metrics.commandEvidence.sealed_global_invocation_count,
  };
  if (state === PASS) return decision(PASS, null, detail);
  return decision(state, reason, detail);
}

// ---------------------------------------------------------------------------
// evaluateCampaign (inter-run)
// ---------------------------------------------------------------------------
function evaluateCampaign(input) {
  const options = input || {};
  const baselineCells = options.baselineCells;
  if (!baselineCells || typeof baselineCells !== 'object') {
    return decision(INCONCLUSIVE, 'baseline-cells-missing');
  }
  const validateRun = (run, label) => {
    if (!run || typeof run !== 'object') return label + '-missing';
    if (!STATES.has(run.state)) return label + '-state-unknown';
    if (!run.cells || typeof run.cells !== 'object') return label + '-cells-missing';
    for (const cell of CELLS) {
      const stats = run.cells[cell];
      if (!stats || typeof stats !== 'object') return label + '-cell-missing:' + cell;
      if (!isFiniteNumber(stats.p50) || !isFiniteNumber(stats.p95)) return label + '-cell-invalid:' + cell;
    }
    return null;
  };
  const run1Refusal = validateRun(options.run1, 'run1');
  const run2Refusal = validateRun(options.run2, 'run2');
  if (run1Refusal) return decision(INCONCLUSIVE, run1Refusal);
  if (run2Refusal) return decision(INCONCLUSIVE, run2Refusal);
  // Never upgrade a FAIL or an INCONCLUSIVE.
  if (options.run1.state === FAIL || options.run2.state === FAIL) return decision(FAIL, 'run-failed');
  if (options.run1.state === INCONCLUSIVE || options.run2.state === INCONCLUSIVE) {
    return decision(INCONCLUSIVE, 'run-inconclusive');
  }
  let state = PASS;
  let reason = null;
  const cells = {};
  for (const cell of CELLS) {
    const baseline = baselineCells[cell];
    if (!baseline || !isFiniteNumber(baseline.p50) || !isFiniteNumber(baseline.p95)
      || !isFiniteNumber(baseline.iqr)) {
      state = INCONCLUSIVE;
      reason = reason || 'baseline-cell-invalid:' + cell;
      continue;
    }
    const run1 = options.run1.cells[cell];
    const run2 = options.run2.cells[cell];
    const iqrBand = baseline.iqr;
    const spreadBand = baseline.p95 - baseline.p50;
    const p50Delta = Math.abs(run1.p50 - run2.p50);
    const p95Delta = Math.abs(run1.p95 - run2.p95);
    cells[cell] = { p50_delta: p50Delta, p95_delta: p95Delta, iqr_band: iqrBand, spread_band: spreadBand };
    if (p50Delta > iqrBand) return decision(FAIL, 'inter-run-p50-band:' + cell, { cells });
    if (p95Delta > spreadBand) return decision(FAIL, 'inter-run-p95-band:' + cell, { cells });
  }
  if (state === PASS) return decision(PASS, null, { cells });
  return decision(state, reason, { cells });
}

module.exports = {
  CELLS,
  SCHEMA,
  EXPECTED_SAMPLE_MATRIX,
  sha256Text,
  sha256File,
  verifyBytes,
  loadVerifiedBaseline,
  loadExpressionBuilders,
  validateReadySnapshots,
  cellStatus,
  verifyMeasuredViewClosure,
  evaluateRun,
  runCellStats,
  evaluateCampaign,
};
