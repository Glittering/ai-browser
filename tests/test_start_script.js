import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const { buildElectronArgs } = require('../scripts/start.cjs');

describe('Electron Linux container launch arguments', () => {
  it('passes --no-sandbox before app startup in the default restricted-container mode', () => {
    expect(buildElectronArgs('/app', {}, 'linux')).toEqual(['--no-sandbox', '/app']);
    expect(buildElectronArgs('/app', { AI_BROWSER_SANDBOX: '0' }, 'linux')).toEqual(['--no-sandbox', '/app']);
  });

  it('does not disable the OS sandbox when explicitly requested', () => {
    expect(buildElectronArgs('/app', { AI_BROWSER_SANDBOX: '1' }, 'linux')).toEqual(['/app']);
  });

  it('does not change native macOS or Windows launches', () => {
    expect(buildElectronArgs('/app', {}, 'darwin')).toEqual(['/app']);
    expect(buildElectronArgs('/app', {}, 'win32')).toEqual(['/app']);
  });
});
