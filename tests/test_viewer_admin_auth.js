import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const root = path.resolve(import.meta.dirname || path.dirname(new URL(import.meta.url).pathname), '..');
const script = path.join(root, 'docker/provision-viewer-admin-auth.sh');
const tempDirs = [];

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-browser-viewer-admin-auth-'));
  tempDirs.push(dir);
  return {
    dir,
    authDir: path.join(dir, 'auth'),
    tokenFile: path.join(dir, 'auth', 'viewer-admin-token'),
  };
}

function run(f, extraEnv = {}) {
  return spawnSync('sh', [script], {
    encoding: 'utf8',
    env: {
      ...process.env,
      AI_BROWSER_AUTH_DIR: f.authDir,
      AI_BROWSER_VIEWER_ADMIN_TOKEN_FILE: f.tokenFile,
      ...extraEnv,
    },
  });
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('Viewer-only management credential', () => {
  it('generates a random admin token once and preserves it on restart without logging it', () => {
    const f = fixture();
    const first = run(f);
    expect(first.status, first.stderr).toBe(0);
    const token = fs.readFileSync(f.tokenFile, 'utf8').trim();
    expect(token).toMatch(/^[a-f0-9]{64}$/);
    expect(first.stdout).not.toContain(token);
    expect(fs.statSync(f.tokenFile).mode & 0o777).toBe(0o600);
    expect(fs.statSync(f.authDir).mode & 0o777).toBe(0o700);

    const second = run(f);
    expect(second.status, second.stderr).toBe(0);
    expect(fs.readFileSync(f.tokenFile, 'utf8').trim()).toBe(token);
    expect(second.stdout).not.toContain(token);
  });

  it('fails closed if an existing admin token file is malformed', () => {
    const f = fixture();
    fs.mkdirSync(f.authDir, { recursive: true });
    fs.writeFileSync(f.tokenFile, 'invalid');
    const result = run(f);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('exactly 64 hex characters');
    expect(fs.readFileSync(f.tokenFile, 'utf8')).toBe('invalid');
  });
});
