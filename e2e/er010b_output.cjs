// e2e/er010b_output.cjs — ER-010B output-pipe isolation helpers.
//
// Infrastructure only: this module never decides measurement outcomes, gates,
// thresholds, sample counts or lifecycle semantics. It exists so that an
// external stdout/stderr consumer (RemoteCommander or any pipe reader) closing
// can never abort the Supervisor or the Harness with an uncaught EPIPE, and so
// that Harness output is written to durable per-run files instead of an
// inherited pipe.
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const OUTPUT_FILES = Object.freeze({
  stdout: 'harness.stdout.log',
  stderr: 'harness.stderr.log',
});

// One guard per stream. The first installation owns the listener; later
// installations share it (idempotent) and reference-count it so a disposer can
// only remove the listener once every installation has been disposed.
const STREAM_GUARDS = new WeakMap();

function isEpipe(error) {
  return Boolean(error) && error.code === 'EPIPE';
}

function streamList(input) {
  if (!input) return [];
  if (Array.isArray(input)) return input;
  if (typeof input === 'object' && ('stdout' in input || 'stderr' in input)) {
    return [input.stdout, input.stderr];
  }
  return [input];
}

function attachGuard(stream, onFatal) {
  let record = STREAM_GUARDS.get(stream);
  if (!record) {
    record = {
      count: 0,
      onFatal: typeof onFatal === 'function' ? onFatal : null,
      handler: null,
    };
    record.handler = (error) => {
      // Only a broken/closed consumer pipe is tolerated. Every other stream
      // error keeps its fatal meaning: it is either reported through the
      // explicitly injected fatal callback or re-thrown as an uncaught error.
      if (isEpipe(error)) return;
      if (typeof record.onFatal === 'function') {
        record.onFatal(error);
        return;
      }
      throw error;
    };
    STREAM_GUARDS.set(stream, record);
    stream.on('error', record.handler);
  } else if (record.onFatal === null && typeof onFatal === 'function') {
    record.onFatal = onFatal;
  }
  record.count += 1;

  let released = false;
  return function release() {
    if (released) return;
    released = true;
    const current = STREAM_GUARDS.get(stream);
    if (!current) return;
    current.count -= 1;
    if (current.count > 0) return;
    STREAM_GUARDS.delete(stream);
    if (typeof stream.removeListener === 'function') {
      stream.removeListener('error', current.handler);
    }
  };
}

/**
 * Install EPIPE-only `error` guards on the supplied streams.
 *
 * @param {Array|Object|NodeJS.WritableStream} streams
 *   An array of streams, a `{ stdout, stderr }` object, or one stream.
 * @param {(error: Error) => void} [onFatal]
 *   When supplied, non-EPIPE errors are reported here instead of being thrown.
 * @returns {() => void} idempotent disposer
 */
function installEpipeGuards(streams, onFatal) {
  const disposers = [];
  for (const stream of streamList(streams)) {
    if (!stream || typeof stream.on !== 'function') continue;
    disposers.push(attachGuard(stream, onFatal));
  }
  return function dispose() {
    for (const disposeOne of disposers) disposeOne();
  };
}

function outputError(code, reason) {
  const error = new Error(reason);
  error.code = code;
  error.reason = reason;
  return error;
}

function requireRealRoot(root) {
  if (typeof root !== 'string' || root === '' || !path.isAbsolute(root)) {
    throw outputError('EINVAL', 'run-root-invalid');
  }
  let stat;
  try {
    stat = fs.lstatSync(root);
  } catch (e) {
    throw outputError(e.code || 'ENOENT', 'run-root-unavailable');
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw outputError('EINVAL', 'run-root-not-real-directory');
  }
  return { dev: stat.dev, ino: stat.ino };
}

function verifyRealRoot(root, expected) {
  let stat;
  try {
    stat = fs.lstatSync(root);
  } catch (_) {
    throw outputError('EINVAL', 'run-root-identity-changed');
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()
    || stat.dev !== expected.dev || stat.ino !== expected.ino) {
    throw outputError('EINVAL', 'run-root-identity-changed');
  }
}

function openVerifiedOutput(root, name) {
  const file = path.join(root, name);
  const noFollow = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
  // O_EXCL refuses both an existing regular file and a symlink at the path;
  // O_NOFOLLOW is added where the platform supports it.
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollow;
  let fd;
  try {
    fd = fs.openSync(file, flags, 0o600);
  } catch (e) {
    if (e.code === 'EEXIST') throw outputError('EEXIST', 'output-already-exists');
    throw outputError(e.code || 'EIO', 'output-open-failed');
  }
  let verified = false;
  try {
    const fstat = fs.fstatSync(fd);
    if (!fstat.isFile()) throw outputError('EINVAL', 'output-not-regular');
    if (typeof fs.fchmodSync === 'function') fs.fchmodSync(fd, 0o600);
    const secured = fs.fstatSync(fd);
    if ((secured.mode & 0o777) !== 0o600) throw outputError('EPERM', 'output-mode-unverified');
    const linkStat = fs.lstatSync(file);
    if (linkStat.isSymbolicLink() || !linkStat.isFile()) {
      throw outputError('EINVAL', 'output-not-regular');
    }
    if (linkStat.dev !== secured.dev || linkStat.ino !== secured.ino) {
      throw outputError('EINVAL', 'output-identity-changed');
    }
    verified = true;
    return { file, fd };
  } finally {
    if (!verified) {
      try { fs.closeSync(fd); } catch (_) { /* best effort */ }
    }
  }
}

/**
 * Create the per-run Harness stdout/stderr files inside an already-reserved
 * real run root. The returned `stdio` array is ready for `spawn`.
 *
 * The caller owns the descriptors until `close()`; the Supervisor closes its
 * copies immediately after `spawn` duplicated them into the child.
 */
function createHarnessOutputFiles(root) {
  const rootIdentity = requireRealRoot(root);
  const opened = [];
  let closed = false;

  const closeOpened = () => {
    const errors = [];
    for (const entry of opened) {
      try { fs.closeSync(entry.fd); } catch (e) { errors.push(e); }
    }
    return errors;
  };

  let stdoutEntry;
  let stderrEntry;
  try {
    stdoutEntry = openVerifiedOutput(root, OUTPUT_FILES.stdout);
    opened.push(stdoutEntry);
    stderrEntry = openVerifiedOutput(root, OUTPUT_FILES.stderr);
    opened.push(stderrEntry);
    // Re-check the root identity after both files exist: a swapped/symlinked
    // root must fail closed rather than leave descriptors bound elsewhere.
    verifyRealRoot(root, rootIdentity);
  } catch (e) {
    closeOpened();
    // Remove only our own exclusively created files, and only while the root is
    // still the identity that was verified before opening.
    try {
      verifyRealRoot(root, rootIdentity);
      for (const entry of opened) {
        try { fs.unlinkSync(entry.file); } catch (_) { /* best effort */ }
      }
    } catch (_) {
      // Root identity is no longer verifiable: keep whatever exists.
    }
    throw e;
  }

  return {
    root,
    stdoutPath: stdoutEntry.file,
    stderrPath: stderrEntry.file,
    stdoutFd: stdoutEntry.fd,
    stderrFd: stderrEntry.fd,
    stdio: ['ignore', stdoutEntry.fd, stderrEntry.fd],
    close() {
      if (closed) return;
      closed = true;
      const errors = closeOpened();
      if (errors.length) throw errors[0];
    },
  };
}

module.exports = {
  OUTPUT_FILES,
  isEpipe,
  installEpipeGuards,
  createHarnessOutputFiles,
};
