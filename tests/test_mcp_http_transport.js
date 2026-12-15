import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { bearerTokenMatches, startMcpHttpTransport } from '../src/main/mcp_http_transport.js';

const token = 'a'.repeat(64);
const viewerAdminToken = 'c'.repeat(64);
let tempDir;
let port;
let tokenFile;
let viewerAdminTokenFile;
let viewerPageFile;
let gatewayEnv;
let gateway;
const viewerOrigin = 'https://127.0.0.1:6080';

function createTestServer() {
  const server = new Server(
    { name: 'mcp-http-transport-test', version: '1.0.0' },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [{
      name: 'echo',
      description: 'Echo a value',
      inputSchema: {
        type: 'object',
        properties: { value: { type: 'string' } },
        required: ['value'],
      },
    }],
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => ({
    content: [{ type: 'text', text: String(request.params.arguments?.value ?? '') }],
  }));
  return server;
}

async function unusedPort() {
  const probe = net.createServer();
  await new Promise((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', resolve);
  });
  const value = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  return value;
}

function request({
  body,
  authorization = `Bearer ${token}`,
  sessionId,
  host = `127.0.0.1:${port}`,
  requestPath = '/mcp',
  method = 'POST',
  origin,
  extraHeaders = {},
}) {
  const payload = body === undefined ? '' : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: '127.0.0.1',
      port,
      path: requestPath,
      method,
      agent: false,
      rejectUnauthorized: false,
      headers: {
        Host: host,
        ...(authorization !== null ? { Authorization: authorization } : {}),
        ...(origin ? { Origin: origin } : {}),
        ...extraHeaders,
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
        ...(method === 'POST' ? { Accept: 'application/json, text/event-stream' } : {}),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = raw ? JSON.parse(raw) : null; } catch { /* protocol error body remains available */ }
        resolve({ status: res.statusCode, headers: res.headers, body: json, raw });
      });
    });
    req.once('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function initializeSession(id) {
  const result = await request({
    body: {
      jsonrpc: '2.0',
      id,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: `test-client-${id}`, version: '1.0.0' },
      },
    },
  });
  expect(result.status).toBe(200);
  expect(result.headers['mcp-session-id']).toBeTruthy();
  expect(result.body?.result?.serverInfo?.name).toBe('mcp-http-transport-test');
  return result.headers['mcp-session-id'];
}

describe('HTTPS Streamable HTTP MCP transport', () => {
  beforeAll(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-browser-mcp-http-'));
    const certFile = path.join(tempDir, 'cert.pem');
    const keyFile = path.join(tempDir, 'key.pem');
    tokenFile = path.join(tempDir, 'token');
    viewerAdminTokenFile = path.join(tempDir, 'viewer-admin-token');
    viewerPageFile = path.join(tempDir, 'viewer-index.html');
    fs.writeFileSync(viewerAdminTokenFile, viewerAdminToken, { mode: 0o600 });
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', keyFile, '-out', certFile, '-days', '1',
      '-subj', '/CN=127.0.0.1',
      '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost',
    ]);
    fs.writeFileSync(tokenFile, token, { mode: 0o600 });
    port = await unusedPort();
    fs.writeFileSync(viewerPageFile,
      '<script type="application/json" id="ai-browser-runtime-config">' + JSON.stringify({ token, adminToken: viewerAdminToken, mcpUrl: `https://127.0.0.1:${port}/mcp`, rotateUrl: `https://127.0.0.1:${port}/admin/token/rotate` }) + '</script>',
      { mode: 0o644 },
    );
    gatewayEnv = {
      AI_BROWSER_MCP_HTTP_PORT: String(port),
      AI_BROWSER_MCP_BIND_HOST: '127.0.0.1',
      AI_BROWSER_MCP_TOKEN_FILE: tokenFile,
      AI_BROWSER_VIEWER_ADMIN_TOKEN_FILE: viewerAdminTokenFile,
      AI_BROWSER_TLS_CERT_FILE: certFile,
      AI_BROWSER_TLS_KEY_FILE: keyFile,
      AI_BROWSER_PUBLIC_HOST: '127.0.0.1',
      AI_BROWSER_MCP_HOST_PORT: String(port),
      AI_BROWSER_VIEWER_HOST_PORT: '6080',
      AI_BROWSER_VIEWER_PAGE_FILE: viewerPageFile,
    };
    gateway = await startMcpHttpTransport({ createServer: createTestServer, env: gatewayEnv });
  });

  afterAll(async () => {
    if (gateway) await gateway.close();
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('compares bearer tokens without leaking length differences into timingSafeEqual', () => {
    expect(bearerTokenMatches(`Bearer ${token}`, token)).toBe(true);
    expect(bearerTokenMatches('Bearer wrong', token)).toBe(false);
    expect(bearerTokenMatches(`Basic ${token}`, token)).toBe(false);
    expect(bearerTokenMatches(undefined, token)).toBe(false);
  });

  it('rejects missing and wrong bearer tokens before creating MCP sessions', async () => {
    const noToken = await request({ authorization: null });
    const wrongToken = await request({ authorization: 'Bearer wrong-token' });
    expect(noToken.status).toBe(401);
    expect(wrongToken.status).toBe(401);
    expect(noToken.headers['www-authenticate']).toContain('Bearer');
    expect(gateway.sessions.size).toBe(0);
  });

  it('rejects an untrusted Host header to prevent DNS-rebinding access', async () => {
    const result = await request({ host: 'attacker.example:443' });
    expect(result.status).toBe(403);
    expect(result.body).toEqual({ error: 'invalid_host' });
  });

  it('preflights the token-management endpoint only for the exact authenticated Viewer origin', async () => {
    const preflight = await request({
      requestPath: '/admin/token/rotate',
      method: 'OPTIONS',
      authorization: null,
      origin: viewerOrigin,
      extraHeaders: {
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'x-ai-browser-admin-token',
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers['access-control-allow-origin']).toBe(viewerOrigin);
    expect(preflight.headers['access-control-allow-methods']).toContain('POST');
    expect(preflight.headers['access-control-allow-headers']).toContain('X-AI-Browser-Admin-Token');

    const evilOrigin = await request({
      requestPath: '/admin/token/rotate',
      method: 'OPTIONS',
      authorization: null,
      origin: 'https://attacker.example',
      extraHeaders: { 'Access-Control-Request-Method': 'POST' },
    });
    expect(evilOrigin.status).toBe(403);
    expect(evilOrigin.body).toEqual({ error: 'invalid_origin' });

    const noOrigin = await request({
      requestPath: '/admin/token/rotate',
      method: 'POST',
      origin: undefined,
    });
    expect(noOrigin.status).toBe(403);
  });

  it('keeps independent stateful HTTP sessions and routes tool calls to the right server', async () => {
    const [sessionA, sessionB] = await Promise.all([initializeSession(1), initializeSession(2)]);
    expect(sessionA).not.toBe(sessionB);
    expect(gateway.sessions.size).toBe(2);

    for (const [sessionId, notificationId] of [[sessionA, 3], [sessionB, 4]]) {
      const initialized = await request({
        sessionId,
        body: { jsonrpc: '2.0', method: 'notifications/initialized' },
      });
      expect([200, 202, 204]).toContain(initialized.status);
    }

    const list = await request({
      sessionId: sessionA,
      body: { jsonrpc: '2.0', id: 5, method: 'tools/list', params: {} },
    });
    expect(list.status).toBe(200);
    expect(list.body.result.tools.map((tool) => tool.name)).toContain('echo');

    const [resultA, resultB] = await Promise.all([
      request({
        sessionId: sessionA,
        body: { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'echo', arguments: { value: 'worker-A' } } },
      }),
      request({
        sessionId: sessionB,
        body: { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'echo', arguments: { value: 'worker-B' } } },
      }),
    ]);
    expect(resultA.body.result.content[0].text).toBe('worker-A');
    expect(resultB.body.result.content[0].text).toBe('worker-B');

    const missing = await request({
      sessionId: 'not-a-valid-session',
      body: { jsonrpc: '2.0', id: 8, method: 'tools/list', params: {} },
    });
    expect(missing.status).toBe(404);
  });

  it('rotates the MCP token only on an authenticated Viewer action and closes old sessions', async () => {
    const sessionsBeforeRotation = gateway.sessions.size;
    const sessionId = await initializeSession(20);
    expect(gateway.sessions.size).toBe(sessionsBeforeRotation + 1);
    const originalToken = fs.readFileSync(tokenFile, 'utf8').trim();
    expect(originalToken).toBe(token);

    const mcpTokenCannotRotate = await request({
      requestPath: '/admin/token/rotate',
      method: 'POST',
      origin: viewerOrigin,
      authorization: `Bearer ${originalToken}`,
    });
    expect(mcpTokenCannotRotate.status).toBe(401);

    const wrongAdminToken = await request({
      requestPath: '/admin/token/rotate',
      method: 'POST',
      origin: viewerOrigin,
      authorization: null,
      extraHeaders: { 'X-AI-Browser-Admin-Token': 'incorrect-admin-token' },
    });
    expect(wrongAdminToken.status).toBe(401);
    expect(gateway.sessions.size).toBe(sessionsBeforeRotation + 1);

    const rotated = await request({
      requestPath: '/admin/token/rotate',
      method: 'POST',
      origin: viewerOrigin,
      authorization: null,
      extraHeaders: { 'X-AI-Browser-Admin-Token': viewerAdminToken },
    });
    expect(rotated.status).toBe(200);
    expect(rotated.headers['access-control-allow-origin']).toBe(viewerOrigin);
    expect(rotated.body.token).toMatch(/^[a-f0-9]{64}$/);
    expect(rotated.body.token).not.toBe(originalToken);
    expect(fs.readFileSync(tokenFile, 'utf8').trim()).toBe(rotated.body.token);
    expect(fs.statSync(tokenFile).mode & 0o777).toBe(0o600);
    const updatedPage = fs.readFileSync(viewerPageFile, 'utf8');
    const runtimePattern = new RegExp('<script type="application/json" id="ai-browser-runtime-config">([\\s\\S]*?)</script>');
    const runtimeBlock = updatedPage.match(runtimePattern)?.[1];
    expect(JSON.parse(runtimeBlock).token).toBe(rotated.body.token);
    expect(JSON.parse(runtimeBlock).adminToken).toBe(viewerAdminToken);
    expect(gateway.sessions.size).toBe(0);

    const oldToken = await request({
      requestPath: '/healthz',
      method: 'GET',
      authorization: `Bearer ${originalToken}`,
    });
    expect(oldToken.status).toBe(401);

    const newToken = await request({
      requestPath: '/healthz',
      method: 'GET',
      authorization: `Bearer ${rotated.body.token}`,
    });
    expect(newToken.status).toBe(200);
    expect(newToken.body).toEqual({ ok: true });

    const oldSession = await request({
      body: { jsonrpc: '2.0', id: 21, method: 'tools/list', params: {} },
      sessionId,
      authorization: `Bearer ${rotated.body.token}`,
    });
    expect(oldSession.status).toBe(404);

    // A normal service restart must keep the manually rotated token. The page
    // file is re-read by the client and remains aligned with the persistent token.
    await gateway.close();
    gateway = await startMcpHttpTransport({ createServer: createTestServer, env: gatewayEnv });
    expect(fs.readFileSync(tokenFile, 'utf8').trim()).toBe(rotated.body.token);
    const afterRestart = await request({
      requestPath: '/healthz',
      method: 'GET',
      authorization: `Bearer ${rotated.body.token}`,
    });
    expect(afterRestart.status).toBe(200);
    const pageAfterRestart = fs.readFileSync(viewerPageFile, 'utf8');
    const currentConfig = JSON.parse(pageAfterRestart.match(runtimePattern)?.[1]);
    expect(currentConfig.token).toBe(rotated.body.token);
  });
});
