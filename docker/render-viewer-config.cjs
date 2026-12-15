'use strict';

const fs = require('node:fs');
const net = require('node:net');

const MARKER = '<!-- AI_BROWSER_RUNTIME_CONFIG -->';

function renderViewerConfig({ template, output, env = process.env }) {
  const tokenFile = env.AI_BROWSER_MCP_TOKEN_FILE || '/data/auth/mcp-token';
  const token = fs.readFileSync(tokenFile, 'utf8').trim();
  if (!/^[a-f0-9]{64}$/i.test(token)) {
    throw new Error('MCP bearer token file must contain exactly 64 hexadecimal characters');
  }

  const adminTokenFile = env.AI_BROWSER_VIEWER_ADMIN_TOKEN_FILE || '/data/auth/viewer-admin-token';
  const adminToken = fs.readFileSync(adminTokenFile, 'utf8').trim();
  if (!/^[a-f0-9]{64}$/i.test(adminToken)) {
    throw new Error('Viewer management token file must contain exactly 64 hexadecimal characters');
  }

  const publicHost = String(env.AI_BROWSER_PUBLIC_HOST || '').trim();
  if (net.isIP(publicHost) !== 4) {
    throw new Error('AI_BROWSER_PUBLIC_HOST must be a valid IPv4 address');
  }

  const mcpPort = Number(env.AI_BROWSER_MCP_HOST_PORT || env.AI_BROWSER_MCP_HTTP_PORT || 9233);
  if (!Number.isInteger(mcpPort) || mcpPort < 1 || mcpPort > 65535) {
    throw new Error('AI_BROWSER_MCP_HOST_PORT must be a valid TCP port');
  }

  const source = fs.readFileSync(template, 'utf8');
  const first = source.indexOf(MARKER);
  if (first < 0 || source.indexOf(MARKER, first + MARKER.length) >= 0) {
    throw new Error('Viewer template must contain exactly one runtime config marker');
  }

  const endpoint = `https://${publicHost}:${mcpPort}/mcp`;
  const rotateEndpoint = `https://${publicHost}:${mcpPort}/admin/token/rotate`;
  const runtimeConfig = JSON.stringify({ token, adminToken, mcpUrl: endpoint, rotateUrl: rotateEndpoint });
  const block = `<script type="application/json" id="ai-browser-runtime-config">${runtimeConfig}</script>`;
  const rendered = source.slice(0, first) + block + source.slice(first + MARKER.length);

  fs.mkdirSync(require('node:path').dirname(output), { recursive: true });
  fs.writeFileSync(output, rendered, { encoding: 'utf8', mode: 0o644 });
  fs.chmodSync(output, 0o644);
  return { output, endpoint };
}

if (require.main === module) {
  const [template, output] = process.argv.slice(2);
  if (!template || !output) {
    console.error('Usage: node render-viewer-config.cjs <template.html> <output.html>');
    process.exit(2);
  }
  const result = renderViewerConfig({ template, output });
  process.stdout.write(`[docker] rendered authenticated Viewer management page to ${result.output}\n`);
}

module.exports = { MARKER, renderViewerConfig };
