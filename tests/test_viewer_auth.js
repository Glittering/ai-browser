import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const root = path.resolve(import.meta.dirname || path.dirname(new URL(import.meta.url).pathname), '..');
const script = path.join(root, 'docker/provision-viewer-auth.sh');
const tempDirs = [];

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-browser-viewer-auth-'));
  tempDirs.push(dir);
  const bin = path.join(dir, 'bin');
  const home = path.join(dir, 'home');
  const tls = path.join(dir, 'data', 'tls');
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(bin, 'kasmvncpasswd'), [
    '#!/bin/sh',
    'set -eu',
    'output=',
    'while [ "$#" -gt 0 ]; do',
    '  if [ "$1" = "-wo" ]; then shift; output="$1"; fi',
    '  shift',
    'done',
    'IFS= read -r first',
    'IFS= read -r second',
    '[ "$first" = "$second" ]',
    'printf "test-hash:%s\\n" "$(printf "%s" "$first" | sha256sum | cut -d " " -f 1)" > "$output"',
  ].join('\n'), { mode: 0o755 });
  return { dir, bin, home, tls };
}

function runAuth(env = {}) {
  const f = env.fixture;
  const result = spawnSync('sh', [script], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${f.bin}:${process.env.PATH}`,
      HOME: f.home,
      AI_BROWSER_TLS_DIR: f.tls,
      ...env.values,
    },
  });
  return result;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('persistent Viewer Basic Auth provisioning', () => {
  it('prefers a configured password file over an environment password', () => {
    const f = fixture();
    const sourceFile = path.join(f.dir, 'viewer-secret');
    fs.writeFileSync(sourceFile, 'custom-from-file-2026\n', { mode: 0o600 });

    const result = runAuth({
      fixture: f,
      values: {
        AI_BROWSER_VIEWER_PASSWORD_FILE: sourceFile,
        AI_BROWSER_VIEWER_PASSWORD: 'ignored-environment-secret',
      },
    });

    expect(result.status, result.stderr).toBe(0);
    expect(fs.readFileSync(path.join(f.tls, 'viewer-password'), 'utf8').trim()).toBe('custom-from-file-2026');
    expect(fs.readFileSync(path.join(f.tls, 'kasmvnc-passwd'), 'utf8')).toContain('test-hash:');
    expect(result.stdout).toContain('source: file');
    expect(result.stdout).not.toContain('custom-from-file-2026');
    expect(fs.lstatSync(path.join(f.tls, 'viewer-password')).mode & 0o777).toBe(0o600);
    expect(fs.lstatSync(path.join(f.tls, 'kasmvnc-passwd')).mode & 0o777).toBe(0o600);
  });

  it('uses an environment password and applies a changed value on the next start', () => {
    const f = fixture();
    const first = runAuth({ fixture: f, values: { AI_BROWSER_VIEWER_PASSWORD: 'first-viewer-secret-2026' } });
    expect(first.status, first.stderr).toBe(0);
    expect(fs.readFileSync(path.join(f.tls, 'viewer-password'), 'utf8').trim()).toBe('first-viewer-secret-2026');

    const firstHash = fs.readFileSync(path.join(f.tls, 'kasmvnc-passwd'), 'utf8');
    const second = runAuth({ fixture: f, values: { AI_BROWSER_VIEWER_PASSWORD: 'second-viewer-secret-2026' } });
    expect(second.status, second.stderr).toBe(0);
    expect(fs.readFileSync(path.join(f.tls, 'viewer-password'), 'utf8').trim()).toBe('second-viewer-secret-2026');
    const secondHash = fs.readFileSync(path.join(f.tls, 'kasmvnc-passwd'), 'utf8');
    expect(secondHash).not.toBe(firstHash);
    expect(second.stdout).toContain('source: environment');
    expect(second.stdout).not.toContain('second-viewer-secret-2026');
  });

  it('generates a random password only once and then preserves it across starts', () => {
    const f = fixture();
    const first = runAuth({ fixture: f });
    expect(first.status, first.stderr).toBe(0);
    const firstPassword = fs.readFileSync(path.join(f.tls, 'viewer-password'), 'utf8').trim();
    expect(firstPassword).toMatch(/^[a-f0-9]{64}$/);
    expect(first.stdout).toContain('source: generated');
    expect(first.stdout).toContain(`one-time Viewer login password (first initialization only): ${firstPassword}`);

    const second = runAuth({ fixture: f });
    expect(second.status, second.stderr).toBe(0);
    expect(fs.readFileSync(path.join(f.tls, 'viewer-password'), 'utf8').trim()).toBe(firstPassword);
    expect(second.stdout).toContain('source: persistent');
    expect(second.stdout).not.toContain(firstPassword);
  });

  it('fails closed when a configured password file is missing or empty', () => {
    const f = fixture();
    const missing = runAuth({
      fixture: f,
      values: { AI_BROWSER_VIEWER_PASSWORD_FILE: path.join(f.dir, 'missing-secret') },
    });
    expect(missing.status).not.toBe(0);
    expect(missing.stderr).toContain('missing or unreadable');
    expect(fs.existsSync(path.join(f.tls, 'viewer-password'))).toBe(false);

    const emptyFile = path.join(f.dir, 'empty-secret');
    fs.writeFileSync(emptyFile, '');
    const empty = runAuth({
      fixture: f,
      values: { AI_BROWSER_VIEWER_PASSWORD_FILE: emptyFile },
    });
    expect(empty.status).not.toBe(0);
    expect(empty.stderr).toContain('is empty');
  });

  it('rejects short or multiline passwords without overwriting a good persisted password', () => {
    const f = fixture();
    const good = runAuth({ fixture: f, values: { AI_BROWSER_VIEWER_PASSWORD: 'stable-viewer-secret' } });
    expect(good.status, good.stderr).toBe(0);

    const short = runAuth({ fixture: f, values: { AI_BROWSER_VIEWER_PASSWORD: 'short' } });
    expect(short.status).not.toBe(0);
    expect(short.stderr).toContain('at least 12 bytes');
    expect(fs.readFileSync(path.join(f.tls, 'viewer-password'), 'utf8').trim()).toBe('stable-viewer-secret');

    const multiline = runAuth({ fixture: f, values: { AI_BROWSER_VIEWER_PASSWORD: 'line-one\nline-two-secret' } });
    expect(multiline.status).not.toBe(0);
    expect(multiline.stderr).toContain('single line');
  });
});
