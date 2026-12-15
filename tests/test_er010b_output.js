'use strict';
// Plain-Node tests for e2e/er010b_output.cjs (ER-010B output-pipe isolation).
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const out = require('../e2e/er010b_output.cjs');

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const HELPER = path.join(REPO, 'e2e', 'er010b_output.cjs');
const PREFIX = '/private/tmp/er010b-output-test-';
const fixtures = [];

function mkTemp() {
  const dir = fs.mkdtempSync(PREFIX);
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink()) throw new Error('fixture is not a real directory');
  fixtures.push({ dir, dev: st.dev, ino: st.ino });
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
function expectThrow(fn, predicate, label) {
  let threw = false;
  try { fn(); } catch (e) {
    threw = true;
    if (predicate) assert.ok(predicate(e), (label || 'unexpected error') + ': ' + (e && (e.code || e.message)));
  }
  assert.ok(threw, label || 'expected a throw');
}

// ---------------------------------------------------------------------------
// stream guards
// ---------------------------------------------------------------------------
test('EPIPE is suppressed and never escapes the guard', () => {
  const stream = new EventEmitter();
  const dispose = out.installEpipeGuards([stream]);
  try {
    assert.strictEqual(stream.listenerCount('error'), 1);
    const epipe = Object.assign(new Error('broken pipe'), { code: 'EPIPE' });
    assert.doesNotThrow(() => stream.emit('error', epipe));
  } finally {
    dispose();
  }
  assert.strictEqual(stream.listenerCount('error'), 0);
});

test('non-EPIPE errors remain observable through the fatal callback', () => {
  const stream = new EventEmitter();
  const fatal = [];
  const dispose = out.installEpipeGuards([stream], (error) => fatal.push(error));
  try {
    stream.emit('error', Object.assign(new Error('io'), { code: 'EIO' }));
    assert.strictEqual(fatal.length, 1);
    assert.strictEqual(fatal[0].code, 'EIO');
    stream.emit('error', Object.assign(new Error('epipe'), { code: 'EPIPE' }));
    assert.strictEqual(fatal.length, 1, 'EPIPE must not reach the fatal callback');
  } finally {
    dispose();
  }
});

test('non-EPIPE errors stay fatal when no callback is injected', () => {
  const stream = new EventEmitter();
  const dispose = out.installEpipeGuards([stream]);
  try {
    const boom = Object.assign(new Error('io failure'), { code: 'EIO' });
    assert.throws(() => stream.emit('error', boom), (e) => e === boom);
    assert.doesNotThrow(() => stream.emit('error', Object.assign(new Error('epipe'), { code: 'EPIPE' })));
  } finally {
    dispose();
  }
});

test('installation is idempotent per stream and disposal is reference counted', () => {
  const stream = new EventEmitter();
  const disposeA = out.installEpipeGuards([stream]);
  const disposeB = out.installEpipeGuards({ stdout: stream });
  try {
    assert.strictEqual(stream.listenerCount('error'), 1, 'one listener per stream');
    disposeA();
    disposeA();
    assert.strictEqual(stream.listenerCount('error'), 1, 'the remaining installation keeps the guard');
    disposeB();
    assert.strictEqual(stream.listenerCount('error'), 0);
  } finally {
    disposeA();
    disposeB();
  }
});

test('a real child keeps running with its stdout reader closed', async () => {
  const script = [
    `const out = require(${JSON.stringify(HELPER)});`,
    'out.installEpipeGuards([process.stdout, process.stderr]);',
    "const line = 'x'.repeat(64 * 1024);",
    'for (let i = 0; i < 64; i += 1) console.log(line);',
    'setTimeout(() => process.exit(0), 300);',
  ].join('\n');
  const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'ignore'] });
  child.stdout.destroy();
  const result = await new Promise((resolve) => {
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch (_) { /* already gone */ }
      resolve({ code: null, signal: 'TIMEOUT' });
    }, 15000);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
  assert.strictEqual(result.signal, null, 'the child must finish on its own');
  assert.strictEqual(result.code, 0, 'a closed stdout reader must not abort the child');
});

// ---------------------------------------------------------------------------
// secure per-run output files
// ---------------------------------------------------------------------------
test('per-run outputs are exclusive, 0600 regular files with deterministic close', () => {
  const dir = mkTemp();
  const files = out.createHarnessOutputFiles(dir);
  try {
    assert.strictEqual(path.dirname(files.stdoutPath), dir);
    assert.strictEqual(path.dirname(files.stderrPath), dir);
    assert.strictEqual(path.basename(files.stdoutPath), out.OUTPUT_FILES.stdout);
    assert.strictEqual(path.basename(files.stderrPath), out.OUTPUT_FILES.stderr);
    assert.deepStrictEqual(files.stdio, ['ignore', files.stdoutFd, files.stderrFd]);
    fs.writeSync(files.stdoutFd, 'stdout-bytes');
    fs.writeSync(files.stderrFd, 'stderr-bytes');

    for (const file of [files.stdoutPath, files.stderrPath]) {
      const st = fs.lstatSync(file);
      assert.ok(st.isFile(), 'regular file');
      assert.ok(!st.isSymbolicLink(), 'never a symlink');
      assert.strictEqual(st.mode & 0o777, 0o600, 'mode 0600');
    }
  } finally {
    files.close();
  }
  assert.strictEqual(fs.readFileSync(files.stdoutPath, 'utf8'), 'stdout-bytes');
  assert.strictEqual(fs.readFileSync(files.stderrPath, 'utf8'), 'stderr-bytes');
  expectThrow(() => fs.fstatSync(files.stdoutFd), (e) => e.code === 'EBADF', 'stdout fd must be closed');
  expectThrow(() => fs.fstatSync(files.stderrFd), (e) => e.code === 'EBADF', 'stderr fd must be closed');
  assert.doesNotThrow(() => files.close(), 'close is idempotent');

  expectThrow(
    () => out.createHarnessOutputFiles(dir),
    (e) => e.code === 'EEXIST' && e.reason === 'output-already-exists',
    'existing output paths must fail closed',
  );
});

test('a pre-existing log path aborts without leaving the other file behind', () => {
  const dir = mkTemp();
  fs.writeFileSync(path.join(dir, out.OUTPUT_FILES.stderr), 'occupied');
  expectThrow(
    () => out.createHarnessOutputFiles(dir),
    (e) => e.code === 'EEXIST',
    'pre-existing stderr must fail closed',
  );
  assert.strictEqual(fs.existsSync(path.join(dir, out.OUTPUT_FILES.stdout)), false,
    'the partially created stdout file is removed');
  assert.strictEqual(fs.existsSync(path.join(dir, out.OUTPUT_FILES.stderr)), true,
    'the pre-existing file is never deleted');
});

test('symlinked and non-directory roots are rejected', () => {
  const dir = mkTemp();
  const link = path.join(dir, 'root-link');
  fs.symlinkSync(dir, link, 'dir');
  expectThrow(
    () => out.createHarnessOutputFiles(link),
    (e) => e.reason === 'run-root-not-real-directory',
    'symlink root must be rejected',
  );

  const filePath = path.join(dir, 'not-a-root');
  fs.writeFileSync(filePath, 'x');
  expectThrow(
    () => out.createHarnessOutputFiles(filePath),
    (e) => e.reason === 'run-root-not-real-directory',
    'non-directory root must be rejected',
  );

  expectThrow(
    () => out.createHarnessOutputFiles('relative/run/root'),
    (e) => e.reason === 'run-root-invalid',
    'relative root must be rejected',
  );

  expectThrow(
    () => out.createHarnessOutputFiles(path.join(dir, 'missing-root')),
    (e) => e.reason === 'run-root-unavailable',
    'missing root must be rejected',
  );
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
  console.log('# output helper: ' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
