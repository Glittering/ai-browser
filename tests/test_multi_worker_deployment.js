import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname || path.dirname(new URL(import.meta.url).pathname), '..');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');

describe('per-Agent Docker worker deployment', () => {
  it('uses generated container names and per-project volumes with separate Viewer/MCP host ports', () => {
    const compose = read('compose.yaml');
    expect(compose).not.toContain('container_name:');
    expect(compose).toContain('AI_BROWSER_WEB_PORT:-6080');
    expect(compose).toContain('AI_BROWSER_MCP_HOST_PORT:-9233');
    expect(compose).toContain('ai-browser-data:/data');
    expect(compose).toContain('AI_BROWSER_AGENT_NAME:');
    expect(compose).toContain('AI_BROWSER_AGENT_SCOPE:');
    expect(compose).toContain('AI_BROWSER_MCP_TRANSPORT: "http"');
    expect(compose).toContain('AI_BROWSER_MCP_TOKEN_FILE: /data/auth/mcp-token');
    expect(compose).not.toMatch(/(?:9223|5900):(?:9223|5900)/);
  });

  it('keeps the browser-control WebSocket private and adds only the authenticated MCP listener', () => {
    const config = read('src/shared/config.js');
    expect(config).toContain("wsBindHost: process.env.AI_BROWSER_WS_HOST || '127.0.0.1'");
    const compose = read('compose.yaml');
    expect(compose).toContain('AI_BROWSER_PORT: "9223"');
    expect(compose).toContain('AI_BROWSER_MCP_HTTP_PORT: "9233"');
    expect(compose).toMatch(/AI_BROWSER_MCP_HOST_PORT:-9233\}:9233/);
  });

  it('uses the original MCP handler implementation and keeps stdio as the default transport', () => {
    const mcp = read('src/main/mcp_server.js');
    expect(mcp).toContain('function createMcpServer()');
    expect(mcp).toContain("process.env.AI_BROWSER_MCP_TRANSPORT === 'http'");
    expect(mcp).toContain('new StdioServerTransport()');
    expect(mcp).toContain('startMcpHttpTransport({ createServer: createMcpServer })');
  });

  it('persists a per-volume 256-bit MCP bearer token with private file permissions', () => {
    const provision = read('docker/provision-mcp-auth.sh');
    expect(provision).toContain('openssl rand -hex 32');
    expect(provision).toContain('umask 077');
    expect(provision).toContain('chmod 0600');
    expect(provision).toContain('AUTH_DIR=/data/auth');
    expect(provision).toContain('TOKEN_FILE="$AUTH_DIR/mcp-token"');
    const transport = read('src/main/mcp_http_transport.js');
    expect(transport).toContain('timingSafeEqual');
    expect(transport).toContain('enableDnsRebindingProtection: true');
    expect(transport).toContain('sessionIdGenerator: () => randomUUID()');
    expect(transport).toContain('req.headers.authorization');
  });

  it('provides worker lifecycle commands without deleting persistent volumes on stop', () => {
    const helper = read('scripts/worker.sh');
    expect(helper).toContain('docker compose -p "$WORKER_ID"');
    expect(helper).toContain('up -d --build');
    expect(helper).toContain('compose down');
    expect(helper).toContain('rotate-token');
    expect(helper).toContain('credentials');
    expect(helper).not.toMatch(/(^|\\s)(?:docker compose|compose) down -v(\\s|$)/m);
    expect(helper).toContain('AI_BROWSER_AGENT_SCOPE="$WORKER_ID"');
  });
});
