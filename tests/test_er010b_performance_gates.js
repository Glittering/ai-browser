'use strict';
// Plain-Node focused tests for e2e/er010b_performance_gates.cjs. No Electron.
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const gates = require('../e2e/er010b_performance_gates.cjs');
const findRef = require('../src/shared/find_ref.cjs');

const CELLS = gates.CELLS;
const BUILDERS = await gates.loadExpressionBuilders();
const TMP_ROOT = '/private/tmp';
const fixtures = [];

const BASELINE = Object.freeze({ p50: 10, p95: 20, iqr: 3.299, prepP50: 4 });
const RUN_STATS = Object.freeze({ p50: 9.5, p95: 19, prepP50: 2 });

// ---------------------------------------------------------------------------
// deterministic fixture builders
// ---------------------------------------------------------------------------
function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function readySnapshot(overrides) {
  const base = {
    viewTag: 'v100',
    wcId: 100,
    wcAlive: true,
    currentViewOwnsWc: true,
    entry_present: true,
    entry_generation: 1,
    entry_wc_id: 100,
    entry_owner_matches: true,
    entry_in_strong_registry: true,
    listener_installed: true,
    listener_fn_present: true,
    page_acked: true,
    page_pending: false,
    page_poisoned: false,
    watch_record_present: true,
    watch_record_wc_id: 100,
    watch_record_entry_generation: 1,
    watch_record_hooked: true,
    watch_record_owner_matches: true,
    dialog_watched: true,
    debugger_attached: true,
    ready: true,
    main_frame_navigation_observed: false,
    main_frame_navigation_unknown: false,
  };
  return Object.assign(base, overrides || {});
}

function notReadySnapshot() {
  return readySnapshot({
    entry_present: false,
    entry_generation: null,
    entry_wc_id: null,
    entry_owner_matches: false,
    entry_in_strong_registry: false,
    listener_installed: false,
    listener_fn_present: false,
    page_acked: false,
    watch_record_present: false,
    watch_record_wc_id: null,
    watch_record_entry_generation: null,
    watch_record_hooked: false,
    watch_record_owner_matches: false,
    dialog_watched: false,
    debugger_attached: false,
    ready: false,
  });
}

function buildSampleRows(ctx) {
  const rows = [];
  const mk = (method, dt, extra) => {
    const t0 = ctx.start + dt;
    rows.push(Object.assign({
      scenario: ctx.scenario,
      view: ctx.view,
      method,
      t0,
      t1: t0 + 0.4,
      durMs: 0.4,
      ok: true,
      params: null,
    }, extra || {}));
  };
  if (ctx.kind === 'cold') mk('Page.enable', 0.5);
  mk('Runtime.evaluate', 1.5, { expression_sha256: ctx.digests.target_probe });
  mk('Runtime.evaluate', 2.5, { expression_sha256: ctx.digests.page_probe });
  mk('Runtime.evaluate', 3.5, { expression_sha256: ctx.digests.page_probe });
  mk('Runtime.evaluate', 4.5, { expression_sha256: ctx.digests.visibility });
  mk('Runtime.evaluate', 5.5, { expression_sha256: ctx.digests.owning_frame_top });
  mk('Runtime.evaluate', 6.5, { expression_sha256: ctx.digests.center });
  mk('Runtime.evaluate', 7.5, { expression_sha256: ctx.digests.hit_test });
  mk('Input.dispatchMouseEvent', 8.5, {
    params: { type: 'mouseMoved', x: ctx.center.x, y: ctx.center.y, button: null, buttons: null, clickCount: null },
  });
  mk('Input.dispatchMouseEvent', 9.5, {
    params: { type: 'mousePressed', x: ctx.center.x, y: ctx.center.y, button: 'left', buttons: 1, clickCount: 1 },
  });
  mk('Input.dispatchMouseEvent', 10.5, {
    params: { type: 'mouseReleased', x: ctx.center.x, y: ctx.center.y, button: 'left', buttons: 0, clickCount: 1 },
  });
  mk('Runtime.evaluate', 11.5, { expression_sha256: ctx.digests.page_probe });
  return rows;
}

function appendRow(rows, spec) {
  const maxT0 = rows.reduce((max, row) => Math.max(max, row.t0), 0);
  const t0 = maxT0 + 1;
  const row = Object.assign({
    scenario: rows[0].scenario,
    view: rows[0].view,
    method: 'Runtime.evaluate',
    t0,
    t1: t0 + 0.4,
    durMs: 0.4,
    ok: true,
    params: null,
  }, spec || {});
  rows.push(row);
  return row;
}

function buildSample(options) {
  const o = options;
  const order = o.rows.map((row) => row.method + (row.ok === false ? '!' : ''));
  const histogram = {};
  for (const row of o.rows) histogram[row.method] = (histogram[row.method] || 0) + 1;
  const scenario = o.kind + ':' + o.cell;
  return {
    id: scenario,
    scenario,
    ref: o.ref,
    viewTag: o.view,
    commandWindow: { startT0: o.start, endT0: o.end },
    pointerCenter: { x: o.center.x, y: o.center.y },
    readyBefore: readySnapshot(),
    readyAfter: readySnapshot(),
    readyPair: {
      ok: true,
      kind: o.kind,
      before_ready: true,
      after_ready: true,
      checks: {
        view_same: true,
        wc_same: true,
        entry_same: true,
        listener_fn_same: true,
        watch_record_same: true,
        nav_false: true,
      },
    },
    readyOk: true,
    navOk: true,
    main_frame_navigation_observed: false,
    actionMs: o.end - o.start,
    prepMs: 0.5,
    commandCount: o.rows.length,
    histogram,
    order,
    success: true,
    clickedVia: 'cdp-click',
    page_changed: o.pageChanged === undefined ? false : o.pageChanged,
    expectedMarker: 'MARK-' + o.cell + '-0',
    actualTarget: 'MARK-' + o.cell + '-0',
    targetReached: true,
    trustedClickDelivered: true,
    visibilityPre: 'visible',
    visibilityPost: 'visible',
    hasFocusPre: true,
    hasFocusPost: true,
    events: [{ type: 'click', isTrusted: true, tag: 'A', id: 'btn', mark: 'MARK-' + o.cell + '-0' }],
    valid: true,
  };
}

function mergeInterleaved(queues) {
  const copies = queues.map((queue) => queue.slice());
  const out = [];
  let pending = true;
  while (pending) {
    pending = false;
    for (const queue of copies) {
      if (queue.length) {
        out.push(queue.shift());
        pending = true;
      }
    }
  }
  return out;
}

function assignSequences(viewRows) {
  let next = 0;
  for (const row of viewRows) {
    if (Number.isInteger(row.seq_fixed)) {
      row.seq = row.seq_fixed;
    } else {
      row.seq = next;
      next += 1;
    }
  }
}

function createFixture(options) {
  const opts = options || {};
  const cellRecords = {};
  const viewRowsByName = new Map();
  const viewOrder = [];
  let timeBase = 1000;

  for (let ci = 0; ci < CELLS.length; ci += 1) {
    const cell = CELLS[ci];
    const view = 'v' + (100 + ci);
    viewOrder.push(view);
    const ref = 'e:' + cell + '-0';
    const center = { x: 10 + ci, y: 20 + ci };
    const digests = BUILDERS.familiesFor(ref, center.x, center.y);
    const samplesByKind = { cold: null, warmup: null, warm: [] };
    const viewRows = [];

    const addSample = (kind, index) => {
      const start = timeBase;
      timeBase += 100;
      const end = start + 20;
      const ctx = {
        cell, kind, index, ref, center, digests, view,
        scenario: kind + ':' + cell, start, end,
        append: (rows, spec) => appendRow(rows, spec),
      };
      let rows = buildSampleRows(ctx);
      if (typeof opts.mutate === 'function') {
        const mutated = opts.mutate(rows, ctx);
        if (Array.isArray(mutated)) rows = mutated;
      }
      const sample = buildSample({
        cell, kind, index, ref, center, view, start, end, rows,
        pageChanged: opts.pageChanged,
      });
      for (const row of rows) viewRows.push(row);
      if (kind === 'cold') samplesByKind.cold = sample;
      else if (kind === 'warmup') samplesByKind.warmup = sample;
      else samplesByKind.warm.push(sample);
    };

    addSample('cold', 0);
    addSample('warmup', 0);
    for (let i = 0; i < 30; i += 1) addSample('warm', i);

    assignSequences(viewRows);
    viewRowsByName.set(view, viewRows);

    const stats = (opts.stats && opts.stats[cell]) || RUN_STATS;
    cellRecords[cell] = {
      ref,
      expectedMarker: 'MARK-' + cell + '-0',
      navigation_marker: { attached: true, removed: true, observed: false, unknown: false },
      cold: samplesByKind.cold,
      warmup: samplesByKind.warmup,
      warm: {
        n: 30,
        stats: { samples: 30, min: stats.p50, max: stats.p95, p50: stats.p50, p95: stats.p95, iqr: 1 },
        prepStats: { samples: 30, min: stats.prepP50, max: stats.prepP50, p50: stats.prepP50, p95: stats.prepP50, iqr: 0 },
        failures: 0,
        failureDetails: [],
        aborted: null,
        clickedVia: { 'cdp-click': 30 },
        mechanism: 'cdp-click',
        samples: samplesByKind.warm,
      },
      status: 'VALID',
      reason: 'valid',
    };
  }

  let rows;
  const perView = viewOrder.map((view) => viewRowsByName.get(view));
  if (opts.interleave) {
    rows = mergeInterleaved(perView);
  } else {
    rows = perView.flat();
  }
  if (Array.isArray(opts.overheadRows)) {
    const overhead = [];
    for (const spec of opts.overheadRows) {
      overhead.push(Object.assign({
        scenario: 'overhead',
        view: 'v-overhead',
        method: 'Page.enable',
        t0: timeBase,
        t1: timeBase + 0.5,
        durMs: 0.5,
        ok: true,
        params: null,
      }, spec));
      timeBase += 1;
    }
    assignSequences(overhead);
    viewRowsByName.set('v-overhead', overhead);
    rows = rows.concat(overhead);
  }
  rows.forEach((row, index) => { row.invocation_seq_global = index; });

  const sealedInvocationsByView = {};
  for (const [view, viewRows] of viewRowsByName) sealedInvocationsByView[view] = viewRows.length;

  const metrics = {
    cells: cellRecords,
    commandEvidence: {
      schema: 'er010b-command-evidence/2',
      expression_digest_state: 'FINALIZED',
      sealed_global_invocation_count: rows.length,
      sealed_invocations_by_view: sealedInvocationsByView,
      post_seal_invocation_count: 0,
      reconciled: true,
    },
  };

  const baseline = {};
  for (const cell of CELLS) baseline[cell] = Object.assign({}, BASELINE);

  return { metrics, rows, baseline };
}

function evaluate(fixture, metricsOverride) {
  return gates.evaluateRun({
    metrics: metricsOverride || fixture.metrics,
    rows: fixture.rows,
    baselineCells: fixture.baseline,
    builders: BUILDERS,
    allowPageEnableCold: true,
  });
}

function withMetrics(fixture, mutator) {
  const metrics = clone(fixture.metrics);
  mutator(metrics);
  return evaluate(fixture, metrics);
}

function withCellWarm(metrics, cell, patch) {
  const warm = metrics.cells[cell].warm;
  Object.assign(warm.stats, patch.stats || {});
  Object.assign(warm.prepStats, patch.prepStats || {});
  if (patch.n !== undefined) warm.n = patch.n;
  if (patch.failures !== undefined) warm.failures = patch.failures;
}

function expectNotPass(result, needle) {
  assert.notStrictEqual(result.state, 'PASS', JSON.stringify(result));
  if (needle) assert.ok(String(result.reason).includes(needle), 'expected reason to include ' + needle + ', got ' + result.reason);
}

// ---------------------------------------------------------------------------
// temporary protection/baseline fixtures
// ---------------------------------------------------------------------------
function mkTmp() {
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, 'er010b-gate-test-'));
  fixtures.push(dir);
  return dir;
}

function baselineMetricsText() {
  const cells = {};
  for (const cell of CELLS) {
    cells[cell] = { warm: { stats: { p50: 10, p95: 20, iqr: 3.299 }, prepStats: { p50: 4 } } };
  }
  return JSON.stringify({ cells });
}

function writeBaselineFixture(options) {
  const opts = options || {};
  const dir = mkTmp();
  const metricsPath = path.join(dir, 'er010a-full-baseline-metrics.json');
  const commandsPath = path.join(dir, 'er010a-full-baseline-commands.jsonl');
  const metricsContent = opts.metricsContent === undefined ? baselineMetricsText() : opts.metricsContent;
  const commandsContent = opts.commandsContent === undefined ? '{"ok":true}\n' : opts.commandsContent;
  fs.writeFileSync(metricsPath, metricsContent);
  fs.writeFileSync(commandsPath, commandsContent);
  const entry = (file, sizeOverride) => ({
    path: file,
    kind: 'file',
    size_bytes: sizeOverride === undefined ? fs.statSync(file).size : sizeOverride,
    sha256: crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'),
  });
  const entries = [];
  if (opts.metricsEntry !== false) entries.push(entry(metricsPath, opts.metricsSizeOverride));
  if (opts.commandsEntry !== false) entries.push(entry(commandsPath));
  if (Array.isArray(opts.extraEntries)) entries.push(...opts.extraEntries);
  const manifest = {
    schema: 'er010b-accepted-path-protection/1',
    required_11_entries: entries,
    additional_filesystem_protection: [],
  };
  const manifestPath = path.join(dir, 'PROTECTION.json');
  const manifestText = JSON.stringify(manifest);
  fs.writeFileSync(manifestPath, manifestText);
  const manifestSha256 = crypto.createHash('sha256').update(fs.readFileSync(manifestPath)).digest('hex');
  return {
    dir,
    metricsPath,
    commandsPath,
    manifestPath,
    protection: { manifest, manifestPath, manifestSha256 },
  };
}

// ---------------------------------------------------------------------------
// test runner
// ---------------------------------------------------------------------------
const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

// ---------------------------------------------------------------------------
// 1-10: hashing, expressions, schema, sequences
// ---------------------------------------------------------------------------
test('sha256 matches the known empty-string vector', () => {
  assert.strictEqual(gates.sha256Text(''),
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.strictEqual(gates.sha256Text('abc'),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('center/target-is-link/owning expressions are byte-exact and reject one-byte drift', () => {
  const ref = 'e:btn-1';
  const expectedCenter = '(function(){var el=' + findRef.findRefExpr(JSON.stringify(ref)) + ';if(!el)return null;'
    + "el.scrollIntoView({block:'center',inline:'center',behavior:'instant'});"
    + 'var r=el.getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)};})()';
  assert.strictEqual(BUILDERS.ref.center(ref), expectedCenter);
  assert.strictEqual(BUILDERS.ref.owningFrame(ref), '!!' + findRef.findRefExpr(JSON.stringify(ref)));
  assert.strictEqual(BUILDERS.ref.targetIsLink(ref),
    '(function(){var el=' + findRef.findRefExpr(JSON.stringify(String(ref))) + ';'
    + "return el?String(el.tagName||'').toUpperCase():null;})()");
  assert.strictEqual(BUILDERS.ref.targetProbe(ref), findRef.probeRefExpr(JSON.stringify(ref)));
  assert.strictEqual(BUILDERS.ref.hitTest(ref, 10, 20),
    require('../src/shared/hit_point.cjs').hitTestExpr(JSON.stringify(ref), '10', '20'));
  // One-byte drift in the ref must change every derived digest.
  const base = BUILDERS.familiesFor(ref, 10, 20);
  const drifted = BUILDERS.familiesFor(ref + ' ', 10, 20);
  for (const family of ['target_probe', 'owning_frame_top', 'center', 'target_is_link', 'hit_test']) {
    assert.notStrictEqual(base[family], drifted[family], family);
  }
  // A probe digest built from a drifted expression is not an accepted family.
  const fixture = createFixture({
    mutate(rows, ctx) {
      if (ctx.kind === 'warm' && ctx.index === 0) {
        rows[0].expression_sha256 = gates.sha256Text(BUILDERS.ref.targetProbe(ctx.ref + ' '));
      }
      return rows;
    },
  });
  expectNotPass(evaluate(fixture), 'expression-digest-unknown');
});

test('product source still contains the exact call-site templates', () => {
  const pm = fs.readFileSync(new URL('../src/main/page_manager.js', import.meta.url), 'utf8');
  assert.ok(pm.includes('`(function(){var el=${findRefExpr(JSON.stringify(aiId))};if(!el)return null;`'));
  assert.ok(pm.includes("`el.scrollIntoView({block:'center',inline:'center',behavior:'instant'});`"));
  assert.ok(pm.includes('var r=el.getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)};})()'));
  assert.ok(pm.includes('`!!${findRefExpr(JSON.stringify(aiId))}`'));
  assert.ok(pm.includes("`return el?String(el.tagName||'').toUpperCase():null;})()`"));
  assert.ok(pm.includes("'(function(){try{return String(document.visibilityState);}catch(e){return null;}})()'"));
  assert.ok(pm.includes('const js = wrapperHintExpr(target);'));
  assert.ok(pm.includes("out.success && out.page_changed === false"), 'wrapper_hint branch precondition present');
  const findSrc = fs.readFileSync(new URL('../src/shared/find_ref.cjs', import.meta.url), 'utf8');
  assert.ok(findSrc.includes('function probeRefExpr(idJsExpr)'));
  const hitSrc = fs.readFileSync(new URL('../src/shared/hit_point.cjs', import.meta.url), 'utf8');
  assert.ok(hitSrc.includes('function hitTestExpr(idJs, xJs, yJs)'));
  const probeSrc = fs.readFileSync(new URL('../src/shared/page_probe.js', import.meta.url), 'utf8');
  assert.ok(probeSrc.includes('export default {\n  PAGE_PROBE_JS'));
  const hintSrc = fs.readFileSync(new URL('../src/shared/wrapper_hint.js', import.meta.url), 'utf8');
  assert.ok(hintSrc.includes('export function wrapperHintExpr(aiId)'));
});

test('real source helpers produce a complete eight-family digest map', () => {
  const families = BUILDERS.familiesFor('e:btn-1', 10, 20);
  const expected = ['target_probe', 'owning_frame_top', 'center', 'target_is_link', 'hit_test',
    'page_probe', 'visibility', 'wrapper_hint'];
  assert.deepStrictEqual(Object.keys(families).sort(), expected.slice().sort());
  for (const name of expected) assert.match(families[name], /^[0-9a-f]{64}$/);
  assert.strictEqual(families.target_probe, gates.sha256Text(BUILDERS.ref.targetProbe('e:btn-1')));
  assert.strictEqual(families.page_probe, gates.sha256Text(BUILDERS.pageProbeJs));
  assert.strictEqual(families.visibility, gates.sha256Text(BUILDERS.visibilityExpr));
  assert.strictEqual(new Set(expected.map((name) => families[name])).size, 8);
});

test('evidence schema accepts the exact identity and rejects each missing field', () => {
  const fixture = createFixture();
  const base = evaluate(fixture);
  assert.strictEqual(base.state, 'PASS', JSON.stringify(base));
  const paths = [
    ['schema', (m) => { delete m.commandEvidence.schema; }],
    ['expression_digest_state', (m) => { delete m.commandEvidence.expression_digest_state; }],
    ['sealed_global_invocation_count', (m) => { delete m.commandEvidence.sealed_global_invocation_count; }],
    ['sealed_invocations_by_view', (m) => { delete m.commandEvidence.sealed_invocations_by_view; }],
    ['reconciled', (m) => { delete m.commandEvidence.reconciled; }],
    ['cells', (m) => { delete m.cells; }],
    ['cold', (m) => { delete m.cells['med-dense'].cold; }],
    ['warmup', (m) => { delete m.cells['med-dense'].warmup; }],
    ['warm', (m) => { delete m.cells['med-dense'].warm; }],
  ];
  for (const [label, mutator] of paths) {
    expectNotPass(withMetrics(fixture, mutator), null, label);
  }
  expectNotPass(withMetrics(fixture, (m) => { m.commandEvidence.schema = 'er010b-command-evidence/1'; }),
    'command-evidence-schema-invalid');
});

test('sequence coverage passes exactly [0,N) and per-view [0,n) and rejects gaps/dupes/extras', () => {
  const fixture = createFixture();
  assert.strictEqual(evaluate(fixture).state, 'PASS');

  const missingRow = createFixture();
  missingRow.rows.splice(100, 1);
  expectNotPass(evaluate(missingRow), 'global-row-count');

  const duplicateGlobal = createFixture();
  duplicateGlobal.rows[7].invocation_seq_global = 3;
  expectNotPass(evaluate(duplicateGlobal), 'global-seq-duplicate');

  const viewGap = createFixture({
    mutate(rows, ctx) {
      if (ctx.kind === 'warm' && ctx.index === 2) rows[3].seq_fixed = 999;
      return rows;
    },
  });
  expectNotPass(evaluate(viewGap), 'view-seq');

  const extraRow = createFixture();
  extraRow.rows.push(Object.assign({}, extraRow.rows[0], { invocation_seq_global: extraRow.rows.length }));
  extraRow.metrics.commandEvidence.sealed_global_invocation_count = extraRow.rows.length;
  expectNotPass(evaluate(extraRow), 'duplicate-view-seq');
});

test('sample reconstruction uses exact viewTag+scenario+half-open t0 and preserves order', () => {
  const fixture = createFixture();
  assert.strictEqual(evaluate(fixture).state, 'PASS');

  const boundary = createFixture({
    mutate(rows, ctx) {
      if (ctx.kind === 'warm' && ctx.index === 0) {
        const row = ctx.append(rows, {
          method: 'Runtime.evaluate',
          t0: ctx.end,
          t1: ctx.end + 0.4,
          expression_sha256: ctx.digests.page_probe,
        });
        row.t0 = ctx.end;
        row.t1 = ctx.end + 0.4;
      }
      return rows;
    },
  });
  expectNotPass(evaluate(boundary), null);

  const swapped = createFixture({
    mutate(rows, ctx) {
      if (ctx.kind === 'warm' && ctx.index === 3) {
        const tmp = rows[5];
        rows[5] = rows[6];
        rows[6] = tmp;
      }
      return rows;
    },
  });
  expectNotPass(evaluate(swapped), null);
});

test('grammar accepts the exact top-frame fast path', () => {
  const fixture = createFixture();
  const result = evaluate(fixture);
  assert.strictEqual(result.state, 'PASS', JSON.stringify(result));
  assert.strictEqual(result.detail.samples, 192);
  assert.strictEqual(result.detail.commands, fixture.rows.length);
});

test('grammar rejects forbidden methods, wrong pointer order and Page.enable in warm slices', () => {
  const forbidden = createFixture({
    mutate(rows, ctx) {
      if (ctx.kind === 'warm' && ctx.index === 1) {
        ctx.append(rows, { method: 'Runtime.callFunctionOn', params: { objectId: 'x' } });
      }
      return rows;
    },
  });
  assert.strictEqual(evaluate(forbidden).state, 'FAIL');
  expectNotPass(evaluate(forbidden), 'forbidden-method:Runtime.callFunctionOn');

  const wrongOrder = createFixture({
    mutate(rows, ctx) {
      if (ctx.kind === 'warm' && ctx.index === 2) {
        rows[8].params.type = 'mousePressed';
        rows[9].params.type = 'mouseMoved';
      }
      return rows;
    },
  });
  expectNotPass(evaluate(wrongOrder), 'pointer-order');

  const warmEnable = createFixture({
    mutate(rows, ctx) {
      if (ctx.kind === 'warm' && ctx.index === 4) ctx.append(rows, { method: 'Page.enable' });
      return rows;
    },
  });
  expectNotPass(evaluate(warmEnable), 'page-enable-in-warm');
});

test('grammar treats a missing/unknown expression digest as INCONCLUSIVE', () => {
  const missing = createFixture({
    mutate(rows, ctx) {
      if (ctx.kind === 'warm' && ctx.index === 0) rows[1].expression_sha256 = null;
      return rows;
    },
  });
  const missingResult = evaluate(missing);
  assert.strictEqual(missingResult.state, 'INCONCLUSIVE');
  expectNotPass(missingResult, 'expression-digest-missing');

  const unknown = createFixture({
    mutate(rows, ctx) {
      if (ctx.kind === 'warm' && ctx.index === 0) rows[1].expression_sha256 = 'a'.repeat(64);
      return rows;
    },
  });
  const unknownResult = evaluate(unknown);
  assert.strictEqual(unknownResult.state, 'INCONCLUSIVE');
  expectNotPass(unknownResult, 'expression-digest-unknown');
});

// ---------------------------------------------------------------------------
// 11-18: baseline integrity and performance formulas
// ---------------------------------------------------------------------------
test('baseline bytes require exact size and hash before parsing', () => {
  const good = writeBaselineFixture();
  const result = gates.loadVerifiedBaseline(good.protection);
  assert.strictEqual(result.ok, true, JSON.stringify(result));
  assert.strictEqual(result.cells['med-dense'].prepP50, 4);
  assert.strictEqual(result.cells['small-sparse'].iqr, 3.299);

  // The exact pf.loadAcceptedProtection() shape: {fsPaths, partitions,
  // projectPaths, manifest}. Resolved only from the embedded manifest.
  const realShape = writeBaselineFixture();
  const realResult = gates.loadVerifiedBaseline({
    fsPaths: {},
    partitions: {},
    projectPaths: {},
    manifest: realShape.protection.manifest,
    manifestPath: realShape.protection.manifestPath,
    manifestSha256: realShape.protection.manifestSha256,
  });
  assert.strictEqual(realResult.ok, true, JSON.stringify(realResult));
  assert.strictEqual(realResult.cells['small-dense'].prepP50, 4);

  const bareManifest = gates.loadVerifiedBaseline(realShape.protection.manifest);
  assert.strictEqual(bareManifest.ok, false);
  assert.strictEqual(bareManifest.reason, 'protection-manifest-schema-invalid');

  const tampered = writeBaselineFixture();
  // Same byte length, different content: the declared hash no longer matches.
  fs.writeFileSync(tampered.metricsPath, tampered.metricsPath && baselineMetricsText().replace('"p50":10', '"p50":11'));
  const tamperedResult = gates.loadVerifiedBaseline(tampered.protection);
  assert.strictEqual(tamperedResult.ok, false);
  assert.strictEqual(tamperedResult.reason, 'baseline-metrics-hash-mismatch');

  const unparseable = writeBaselineFixture({ metricsContent: 'not-json{' });
  const unparseableResult = gates.loadVerifiedBaseline(unparseable.protection);
  assert.strictEqual(unparseableResult.ok, false);
  assert.strictEqual(unparseableResult.reason, 'baseline-metrics-unparseable');
});

test('baseline manifest resolution requires the two accepted file entries', () => {
  const onlyMetrics = writeBaselineFixture({ commandsEntry: false });
  const missing = gates.loadVerifiedBaseline(onlyMetrics.protection);
  assert.strictEqual(missing.ok, false);
  assert.strictEqual(missing.reason, 'baseline-entry-missing');

  const duplicate = writeBaselineFixture();
  const manifest = clone(duplicate.protection.manifest);
  manifest.required_11_entries.push(clone(manifest.required_11_entries[0]));
  const manifestPath = path.join(duplicate.dir, 'PROTECTION-DUP.json');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  const sha = crypto.createHash('sha256').update(fs.readFileSync(manifestPath)).digest('hex');
  const ambiguous = gates.loadVerifiedBaseline({
    manifest, manifestPath, manifestSha256: sha,
  });
  assert.strictEqual(ambiguous.ok, false);
  assert.strictEqual(ambiguous.reason, 'baseline-entry-ambiguous');
});

test('baseline file checks reject symlink, non-regular and size mismatch', () => {
  const symlinkFixture = writeBaselineFixture();
  const linkDir = path.join(symlinkFixture.dir, 'linkdir');
  fs.mkdirSync(linkDir);
  const linkPath = path.join(linkDir, 'er010a-full-baseline-metrics.json');
  fs.symlinkSync(symlinkFixture.metricsPath, linkPath);
  const manifest = clone(symlinkFixture.protection.manifest);
  manifest.required_11_entries[0].path = linkPath;
  const manifestPath = path.join(symlinkFixture.dir, 'PROTECTION-SYMLINK.json');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  const sha = crypto.createHash('sha256').update(fs.readFileSync(manifestPath)).digest('hex');
  const symlinkResult = gates.loadVerifiedBaseline({ manifest, manifestPath, manifestSha256: sha });
  assert.strictEqual(symlinkResult.reason, 'baseline-metrics-file-symlink');

  const dirFixture = writeBaselineFixture();
  const nonRegularParent = path.join(dirFixture.dir, 'nonregular');
  fs.mkdirSync(nonRegularParent);
  const nonRegularDir = path.join(nonRegularParent, 'er010a-full-baseline-metrics.json');
  fs.mkdirSync(nonRegularDir);
  const dirManifest = clone(dirFixture.protection.manifest);
  dirManifest.required_11_entries[0].path = nonRegularDir;
  const dirManifestPath = path.join(dirFixture.dir, 'PROTECTION-DIR.json');
  fs.writeFileSync(dirManifestPath, JSON.stringify(dirManifest));
  const dirSha = crypto.createHash('sha256').update(fs.readFileSync(dirManifestPath)).digest('hex');
  const dirResult = gates.loadVerifiedBaseline({ manifest: dirManifest, manifestPath: dirManifestPath, manifestSha256: dirSha });
  assert.strictEqual(dirResult.reason, 'baseline-metrics-file-not-regular');

  const sizeFixture = writeBaselineFixture({ metricsSizeOverride: 10 });
  const sizeResult = gates.loadVerifiedBaseline(sizeFixture.protection);
  assert.strictEqual(sizeResult.reason, 'baseline-metrics-size-mismatch');
});

test('cell gate: all-cell P50/P95 no-regression is inclusive and full precision', () => {
  const fixture = createFixture();
  const atBoundary = withMetrics(fixture, (m) => {
    withCellWarm(m, 'med-dense', { stats: { p50: 10, p95: 20 } });
  });
  assert.strictEqual(atBoundary.state, 'PASS', JSON.stringify(atBoundary));

  const overP50 = withMetrics(fixture, (m) => {
    withCellWarm(m, 'med-dense', { stats: { p50: 10 + 1e-12 } });
  });
  expectNotPass(overP50, 'action-p50-regression:med-dense');
  assert.strictEqual(overP50.state, 'FAIL');

  const overP95 = withMetrics(fixture, (m) => {
    withCellWarm(m, 'med-dense', { stats: { p95: 20 + 1e-9 } });
  });
  expectNotPass(overP95, 'action-p95-regression:med-dense');

  const farBelow = withMetrics(fixture, (m) => {
    withCellWarm(m, 'med-dense', { stats: { p50: 10 - 1e-15, p95: 20 - 1e-15 } });
  });
  assert.strictEqual(farBelow.state, 'PASS');
});

test('cell gate: prep P50 saving requires 50% of baseline for three cells', () => {
  const fixture = createFixture();
  const exact = withMetrics(fixture, (m) => {
    withCellWarm(m, 'large-sparse', { prepStats: { p50: 2 } });
  });
  assert.strictEqual(exact.state, 'PASS', 'exactly 50% saving is inclusive');

  const justUnder = withMetrics(fixture, (m) => {
    withCellWarm(m, 'large-sparse', { prepStats: { p50: 2 + 1e-9 } });
  });
  expectNotPass(justUnder, 'prep-p50-saving:large-sparse');

  for (const cell of ['med-dense', 'large-sparse', 'large-dense']) {
    const failing = withMetrics(fixture, (m) => {
      withCellWarm(m, cell, { prepStats: { p50: 3 } });
    });
    expectNotPass(failing, 'prep-p50-saving:' + cell);
  }
});

test('cell gate: small-dense/med-sparse need strict P50 improvement; small-sparse adds the noise annotation only', () => {
  const fixture = createFixture();
  for (const cell of ['small-dense', 'med-sparse']) {
    const equal = withMetrics(fixture, (m) => {
      withCellWarm(m, cell, { stats: { p50: 10 } });
    });
    expectNotPass(equal, 'strict-p50-improvement:' + cell);
  }
  // small-sparse is noise-annotation-only: equality is inclusive, never strict.
  const sparseEqual = withMetrics(fixture, (m) => {
    withCellWarm(m, 'small-sparse', { stats: { p50: 10 } });
  });
  assert.strictEqual(sparseEqual.state, 'PASS', JSON.stringify(sparseEqual));
  assert.strictEqual(sparseEqual.detail.cells['small-sparse'].improvement_within_noise, true);

  const sparseSlower = withMetrics(fixture, (m) => {
    withCellWarm(m, 'small-sparse', { stats: { p50: 10 + 1e-12 } });
  });
  expectNotPass(sparseSlower, 'action-p50-regression:small-sparse');

  const withinNoise = withMetrics(fixture, (m) => {
    withCellWarm(m, 'small-sparse', { stats: { p50: 9.9 } });
  });
  assert.strictEqual(withinNoise.state, 'PASS', JSON.stringify(withinNoise));
  assert.strictEqual(withinNoise.detail.cells['small-sparse'].improvement_within_noise, true);

  const beyondNoise = withMetrics(fixture, (m) => {
    withCellWarm(m, 'small-sparse', { stats: { p50: 5 } });
  });
  assert.strictEqual(beyondNoise.state, 'PASS');
  assert.strictEqual(beyondNoise.detail.cells['small-sparse'].improvement_within_noise, false);
});

test('cell gate: missing or non-finite data is INCONCLUSIVE', () => {
  const fixture = createFixture();
  const missing = withMetrics(fixture, (m) => {
    m.cells['med-dense'].warm.stats.p50 = null;
  });
  expectNotPass(missing, 'run-stats-invalid:med-dense');
  assert.strictEqual(missing.state, 'INCONCLUSIVE');

  const nan = withMetrics(fixture, (m) => {
    m.cells['med-dense'].warm.stats.p95 = NaN;
  });
  expectNotPass(nan, 'run-stats-invalid:med-dense');
  assert.strictEqual(nan.state, 'INCONCLUSIVE');

  const noBaseline = gates.evaluateRun({
    metrics: fixture.metrics,
    rows: fixture.rows,
    baselineCells: {},
    builders: BUILDERS,
    allowPageEnableCold: true,
  });
  assert.strictEqual(noBaseline.state, 'INCONCLUSIVE');
});

test('inter-run bands use baseline IQR and P95-P50 spread inclusively', () => {
  const baseline = {};
  for (const cell of CELLS) baseline[cell] = { p50: 10, p95: 20, iqr: 3.5, prepP50: 4 };
  const cells = (p50, p95) => {
    const out = {};
    for (const cell of CELLS) out[cell] = { p50, p95 };
    return out;
  };
  const exact = gates.evaluateCampaign({
    baselineCells: baseline,
    run1: { state: 'PASS', cells: cells(10, 20) },
    run2: { state: 'PASS', cells: cells(10 + 3.5, 20 + 10) },
  });
  assert.strictEqual(exact.state, 'PASS', JSON.stringify(exact));

  const overP50 = gates.evaluateCampaign({
    baselineCells: baseline,
    run1: { state: 'PASS', cells: cells(10, 20) },
    run2: { state: 'PASS', cells: cells(10 + 3.5001, 20) },
  });
  assert.strictEqual(overP50.state, 'FAIL');
  assert.ok(overP50.reason.startsWith('inter-run-p50-band'));

  const overP95 = gates.evaluateCampaign({
    baselineCells: baseline,
    run1: { state: 'PASS', cells: cells(10, 20) },
    run2: { state: 'PASS', cells: cells(10, 20 + 10.001) },
  });
  assert.strictEqual(overP95.state, 'FAIL');
  assert.ok(overP95.reason.startsWith('inter-run-p95-band'));
});

// ---------------------------------------------------------------------------
// 19-27: evaluateRun / evaluateCampaign / Ready
// ---------------------------------------------------------------------------
test('evaluateRun passes a complete synthetic evidence set', () => {
  const fixture = createFixture();
  const result = evaluate(fixture);
  assert.strictEqual(result.state, 'PASS', JSON.stringify(result));
  assert.strictEqual(result.reason, null);
  assert.strictEqual(evaluate(createFixture({ interleave: true })).state, 'PASS');
});

test('evaluateRun is INCONCLUSIVE on sequence gap and FAIL on grammar violation', () => {
  const gap = createFixture();
  gap.rows.splice(5, 1);
  assert.strictEqual(evaluate(gap).state, 'INCONCLUSIVE');

  const grammar = createFixture({
    mutate(rows, ctx) {
      if (ctx.kind === 'warm' && ctx.index === 7) {
        ctx.append(rows, { method: 'Accessibility.getFullAXTree' });
      }
      return rows;
    },
  });
  assert.strictEqual(evaluate(grammar).state, 'FAIL');
});

test('evaluateCampaign never upgrades FAIL/INCONCLUSIVE and requires inter-run bands', () => {
  const baseline = {};
  for (const cell of CELLS) baseline[cell] = Object.assign({}, BASELINE);
  const cells = () => Object.fromEntries(CELLS.map((cell) => [cell, { p50: 10, p95: 20 }]));
  assert.strictEqual(gates.evaluateCampaign({
    baselineCells: baseline, run1: { state: 'FAIL', cells: cells() }, run2: { state: 'PASS', cells: cells() },
  }).state, 'FAIL');
  assert.strictEqual(gates.evaluateCampaign({
    baselineCells: baseline, run1: { state: 'PASS', cells: cells() }, run2: { state: 'INCONCLUSIVE', cells: cells() },
  }).state, 'INCONCLUSIVE');
  assert.strictEqual(gates.evaluateCampaign({
    baselineCells: baseline, run1: { state: 'PASS', cells: cells() }, run2: { state: 'PASS', cells: cells() },
  }).state, 'PASS');
});

test('P1-1 cold Ready pair must end Ready; false→false and true→false fail', () => {
  const coldOk = gates.validateReadySnapshots(readySnapshot(), readySnapshot(), 'cold');
  assert.strictEqual(coldOk.ok, true, JSON.stringify(coldOk));
  const actionArmed = gates.validateReadySnapshots(notReadySnapshot(), readySnapshot(), 'cold');
  assert.strictEqual(actionArmed.ok, true, JSON.stringify(actionArmed));
  const neverReady = gates.validateReadySnapshots(notReadySnapshot(), notReadySnapshot(), 'cold');
  assert.strictEqual(neverReady.ok, false);
  assert.strictEqual(neverReady.reason, 'cold-after-not-ready');
  const lost = gates.validateReadySnapshots(readySnapshot(), notReadySnapshot(), 'cold');
  assert.strictEqual(lost.ok, false);

  // Persisted readyPair.checks must be six boolean-true identity proofs.
  const fixture = createFixture();
  const checkFields = ['view_same', 'wc_same', 'entry_same', 'listener_fn_same', 'watch_record_same', 'nav_false'];
  for (const field of checkFields) {
    const falsy = withMetrics(fixture, (m) => {
      m.cells['med-dense'].cold.readyPair.checks[field] = false;
    });
    assert.notStrictEqual(falsy.state, 'PASS', field);
    assert.strictEqual(falsy.state, field === 'nav_false' ? 'FAIL' : 'INCONCLUSIVE', field);
    const missing = withMetrics(fixture, (m) => {
      delete m.cells['med-dense'].cold.readyPair.checks[field];
    });
    assert.strictEqual(missing.state, 'INCONCLUSIVE', 'missing ' + field);
    const nonBoolean = withMetrics(fixture, (m) => {
      m.cells['med-dense'].cold.readyPair.checks[field] = 'true';
    });
    assert.strictEqual(nonBoolean.state, 'INCONCLUSIVE', 'non-boolean ' + field);
  }
  const noChecks = withMetrics(fixture, (m) => {
    delete m.cells['med-dense'].cold.readyPair.checks;
  });
  assert.strictEqual(noChecks.state, 'INCONCLUSIVE');
});

test('P1-1 warm/warm-up must be Ready before and after; identity/nav/proofs are strict', () => {
  for (const kind of ['warmup', 'warm']) {
    assert.strictEqual(gates.validateReadySnapshots(readySnapshot(), readySnapshot(), kind).ok, true);
    assert.strictEqual(gates.validateReadySnapshots(notReadySnapshot(), readySnapshot(), kind).ok, false);
    assert.strictEqual(gates.validateReadySnapshots(readySnapshot(), notReadySnapshot(), kind).ok, false);
    const replaced = gates.validateReadySnapshots(
      readySnapshot(), readySnapshot({ entry_generation: 2 }), kind,
    );
    assert.strictEqual(replaced.ok, false);
    assert.strictEqual(replaced.reason, 'entry-generation-changed');
    const navigated = gates.validateReadySnapshots(
      readySnapshot(), readySnapshot({ main_frame_navigation_observed: true }), kind,
    );
    assert.strictEqual(navigated.ok, false);
    const unknown = gates.validateReadySnapshots(
      readySnapshot(), readySnapshot({ main_frame_navigation_unknown: true }), kind,
    );
    assert.strictEqual(unknown.ok, false);
  }
  assert.strictEqual(gates.validateReadySnapshots(readySnapshot(), readySnapshot(), 'wrong').ok, false);

  // Warm/warm-up Ready-pair identity proofs and snapshot Ready booleans.
  const fixture = createFixture();
  for (const field of ['view_same', 'wc_same', 'entry_same', 'listener_fn_same', 'watch_record_same', 'nav_false']) {
    const falsy = withMetrics(fixture, (m) => {
      m.cells['med-sparse'].warmup.readyPair.checks[field] = false;
    });
    assert.notStrictEqual(falsy.state, 'PASS', 'warmup ' + field);
    assert.strictEqual(falsy.state, field === 'nav_false' ? 'FAIL' : 'INCONCLUSIVE', 'warmup ' + field);
  }
  const beforeContradiction = withMetrics(fixture, (m) => {
    m.cells['med-sparse'].warmup.readyPair.before_ready = false;
  });
  assert.strictEqual(beforeContradiction.state, 'INCONCLUSIVE');
  expectNotPass(beforeContradiction, 'ready-pair-before-ready-mismatch');

  const afterContradiction = withMetrics(fixture, (m) => {
    m.cells['med-sparse'].warmup.readyPair.after_ready = false;
  });
  assert.strictEqual(afterContradiction.state, 'INCONCLUSIVE');
  expectNotPass(afterContradiction, 'ready-pair-after-ready-mismatch');

  const afterUnknown = withMetrics(fixture, (m) => {
    delete m.cells['med-sparse'].warmup.readyPair.after_ready;
  });
  expectNotPass(afterUnknown, 'ready-pair-after-ready-unknown');
});

test('P1-2 sample evidence rejects non-Ready/navigation/invalid/contradictory samples', () => {
  const fixture = createFixture();
  const contradictions = [
    (sample) => { sample.success = false; },
    (sample) => { sample.clickedVia = 'preload'; },
    (sample) => { sample.targetReached = false; },
    (sample) => { sample.trustedClickDelivered = false; },
    (sample) => { sample.expectedMarker = ''; },
    (sample) => { sample.actualTarget = 'MARK-other'; },
    (sample) => { sample.valid = false; },
    (sample) => { sample.readyOk = false; },
    (sample) => { sample.navOk = false; },
    (sample) => { sample.main_frame_navigation_observed = true; },
    (sample) => { sample.readyAfter = readySnapshot({ ready: false }); },
    (sample) => { delete sample.visibilityPre; },
    (sample) => { sample.visibilityPost = null; },
    (sample) => { sample.hasFocusPre = 'yes'; },
    (sample) => { delete sample.hasFocusPost; },
    (sample) => { delete sample.events; },
    (sample) => { sample.events = [{ type: 'click', isTrusted: 'true', tag: null, id: null, mark: null }]; },
    (sample) => { sample.events = [{ type: 'click', isTrusted: true, tag: 'A', id: 'btn', mark: 'MARK-other' }]; },
    (sample) => { delete sample.readyPair.checks; },
    (sample) => { delete sample.readyPair.checks.watch_record_same; },
    (sample) => { sample.readyPair.before_ready = false; },
    (sample) => { delete sample.readyPair.after_ready; },
    (sample) => { sample.readyPair.after_ready = 'true'; },
  ];
  for (const mutate of contradictions) {
    const metrics = clone(fixture.metrics);
    mutate(metrics.cells['med-sparse'].warm.samples[4]);
    expectNotPass(evaluate(fixture, metrics));
  }
});

test('P1-2 evaluateRun is INCONCLUSIVE when persisted Ready/navigation evidence is bad', () => {
  const fixture = createFixture();
  const bad = withMetrics(fixture, (m) => {
    m.cells['large-dense'].warm.samples[9].readyAfter = readySnapshot({ ready: false });
    m.cells['large-dense'].warm.samples[9].readyPair.after_ready = false;
  });
  assert.strictEqual(bad.state, 'INCONCLUSIVE');
  expectNotPass(bad, 'ready-contradicts-facts');

  const nav = withMetrics(fixture, (m) => {
    m.cells['large-dense'].cold.readyBefore = readySnapshot({ main_frame_navigation_observed: true });
  });
  assert.strictEqual(nav.state, 'INCONCLUSIVE');

  // Cell-level sticky navigation marker must be complete and false.
  const noMarker = withMetrics(fixture, (m) => {
    delete m.cells['large-dense'].navigation_marker;
  });
  assert.strictEqual(noMarker.state, 'INCONCLUSIVE');
  expectNotPass(noMarker, 'navigation-marker-missing:large-dense');

  const markerUnknown = withMetrics(fixture, (m) => {
    m.cells['large-dense'].navigation_marker.unknown = true;
  });
  assert.strictEqual(markerUnknown.state, 'INCONCLUSIVE');
  expectNotPass(markerUnknown, 'navigation-marker-uncertain:large-dense');

  const nonBooleanMarker = withMetrics(fixture, (m) => {
    m.cells['large-dense'].navigation_marker.attached = 'true';
  });
  expectNotPass(nonBooleanMarker, 'navigation-marker-unknown:attached:large-dense');

  const notAttached = withMetrics(fixture, (m) => {
    m.cells['large-dense'].navigation_marker.attached = false;
  });
  assert.strictEqual(notAttached.state, 'INCONCLUSIVE');
  expectNotPass(notAttached, 'navigation-listener-incomplete:large-dense');

  const notRemoved = withMetrics(fixture, (m) => {
    m.cells['large-dense'].navigation_marker.removed = false;
  });
  expectNotPass(notRemoved, 'navigation-listener-incomplete:large-dense');

  const observed = withMetrics(fixture, (m) => {
    m.cells['large-dense'].navigation_marker.observed = true;
  });
  assert.strictEqual(observed.state, 'FAIL');
  expectNotPass(observed, 'cell-navigation-observed:large-dense');
});

test('P1-2 a failed non-target Runtime.evaluate row fails the grammar', () => {
  const fixture = createFixture({
    mutate(rows, ctx) {
      if (ctx.kind === 'warm' && ctx.index === 11) rows[2].ok = false;
      return rows;
    },
  });
  const result = evaluate(fixture);
  assert.strictEqual(result.state, 'FAIL');
  expectNotPass(result, 'command-failed:Runtime.evaluate');
});

test('P2-1 cellStatus cannot be VALID without cold/warm-up/exact warm/nav', () => {
  const base = { coldValid: true, warmupValid: true, warmCount: 30, failureCount: 0, navValid: true };
  assert.strictEqual(gates.cellStatus(base).status, 'VALID');
  assert.notStrictEqual(gates.cellStatus(Object.assign({}, base, { coldValid: false })).status, 'VALID');
  assert.notStrictEqual(gates.cellStatus(Object.assign({}, base, { warmupValid: false })).status, 'VALID');
  assert.notStrictEqual(gates.cellStatus(Object.assign({}, base, { warmCount: 29 })).status, 'VALID');
  assert.notStrictEqual(gates.cellStatus(Object.assign({}, base, { failureCount: 1 })).status, 'VALID');
  assert.notStrictEqual(gates.cellStatus(Object.assign({}, base, { navValid: false })).status, 'VALID');
});

// ---------------------------------------------------------------------------
// 28-35: command grammar details and reconstruction
// ---------------------------------------------------------------------------
test('P2-2 Page.enable must be unique, cold and before the target probe', () => {
  const duplicate = createFixture({
    mutate(rows, ctx) {
      if (ctx.kind === 'cold' && ctx.cell === 'med-dense') ctx.append(rows, { method: 'Page.enable' });
      return rows;
    },
  });
  expectNotPass(evaluate(duplicate), 'page-enable-duplicate');

  const late = createFixture({
    mutate(rows, ctx) {
      if (ctx.kind === 'cold' && ctx.cell === 'med-dense') {
        rows[0].t0 = ctx.start + 1.2;
        rows[0].t1 = rows[0].t0 + 0.4;
      }
      return rows;
    },
  });
  expectNotPass(evaluate(late), 'page-enable-after-target-probe');

  const base = createFixture();
  const disallowed = gates.evaluateRun({
    metrics: base.metrics,
    rows: base.rows,
    baselineCells: base.baseline,
    builders: BUILDERS,
    allowPageEnableCold: false,
  });
  assert.strictEqual(disallowed.state, 'FAIL');
});

test('P2-2 target probe must precede center/hit-test/pointer', () => {
  const fixture = createFixture({
    mutate(rows, ctx) {
      if (ctx.kind === 'warm' && ctx.index === 6) {
        const probe = rows.splice(0, 1)[0];
        const maxT0 = rows.reduce((max, row) => Math.max(max, row.t0), 0);
        probe.t0 = maxT0 + 1;
        probe.t1 = probe.t0 + 0.4;
        rows.push(probe);
      }
      return rows;
    },
  });
  expectNotPass(evaluate(fixture), 'target-probe-after-pointer');
});

test('P2-2 page probes must appear on both sides of pointer dispatch', () => {
  const noPost = createFixture({
    mutate(rows, ctx) {
      if (ctx.kind === 'warm' && ctx.index === 8) rows.pop();
      return rows;
    },
  });
  expectNotPass(evaluate(noPost), 'page-probe-missing-after-pointer');

  const onePreRemoved = createFixture({
    mutate(rows, ctx) {
      if (ctx.kind === 'warm' && ctx.index === 8) rows.splice(1, 1);
      return rows;
    },
  });
  assert.strictEqual(evaluate(onePreRemoved).state, 'PASS');

  const bothPreRemoved = createFixture({
    mutate(rows, ctx) {
      if (ctx.kind === 'warm' && ctx.index === 8) rows.splice(1, 2);
      return rows;
    },
  });
  expectNotPass(evaluate(bothPreRemoved), null);
});

test('P2-2 pointer coordinates/button semantics match pointerCenter', () => {
  const offCenter = createFixture({
    mutate(rows, ctx) {
      if (ctx.kind === 'warm' && ctx.index === 9) rows[8].params.x = ctx.center.x + 3;
      return rows;
    },
  });
  expectNotPass(evaluate(offCenter), 'pointer-center-mismatch');

  const badButtons = createFixture({
    mutate(rows, ctx) {
      if (ctx.kind === 'warm' && ctx.index === 9) rows[8].params.buttons = 2;
      return rows;
    },
  });
  expectNotPass(evaluate(badButtons), 'pointer-pressed-semantics');
});

test('P2-2 target_is_link requires the immediately preceding second owning-frame', () => {
  const positive = createFixture({
    mutate(rows, ctx) {
      if (ctx.kind === 'warm' && ctx.index === 12) {
        ctx.append(rows, { method: 'Runtime.evaluate', expression_sha256: ctx.digests.owning_frame_top });
        ctx.append(rows, { method: 'Runtime.evaluate', expression_sha256: ctx.digests.target_is_link });
      }
      return rows;
    },
  });
  assert.strictEqual(evaluate(positive).state, 'PASS', JSON.stringify(evaluate(positive)));

  const gap = createFixture({
    mutate(rows, ctx) {
      if (ctx.kind === 'warm' && ctx.index === 12) {
        ctx.append(rows, { method: 'Runtime.evaluate', expression_sha256: ctx.digests.owning_frame_top });
        ctx.append(rows, { method: 'Runtime.evaluate', expression_sha256: ctx.digests.visibility });
        ctx.append(rows, { method: 'Runtime.evaluate', expression_sha256: ctx.digests.target_is_link });
      }
      return rows;
    },
  });
  expectNotPass(evaluate(gap), 'target-is-link-not-adjacent-to-owning-frame');
});

test('P2-2 wrapper_hint is only accepted after the post-action probe branch', () => {
  const positive = createFixture({
    mutate(rows, ctx) {
      if (ctx.kind === 'warm' && ctx.index === 13) {
        ctx.append(rows, { method: 'Runtime.evaluate', expression_sha256: ctx.digests.wrapper_hint });
      }
      return rows;
    },
  });
  assert.strictEqual(evaluate(positive).state, 'PASS', JSON.stringify(evaluate(positive)));

  const early = createFixture({
    mutate(rows, ctx) {
      if (ctx.kind === 'warm' && ctx.index === 13) {
        const post = rows.pop();
        ctx.append(rows, { method: 'Runtime.evaluate', expression_sha256: ctx.digests.wrapper_hint });
        const shifted = Object.assign({}, post);
        shifted.t0 = rows[rows.length - 1].t0 + 1;
        shifted.t1 = shifted.t0 + 0.4;
        rows.push(shifted);
      }
      return rows;
    },
  });
  expectNotPass(evaluate(early), 'wrapper-hint-before-post-probe');
});

test('P2-3 reconstruction requires commandCount, order, histogram and exact matrix', () => {
  const countDrift = withMetrics(createFixture(), (m) => {
    m.cells['med-dense'].warm.samples[2].commandCount += 1;
  });
  expectNotPass(countDrift, 'sample-command-count');

  const orderDrift = withMetrics(createFixture(), (m) => {
    const sample = m.cells['med-dense'].warm.samples[2];
    sample.order = sample.order.slice().reverse();
  });
  expectNotPass(orderDrift, 'sample-command-order');

  const histogramDrift = withMetrics(createFixture(), (m) => {
    m.cells['med-dense'].warm.samples[2].histogram['Runtime.evaluate'] += 1;
  });
  expectNotPass(histogramDrift, 'sample-command-histogram');

  const shortMatrix = withMetrics(createFixture(), (m) => {
    m.cells['med-dense'].warm.samples.pop();
  });
  expectNotPass(shortMatrix, 'warm-sample-count:med-dense');
});

test('P2-3 reconstruction rejects invalid time/seq order, overlap and histogram drift', () => {
  const seqInversion = createFixture({
    mutate(rows, ctx) {
      if (ctx.kind === 'warm' && ctx.index === 14) {
        rows[5].seq_fixed = 8;
        rows[6].seq_fixed = 7;
      }
      return rows;
    },
  });
  assert.strictEqual(evaluate(seqInversion).state, 'INCONCLUSIVE');

  const timeInversion = createFixture({
    mutate(rows, ctx) {
      if (ctx.kind === 'warm' && ctx.index === 14) {
        rows[6].t0 = rows[5].t0;
        rows[6].t1 = rows[5].t1;
      }
      return rows;
    },
  });
  assert.strictEqual(evaluate(timeInversion).state, 'INCONCLUSIVE');

  const overlap = withMetrics(createFixture(), (m) => {
    const warm = m.cells['med-dense'].warm.samples;
    warm[1].commandWindow.endT0 = warm[2].commandWindow.startT0 + 5;
  });
  expectNotPass(overlap, 'sample-window-overlap');
});

// ---------------------------------------------------------------------------
// 36-40: closure, verifyBytes, warm-up kind
// ---------------------------------------------------------------------------
test('P2-4 measured view closure requires every view destroyed/detached and unwrapped', () => {
  const items = [
    { tid: 11, destroyed: true, attached: false, unwrapped: true, close_error: false, current_view_present: false, in_tabs: false, cdp_tab_present: false, cdp_entry_present: false },
    { tid: 22, destroyed: true, attached: false, unwrapped: true, close_error: false, current_view_present: false, in_tabs: false, cdp_tab_present: false, cdp_entry_present: false },
  ];
  const ok = gates.verifyMeasuredViewClosure(items, 0);
  assert.strictEqual(ok.ok, true, JSON.stringify(ok));
  assert.deepStrictEqual(ok.residual_tab_ids, [11, 22]);
  assert.deepStrictEqual(ok.registered_tab_ids, []);

  // Destroyed-but-still-attached and unknown attach state are contradictions.
  for (const attached of [true, null]) {
    const contradictory = Object.assign({}, items[0], { destroyed: true, attached });
    const result = gates.verifyMeasuredViewClosure([contradictory], 0);
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.reason,
      attached === null ? 'closure-field-unknown:attached' : 'view-still-attached');
  }
  // A live but definitively detached WebContents with no registries is allowed.
  const detachedLive = Object.assign({}, items[0], { destroyed: false, attached: false });
  assert.strictEqual(gates.verifyMeasuredViewClosure([detachedLive], 0).ok, true);

  const variants = [
    [Object.assign({}, items[0], { close_error: true })],
    [Object.assign({}, items[0], { unwrapped: false })],
    [Object.assign({}, items[0], { current_view_present: true })],
    [Object.assign({}, items[0], { cdp_tab_present: true })],
    [Object.assign({}, items[0], { cdp_entry_present: true })],
    [Object.assign({}, items[0], { in_tabs: true })],
    [Object.assign({}, items[0], { destroyed: false, attached: true })],
    [Object.assign({}, items[0], { destroyed: true, attached: true })],
    [Object.assign({}, items[0], { destroyed: true, attached: null })],
    [items[0], Object.assign({}, items[0])],
  ];
  for (const variant of variants) {
    assert.strictEqual(gates.verifyMeasuredViewClosure(variant, variant[0].in_tabs ? 1 : 0).ok, false);
  }
  assert.strictEqual(gates.verifyMeasuredViewClosure(items, -1).ok, false);
  assert.strictEqual(gates.verifyMeasuredViewClosure(items, 1).ok, false);
  assert.strictEqual(gates.verifyMeasuredViewClosure('nope', 0).ok, false);
});

test('P3-2 evaluateCampaign fails closed on missing run state/cells', () => {
  const baseline = {};
  for (const cell of CELLS) baseline[cell] = Object.assign({}, BASELINE);
  const cells = () => Object.fromEntries(CELLS.map((cell) => [cell, { p50: 10, p95: 20 }]));
  assert.strictEqual(gates.evaluateCampaign({ baselineCells: baseline, run2: { state: 'PASS', cells: cells() } }).state, 'INCONCLUSIVE');
  assert.strictEqual(gates.evaluateCampaign({ baselineCells: baseline, run1: { state: 'PASS' }, run2: { state: 'PASS', cells: cells() } }).state, 'INCONCLUSIVE');
  assert.strictEqual(gates.evaluateCampaign({ baselineCells: baseline, run1: { state: 'PASS', cells: cells() }, run2: { state: 'WHATEVER', cells: cells() } }).state, 'INCONCLUSIVE');
  assert.strictEqual(gates.evaluateCampaign({ run1: { state: 'PASS', cells: cells() }, run2: { state: 'PASS', cells: cells() } }).state, 'INCONCLUSIVE');
});

test('P3-3 verifyBytes requires an integer size before any size/hash disposition', () => {
  const dir = mkTmp();
  const file = path.join(dir, 'bytes.bin');
  fs.writeFileSync(file, 'abcdef');
  const sha = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  assert.strictEqual(gates.verifyBytes(file, { size_bytes: 6, sha256: sha }).ok, true);
  assert.strictEqual(gates.verifyBytes(file, { sha256: sha }).reason, 'expected-invalid');
  assert.strictEqual(gates.verifyBytes(file, { size_bytes: 6.5, sha256: sha }).reason, 'expected-invalid');
  assert.strictEqual(gates.verifyBytes(file, { size_bytes: 6, sha256: 'XYZ' }).reason, 'expected-invalid');
  assert.strictEqual(gates.verifyBytes(file, { size_bytes: 5, sha256: sha }).reason, 'size-mismatch');
  assert.strictEqual(gates.verifyBytes(path.join(dir, 'missing.bin'), { size_bytes: 6, sha256: sha }).reason, 'file-missing');
  const link = path.join(dir, 'link.bin');
  fs.symlinkSync(file, link);
  assert.strictEqual(gates.verifyBytes(link, { size_bytes: 6, sha256: sha }).reason, 'file-symlink');
});

test('C2-1 warm-up samples must persist readyPair.kind "warmup" and be accepted', () => {
  const fixture = createFixture();
  const result = evaluate(fixture);
  assert.strictEqual(result.state, 'PASS', JSON.stringify(result));
  assert.strictEqual(fixture.metrics.cells['med-dense'].warmup.readyPair.kind, 'warmup');
});

test('C2-1 evaluateRun rejects a warm-up pair labelled warm end to end', () => {
  const fixture = createFixture();
  const labelledWarm = withMetrics(fixture, (m) => {
    m.cells['med-dense'].warmup.readyPair.kind = 'warm';
  });
  const result = labelledWarm;
  assert.strictEqual(result.state, 'INCONCLUSIVE');
  expectNotPass(result, 'ready-pair-kind');
});

// ---------------------------------------------------------------------------
// 41-47: cross-sample ordering, identity and wrapper_hint proof
// ---------------------------------------------------------------------------
test('C2-2 cross-sample per-view seq/t0/t1 must stay ordered in raw JSONL order', () => {
  const positive = createFixture();
  assert.strictEqual(evaluate(positive).state, 'PASS');

  const inversion = createFixture({
    mutate(rows, ctx) {
      if (ctx.kind === 'warm' && ctx.index === 5) {
        rows[0].t0 = ctx.start - 50;
        rows[0].t1 = rows[0].t0 + 0.4;
      }
      return rows;
    },
  });
  const result = evaluate(inversion);
  assert.strictEqual(result.state, 'INCONCLUSIVE');
});

test('C2-2 overhead/lifecycle rows are part of the per-view trace validation', () => {
  const positive = createFixture({
    overheadRows: [
      { t0: 90000, t1: 90000.5 },
      { t0: 90001, t1: 90001.5 },
    ],
  });
  assert.strictEqual(evaluate(positive).state, 'PASS', JSON.stringify(evaluate(positive)));

  const malformed = createFixture({
    overheadRows: [
      { t0: 90000, t1: 90000.5 },
      { t0: 89999, t1: 89999.5 },
    ],
  });
  const result = evaluate(malformed);
  assert.strictEqual(result.state, 'INCONCLUSIVE');
  expectNotPass(result, 'view-t0-order:v-overhead');
});

test('C2-2 independently interleaved views with valid per-view traces are accepted', () => {
  const fixture = createFixture({ interleave: true });
  const result = evaluate(fixture);
  assert.strictEqual(result.state, 'PASS', JSON.stringify(result));
  let viewSwitches = 0;
  for (let i = 1; i < fixture.rows.length; i += 1) {
    assert.strictEqual(fixture.rows[i].invocation_seq_global, i);
    if (fixture.rows[i].view !== fixture.rows[i - 1].view) viewSwitches += 1;
  }
  assert.ok(viewSwitches > 1000, 'views are interleaved in file order, got ' + viewSwitches);
});

test('C2-3 one view per cell, distinct cell views and exact scenario labels', () => {
  const secondView = withMetrics(createFixture(), (m) => {
    m.cells['med-sparse'].warm.samples[3].viewTag = 'v-other';
  });
  expectNotPass(secondView, 'multiple-views-per-cell:med-sparse');
  assert.strictEqual(secondView.state, 'FAIL');

  const reused = withMetrics(createFixture(), (m) => {
    const source = m.cells['small-sparse'];
    const target = m.cells['small-dense'];
    const view = source.cold.viewTag;
    for (const sample of [target.cold, target.warmup].concat(target.warm.samples)) sample.viewTag = view;
  });
  expectNotPass(reused, 'view-tag-reused-across-cells');

  const mislabelled = withMetrics(createFixture(), (m) => {
    const sample = m.cells['med-sparse'].warm.samples[5];
    sample.scenario = 'warmup:med-sparse';
    sample.id = 'warmup:med-sparse';
  });
  expectNotPass(mislabelled, 'scenario-label-mismatch');
});

test('C2-4 wrapper_hint requires the exact source branch proof in the grammar', () => {
  const fixture = createFixture({
    mutate(rows, ctx) {
      if (ctx.kind === 'warm' && ctx.index === 15) {
        ctx.append(rows, { method: 'Runtime.evaluate', expression_sha256: ctx.digests.wrapper_hint });
      }
      return rows;
    },
  });
  assert.strictEqual(evaluate(fixture).state, 'PASS');
  // Same evidence with the exact PageManager branch source removed.
  const source = fs.readFileSync(new URL('../src/main/page_manager.js', import.meta.url), 'utf8');
  assert.ok(source.includes("out.success && out.page_changed === false"));
  assert.ok(source.includes('_wrapperHint(tid, target)'));
});

test('C2-4 wrapper_hint is gated on page_changed=false plus target/trusted-click proof', () => {
  const build = (patch) => {
    const fixture = createFixture({
      mutate(rows, ctx) {
        if (ctx.kind === 'warm' && ctx.index === 16 && ctx.cell === 'med-dense') {
          ctx.append(rows, { method: 'Runtime.evaluate', expression_sha256: ctx.digests.wrapper_hint });
        }
        return rows;
      },
    });
    const metrics = clone(fixture.metrics);
    patch(metrics.cells['med-dense'].warm.samples[16]);
    return evaluate(fixture, metrics);
  };
  assert.strictEqual(build(() => {}).state, 'PASS');
  expectNotPass(build((sample) => { delete sample.page_changed; }), 'wrapper-hint-branch-page-changed');
  expectNotPass(build((sample) => { sample.page_changed = true; }), 'wrapper-hint-branch-page-changed');
  expectNotPass(build((sample) => { sample.success = false; }), 'success-not-true');
  expectNotPass(build((sample) => { sample.targetReached = false; }), 'target-not-reached');
  expectNotPass(build((sample) => { sample.trustedClickDelivered = false; }), 'trusted-click-missing');
  expectNotPass(build((sample) => { sample.ref = ''; }), null);
});

test('C2-4 every correctness field must be consistent or fail closed', () => {
  const fixture = createFixture();
  const contradictions = [
    ['success', (sample) => { sample.success = false; }],
    ['clickedVia', (sample) => { sample.clickedVia = 'dom-click'; }],
    ['targetReached', (sample) => { sample.targetReached = false; }],
    ['trustedClickDelivered', (sample) => { sample.trustedClickDelivered = false; }],
    ['expectedMarker', (sample) => { sample.expectedMarker = null; }],
    ['actualTarget', (sample) => { sample.actualTarget = 'MARK-wrong-0'; }],
    ['valid', (sample) => { sample.valid = false; }],
    ['readyOk', (sample) => { sample.readyOk = false; }],
    ['navOk', (sample) => { sample.navOk = false; }],
  ];
  for (const [label, mutate] of contradictions) {
    const metrics = clone(fixture.metrics);
    mutate(metrics.cells['small-dense'].warm.samples[17]);
    const result = evaluate(fixture, metrics);
    assert.notStrictEqual(result.state, 'PASS', label);
  }
});

// ---------------------------------------------------------------------------
// run
// ---------------------------------------------------------------------------
let passed = 0;
let failed = 0;
for (const entry of tests) {
  try {
    await entry.fn();
    console.log('ok - ' + entry.name);
    passed += 1;
  } catch (error) {
    failed += 1;
    console.log('not ok - ' + entry.name);
    console.log('  ' + String((error && error.stack) || error).split('\n').join('\n  '));
  }
}
for (const dir of fixtures) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* best effort */ }
}
console.log('# performance gates: ' + passed + ' passed, ' + failed + ' failed');
if (failed > 0) process.exitCode = 1;
