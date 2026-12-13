'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const APP_ROOT = path.resolve(__dirname, '../..');
const WS_PROTOCOL_VERSION = 1;

// Application-owned package roots from package.json's files field. Hash every
// file beneath them: a curated allowlist misses transitive modules when new
// runtime dependencies are introduced.
const BUILD_ROOTS = Object.freeze(['bin', 'scripts', 'skills', 'src']);

function identityError(message, cause) {
  const error = new Error(message + (cause ? ': ' + cause.message : ''));
  error.code = 'runtime_identity_unavailable';
  if (cause) error.cause = cause;
  return error;
}

function collectBuildFiles(appRoot = APP_ROOT) {
  const root = path.resolve(appRoot);
  const files = ['package.json'];

  const walk = (absoluteDir, relativeDir) => {
    let entries;
    try {
      // Use string names + lstat instead of Dirent so the same code works with
      // Electron's ASAR-backed fs implementation as well as a source checkout.
      entries = fs.readdirSync(absoluteDir).sort();
    } catch (error) {
      throw identityError('runtime identity cannot enumerate ' + relativeDir, error);
    }

    for (const name of entries) {
      const relative = relativeDir + '/' + name;
      const absolute = path.join(absoluteDir, name);
      let stat;
      try { stat = fs.lstatSync(absolute); }
      catch (error) { throw identityError('runtime identity cannot stat ' + relative, error); }

      if (stat.isSymbolicLink()) {
        // A symlink can escape the package root or point at mutable external
        // content. Fail closed instead of hashing a machine-specific target.
        throw identityError('runtime identity does not allow symlinked package files: ' + relative);
      }
      if (stat.isDirectory()) walk(absolute, relative);
      else if (stat.isFile()) files.push(relative);
    }
  };

  for (const directory of BUILD_ROOTS) {
    const absolute = path.join(root, directory);
    try {
      const stat = fs.statSync(absolute);
      if (!stat.isDirectory()) throw new Error('not a directory');
    } catch (error) {
      throw identityError('runtime identity package root is unavailable: ' + directory, error);
    }
    walk(absolute, directory);
  }

  return files.sort((a, b) => a.localeCompare(b, 'en'));
}

function buildId(appRoot = APP_ROOT) {
  const root = path.resolve(appRoot);
  const files = collectBuildFiles(root);
  const hash = crypto.createHash('sha256');

  for (const relative of files) {
    let bytes;
    try {
      bytes = fs.readFileSync(path.join(root, relative));
    } catch (error) {
      throw identityError('runtime identity cannot read ' + relative, error);
    }
    hash.update(relative).update('\0').update(bytes).update('\0');
  }
  return hash.digest('hex');
}

function hashPath(kind, value) {
  const resolved = path.resolve(String(value || ''));
  const normalized = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  return crypto.createHash('sha256').update(kind).update('\0').update(normalized).digest('hex');
}

function getRuntimeIdentity(options = {}) {
  const appRoot = path.resolve(options.appRoot || APP_ROOT);
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(appRoot, 'package.json'), 'utf8'));
  } catch (error) {
    throw identityError('runtime identity cannot read package.json', error);
  }

  const userDataDir = options.userDataDir
    || process.env.AI_BROWSER_USER_DATA
    || path.join(os.homedir(), '.ai-browser');
  const pid = Number.isSafeInteger(options.pid) ? options.pid : process.pid;
  const startedAt = Number.isSafeInteger(options.startedAt)
    ? options.startedAt
    : Math.floor(Date.now() / 1000);

  return Object.freeze({
    version: String(pkg.version || ''),
    build_id: buildId(appRoot),
    protocol_version: WS_PROTOCOL_VERSION,
    app_root_id: hashPath('app-root', appRoot),
    user_data_id: hashPath('user-data', userDataDir),
    pid,
    started_at: startedAt,
    instance_id: String(pid) + ':' + String(startedAt),
  });
}

function makeRuntimeExpectation(identity, options = {}) {
  if (!identity || typeof identity !== 'object') {
    throw new TypeError('runtime identity is required');
  }
  const expected = {
    version: identity.version,
    build_id: identity.build_id,
    protocol_version: identity.protocol_version,
    user_data_id: identity.user_data_id,
  };
  const expectedAppRoot = options.expectedAppRoot || process.env.AI_BROWSER_EXPECTED_APP_ROOT;
  if (expectedAppRoot) expected.app_root_id = hashPath('app-root', expectedAppRoot);
  return Object.freeze(expected);
}

function compareRuntimeIdentity(expected, actual) {
  if (!expected || typeof expected !== 'object' || !actual || typeof actual !== 'object') {
    return [{ field: 'runtime_identity', expected: 'object', actual: actual == null ? null : typeof actual }];
  }

  const fields = ['version', 'build_id', 'protocol_version', 'user_data_id'];
  if (expected.app_root_id !== undefined) fields.push('app_root_id');
  const mismatches = [];

  for (const field of fields) {
    if (expected[field] === undefined || expected[field] === null || expected[field] === '') {
      mismatches.push({ field, expected: 'required', actual: actual[field] ?? null });
    } else if (expected[field] !== actual[field]) {
      mismatches.push({ field, expected: expected[field], actual: actual[field] ?? null });
    }
  }
  return mismatches;
}

module.exports = {
  APP_ROOT,
  BUILD_ROOTS,
  WS_PROTOCOL_VERSION,
  buildId,
  collectBuildFiles,
  compareRuntimeIdentity,
  getRuntimeIdentity,
  makeRuntimeExpectation,
};
