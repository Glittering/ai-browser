'use strict';

const https = require('node:https');
const net = require('node:net');
const fs = require('node:fs');

const viewerPassword = fs.readFileSync('/data/tls/viewer-password', 'utf8').trim();
if (!viewerPassword) throw new Error('Viewer password file is empty');
const viewerAuthorization = `Basic ${Buffer.from(`ai-browser:${viewerPassword}`).toString('base64')}`;
const mcpToken = fs.readFileSync('/data/auth/mcp-token', 'utf8').trim();
if (!/^[a-f0-9]{64}$/i.test(mcpToken)) throw new Error('MCP bearer token is invalid');
const mcpAuthorization = `Bearer ${mcpToken}`;

function checkViewer() {
  return new Promise((resolve, reject) => {
    const req = https.get({
      hostname: '127.0.0.1',
      port: 6080,
      path: '/',
      rejectUnauthorized: false,
      headers: { Authorization: viewerAuthorization },
      timeout: 1500,
    }, (res) => {
      res.resume();
      resolve(res.statusCode === 200 ? undefined : new Error(`Viewer returned HTTP ${res.statusCode}`));
    });
    req.on('timeout', () => req.destroy(new Error('Viewer HTTPS timeout')));
    req.on('error', reject);
  });
}

function checkMcpEndpoint() {
  return new Promise((resolve, reject) => {
    const req = https.get({
      hostname: '127.0.0.1',
      port: 9233,
      path: '/healthz',
      rejectUnauthorized: false,
      headers: { Authorization: mcpAuthorization },
      timeout: 1500,
    }, (res) => {
      res.resume();
      resolve(res.statusCode === 200 ? undefined : new Error(`MCP HTTPS returned HTTP ${res.statusCode}`));
    });
    req.on('timeout', () => req.destroy(new Error('MCP HTTPS timeout')));
    req.on('error', reject);
  });
}

function checkBrowserControl() {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port: 9223 });
    socket.setTimeout(1500);
    socket.once('connect', () => {
      socket.destroy();
      resolve();
    });
    socket.once('timeout', () => socket.destroy(new Error('AI Browser control WS timeout')));
    socket.once('error', reject);
  });
}

Promise.all([checkViewer(), checkMcpEndpoint(), checkBrowserControl()]).then(() => {
  console.log('healthy: authenticated HTTPS Viewer + authenticated MCP endpoint + private AI Browser control listener');
}).catch((error) => {
  console.error(`unhealthy: ${error.message}`);
  process.exitCode = 1;
});
