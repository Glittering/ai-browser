// e2e/er010b_preflight.cjs — ER-010B pure-Node preflight and publication primitives.
//
// This module contains NO Electron import and NO measurement logic. It is the single
// authority for the ER-010B mode truth table, frozen-profile lookup, path identity,
// accepted-path protection, lock/owner/rollback, one-time handshake consumption,
// candidate schema and atomic marker/verdict publication.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');
const childProcess = require('node:child_process');

const REPO = path.resolve(__dirname, '..');

const PROFILE_MAP_REL =
  'docs/refactor/element-pipeline/evidence/ER-010B/CAMPAIGN-AUTHORIZATION-03/NEW-CAMPAIGN-PROFILE-07/PROFILE-MAP-07.json';
const ACCEPTED_PATHS_REL =
  'docs/refactor/element-pipeline/evidence/ER-010B/IMPLEMENTATION-B-PREP-01/ACCEPTED-PATHS-PROTECTION-01.json';
const PROFILE_MAP_PATH = path.join(REPO, PROFILE_MAP_REL);
const ACCEPTED_PATHS_PATH = path.join(REPO, ACCEPTED_PATHS_REL);

const PROFILE_MAP_SHA256 = 'd51f36e80edc36e7ca7dad201bbaaadc82737450cb150bcdc74dad757a9218d2';
const ACCEPTED_PATHS_SHA256 = '9dc0140187451b2e320734e3698cfa6c37866056439ba4e08c2963a9f238099a';
const FROZEN_CAMPAIGN_ID = 'er010b-hc01-20261212-c07';
const VERDICT_SCHEMA = 'er010b-campaign-verdict/2';
const CANDIDATE_SCHEMA = 'er010b-run-candidate/1';
const PREFIX = '/private/tmp';
const TOKEN_RE = /^[0-9a-f]{64}$/;
const SOURCE_IDENTITY_SCHEMA = 'er010b-source-identity/1';
const SOURCE_IDENTITY_ROLES = new Set(['runtime', 'harness', 'supervisor', 'test']);
const SOURCE_STATUS_COMMAND =
  'git status --porcelain=v1 -z --untracked-files=all -- src e2e tests package.json package-lock.json pnpm-lock.yaml yarn.lock';
// Freeze16 successor pin. Historical Freeze01/Freeze15 artifacts remain
// immutable; this pin binds the P3/P4 runtime closure, the P5 writer/test
// correction, and the exact current scoped worktree status. Preflight itself is
// externally identified by the Freeze16 controller acceptance to avoid a cycle.
const SOURCE_IDENTITY_EXPECTED = Object.freeze({
  manifestPath: path.join(REPO,
    'docs/refactor/element-pipeline/evidence/ER-010B/CAMPAIGN-AUTHORIZATION-03',
    'SOURCE-IDENTITY-FREEZE-16/SOURCE-IDENTITY-MANIFEST-16.json'),
  expectedSha256: 'c184261bb62d65f9f9ca1990071a1f11b3c174f3566b1abff53a085e7e8015e7',
  expectedSizeBytes: 19733,
  expectedBranch: 'refactor/element-pipeline',
  expectedHead: '3995847ee681acd6396554c92ac69677ea1fdc21',
  expectedStatusBytes: 1263,
  expectedStatusSha256: 'e2709ac2a984723cbae512f2cc2c49b23aaab676474d4bfb89c0b1d729ed73ea',
});

const ER010B_KEYS = new Set([
  'ER010B_MODE',
  'ER010B_RUN_ID',
  'ER010B_CAMPAIGN_ID',
  'ER010B_PREFLIGHT_TOKEN',
  'ER010B_VALIDATE_ONLY',
]);

const DENIED_CHILD_VARS = new Set([
  'ER010A_COMPAT_REPRO',
  'AI_BROWSER_FULL_BASELINE',
  'AI_BROWSER_HIDDEN_WINDOW_DIAGNOSTIC',
  'ER010B_VALIDATE_ONLY',
  'ELECTRON_RUN_AS_NODE',
  'NODE_OPTIONS',
]);

const CHILD_ENV_ALLOWLIST = Object.freeze([
  'PATH',
  'HOME',
  'TMPDIR',
  'CI',
  'AI_BROWSER_NETWORK_CAPTURE',
  'AI_BROWSER_IDENTITY',
  'AI_BROWSER_USER_DATA',
  'AI_BROWSER_VIEW_PARTITION',
  'ER010B_MODE',
  'ER010B_RUN_ID',
  'ER010B_CAMPAIGN_ID',
  'ER010B_PREFLIGHT_TOKEN',
]);

class IsolationError extends Error {
  constructor(reason) {
    super(reason);
    this.name = 'IsolationError';
    this.reason = reason;
  }
}

function fail(reason) {
  throw new IsolationError(reason);
}

// ---------------------------------------------------------------------------
// hashing
// ---------------------------------------------------------------------------
function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function sha256Text(text) {
  return crypto.createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
}

function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = sortKeys(value[key]);
    return out;
  }
  return value;
}

function canonicalJson(value) {
  return JSON.stringify(sortKeys(value));
}

function withContentHash(payload) {
  const base = Object.assign({}, payload);
  delete base.content_sha256;
  const content_sha256 = sha256Text(canonicalJson(base));
  return Object.assign({}, base, { content_sha256 });
}

function verifyContentHash(payload) {
  if (!payload || typeof payload.content_sha256 !== 'string') return false;
  const base = Object.assign({}, payload);
  const observed = base.content_sha256;
  delete base.content_sha256;
  return sha256Text(canonicalJson(base)) === observed;
}

// ---------------------------------------------------------------------------
// frozen inputs
// ---------------------------------------------------------------------------
function loadJsonVerified(file, expectedSha) {
  if (!fs.existsSync(file)) fail('frozen input missing: ' + file);
  const actual = sha256File(file);
  if (actual !== expectedSha) fail('frozen input hash mismatch: ' + file);
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    fail('frozen input unparseable: ' + file);
  }
  return null;
}

function loadFrozenProfileMap() {
  const map = loadJsonVerified(PROFILE_MAP_PATH, PROFILE_MAP_SHA256);
  if (!map || map.schema !== 'er010b-frozen-profile-map-candidate/1') {
    fail('invalid frozen profile map schema');
  }
  if (map.campaign_id !== FROZEN_CAMPAIGN_ID) fail('frozen campaign id mismatch');
  if (!map.runs || !map.runs.run1 || !map.runs.run2) fail('frozen profile map incomplete');
  if (!map.campaign || typeof map.campaign !== 'object') fail('frozen campaign block missing');
  if (map.campaign.durability !== 'UNVERIFIED') fail('frozen campaign durability must be UNVERIFIED');
  for (const runId of ['run1', 'run2']) {
    const run = map.runs[runId];
    if (run.run_id !== runId) fail('frozen run id mismatch: ' + runId);
  }
  if (map.runs.run1.partition === map.runs.run2.partition) fail('frozen partitions not distinct');
  return map;
}

function loadAcceptedProtection() {
  const manifest = loadJsonVerified(ACCEPTED_PATHS_PATH, ACCEPTED_PATHS_SHA256);
  const fsPaths = [];
  const partitions = [];
  const projectPaths = [];
  const pushEntry = (entry) => {
    if (!entry || typeof entry.path !== 'string') return;
    if (entry.kind === 'session_partition_identifier') partitions.push(entry.path);
    else fsPaths.push(entry.path);
  };
  for (const entry of manifest.required_11_entries || []) pushEntry(entry);
  for (const entry of manifest.additional_filesystem_protection || []) pushEntry(entry);
  for (const entry of manifest.additional_project_evidence_files || []) {
    if (entry && typeof entry.path === 'string') projectPaths.push(path.resolve(REPO, entry.path));
  }
  if (!partitions.length) fail('accepted protection has no partition identifiers');
  return { fsPaths, partitions, projectPaths, manifest };
}

// ---------------------------------------------------------------------------
// source-identity manifest verification (Corrections 03/05/06/07/08/09)
// ---------------------------------------------------------------------------
//
// Built-in-only and fail-closed. Bytes are verified against the externally
// injected expected SHA-256/size *before* JSON parsing. Every manifest entry is
// resolved under `root`, checked by realpath containment, lstat regular/non-
// symlink, exact size and SHA-256. Branch, HEAD and the path-scoped Git status
// bytes/hash are compared to the injected issuance-time values. No raw
// filesystem or Git error text is ever returned.
function sourceIdentityFailure(reason) {
  return { ok: false, reason };
}

function verifySourceIdentityManifest(options) {
  const opts = options || {};
  const root = opts.root;
  const manifestPath = opts.manifestPath;
  const expectedSha256 = opts.expectedSha256;
  const expectedSizeBytes = opts.expectedSizeBytes;
  const expectedBranch = opts.expectedBranch;
  const expectedHead = opts.expectedHead;
  const expectedStatusSha256 = opts.expectedStatusSha256;
  const expectedStatusBytes = opts.expectedStatusBytes;
  if (typeof root !== 'string' || !root
    || typeof manifestPath !== 'string' || !manifestPath
    || typeof expectedSha256 !== 'string' || !TOKEN_RE.test(expectedSha256)
    || !Number.isInteger(expectedSizeBytes)
    || typeof expectedBranch !== 'string' || !expectedBranch
    || typeof expectedHead !== 'string' || !/^[0-9a-f]{40}$/.test(expectedHead)
    || typeof expectedStatusSha256 !== 'string' || !TOKEN_RE.test(expectedStatusSha256)
    || !Number.isInteger(expectedStatusBytes)) {
    return sourceIdentityFailure('SOURCE_IDENTITY_UNKNOWN');
  }
  try {
    let manifestStat;
    try {
      manifestStat = fs.lstatSync(manifestPath);
    } catch (e) {
      return sourceIdentityFailure(e && e.code === 'ENOENT' ? 'SOURCE_MANIFEST_MISSING' : 'SOURCE_IDENTITY_UNKNOWN');
    }
    if (manifestStat.isSymbolicLink() || !manifestStat.isFile()) {
      return sourceIdentityFailure('SOURCE_MANIFEST_SCHEMA_INVALID');
    }
    if (manifestStat.size !== expectedSizeBytes) return sourceIdentityFailure('SOURCE_MANIFEST_SIZE_MISMATCH');
    let manifestBytes;
    try { manifestBytes = fs.readFileSync(manifestPath); } catch (_) {
      return sourceIdentityFailure('SOURCE_IDENTITY_UNKNOWN');
    }
    const manifestSha256 = sha256File(manifestPath);
    if (manifestSha256 !== expectedSha256) return sourceIdentityFailure('SOURCE_MANIFEST_HASH_MISMATCH');

    let doc;
    try { doc = JSON.parse(manifestBytes.toString('utf8')); } catch (_) {
      return sourceIdentityFailure('SOURCE_MANIFEST_SCHEMA_INVALID');
    }
    if (!doc || doc.schema !== SOURCE_IDENTITY_SCHEMA) return sourceIdentityFailure('SOURCE_MANIFEST_SCHEMA_INVALID');
    if (typeof doc.worktree_root !== 'string' || path.resolve(doc.worktree_root) !== path.resolve(root)) {
      return sourceIdentityFailure('SOURCE_MANIFEST_SCHEMA_INVALID');
    }
    if (doc.git_status_command !== SOURCE_STATUS_COMMAND) return sourceIdentityFailure('SOURCE_MANIFEST_SCHEMA_INVALID');
    if (!Number.isInteger(doc.status_byte_count)
      || typeof doc.status_sha256 !== 'string' || !TOKEN_RE.test(doc.status_sha256)
      || typeof doc.branch !== 'string' || typeof doc.head !== 'string') {
      return sourceIdentityFailure('SOURCE_MANIFEST_SCHEMA_INVALID');
    }
    if (doc.status_byte_count !== expectedStatusBytes || doc.status_sha256 !== expectedStatusSha256) {
      return sourceIdentityFailure('SOURCE_STATUS_MISMATCH');
    }
    if (!Array.isArray(doc.entries) || doc.entries.length === 0) return sourceIdentityFailure('SOURCE_MANIFEST_SCHEMA_INVALID');

    const seen = new Set();
    let previous = null;
    for (const entry of doc.entries) {
      if (!entry || typeof entry !== 'object') return sourceIdentityFailure('SOURCE_MANIFEST_SCHEMA_INVALID');
      if (typeof entry.path !== 'string' || !entry.path || entry.path.startsWith('/')
        || entry.path.indexOf('\\') !== -1 || entry.path.split('/').includes('..')) {
        return sourceIdentityFailure('SOURCE_MANIFEST_SCHEMA_INVALID');
      }
      if (previous !== null && !(entry.path > previous)) return sourceIdentityFailure('SOURCE_MANIFEST_SCHEMA_INVALID');
      previous = entry.path;
      if (seen.has(entry.path)) return sourceIdentityFailure('SOURCE_MANIFEST_SCHEMA_INVALID');
      seen.add(entry.path);
      if (!SOURCE_IDENTITY_ROLES.has(entry.role)) return sourceIdentityFailure('SOURCE_MANIFEST_SCHEMA_INVALID');
      if (entry.file_type !== 'regular_file' || entry.symlink !== false) return sourceIdentityFailure('SOURCE_MANIFEST_SCHEMA_INVALID');
      if (!Number.isInteger(entry.size_bytes) || entry.size_bytes < 0) return sourceIdentityFailure('SOURCE_MANIFEST_SCHEMA_INVALID');
      if (typeof entry.sha256 !== 'string' || !TOKEN_RE.test(entry.sha256)) return sourceIdentityFailure('SOURCE_MANIFEST_SCHEMA_INVALID');
      if (!Number.isInteger(entry.mode)) return sourceIdentityFailure('SOURCE_MANIFEST_SCHEMA_INVALID');

      const abs = path.resolve(root, entry.path);
      let real;
      try { real = fs.realpathSync(abs); } catch (_) { return sourceIdentityFailure('SOURCE_ENTRY_MISSING'); }
      let realRoot;
      try { realRoot = fs.realpathSync(root); } catch (_) { return sourceIdentityFailure('SOURCE_IDENTITY_UNKNOWN'); }
      if (!isInsideOrEqual(realRoot, real)) return sourceIdentityFailure('SOURCE_ENTRY_REALPATH_OUTSIDE_ROOT');
      let st;
      try { st = fs.lstatSync(abs); } catch (_) { return sourceIdentityFailure('SOURCE_ENTRY_MISSING'); }
      if (st.isSymbolicLink()) return sourceIdentityFailure('SOURCE_ENTRY_SYMLINK');
      if (!st.isFile()) return sourceIdentityFailure('SOURCE_ENTRY_NOT_REGULAR');
      if (st.size !== entry.size_bytes) return sourceIdentityFailure('SOURCE_ENTRY_SIZE_MISMATCH');
      if (sha256File(abs) !== entry.sha256) return sourceIdentityFailure('SOURCE_ENTRY_HASH_MISMATCH');
    }

    const git = typeof opts.git === 'function'
      ? opts.git
      : (args) => childProcess.execFileSync('git', args, { cwd: root });
    const branch = String(git(['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
    if (branch !== expectedBranch) return sourceIdentityFailure('SOURCE_BRANCH_MISMATCH');
    const head = String(git(['rev-parse', 'HEAD'])).trim();
    if (head !== expectedHead) return sourceIdentityFailure('SOURCE_HEAD_MISMATCH');
    const statusRaw = git(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--',
      'src', 'e2e', 'tests', 'package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock']);
    const statusBytes = Buffer.isBuffer(statusRaw) ? statusRaw : Buffer.from(String(statusRaw), 'utf8');
    if (statusBytes.length !== expectedStatusBytes) return sourceIdentityFailure('SOURCE_STATUS_MISMATCH');
    const statusSha256 = crypto.createHash('sha256').update(statusBytes).digest('hex');
    if (statusSha256 !== expectedStatusSha256) return sourceIdentityFailure('SOURCE_STATUS_MISMATCH');

    return {
      ok: true,
      reason: null,
      manifest_sha256: manifestSha256,
      manifest_size_bytes: manifestStat.size,
      entries_verified: doc.entries.length,
      entries_total: doc.entries.length,
      source_status_sha256: statusSha256,
      branch,
      head,
    };
  } catch (_) {
    return sourceIdentityFailure('SOURCE_IDENTITY_UNKNOWN');
  }
}

// ---------------------------------------------------------------------------
// mode truth table (§13.1)
// ---------------------------------------------------------------------------
function resolveMode(env, frozenCampaignId) {
  const has = (key) => Object.prototype.hasOwnProperty.call(env, key);
  const campaignId = frozenCampaignId || FROZEN_CAMPAIGN_ID;

  for (const key of Object.keys(env)) {
    if (key.startsWith('ER010B_') && !ER010B_KEYS.has(key)) fail('unknown ER010B selector');
  }
  if (has('ER010B_VALIDATE_ONLY') && env.ER010B_VALIDATE_ONLY !== '1') fail('invalid validate-only');
  if (has('ER010B_MODE') && env.ER010B_MODE !== '1') fail('invalid ER010B_MODE');

  if (has('ER010B_MODE')) {
    if (!has('ER010B_RUN_ID') || (env.ER010B_RUN_ID !== 'run1' && env.ER010B_RUN_ID !== 'run2')) {
      fail('invalid run id');
    }
    if (!has('ER010B_CAMPAIGN_ID') || env.ER010B_CAMPAIGN_ID !== campaignId) fail('invalid campaign id');
    if (has('ER010A_COMPAT_REPRO') || has('AI_BROWSER_HIDDEN_WINDOW_DIAGNOSTIC') || has('AI_BROWSER_FULL_BASELINE')) {
      fail('conflicting selector');
    }
    if (env.ER010B_VALIDATE_ONLY === '1') {
      if (has('ER010B_PREFLIGHT_TOKEN') && !TOKEN_RE.test(env.ER010B_PREFLIGHT_TOKEN)) fail('invalid preflight token');
      return { kind: 'validate-only', runId: env.ER010B_RUN_ID, campaignId: env.ER010B_CAMPAIGN_ID };
    }
    if (!has('ER010B_PREFLIGHT_TOKEN') || !TOKEN_RE.test(env.ER010B_PREFLIGHT_TOKEN)) {
      fail('preflight handshake failed');
    }
    return {
      kind: 'isolated',
      runId: env.ER010B_RUN_ID,
      campaignId: env.ER010B_CAMPAIGN_ID,
      token: env.ER010B_PREFLIGHT_TOKEN,
    };
  }

  for (const key of ['ER010B_RUN_ID', 'ER010B_CAMPAIGN_ID', 'ER010B_PREFLIGHT_TOKEN', 'ER010B_VALIDATE_ONLY']) {
    if (has(key)) fail('ER010B selector without MODE');
  }

  if (has('ER010A_COMPAT_REPRO')) {
    if (env.ER010A_COMPAT_REPRO !== '1') fail('invalid compat selector');
    if (env.AI_BROWSER_FULL_BASELINE !== '1') fail('conflicting selector');
    if (has('AI_BROWSER_HIDDEN_WINDOW_DIAGNOSTIC')) fail('conflicting selector');
    return { kind: 'compat', runId: null, campaignId: null };
  }

  if (has('AI_BROWSER_HIDDEN_WINDOW_DIAGNOSTIC')) {
    if (env.AI_BROWSER_HIDDEN_WINDOW_DIAGNOSTIC !== '1') fail('invalid diagnostic selector');
    if (env.AI_BROWSER_FULL_BASELINE !== undefined) fail('conflicting selector');
    return { kind: 'diagnostic', runId: null, campaignId: null };
  }

  fail('no write mode');
  return null;
}

// ---------------------------------------------------------------------------
// trusted-event probe policy
// ---------------------------------------------------------------------------
// Single fail-closed decision shared by the measurement harness. Actual
// measurement modes (compat, isolated) require the main-document capture-phase
// probe; diagnostic installs its own inline probe and validate-only exits before
// Electron, so both must stay disabled here.
function trustedEventProbeEnabled(kind) {
  if (kind === 'compat' || kind === 'isolated') return true;
  if (kind === 'diagnostic' || kind === 'validate-only') return false;
  fail('unknown startup kind');
}

// ---------------------------------------------------------------------------
// path identity (§13.4)
// ---------------------------------------------------------------------------
function assertProfilePathShape(p) {
  if (typeof p !== 'string' || p.length === 0) fail('profile path must be a non-empty string');
  if (!p.startsWith('/')) fail('profile path must be absolute: ' + p);
  if (!/^[\x00-\x7F]*$/.test(p)) fail('profile path must be ASCII: ' + p);
  if (p.split('/').includes('..')) fail('profile path must not contain ..: ' + p);
  if (p === PREFIX || !p.startsWith(PREFIX + '/')) fail('profile path must be beneath /private/tmp: ' + p);
  if (path.resolve(p) !== p) fail('profile path is not normalized: ' + p);
}

function canonicalize(p) {
  assertProfilePathShape(p);
  const parts = p.split('/').filter(Boolean);
  let cur = '/';
  let deepestExisting = '/';
  for (const part of parts) {
    cur = path.join(cur, part);
    let st;
    try {
      st = fs.lstatSync(cur);
    } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') break;
      fail('unresolvable path component: ' + cur);
    }
    if (st.isSymbolicLink()) fail('symlink component rejected: ' + cur);
    deepestExisting = cur;
  }
  let real;
  try {
    real = fs.realpathSync.native(deepestExisting);
  } catch (e) {
    fail('unresolvable real path: ' + deepestExisting);
  }
  const remainder = p.slice(deepestExisting.length);
  const canon = path.normalize(real + remainder);
  if (canon.normalize('NFC') !== canon) fail('NFC change rejected: ' + p);
  return canon;
}

function isInsideOrEqual(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function caseFold(a, b) {
  return a !== b && a.toLowerCase() === b.toLowerCase();
}

function lstatOrNull(p) {
  try {
    return fs.lstatSync(p);
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null;
    fail('lstat failed: ' + p);
  }
  return null;
}

function assertProfilesDistinct(map) {
  const run1 = map.runs.run1;
  const run2 = map.runs.run2;
  const fields = ['root', 'userData', 'partition', 'metrics', 'log', 'commands', 'candidate', 'marker', 'preflight', 'run_lock'];
  for (const field of fields) {
    if (field === 'partition') {
      if (run1.partition === run2.partition) fail('duplicate run1/run2 partition');
      continue;
    }
    const a = canonicalize(run1[field]);
    const b = canonicalize(run2[field]);
    if (a === b) fail('duplicate run1/run2 path: ' + field);
    if (caseFold(a, b)) fail('case-fold path ambiguity: ' + field);
    if (isInsideOrEqual(a, b) || isInsideOrEqual(b, a)) fail('run1/run2 containment: ' + field);
  }
  // run locks must be siblings, never inside a run root, and vice versa
  for (const runId of ['run1', 'run2']) {
    const root = canonicalize(map.runs[runId].root);
    const lock = canonicalize(map.runs[runId].run_lock);
    if (isInsideOrEqual(root, lock) || isInsideOrEqual(lock, root)) fail('run lock/root overlap: ' + runId);
  }
  const campaignLock = canonicalize(map.campaign.lock);
  const campaignStart = canonicalize(map.campaign.start_reservation);
  const provisional = canonicalize(map.campaign.provisional_verdict);
  const terminal = canonicalize(map.campaign.terminal_verdict);
  const campaignPaths = [campaignLock, campaignStart, provisional, terminal];
  for (const runId of ['run1', 'run2']) {
    for (const field of ['root', 'run_lock']) {
      const p = canonicalize(map.runs[runId][field]);
      for (const c of campaignPaths) {
        if (p === c || isInsideOrEqual(p, c) || isInsideOrEqual(c, p)) {
          fail('campaign path overlaps ' + runId + '/' + field);
        }
      }
    }
  }
  for (let i = 0; i < campaignPaths.length; i++) {
    for (let j = i + 1; j < campaignPaths.length; j++) {
      if (campaignPaths[i] === campaignPaths[j]) fail('duplicate campaign path');
    }
  }
}

function assertPartition(p, label) {
  if (typeof p !== 'string' || p.length === 0) fail('partition missing: ' + label);
  if (p.startsWith('persist:')) fail('persist partition rejected: ' + label);
}

function assertNoProtectedCollision(map, protection) {
  const protectedFs = protection.fsPaths.map((p) => canonicalize(p));
  const candidatePaths = [];
  for (const runId of ['run1', 'run2']) {
    const run = map.runs[runId];
    for (const field of ['root', 'userData', 'metrics', 'log', 'commands', 'candidate', 'marker', 'preflight', 'run_lock']) {
      candidatePaths.push({ label: runId + '/' + field, path: canonicalize(run[field]) });
    }
  }
  candidatePaths.push({ label: 'campaign/lock', path: canonicalize(map.campaign.lock) });
  candidatePaths.push({ label: 'campaign/start', path: canonicalize(map.campaign.start_reservation) });
  candidatePaths.push({ label: 'campaign/provisional', path: canonicalize(map.campaign.provisional_verdict) });
  candidatePaths.push({ label: 'campaign/terminal', path: canonicalize(map.campaign.terminal_verdict) });

  for (const candidate of candidatePaths) {
    for (const protectedPath of protectedFs) {
      if (candidate.path === protectedPath) fail('profile path equals accepted path: ' + candidate.label);
      if (caseFold(candidate.path, protectedPath)) fail('case-fold accepted-path ambiguity: ' + candidate.label);
      if (isInsideOrEqual(protectedPath, candidate.path) || isInsideOrEqual(candidate.path, protectedPath)) {
        fail('profile path overlaps accepted path: ' + candidate.label);
      }
    }
    for (const projectPath of protection.projectPaths) {
      if (isInsideOrEqual(projectPath, candidate.path) || isInsideOrEqual(candidate.path, projectPath)) {
        fail('profile path overlaps project evidence: ' + candidate.label);
      }
    }
  }

  const candidatePartitions = [map.runs.run1.partition, map.runs.run2.partition];
  for (const partition of candidatePartitions) {
    assertPartition(partition, 'profile');
    for (const protectedPartition of protection.partitions) {
      if (partition === protectedPartition) fail('partition equals accepted ER-010A partition');
    }
  }
}

function assertOutputAbsent(run) {
  for (const field of ['metrics', 'log', 'commands', 'candidate', 'marker', 'preflight']) {
    if (lstatOrNull(run[field])) fail('output already exists: ' + field);
  }
  if (lstatOrNull(run.root)) fail('run root already exists');
  if (lstatOrNull(run.run_lock)) fail('run lock already exists');
  const userData = lstatOrNull(run.userData);
  if (userData) {
    if (!userData.isDirectory()) fail('userData exists and is not a directory');
    const entries = fs.readdirSync(run.userData);
    if (entries.length) fail('userData directory is not empty');
  }
}

function assertCampaignPathsAbsent(map) {
  if (lstatOrNull(map.campaign.lock)) fail('campaign lock exists');
  if (lstatOrNull(map.campaign.start_reservation)) fail('campaign start reservation exists');
  if (lstatOrNull(map.campaign.provisional_verdict)) fail('campaign provisional verdict exists');
  if (lstatOrNull(map.campaign.terminal_verdict)) fail('campaign terminal verdict exists');
}

function assertParentDirectory(p, label) {
  const parent = path.dirname(p);
  const st = lstatOrNull(parent);
  if (!st) fail('missing parent directory: ' + label);
  if (!st.isDirectory()) fail('parent is not a directory: ' + label);
  if (st.isSymbolicLink()) fail('parent is a symlink: ' + label);
}

// ---------------------------------------------------------------------------
// full preflight (supervisor startup + child read-only)
// ---------------------------------------------------------------------------
function validateCampaignStartup(map, protection) {
  const runIds = ['run1', 'run2'];
  for (const runId of runIds) {
    const run = map.runs[runId];
    for (const field of ['root', 'userData', 'metrics', 'log', 'commands', 'candidate', 'marker', 'preflight', 'run_lock']) {
      canonicalize(run[field]);
    }
    assertPartition(run.partition, runId);
    assertOutputAbsent(run);
    assertParentDirectory(run.root, runId + '/root');
  }
  assertProfilesDistinct(map);
  assertNoProtectedCollision(map, protection);
  assertCampaignPathsAbsent(map);
}

function validateChildIsolated(run, map, protection) {
  for (const field of ['root', 'userData', 'metrics', 'log', 'commands', 'candidate', 'marker', 'preflight', 'run_lock']) {
    canonicalize(run[field]);
  }
  assertPartition(run.partition, run.run_id);
  assertNoProtectedCollision(map, protection);
  const root = lstatOrNull(run.root);
  if (!root || !root.isDirectory()) fail('frozen run root missing or not a directory');
  if (lstatOrNull(run.userData)) fail('userData already exists before child start');
  for (const field of ['metrics', 'log', 'commands', 'candidate', 'marker']) {
    if (lstatOrNull(run[field])) fail('output already exists: ' + field);
  }
  return { root };
}

function runValidateOnly(env, map, protection) {
  const runId = env.ER010B_RUN_ID;
  if (runId !== 'run1' && runId !== 'run2') fail('invalid run id');
  const run = map.runs[runId];
  if (env.AI_BROWSER_USER_DATA !== undefined && env.AI_BROWSER_USER_DATA !== run.userData) {
    fail('validate-only userData mismatch');
  }
  if (env.AI_BROWSER_VIEW_PARTITION !== undefined && env.AI_BROWSER_VIEW_PARTITION !== run.partition) {
    fail('validate-only partition mismatch');
  }
  if (env.AI_BROWSER_VIEW_PARTITION !== undefined && env.AI_BROWSER_VIEW_PARTITION.startsWith('persist:')) {
    fail('persist partition rejected');
  }
  validateCampaignStartup(map, protection);
  return { runId, campaignId: map.campaign_id, profile: run };
}

// ---------------------------------------------------------------------------
// locks / owner manifests (§13.8)
// ---------------------------------------------------------------------------
function fsyncDir(dir) {
  const fd = fs.openSync(dir, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    try { fs.closeSync(fd); } catch (_) { /* close failure after fsync is not fatal */ }
  }
}

function tryCloseNoThrow(fd) {
  try { fs.closeSync(fd); } catch (_) { /* best effort after an earlier failure */ }
}

// The only low-level raw write in the two runtime modules. fs.writeSync may
// accept fewer bytes than requested without throwing, so every caller that
// treats a non-throwing write as complete must go through this loop. Zero,
// negative, non-integer or overlarge progress throws immediately; no fsync,
// rename, publication or confirmation may follow an incomplete write.
function writeAllSync(fd, data) {
  const buffer = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
  const total = buffer.length;
  let offset = 0;
  while (offset < total) {
    const remaining = total - offset;
    const written = fs.writeSync(fd, buffer, offset, remaining, null);
    if (!Number.isInteger(written) || written <= 0 || written > remaining) {
      const err = new Error('write-incomplete');
      err.stage = 'write';
      err.code = 'EWRITEINCOMPLETE';
      err.offset = offset;
      throw err;
    }
    offset += written;
  }
  return offset;
}

// Write -> file fsync -> checked close -> parent fsync. Every stage is surfaced; a
// failed close is never swallowed and prevents any later rename/publication.
function writeFileChecked(file, text, mode, label) {
  let fd;
  try {
    fd = fs.openSync(file, 'wx', mode || 0o600);
  } catch (e) {
    const err = new Error(label + '-open-failed');
    err.stage = 'open';
    err.code = e.code;
    throw err;
  }
  try {
    writeAllSync(fd, text);
  } catch (e) {
    tryCloseNoThrow(fd);
    const err = new Error(label + '-write-failed');
    err.stage = 'write';
    throw err;
  }
  try {
    fs.fsyncSync(fd);
  } catch (e) {
    tryCloseNoThrow(fd);
    const err = new Error(label + '-file-fsync-failed');
    err.stage = 'file-fsync';
    throw err;
  }
  try {
    fs.closeSync(fd);
  } catch (e) {
    const err = new Error(label + '-close-failed');
    err.stage = 'close';
    throw err;
  }
  try {
    fsyncDir(path.dirname(file));
  } catch (e) {
    const err = new Error(label + '-parent-fsync-failed');
    err.stage = 'parent-fsync';
    throw err;
  }
}

function acquireLockDir(lockDir) {
  try {
    fs.mkdirSync(lockDir);
  } catch (e) {
    if (e.code === 'EEXIST') fail('lock held');
    fail('lock mkdir failed: ' + e.code);
  }
  const st = fs.lstatSync(lockDir);
  return { dev: st.dev, ino: st.ino };
}

function processStartTime(pid) {
  try {
    const out = require('node:child_process').execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8' });
    return out.trim();
  } catch (_) {
    return 'UNKNOWN';
  }
}

function writeOwnerManifest(lockDir, ownerPath, record) {
  let fd;
  try {
    fd = fs.openSync(ownerPath, 'wx', 0o600);
  } catch (e) {
    const err = new Error('owner-open-failed');
    err.stage = 'open';
    err.code = e.code;
    err.ownerFile = null;
    err.lockDir = lockDir;
    throw err;
  }
  let ownerFile = null;
  try {
    const fst = fs.fstatSync(fd);
    ownerFile = { dev: fst.dev, ino: fst.ino };
  } catch (e) {
    tryCloseNoThrow(fd);
    const err = new Error('owner-fstat-failed');
    err.stage = 'fstat';
    err.ownerFile = null;
    err.lockDir = lockDir;
    throw err;
  }
  try {
    writeAllSync(fd, JSON.stringify(record));
  } catch (e) {
    tryCloseNoThrow(fd);
    const err = new Error('owner-write-failed');
    err.stage = 'write';
    err.ownerFile = ownerFile;
    err.lockDir = lockDir;
    throw err;
  }
  try {
    fs.fsyncSync(fd);
  } catch (e) {
    tryCloseNoThrow(fd);
    const err = new Error('owner-file-fsync-failed');
    err.stage = 'file-fsync';
    err.ownerFile = ownerFile;
    err.lockDir = lockDir;
    throw err;
  }
  try {
    fs.closeSync(fd);
  } catch (e) {
    const err = new Error('owner-close-failed');
    err.stage = 'close';
    err.ownerFile = ownerFile;
    err.lockDir = lockDir;
    throw err;
  }
  try {
    fsyncDir(lockDir);
  } catch (e) {
    const err = new Error('owner-parent-fsync-failed');
    err.stage = 'parent-fsync';
    err.ownerFile = ownerFile;
    err.lockDir = lockDir;
    throw err;
  }
  return ownerFile;
}

function readOwnerManifest(ownerPath) {
  try {
    const raw = fs.readFileSync(ownerPath, 'utf8');
    return JSON.parse(raw);
  } catch (_) {
    return null;
  }
}

function releaseOwnedDir(lockDir, ownerPath, token, expected) {
  let dirStat;
  try { dirStat = lstatOrNull(lockDir); } catch (_) { return 'release-failed'; }
  if (!dirStat) return 'released';
  if (dirStat.isSymbolicLink()) return 'release-failed';
  if (!expected || !expected.lockDir) return 'release-failed';
  if (dirStat.dev !== expected.lockDir.dev || dirStat.ino !== expected.lockDir.ino) return 'release-failed';

  let ownerStat;
  try { ownerStat = lstatOrNull(ownerPath); } catch (_) { return 'release-failed'; }
  if (!ownerStat || ownerStat.isSymbolicLink()) return 'release-failed';
  if (!expected.ownerFile) return 'release-failed';
  if (ownerStat.dev !== expected.ownerFile.dev || ownerStat.ino !== expected.ownerFile.ino) return 'release-failed';

  const manifest = readOwnerManifest(ownerPath);
  if (!manifest || manifest.owner_token !== token) return 'release-failed';

  try {
    fs.unlinkSync(ownerPath);
  } catch (_) {
    return 'release-failed';
  }

  // Re-validate the owned lock directory immediately before the destructive rmdir.
  let preRmdir;
  try { preRmdir = lstatOrNull(lockDir); } catch (_) { return 'release-failed'; }
  if (!preRmdir || preRmdir.isSymbolicLink()) return 'release-failed';
  if (preRmdir.dev !== expected.lockDir.dev || preRmdir.ino !== expected.lockDir.ino) return 'release-failed';

  try {
    fs.rmdirSync(lockDir);
  } catch (_) {
    return 'release-failed';
  }
  let finalStat;
  try { finalStat = lstatOrNull(lockDir); } catch (_) { return 'release-failed'; }
  return finalStat === null ? 'released' : 'release-failed';
}

function rollbackRunLock(lockDir, ownerPath, expected) {
  let dirStat;
  try { dirStat = lstatOrNull(lockDir); } catch (_) { return 'rollback-unverified'; }
  if (!dirStat) return 'released';
  if (!expected || !expected.lockDir) return 'rollback-unverified';
  if (dirStat.isSymbolicLink()) return 'rollback-unverified';
  if (dirStat.dev !== expected.lockDir.dev || dirStat.ino !== expected.lockDir.ino) return 'rollback-unverified';

  let ownerAbsent = false;
  let ownerRemovable = false;
  let ownerStat;
  try { ownerStat = lstatOrNull(ownerPath); } catch (_) { return 'rollback-unverified'; }
  if (!ownerStat) {
    ownerAbsent = true;
  } else {
    if (!expected.ownerFile) return 'rollback-unverified';
    if (ownerStat.isSymbolicLink()) return 'rollback-unverified';
    if (ownerStat.dev !== expected.ownerFile.dev || ownerStat.ino !== expected.ownerFile.ino) {
      return 'rollback-unverified';
    }
    ownerRemovable = true;
  }

  if (ownerRemovable) {
    try {
      fs.unlinkSync(ownerPath);
    } catch (_) {
      return 'rollback-unverified';
    }
  } else if (!ownerAbsent) {
    return 'rollback-unverified';
  }

  // Re-validate the owned lock directory immediately before the destructive rmdir.
  let preRmdir;
  try { preRmdir = lstatOrNull(lockDir); } catch (_) { return 'rollback-unverified'; }
  if (!preRmdir || preRmdir.isSymbolicLink()) return 'rollback-unverified';
  if (preRmdir.dev !== expected.lockDir.dev || preRmdir.ino !== expected.lockDir.ino) return 'rollback-unverified';

  try {
    fs.rmdirSync(lockDir);
  } catch (_) {
    return 'rollback-unverified';
  }
  let finalStat;
  try { finalStat = lstatOrNull(lockDir); } catch (_) { return 'rollback-unverified'; }
  return finalStat === null ? 'released-by-rollback' : 'rollback-unverified';
}

function verifyOwnedDir(lockDir, ownerPath, token, expected) {
  const dirStat = lstatOrNull(lockDir);
  if (!dirStat || dirStat.isSymbolicLink()) return false;
  if (expected && expected.lockDir && (dirStat.dev !== expected.lockDir.dev || dirStat.ino !== expected.lockDir.ino)) {
    return false;
  }
  const ownerStat = lstatOrNull(ownerPath);
  if (!ownerStat) return false;
  if (expected && expected.ownerFile && (ownerStat.dev !== expected.ownerFile.dev || ownerStat.ino !== expected.ownerFile.ino)) {
    return false;
  }
  const manifest = readOwnerManifest(ownerPath);
  return !!manifest && manifest.owner_token === token;
}

// ---------------------------------------------------------------------------
// handshake / nonce (§13.1)
// ---------------------------------------------------------------------------
function newNonce() {
  return crypto.randomBytes(32).toString('hex');
}

function writeHandshake(run, payload) {
  writeFileChecked(run.preflight, JSON.stringify(payload), 0o600, 'handshake');
}

function consumedHandshakePath(run, nonce) {
  return path.join(path.dirname(run.preflight), 'ER010B-PREFLIGHT.consumed-' + nonce + '.json');
}

function verifyAndConsumeHandshake(env, map) {
  const runId = env.ER010B_RUN_ID;
  if (runId !== 'run1' && runId !== 'run2') fail('invalid run id');
  const run = map.runs[runId];
  const token = env.ER010B_PREFLIGHT_TOKEN;
  if (!token || !TOKEN_RE.test(token)) fail('preflight handshake failed');

  const rootStat = lstatOrNull(run.root);
  if (!rootStat || !rootStat.isDirectory()) fail('preflight handshake failed');
  if (!isInsideOrEqual(run.root, run.preflight)) fail('preflight handshake failed');

  const lstat = lstatOrNull(run.preflight);
  if (!lstat || !lstat.isFile()) fail('preflight handshake failed');

  let payload;
  try {
    payload = JSON.parse(fs.readFileSync(run.preflight, 'utf8'));
  } catch (_) {
    fail('preflight handshake failed');
  }
  if (!payload || payload.schema !== 'er010b-preflight/1') fail('preflight handshake failed');
  if (env.ER010B_CAMPAIGN_ID !== payload.campaign_id || payload.campaign_id !== map.campaign_id) {
    fail('preflight handshake failed');
  }
  if (payload.run_id !== runId) fail('preflight handshake failed');
  if (payload.profile !== runId) fail('preflight handshake failed');
  if (payload.run_root !== run.root) fail('preflight handshake failed');
  if (payload.run_lock !== run.run_lock) fail('preflight handshake failed');
  if (payload.nonce !== token) fail('preflight handshake failed');

  const consumed = consumedHandshakePath(run, token);
  try {
    fs.renameSync(run.preflight, consumed);
  } catch (e) {
    fail('preflight handshake failed');
  }
  return {
    runProfile: run,
    consumedPath: consumed,
    nonceHash: sha256Text(token),
    supervisorPid: payload.supervisor_pid,
  };
}

// ---------------------------------------------------------------------------
// candidate record (§13.11)
// ---------------------------------------------------------------------------
function buildCandidate(payload) {
  const record = Object.assign({
    schema: CANDIDATE_SCHEMA,
    mode: 'isolated',
    status: 'finished',
  }, payload);
  return record;
}

function validateCandidate(record, expected) {
  if (!record || record.schema !== CANDIDATE_SCHEMA) fail('candidate schema invalid');
  if (record.mode !== 'isolated') fail('candidate mode invalid');
  if (record.status !== 'finished') fail('candidate status invalid');
  for (const field of ['run_id', 'campaign_id', 'profile', 'metrics', 'log', 'commands', 'candidate']) {
    if (typeof record[field] !== 'string' || !record[field]) fail('candidate field missing: ' + field);
  }
  if (record.run_id !== expected.run_id) fail('candidate run id mismatch');
  if (record.campaign_id !== expected.campaign_id) fail('candidate campaign id mismatch');
  if (record.profile !== expected.profile) fail('candidate profile mismatch');
  if (record.metrics !== expected.metrics || record.log !== expected.log || record.commands !== expected.commands) {
    fail('candidate output path mismatch');
  }
  for (const field of ['metrics_sha256', 'log_sha256', 'commands_sha256', 'nonce_sha256']) {
    if (typeof record[field] !== 'string' || !/^[0-9a-f]{64}$/.test(record[field])) {
      fail('candidate hash invalid: ' + field);
    }
  }
  for (const field of ['metrics_count', 'log_count', 'commands_count', 'invalid_target_count']) {
    if (typeof record[field] !== 'number' || !Number.isFinite(record[field]) || record[field] < 0) {
      fail('candidate count invalid: ' + field);
    }
  }
  if (record.metrics_count !== 1) fail('candidate metrics count invalid');
  if (record.invalid_target_count !== 0) fail('candidate invalid-target count invalid');
  if (!record.cells || typeof record.cells !== 'object' || Object.keys(record.cells).length < 6) {
    fail('candidate cells invalid');
  }
  for (const cell of Object.keys(record.cells)) {
    const value = record.cells[cell];
    if (!value || typeof value !== 'object') fail('candidate cell invalid: ' + cell);
    if (value.status !== 'VALID') fail('candidate cell not valid: ' + cell);
    if (!(value.warm_valid_count >= 30)) fail('candidate cell warm count invalid: ' + cell);
  }
  if (!record.gate_markers || typeof record.gate_markers !== 'object') fail('candidate gate markers missing');
  for (const gate of ['S2-ax-target', 'S4-axf-target', 'S8-keep-target', 'S10-dup-target']) {
    if (record.gate_markers[gate] !== 'PASS') fail('candidate gate not PASS: ' + gate);
  }
  if (!record.command_evidence || record.command_evidence.reconciled !== true) {
    fail('candidate command evidence not reconciled');
  }
  if (!record.accepted_hashes || typeof record.accepted_hashes !== 'object') fail('candidate accepted hashes missing');
  if (record.accepted_hashes.equal !== true) fail('candidate accepted-hash result not empty');
  if (typeof record.accepted_hashes.before_file !== 'string' || typeof record.accepted_hashes.after_file !== 'string') {
    fail('candidate accepted-hash files missing');
  }
  if (!record.env_profile || typeof record.env_profile !== 'object') fail('candidate env/profile summary missing');
  if (record.env_profile.nonce_sha256 !== record.nonce_sha256) fail('candidate env/profile nonce mismatch');
}

function writeCandidateAtomic(root, candidatePath, record) {
  if (!isInsideOrEqual(root, candidatePath)) fail('candidate outside root');
  const temp = candidatePath + '.tmp-' + crypto.randomBytes(8).toString('hex');
  writeFileChecked(temp, JSON.stringify(record, null, 2), 0o600, 'candidate');
  fs.renameSync(temp, candidatePath);
  return candidatePath;
}

// ---------------------------------------------------------------------------
// marker (§13.13)
// ---------------------------------------------------------------------------
function buildMarker(payload) {
  // These protocol fields are invariants, not caller-provided metadata. Apply
  // them last so a raw supervisor payload (or conflicting caller value) cannot
  // omit or override the marker's fixed publication/durability statement.
  return withContentHash(Object.assign({}, payload, {
    durability: 'UNVERIFIED',
    publication: 'atomic-rename',
    release_state_at_publication: 'pending',
  }));
}

function validateMarker(record) {
  if (!record || record.publication !== 'atomic-rename') fail('marker publication invalid');
  if (record.durability !== 'UNVERIFIED') fail('marker durability invalid');
  if (record.release_state_at_publication !== 'pending') fail('marker release snapshot invalid');
  if (!verifyContentHash(record)) fail('marker content hash mismatch');
  return true;
}

function publishMarkerAtomic(root, markerPath, payload, ownerToken) {
  if (!isInsideOrEqual(root, markerPath)) fail('marker outside root');
  // Production callers pass a raw evidence payload. Always construct and
  // validate the same canonical marker shape used by the explicit builder.
  const record = buildMarker(payload);
  validateMarker(record);
  const temp = path.join(root, 'ER010B-COMPLETE.tmp-' + ownerToken);
  writeFileChecked(temp, JSON.stringify(record, null, 2), 0o600, 'marker');
  fs.renameSync(temp, markerPath);
  // The temp entry was synced by writeFileChecked, but rename changes the
  // directory entry again. Persist the final marker name before confirming
  // publication to the caller.
  try {
    fsyncDir(root);
  } catch (_) {
    const err = new Error('marker-rename-parent-fsync-failed');
    err.stage = 'rename-parent-fsync';
    throw err;
  }
  return record;
}

// ---------------------------------------------------------------------------
// campaign verdict (§13.16)
// ---------------------------------------------------------------------------
function buildVerdict(payload) {
  // Schema and durability are protocol invariants, not caller-controlled data.
  return withContentHash(Object.assign({}, payload, {
    schema: VERDICT_SCHEMA,
    durability: 'UNVERIFIED',
  }));
}

function assertRunSlot(slot, terminal) {
  if (!slot || typeof slot !== 'object') fail('verdict run slot missing');
  if (slot.run_id !== 'run1' && slot.run_id !== 'run2') fail('verdict run slot id invalid');
  const runState = slot.run_state;
  const lockState = slot.run_lock_state;
  if (!['passed', 'failed', 'not-started'].includes(runState)) fail('verdict run_state invalid');
  if (!['not-acquired', 'released', 'released-by-rollback', 'rollback-unverified', 'release-failed', 'unknown'].includes(lockState)) {
    fail('verdict run_lock_state invalid');
  }
  if (!(slot.marker === null || typeof slot.marker === 'string')) fail('verdict marker invalid');
  if (!(slot.marker_sha256 === null || (typeof slot.marker_sha256 === 'string' && /^[0-9a-f]{64}$/.test(slot.marker_sha256)))) {
    fail('verdict marker hash invalid');
  }
  if (!(slot.run_reason === null || typeof slot.run_reason === 'string')) fail('verdict run_reason invalid');
  if (slot.performance_state !== undefined
    && !['PASS', 'FAIL', 'INCONCLUSIVE'].includes(slot.performance_state)) {
    fail('verdict performance_state invalid');
  }
  if (runState === 'not-started') {
    if (slot.marker !== null || slot.marker_sha256 !== null) fail('not-started run must not carry a marker');
  }
  if (runState === 'passed') {
    if (typeof slot.marker !== 'string' || !slot.marker) fail('passed run must carry a marker');
    if (typeof slot.marker_sha256 !== 'string') fail('passed run must carry a marker hash');
    if (lockState !== 'released') fail('passed run must have a released lock');
    if (slot.run_reason !== null) fail('passed run must not carry a reason');
  }
  if (runState === 'failed') {
    if (typeof slot.run_reason !== 'string' || !slot.run_reason) fail('failed run must carry a reason');
    if (lockState === 'not-acquired') fail('failed run cannot be not-acquired');
  }
  if (terminal && lockState === 'unknown') fail('terminal verdict cannot carry unknown run lock');
}

function validateVerdict(record) {
  if (!record || record.schema !== VERDICT_SCHEMA) fail('verdict schema invalid');
  if (!['PROVISIONAL', 'VALID', 'INVALID'].includes(record.state)) fail('verdict state invalid');
  if (record.durability !== 'UNVERIFIED') fail('verdict durability invalid');
  if (typeof record.campaign_id !== 'string' || !record.campaign_id) fail('verdict campaign_id invalid');
  if (typeof record.start_reservation !== 'string' || !record.start_reservation) fail('verdict start_reservation invalid');
  if (typeof record.created_at !== 'string' || !record.created_at) fail('verdict created_at invalid');
  if (typeof record.reason !== 'string') fail('verdict reason invalid');
  if (!['VALID', 'INVALID'].includes(record.candidate_state)) fail('verdict candidate_state invalid');
  if (!['pending', 'released'].includes(record.release_state)) fail('verdict release_state invalid');
  if (!['provisional-file', 'atomic-rename'].includes(record.publication)) fail('verdict publication invalid');
  if (!verifyContentHash(record)) fail('verdict content hash mismatch');
  const startStates = ['confirmed', 'absent', 'unknown', 'incomplete-visible', 'fsync-unknown', 'parent-fsync-unknown', 'close-failed'];
  const startClose = ['ok', 'failed', 'unknown'];
  if (!startStates.includes(record.start_reservation_state)) fail('verdict start_reservation_state invalid');
  if (!startClose.includes(record.start_reservation_close)) fail('verdict start_reservation_close invalid');
  if (!Array.isArray(record.runs) || record.runs.length !== 2) fail('verdict must have two run slots');
  if (record.runs[0].run_id !== 'run1' || record.runs[1].run_id !== 'run2') fail('verdict run order invalid');
  if (record.state === 'PROVISIONAL') {
    if (record.terminal !== false) fail('provisional must not be terminal');
    if (record.release_state !== 'pending') fail('provisional release_state must be pending');
    if (record.publication !== 'provisional-file') fail('provisional publication invalid');
    assertRunSlot(record.runs[0], false);
    assertRunSlot(record.runs[1], false);
    return true;
  }
  if (record.terminal !== true) fail('terminal verdict must be terminal');
  if (record.release_state !== 'released') fail('terminal release_state must be released');
  if (record.publication !== 'atomic-rename') fail('terminal publication invalid');
  assertRunSlot(record.runs[0], true);
  assertRunSlot(record.runs[1], true);
  if (record.state === 'VALID') {
    if (record.candidate_state !== 'VALID') fail('VALID verdict requires candidate_state VALID');
    if (record.start_reservation_state !== 'confirmed') fail('VALID verdict requires a confirmed reservation');
    if (record.start_reservation_close !== 'ok') fail('VALID verdict requires a successful reservation close');
    if (record.runs[0].run_state !== 'passed' || record.runs[1].run_state !== 'passed') {
      fail('VALID verdict requires both runs passed');
    }
    if (record.runs[0].performance_state !== 'PASS' || record.runs[1].performance_state !== 'PASS') {
      fail('VALID verdict requires performance PASS');
    }
    if (record.runs[0].run_lock_state !== 'released' || record.runs[1].run_lock_state !== 'released') {
      fail('VALID verdict requires both run locks released');
    }
  } else if (record.candidate_state !== 'INVALID') {
    fail('INVALID verdict requires candidate_state INVALID');
  }
  return true;
}

function writeProvisional(provisionalPath, payload) {
  const record = buildVerdict(Object.assign({
    state: 'PROVISIONAL',
    terminal: false,
    release_state: 'pending',
    publication: 'provisional-file',
  }, payload));
  // Fail closed before any filesystem side effect: an invalid record (for
  // example an unevaluated run carrying an explicit performance_state) must
  // never create, write, fsync or publish a provisional file.
  validateVerdict(record);
  let fd;
  try {
    fd = fs.openSync(provisionalPath, 'wx', 0o600);
  } catch (e) {
    const err = new Error('provisional-open-failed');
    err.stage = 'open';
    err.code = e.code;
    throw err;
  }
  try {
    writeAllSync(fd, JSON.stringify(record, null, 2));
  } catch (e) {
    tryCloseNoThrow(fd);
    try { fs.unlinkSync(provisionalPath); } catch (_) { /* best effort */ }
    const err = new Error('provisional-write-failed');
    err.stage = 'write';
    throw err;
  }
  try {
    fs.fsyncSync(fd);
  } catch (e) {
    tryCloseNoThrow(fd);
    try { fs.unlinkSync(provisionalPath); } catch (_) { /* best effort */ }
    const err = new Error('provisional-file-fsync-failed');
    err.stage = 'file-fsync';
    throw err;
  }
  try {
    fs.closeSync(fd);
  } catch (e) {
    try { fs.unlinkSync(provisionalPath); } catch (_) { /* best effort */ }
    const err = new Error('provisional-close-failed');
    err.stage = 'close';
    throw err;
  }
  fsyncDir(path.dirname(provisionalPath));
  return record;
}

function publishTerminalVerdict(terminalPath, payload) {
  const record = buildVerdict(Object.assign({
    state: payload.candidate_state,
    terminal: true,
    release_state: 'released',
    publication: 'atomic-rename',
  }, payload));
  // Fail closed before creating a temporary file, writing or renaming.
  validateVerdict(record);
  const dir = path.dirname(terminalPath);
  const temp = path.join(dir, path.basename(terminalPath) + '.tmp-' + crypto.randomBytes(8).toString('hex'));
  writeFileChecked(temp, JSON.stringify(record, null, 2), 0o600, 'terminal');
  fs.renameSync(temp, terminalPath);
  // Confirm the terminal directory entry after the rename, not merely the
  // temporary filename that existed before it.
  try {
    fsyncDir(dir);
  } catch (_) {
    const err = new Error('terminal-rename-parent-fsync-failed');
    err.stage = 'rename-parent-fsync';
    throw err;
  }
  return record;
}

function childEnvRecord(env) {
  return Object.keys(env).sort().map((key) => key + '=' + env[key]);
}

function closeWindowAwait(window) {
  if (!window) return Promise.resolve();
  if (typeof window.isDestroyed !== 'function' || typeof window.once !== 'function'
    || typeof window.removeListener !== 'function' || typeof window.close !== 'function') {
    return Promise.reject(new IsolationError('harness-window-close-interface-invalid'));
  }
  if (window.isDestroyed()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => window.removeListener('closed', onClosed);
    const onClosed = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    window.once('closed', onClosed);
    try {
      window.close();
      if (window.isDestroyed()) onClosed();
    } catch (error) {
      if (!settled) {
        settled = true;
        cleanup();
        reject(error);
      }
    }
  });
}

function closeServerAwait(server) {
  if (!server) return Promise.resolve();
  if (server.listening !== true) return Promise.resolve();
  if (typeof server.close !== 'function') return Promise.reject(new IsolationError('harness-server-close-interface-invalid'));
  return new Promise((resolve, reject) => {
    try {
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    } catch (error) {
      reject(error);
    }
  });
}

function quitAppAwait(app) {
  if (!app || typeof app.once !== 'function' || typeof app.removeListener !== 'function'
    || typeof app.quit !== 'function') {
    return Promise.reject(new IsolationError('harness-app-quit-interface-invalid'));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => app.removeListener('will-quit', onWillQuit);
    const onWillQuit = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    app.once('will-quit', onWillQuit);
    try {
      app.quit();
    } catch (error) {
      if (!settled) {
        settled = true;
        cleanup();
        reject(error);
      }
    }
  });
}

async function shutdownHarnessResources(options) {
  const opts = options || {};
  const errors = [];
  const attempt = async (label, operation) => {
    try {
      await operation();
    } catch (error) {
      errors.push(label + ':' + String((error && error.message) || error));
    }
  };

  if (typeof opts.closeTabs === 'function') {
    await attempt('tabs', opts.closeTabs);
  }
  await attempt('window', () => closeWindowAwait(opts.window));
  for (let index = 0; index < (Array.isArray(opts.servers) ? opts.servers.length : 0); index += 1) {
    const server = opts.servers[index];
    await attempt('server-' + index, () => closeServerAwait(server));
  }
  await attempt('app', () => quitAppAwait(opts.app));

  if (errors.length === 0) {
    await attempt('userData', async () => {
      if (typeof opts.userData !== 'string' || !path.isAbsolute(opts.userData)) {
        throw new IsolationError('harness-userdata-path-invalid');
      }
      const fileSystem = opts.fsImpl || fs;
      const current = lstatOrNull(opts.userData);
      if (current) {
        if (!current.isDirectory() || current.isSymbolicLink()) {
          throw new IsolationError('harness-userdata-identity-invalid');
        }
        fileSystem.rmSync(opts.userData, { recursive: true, force: false });
      }
      if (fileSystem.existsSync(opts.userData)) {
        throw new IsolationError('harness-userdata-removal-incomplete');
      }
    });
  }

  if (errors.length > 0) {
    throw new IsolationError('harness-teardown-failed:' + errors.join(';'));
  }
  return { state: 'CLOSED', tabs_closed: typeof opts.closeTabs === 'function', window_closed: !!opts.window,
    servers_closed: Array.isArray(opts.servers) ? opts.servers.length : 0, app_will_quit: true, user_data_removed: true };
}

function buildChildEnv(baseEnv, run, campaignId, token) {
  const env = {};
  if (typeof baseEnv.PATH === 'string') env.PATH = baseEnv.PATH;
  if (typeof baseEnv.HOME === 'string') env.HOME = baseEnv.HOME;
  if (typeof baseEnv.TMPDIR === 'string') env.TMPDIR = baseEnv.TMPDIR;
  env.CI = '1';
  env.AI_BROWSER_NETWORK_CAPTURE = '0';
  env.AI_BROWSER_IDENTITY = '0';
  env.AI_BROWSER_USER_DATA = run.userData;
  env.AI_BROWSER_VIEW_PARTITION = run.partition;
  env.ER010B_MODE = '1';
  env.ER010B_RUN_ID = run.run_id;
  env.ER010B_CAMPAIGN_ID = campaignId;
  env.ER010B_PREFLIGHT_TOKEN = token;
  return env;
}

// ---------------------------------------------------------------------------
// accepted-baseline hash lists (§13.6 / §13.11)
// ---------------------------------------------------------------------------
function hashPathRecursive(p) {
  const st = fs.lstatSync(p);
  if (st.isSymbolicLink()) fail('accepted path symlink');
  if (st.isFile()) return { path: p, kind: 'file', digest: sha256File(p) };
  if (!st.isDirectory()) fail('accepted path unsupported');
  const entries = [];
  const walk = (dir, rel) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const abs = path.join(dir, name);
      const rst = fs.lstatSync(abs);
      const r = rel ? rel + '/' + name : name;
      if (rst.isSymbolicLink()) fail('accepted path symlink');
      if (rst.isDirectory()) walk(abs, r);
      else if (rst.isFile()) entries.push({ rel: r, size: rst.size, sha256: sha256File(abs) });
    }
  };
  walk(p, '');
  const digest = sha256Text(canonicalJson(entries.map((e) => [e.rel, e.size, e.sha256])));
  return { path: p, kind: 'directory', digest, file_count: entries.length };
}

function buildAcceptedHashList(protection) {
  const entries = protection.fsPaths.map(hashPathRecursive);
  const list_sha256 = sha256Text(canonicalJson(entries.map((e) => [e.path, e.kind, e.digest])));
  return { entries, list_sha256 };
}

function serializeHashList(list) {
  return list.entries.map((e) => e.digest + '  ' + e.path).join('\n') + '\n';
}

function compareHashLists(a, b) {
  if (!a || !b) return false;
  if (a.entries.length !== b.entries.length) return false;
  for (let i = 0; i < a.entries.length; i += 1) {
    if (a.entries[i].path !== b.entries[i].path || a.entries[i].digest !== b.entries[i].digest) return false;
  }
  return true;
}

module.exports = {
  REPO,
  PREFIX,
  PROFILE_MAP_PATH,
  PROFILE_MAP_SHA256,
  ACCEPTED_PATHS_PATH,
  ACCEPTED_PATHS_SHA256,
  FROZEN_CAMPAIGN_ID,
  SOURCE_IDENTITY_SCHEMA,
  SOURCE_STATUS_COMMAND,
  SOURCE_IDENTITY_EXPECTED,
  VERDICT_SCHEMA,
  CANDIDATE_SCHEMA,
  CHILD_ENV_ALLOWLIST,
  DENIED_CHILD_VARS,
  IsolationError,
  sha256File,
  sha256Text,
  canonicalJson,
  withContentHash,
  verifyContentHash,
  loadFrozenProfileMap,
  loadAcceptedProtection,
  verifySourceIdentityManifest,
  resolveMode,
  trustedEventProbeEnabled,
  assertProfilePathShape,
  canonicalize,
  isInsideOrEqual,
  validateCampaignStartup,
  validateChildIsolated,
  runValidateOnly,
  fsyncDir,
  acquireLockDir,
  processStartTime,
  writeOwnerManifest,
  readOwnerManifest,
  releaseOwnedDir,
  rollbackRunLock,
  verifyOwnedDir,
  newNonce,
  writeHandshake,
  consumedHandshakePath,
  verifyAndConsumeHandshake,
  buildCandidate,
  validateCandidate,
  writeCandidateAtomic,
  buildMarker,
  validateMarker,
  publishMarkerAtomic,
  buildVerdict,
  validateVerdict,
  writeProvisional,
  publishTerminalVerdict,
  buildChildEnv,
  childEnvRecord,
  closeWindowAwait,
  closeServerAwait,
  quitAppAwait,
  shutdownHarnessResources,
  lstatOrNull,
  writeAllSync,
  writeFileChecked,
  hashPathRecursive,
  buildAcceptedHashList,
  serializeHashList,
  compareHashLists,
  os,
};
