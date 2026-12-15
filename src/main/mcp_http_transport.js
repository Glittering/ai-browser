import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

const MAX_SESSIONS = 32;
const MAX_REQUEST_BODY_SIZE = 8 * 1024 * 1024;

function secretValuesMatch(suppliedValue, expectedValue) {
  if (typeof suppliedValue !== 'string' || !expectedValue) return false;
  const supplied = suppliedValue.trim();
  if (!supplied) return false;

  // Hash both values first so timingSafeEqual always receives equal-length buffers.
  const suppliedDigest = createHash('sha256').update(supplied, 'utf8').digest();
  const expectedDigest = createHash('sha256').update(expectedValue, 'utf8').digest();
  return timingSafeEqual(suppliedDigest, expectedDigest);
}

export function bearerTokenMatches(header, expectedToken) {
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false;
  return secretValuesMatch(header.slice(7), expectedToken);
}

function requiredFile(filePath, label) {
  let value;
  try {
    value = fs.readFileSync(filePath);
  } catch (error) {
    throw new Error(`Cannot read ${label} file ${filePath}: ${error.message}`);
  }
  if (!value.length) throw new Error(`${label} file is empty: ${filePath}`);
  return value;
}

function writeJson(res, statusCode, payload, extraHeaders = {}) {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const body = Buffer.from(JSON.stringify(payload));
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'Pragma': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(body);
}

function writeNoContent(res, headers = {}) {
  res.writeHead(204, {
    'Cache-Control': 'no-store',
    'Vary': 'Origin',
    ...headers,
  });
  res.end();
}

function persistBearerToken(tokenFile, nextToken) {
  const directory = path.dirname(tokenFile);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporaryFile = `${tokenFile}.tmp-${process.pid}-${randomUUID()}`;
  try {
    fs.writeFileSync(temporaryFile, `${nextToken}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    fs.chmodSync(temporaryFile, 0o600);
    fs.renameSync(temporaryFile, tokenFile);
    fs.chmodSync(tokenFile, 0o600);
  } catch (error) {
    try { fs.rmSync(temporaryFile, { force: true }); } catch { /* preserve original error */ }
    throw error;
  }
}

function persistViewerRuntimeToken(pageFile, nextToken) {
  if (!pageFile) throw new Error('Viewer runtime management page is not configured');
  const source = fs.readFileSync(pageFile, 'utf8');
  const runtimePattern = new RegExp('(<script type="application/json" id="ai-browser-runtime-config">)([\\s\\S]*?)(</script>)', 'g');
  const matches = [...source.matchAll(runtimePattern)];
  if (matches.length !== 1) {
    throw new Error('Viewer runtime config block must exist exactly once');
  }

  let config;
  try {
    config = JSON.parse(matches[0][2]);
  } catch {
    throw new Error('Viewer runtime config block is invalid JSON');
  }
  config.token = nextToken;
  const updated = source.replace(matches[0][0], `${matches[0][1]}${JSON.stringify(config)}${matches[0][3]}`);
  const temporaryFile = `${pageFile}.tmp-${process.pid}-${randomUUID()}`;
  try {
    fs.writeFileSync(temporaryFile, updated, { encoding: 'utf8', mode: 0o644, flag: 'wx' });
    fs.chmodSync(temporaryFile, 0o644);
    fs.renameSync(temporaryFile, pageFile);
    fs.chmodSync(pageFile, 0o644);
  } catch (error) {
    try { fs.rmSync(temporaryFile, { force: true }); } catch { /* preserve original error */ }
    throw error;
  }
}

function adminCorsHeaders(origin) {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'X-AI-Browser-Admin-Token',
    'Access-Control-Max-Age': '600',
    'Vary': 'Origin',
  };
}

/**
 * Expose the existing MCP Server handlers through HTTPS Streamable HTTP.
 * The unauthenticated browser-control WS is never exposed.
 *
 * The token management endpoint is deliberately narrower than MCP:
 * - exact Viewer HTTPS Origin only;
 * - separate Viewer-admin secret required for POST (never given to Agents);
 * - the MCP Bearer token alone cannot rotate itself;
 * - only manual POST /admin/token/rotate is accepted;
 * - successful rotation invalidates existing sessions and the old token.
 */
export async function startMcpHttpTransport({ createServer, env = process.env }) {
  if (typeof createServer !== 'function') throw new TypeError('createServer must be a function');

  const port = Number(env.AI_BROWSER_MCP_HTTP_PORT || 9233);
  const host = env.AI_BROWSER_MCP_BIND_HOST || '0.0.0.0';
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid AI_BROWSER_MCP_HTTP_PORT: ${env.AI_BROWSER_MCP_HTTP_PORT}`);
  }

  const tokenFile = env.AI_BROWSER_MCP_TOKEN_FILE || '/data/auth/mcp-token';
  let token = requiredFile(tokenFile, 'MCP bearer token').toString('utf8').trim();
  if (!/^[a-f0-9]{64}$/i.test(token)) {
    throw new Error('MCP bearer token must be 32 random bytes encoded as 64 hex characters');
  }

  const viewerAdminTokenFile = env.AI_BROWSER_VIEWER_ADMIN_TOKEN_FILE || '/data/auth/viewer-admin-token';
  const viewerAdminToken = requiredFile(viewerAdminTokenFile, 'Viewer management token').toString('utf8').trim();
  if (!/^[a-f0-9]{64}$/i.test(viewerAdminToken)) {
    throw new Error('Viewer management token must be 32 random bytes encoded as 64 hex characters');
  }

  const cert = requiredFile(env.AI_BROWSER_TLS_CERT_FILE || '/data/tls/server.crt', 'TLS certificate');
  const key = requiredFile(env.AI_BROWSER_TLS_KEY_FILE || '/data/tls/server.key', 'TLS private key');

  const publicHost = String(env.AI_BROWSER_PUBLIC_HOST || '').trim();
  const hostPort = Number(env.AI_BROWSER_MCP_HOST_PORT || port);
  const viewerHostPort = Number(env.AI_BROWSER_VIEWER_HOST_PORT || 6080);
  if (!Number.isInteger(viewerHostPort) || viewerHostPort < 1 || viewerHostPort > 65535) {
    throw new Error(`Invalid AI_BROWSER_VIEWER_HOST_PORT: ${env.AI_BROWSER_VIEWER_HOST_PORT}`);
  }

  const viewerOrigin = publicHost ? `https://${publicHost}:${viewerHostPort}` : null;
  const viewerRuntimePageFile = String(env.AI_BROWSER_VIEWER_PAGE_FILE || '').trim();
  const allowedHosts = new Set([
    ...(publicHost ? [`${publicHost}:${hostPort}`] : []),
    `127.0.0.1:${port}`,
    `localhost:${port}`,
    ...String(env.AI_BROWSER_MCP_ALLOWED_HOSTS || '')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean),
  ]);

  const sessions = new Map();
  let tokenRotationInProgress = false;

  async function disposeSession(session, closeTransport = false) {
    if (session.closed) return;
    session.closed = true;
    if (session.id && sessions.get(session.id) === session) sessions.delete(session.id);

    if (closeTransport && session.transport) {
      await session.transport.close().catch(() => {});
    }
    if (session.mcpServer) {
      await session.mcpServer.close().catch((error) => {
        console.error('[mcp-http] MCP session close failed:', error.message);
      });
    }
  }

  const server = https.createServer({ cert, key, minVersion: 'TLSv1.2' }, async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Referrer-Policy', 'no-referrer');

    const hostHeader = String(req.headers.host || '');
    if (!allowedHosts.has(hostHeader)) {
      writeJson(res, 403, { error: 'invalid_host' });
      return;
    }

    let pathname;
    try {
      pathname = new URL(req.url || '/', `https://${hostHeader}`).pathname;
    } catch {
      writeJson(res, 400, { error: 'invalid_request_target' });
      return;
    }

    if (pathname === '/admin/token/rotate') {
      const origin = String(req.headers.origin || '');
      if (!viewerOrigin || origin !== viewerOrigin) {
        writeJson(res, 403, { error: 'invalid_origin' });
        return;
      }

      const corsHeaders = adminCorsHeaders(origin);
      if (req.method === 'OPTIONS') {
        const requestedMethod = String(req.headers['access-control-request-method'] || '').toUpperCase();
        const requestedHeaders = String(req.headers['access-control-request-headers'] || '')
          .split(',')
          .map((item) => item.trim().toLowerCase())
          .filter(Boolean);
        if (requestedMethod !== 'POST' || requestedHeaders.some((item) => item !== 'x-ai-browser-admin-token')) {
          writeJson(res, 403, { error: 'invalid_preflight' }, corsHeaders);
          return;
        }
        writeNoContent(res, corsHeaders);
        return;
      }

      if (req.method !== 'POST') {
        writeJson(res, 405, { error: 'method_not_allowed' }, { Allow: 'POST, OPTIONS', ...corsHeaders });
        return;
      }

      if (!secretValuesMatch(req.headers['x-ai-browser-admin-token'], viewerAdminToken)) {
        writeJson(res, 401, { error: 'unauthorized' }, corsHeaders);
        return;
      }
      if (tokenRotationInProgress) {
        writeJson(res, 409, { error: 'rotation_in_progress' }, corsHeaders);
        return;
      }

      if (!viewerRuntimePageFile) {
        writeJson(res, 503, { error: 'viewer_management_page_unavailable' }, corsHeaders);
        return;
      }

      tokenRotationInProgress = true;
      try {
        const previousToken = token;
        const nextToken = randomBytes(32).toString('hex');
        persistBearerToken(tokenFile, nextToken);
        try {
          persistViewerRuntimeToken(viewerRuntimePageFile, nextToken);
        } catch (pageError) {
          try {
            persistBearerToken(tokenFile, previousToken);
          } catch (rollbackError) {
            // Keep memory aligned with the persisted token even if rollback itself
            // fails; report the page problem so the operator can reload the container.
            token = nextToken;
            throw new Error(`Viewer page update failed and token rollback failed: ${pageError.message}; ${rollbackError.message}`);
          }
          throw pageError;
        }
        token = nextToken;

        // An MCP session is authenticated at every request. Close all existing
        // sessions as part of rotation so clients must reconnect with the new token.
        const activeSessions = [...sessions.values()];
        await Promise.all(activeSessions.map((session) => disposeSession(session, true)));
        sessions.clear();

        writeJson(res, 200, { token: nextToken }, corsHeaders);
      } catch (error) {
        console.error('[mcp-http] manual token rotation failed:', error.message);
        writeJson(res, 500, { error: 'token_rotation_failed' }, corsHeaders);
      } finally {
        tokenRotationInProgress = false;
      }
      return;
    }

    if (pathname !== '/mcp' && pathname !== '/healthz') {
      writeJson(res, 404, { error: 'not_found' });
      return;
    }

    if (!bearerTokenMatches(req.headers.authorization, token)) {
      writeJson(res, 401, { error: 'unauthorized' }, {
        'WWW-Authenticate': 'Bearer realm="AI Browser MCP"',
      });
      return;
    }

    if (pathname === '/healthz') {
      if (req.method !== 'GET') {
        writeJson(res, 405, { error: 'method_not_allowed' }, { Allow: 'GET' });
        return;
      }
      writeJson(res, 200, { ok: true });
      return;
    }

    const sessionId = String(req.headers['mcp-session-id'] || '').trim();
    let session = sessionId ? sessions.get(sessionId) : null;

    if (sessionId && !session) {
      writeJson(res, 404, { error: 'session_not_found' });
      return;
    }

    if (!session) {
      if (req.method !== 'POST') {
        writeJson(res, 400, { error: 'session_required' });
        return;
      }
      if (sessions.size >= MAX_SESSIONS) {
        writeJson(res, 503, { error: 'session_capacity_reached' });
        return;
      }

      session = { id: null, transport: null, mcpServer: createServer(), closed: false };
      const closeSession = () => disposeSession(session, false);
      session.transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        enableJsonResponse: true,
        maxRequestBodySize: MAX_REQUEST_BODY_SIZE,
        enableDnsRebindingProtection: true,
        allowedHosts: [...allowedHosts],
        onsessioninitialized: (id) => {
          session.id = id;
          sessions.set(id, session);
        },
        onsessionclosed: closeSession,
      });
      session.transport.onerror = (error) => {
        console.error('[mcp-http] transport error:', error.message);
      };
      session.transport.onclose = closeSession;
      session.dispose = () => disposeSession(session, true);

      try {
        await session.mcpServer.connect(session.transport);
      } catch (error) {
        await disposeSession(session, true);
        writeJson(res, 500, { error: 'mcp_session_start_failed' });
        console.error('[mcp-http] session startup failed:', error.message);
        return;
      }
    }

    try {
      await session.transport.handleRequest(req, res);
      // A failed/non-initialize first request never receives a session ID.
      if (!session.id) await disposeSession(session, true);
    } catch (error) {
      console.error('[mcp-http] request failed:', error.message);
      if (!res.headersSent) writeJson(res, 500, { error: 'mcp_request_failed' });
      else res.destroy();
      if (!session.id) await disposeSession(session, true);
    }
  });

  server.headersTimeout = 10_000;
  server.requestTimeout = 180_000;
  server.keepAliveTimeout = 5_000;

  await new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });

  const close = async () => {
    const activeSessions = [...sessions.values()];
    await Promise.all(activeSessions.map((session) => disposeSession(session, true)));
    sessions.clear();
    await new Promise((resolve) => server.close(() => resolve()));
  };

  process.once('SIGTERM', () => {
    close().then(() => process.exit(0)).catch((error) => {
      console.error('[mcp-http] shutdown failed:', error.message);
      process.exit(1);
    });
  });
  process.once('SIGINT', () => {
    close().then(() => process.exit(0)).catch((error) => {
      console.error('[mcp-http] shutdown failed:', error.message);
      process.exit(1);
    });
  });

  console.error(`[mcp-http] HTTPS Streamable HTTP listening on ${host}:${port}; sessions are isolated`);
  return { server, close, sessions };
}
