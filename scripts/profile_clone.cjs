#!/usr/bin/env node
'use strict';

// Create an isolated Electron userData copy without Chromium's regenerable,
// high-volume resource/code/GPU caches. Website state is deliberately retained.
const fs = require('node:fs');
const path = require('node:path');

const EXCLUDED_CACHE_DIRS = new Set([
  'Cache',
  'Code Cache',
  'GPUCache',
  'DawnGraphiteCache',
  'DawnWebGPUCache',
]);
const ROOT_SINGLETON_FILES = new Set([
  'SingletonLock',
  'SingletonSocket',
  'SingletonCookie',
]);

function isWithin(parent, candidate) {
  const relative = path.relative(parent, candidate);
  return relative === '' || (
    relative !== '..' &&
    !relative.startsWith('..' + path.sep) &&
    !path.isAbsolute(relative)
  );
}

function pathExists(target) {
  try {
    fs.lstatSync(target);
    return true;
  } catch (error) {
    if (error && error.code === 'ENOENT') return false;
    throw error;
  }
}

function assertSourceIsIdle(source) {
  const active = Array.from(ROOT_SINGLETON_FILES)
    .filter(name => pathExists(path.join(source, name)));
  if (active.length) {
    throw new Error(
      'source appears to be in use (Chromium singleton marker found: ' +
      active.join(', ') + '); close the browser before cloning'
    );
  }
}

function treeBytes(directory) {
  let total = 0;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) total += treeBytes(absolute);
    else {
      try { total += fs.lstatSync(absolute).size; } catch (_) { /* racing file */ }
    }
  }
  return total;
}

function measureCopy(source) {
  const result = {
    copied_bytes: 0,
    copied_files: 0,
    excluded_bytes: 0,
    excluded_directories: 0,
  };

  function walk(directory, relativeDirectory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      const relative = relativeDirectory
        ? path.join(relativeDirectory, entry.name)
        : entry.name;

      if (entry.isDirectory() && EXCLUDED_CACHE_DIRS.has(entry.name)) {
        result.excluded_directories += 1;
        result.excluded_bytes += treeBytes(absolute);
        continue;
      }

      // Chromium singleton markers belong to the running process, not the
      // copied profile. They are intentionally never carried into a clone.
      if (!relative.includes(path.sep) && ROOT_SINGLETON_FILES.has(entry.name)) continue;

      if (entry.isDirectory()) {
        walk(absolute, relative);
      } else {
        result.copied_files += 1;
        try { result.copied_bytes += fs.lstatSync(absolute).size; } catch (_) { /* racing file */ }
      }
    }
  }

  walk(source, '');
  return result;
}

function isExcludedCopyPath(sourceRoot, candidate) {
  const relative = path.relative(sourceRoot, candidate);
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep)) return false;

  const parts = relative.split(path.sep);
  for (let index = 0; index < parts.length; index += 1) {
    if (!EXCLUDED_CACHE_DIRS.has(parts[index])) continue;
    // Exclude a matching path component only when it is a directory. This
    // keeps unrelated files with the same basename.
    if (index < parts.length - 1) return true;
    try { return fs.lstatSync(candidate).isDirectory(); } catch (_) { return false; }
  }

  return parts.length === 1 && ROOT_SINGLETON_FILES.has(parts[0]);
}

function cloneUserData(sourceArg, targetArg) {
  if (typeof sourceArg !== 'string' || !sourceArg.trim()) {
    throw new TypeError('source path is required');
  }
  if (typeof targetArg !== 'string' || !targetArg.trim()) {
    throw new TypeError('target path is required');
  }

  const sourceInput = path.resolve(sourceArg);
  const targetInput = path.resolve(targetArg);
  const sourceStat = fs.lstatSync(sourceInput);
  if (!sourceStat.isDirectory() || sourceStat.isSymbolicLink()) {
    throw new Error('source must be a real directory');
  }

  const source = fs.realpathSync(sourceInput);
  if (pathExists(targetInput)) {
    throw new Error('target already exists; refusing to overwrite it');
  }

  const targetParent = path.dirname(targetInput);
  if (!fs.statSync(targetParent).isDirectory()) {
    throw new Error('target parent must be an existing directory');
  }
  const realTargetParent = fs.realpathSync(targetParent);
  const target = path.join(realTargetParent, path.basename(targetInput));

  if (isWithin(source, target)) {
    throw new Error('target cannot be inside the source tree');
  }
  if (isWithin(target, source)) {
    throw new Error('source cannot be inside the target tree');
  }

  assertSourceIsIdle(source);
  const measured = measureCopy(source);
  let targetCreated = false;

  try {
    // mkdir is the exclusive claim on the destination. If another process
    // wins the race after the earlier existence check, this throws and we
    // never remove or overwrite that process's directory.
    fs.mkdirSync(target);
    targetCreated = true;

    for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
      const from = path.join(source, entry.name);
      const to = path.join(target, entry.name);
      if (isExcludedCopyPath(source, from)) continue;
      fs.cpSync(from, to, {
        recursive: true,
        force: false,
        errorOnExist: true,
        preserveTimestamps: true,
        dereference: false,
        filter: candidate => !isExcludedCopyPath(source, candidate),
      });
    }

    // Catch a browser that was started while the copy was in progress. The
    // clone is discarded because a live LevelDB/SQLite copy is not a snapshot.
    assertSourceIsIdle(source);

    return {
      source,
      target,
      ...measured,
    };
  } catch (error) {
    if (targetCreated && pathExists(target)) {
      try { fs.rmSync(target, { recursive: true, force: true }); } catch (_) { /* preserve original error */ }
    }
    throw error;
  }
}

function parseArgs(argv) {
  const parsed = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      parsed.help = true;
      continue;
    }
    if (arg !== '--source' && arg !== '--target') {
      throw new Error('unknown argument: ' + arg);
    }
    const value = argv[index + 1];
    if (!value || value.startsWith('--')) throw new Error('missing value for ' + arg);
    parsed[arg.slice(2)] = value;
    index += 1;
  }
  return parsed;
}

if (require.main === module) {
  try {
    const args = parseArgs(process.argv.slice(2));
    if (args.help) {
      process.stdout.write(
        'Usage: node scripts/profile_clone.cjs --source <closed-userData-dir> --target <new-userData-dir>\n' +
        'Copies the userData directory while excluding Cache, Code Cache, GPUCache, DawnGraphiteCache and DawnWebGPUCache directories.\n'
      );
    } else {
      const result = cloneUserData(args.source, args.target);
      process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    }
  } catch (error) {
    process.stderr.write(String(error && error.message || error) + '\n');
    process.exitCode = 1;
  }
}

module.exports = {
  EXCLUDED_CACHE_DIRS,
  ROOT_SINGLETON_FILES,
  cloneUserData,
  isExcludedCopyPath,
  measureCopy,
};
