import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { MARKER, renderViewerConfig } from '../docker/render-viewer-config.cjs';

const root = path.resolve(import.meta.dirname || path.dirname(new URL(import.meta.url).pathname), '..');
const templatePath = path.join(root, 'docker/index.html');
const tempDirs = [];

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-browser-viewer-page-'));
  tempDirs.push(dir);
  const tokenFile = path.join(dir, 'mcp-token');
  const adminTokenFile = path.join(dir, 'viewer-admin-token');
  const outputFile = path.join(dir, 'index.html');
  const token = 'b'.repeat(64);
  const adminToken = 'c'.repeat(64);
  fs.writeFileSync(tokenFile, token, { mode: 0o600 });
  fs.writeFileSync(adminTokenFile, adminToken, { mode: 0o600 });
  return { dir, token, adminToken, tokenFile, adminTokenFile, outputFile };
}

function render(f, extraEnv = {}) {
  return renderViewerConfig({
    template: templatePath,
    output: f.outputFile,
    env: {
      AI_BROWSER_MCP_TOKEN_FILE: f.tokenFile,
      AI_BROWSER_VIEWER_ADMIN_TOKEN_FILE: f.adminTokenFile,
      AI_BROWSER_PUBLIC_HOST: '192.168.0.35',
      AI_BROWSER_MCP_HOST_PORT: '9235',
      ...extraEnv,
    },
  });
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('authenticated Viewer management page', () => {
  it('injects the MCP token and private Viewer-admin token only into the runtime page', () => {
    const f = fixture();
    const result = render(f);
    const rendered = fs.readFileSync(f.outputFile, 'utf8');
    const template = fs.readFileSync(templatePath, 'utf8');

    expect(result.endpoint).toBe('https://192.168.0.35:9235/mcp');
    expect(rendered).toContain(f.token);
    expect(rendered).toContain(f.adminToken);
    expect(rendered).toContain('https://192.168.0.35:9235/admin/token/rotate');
    expect(rendered).not.toContain(MARKER);
    expect(template).not.toContain(f.token);
    expect(template).not.toContain(f.adminToken);
    expect(fs.statSync(f.outputFile).mode & 0o777).toBe(0o644);
  });

  it('rejects malformed MCP/admin tokens, public hosts and missing template markers', () => {
    const f = fixture();
    fs.writeFileSync(f.tokenFile, 'not-a-token');
    expect(() => render(f)).toThrow(/MCP bearer token file must contain exactly 64 hexadecimal characters/);

    fs.writeFileSync(f.tokenFile, f.token);
    fs.writeFileSync(f.adminTokenFile, 'not-an-admin-token');
    expect(() => render(f)).toThrow(/Viewer management token file must contain exactly 64 hexadecimal characters/);

    fs.writeFileSync(f.adminTokenFile, f.adminToken);
    expect(() => render(f, { AI_BROWSER_PUBLIC_HOST: 'attacker.example' })).toThrow(/valid IPv4 address/);

    const invalidTemplate = path.join(f.dir, 'invalid.html');
    fs.writeFileSync(invalidTemplate, '<html>no runtime marker</html>');
    expect(() => renderViewerConfig({
      template: invalidTemplate,
      output: f.outputFile,
      env: {
        AI_BROWSER_MCP_TOKEN_FILE: f.tokenFile,
        AI_BROWSER_VIEWER_ADMIN_TOKEN_FILE: f.adminTokenFile,
        AI_BROWSER_PUBLIC_HOST: '192.168.0.35',
      },
    })).toThrow(/exactly one runtime config marker/);
  });

  it('offers token reveal/copy and manual rotation using the separate admin secret', () => {
    const html = fs.readFileSync(templatePath, 'utf8');
    expect(html).toContain('id="toggle-token"');
    expect(html).toContain('id="copy-token"');
    expect(html).toContain('id="copy-config"');
    expect(html).toContain('id="rotate-token"');
    expect(html).toContain("method: 'POST'");
    expect(html).toContain("'X-AI-Browser-Admin-Token': runtimeConfig.adminToken");
    const rotateHandler = html.match(/rotateButton.addEventListener\('click',[\s\S]*?function openDesktop/)?.[0] || '';
    expect(rotateHandler).toContain("'X-AI-Browser-Admin-Token': runtimeConfig.adminToken");
    expect(rotateHandler).not.toContain("Authorization: `Bearer ${runtimeConfig.token}`");
    expect(html).toContain('旧 Token 会立即失效');
    expect(html).not.toContain("localStorage.getItem('aiBrowserCertificateTrusted')");
    expect(html).not.toMatch(/openDesktop\(\);\s*\}\s*$/);

    const configHandler = html.match(/document.getElementById\('copy-config'\)[\s\S]*?rotateButton.addEventListener/)?.[0] || '';
    expect(configHandler).toContain('mcpServers');
    expect(configHandler).toContain("Authorization: `Bearer ${runtimeConfig.token}`");
    expect(configHandler).not.toContain('adminToken');
  });

  it('keeps the page script syntactically valid after runtime config injection', () => {
    const f = fixture();
    render(f);
    const html = fs.readFileSync(f.outputFile, 'utf8');
    const inlineScript = html.match(/<script>([\s\S]*?)<\/script>/i)?.[1];
    expect(inlineScript).toBeTruthy();
    const scriptPath = path.join(f.dir, 'inline.js');
    fs.writeFileSync(scriptPath, inlineScript);
    const checked = spawnSync(process.execPath, ['--check', scriptPath], { encoding: 'utf8' });
    expect(checked.status, checked.stderr).toBe(0);
  });
});
