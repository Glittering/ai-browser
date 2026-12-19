import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname || path.dirname(new URL(import.meta.url).pathname), '..');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');

function dockerIgnorePatterns() {
  return read('.dockerignore')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));
}

describe('Docker build context contract', () => {
  it('excludes generated release artifacts from the repository-root dist directory', () => {
    const patterns = dockerIgnorePatterns();
    expect(patterns).toContain('dist/*');
  });

  it('does not use a broad dist rule that can hide dependency-internal dist directories', () => {
    const patterns = dockerIgnorePatterns();
    expect(patterns).not.toContain('dist');
    expect(patterns).not.toContain('**/dist');
    expect(patterns).not.toContain('**/dist/**');
  });

  it('continues to exclude the host dependency tree and test-only material', () => {
    const patterns = dockerIgnorePatterns();
    for (const required of ['node_modules', 'tests', 'e2e', 'docs']) {
      expect(patterns).toContain(required);
    }
  });

  it('excludes one-off tooling assets but keeps the runtime coverage probe', () => {
    const patterns = dockerIgnorePatterns();
    expect(patterns).toContain('tools/_oneoff/');
    expect(patterns).not.toContain('tools');
    expect(fs.existsSync(path.join(root, 'tools/coverage_probe.cjs'))).toBe(true);
  });

  it('keeps runtime source and deployment files in the build context', () => {
    const dockerfile = read('Dockerfile');
    const packageJson = JSON.parse(read('package.json'));
    expect(dockerfile).toContain('COPY --chown=node:node package.json package-lock.json ./');
    expect(dockerfile).toContain('COPY --chown=node:node . .');
    expect(packageJson.main).toBe('src/main/index.js');
    expect(fs.existsSync(path.join(root, packageJson.main))).toBe(true);
    for (const required of [
      'docker/entrypoint.sh',
      'docker/run-desktop.sh',
      'docker/healthcheck.cjs',
    ]) {
      expect(dockerfile).toContain(required);
      expect(fs.existsSync(path.join(root, required))).toBe(true);
    }

    const patterns = dockerIgnorePatterns();
    for (const required of ['src', 'docker', 'package.json', 'package-lock.json']) {
      expect(patterns).not.toContain(required);
    }
  });

  it('installs dependencies as the runtime user and gives copied app files that ownership', () => {
    const dockerfile = read('Dockerfile');
    const installDirs = dockerfile.indexOf('install -d -o node -g node /app');
    const runtimeUser = dockerfile.indexOf('USER node');
    const dependencyInstall = dockerfile.indexOf('RUN npm ci --omit=dev');

    expect(installDirs).toBeGreaterThanOrEqual(0);
    expect(runtimeUser).toBeGreaterThan(installDirs);
    expect(dependencyInstall).toBeGreaterThan(runtimeUser);

    const appCopies = dockerfile
      .split('\n')
      .filter((line) => line.startsWith('COPY ')
        && (line.includes(' . .') || line.endsWith(' ./') || line.includes(' /app/')));
    expect(appCopies.length).toBeGreaterThan(0);
    expect(appCopies.every((line) => line.startsWith('COPY --chown=node:node '))).toBe(true);
  });

  it('owns the persistent volume root so the runtime user can create top-level data directories', () => {
    const dockerfile = read('Dockerfile');
    const volumeRoot = dockerfile.indexOf('install -d -o node -g node /app /data /data/user-data');
    const runtimeUser = dockerfile.indexOf('USER node');

    expect(volumeRoot).toBeGreaterThanOrEqual(0);
    expect(runtimeUser).toBeGreaterThan(volumeRoot);
  });

  it('does not add a recursive ownership rewrite over the installed application', () => {
    const dockerfile = read('Dockerfile');
    expect(dockerfile.includes('chown -R node:node /app')).toBe(false);
  });

  it('performs the Electron setuid sandbox permission step as root and returns to node', () => {
    const dockerfile = read('Dockerfile');
    const dependencyInstall = dockerfile.indexOf('RUN npm ci --omit=dev');
    const rootUser = dockerfile.lastIndexOf('USER root');
    const sandboxOwner = dockerfile.indexOf('chown root:root /app/node_modules/electron/dist/chrome-sandbox');
    const sandboxMode = dockerfile.indexOf('chmod 4755 /app/node_modules/electron/dist/chrome-sandbox');
    const finalRuntimeUser = dockerfile.lastIndexOf('USER node');

    expect(rootUser).toBeGreaterThan(dependencyInstall);
    expect(sandboxOwner).toBeGreaterThan(rootUser);
    expect(sandboxMode).toBeGreaterThan(sandboxOwner);
    expect(finalRuntimeUser).toBeGreaterThan(sandboxMode);
  });
});
