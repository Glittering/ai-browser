import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startWSServer } from '../src/main/ws_server.js';
import { createWsClient } from '../src/main/mcp_ws.js';
import WebSocket, { WebSocketServer } from 'ws';
import runtimeIdentity from '../src/shared/runtime_identity.cjs';

describe('runtime identity handshake', () => {
  let server;
  let rawServer;
  let client;

  afterEach(() => {
    try { client?.close(); } catch {}
    try { server?.close(); } catch {}
    try { rawServer?.close(); } catch {}
    client = null;
    server = null;
    rawServer = null;
  });

  it('rejects a wrong-version runtime before any business RPC or agent-group creation', async () => {
    let evaluateCalls = 0;
    let ensureGroupCalls = 0;
    const pageManager = {
      registerClient() {},
      unregisterClient() {},
      ensureGroup() {
        ensureGroupCalls += 1;
        return { id: 'g1', label: 'Agent 1' };
      },
      evaluate: async () => {
        evaluateCalls += 1;
        return { value: 1 };
      },
      listTabs: () => [],
    };

    server = startWSServer(pageManager, 0);
    await server.ready;
    client = createWsClient({
      url: `ws://127.0.0.1:${server.port}`,
      timeout: 500,
      reconnectTimeout: 1000,
      hello: {
        label: 'identity-test',
        auto_workspace: true,
        key: 'identity-test',
        scope: 'identity-test',
        runtime_expectation: {
          version: '2.9.5',
          build_id: 'not-the-running-build',
          protocol_version: 1,
          user_data_id: 'not-the-running-user-data',
        },
      },
    });

    await expect(client.call('ui.evaluate', { js: '1' }))
      .rejects.toMatchObject({ code: 'runtime_mismatch' });
    expect(evaluateCalls).toBe(0);
    expect(ensureGroupCalls).toBe(0);
  });
});

describe('runtime identity fields', () => {
  it('derives a stable content build id and opaque app/user-data identities', () => {
    const a = runtimeIdentity.getRuntimeIdentity({ userDataDir: '/tmp/ai-browser-data-a', pid: 7, startedAt: 11 });
    const b = runtimeIdentity.getRuntimeIdentity({ userDataDir: '/tmp/ai-browser-data-a', pid: 8, startedAt: 12 });
    const c = runtimeIdentity.getRuntimeIdentity({ userDataDir: '/tmp/ai-browser-data-b', pid: 8, startedAt: 12 });
    expect(a.version).toBe(JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
    expect(a.build_id).toMatch(/^[a-f0-9]{64}$/);
    expect(a.build_id).toBe(b.build_id);
    expect(a.app_root_id).toBe(b.app_root_id);
    expect(a.user_data_id).toBe(b.user_data_id);
    expect(a.user_data_id).not.toBe(c.user_data_id);
    expect(a.instance_id).toBe('7:11');
  });

  it('requires version, build, protocol and user-data identity; app root is enforced when pinned', () => {
    const actual = runtimeIdentity.getRuntimeIdentity({ userDataDir: '/tmp/a' });
    const expected = runtimeIdentity.makeRuntimeExpectation(actual, { expectedAppRoot: runtimeIdentity.APP_ROOT });
    expect(runtimeIdentity.compareRuntimeIdentity(expected, actual)).toEqual([]);
    expect(runtimeIdentity.compareRuntimeIdentity({ version: '2.9.5' }, actual).map((x) => x.field))
      .toEqual(['version', 'build_id', 'protocol_version', 'user_data_id']);
    expect(runtimeIdentity.compareRuntimeIdentity({ ...expected, user_data_id: 'wrong' }, actual)
      .map((x) => x.field)).toEqual(['user_data_id']);
  });
});


describe('MCP client runtime handshake', () => {
  let server;
  let rawServer;
  let client;

  afterEach(() => {
    try { client?.close(); } catch {}
    try { server?.close(); } catch {}
    try { rawServer?.close(); } catch {}
    client = null;
    server = null;
    rawServer = null;
  });

  it('accepts the exact build and only then sends the first business RPC', async () => {
    let evaluateCalls = 0;
    let groupCalls = 0;
    const pageManager = {
      registerClient() {},
      unregisterClient() {},
      ensureGroup() {
        groupCalls += 1;
        return { id: 'g1', label: 'Agent 1' };
      },
      evaluate: async () => {
        evaluateCalls += 1;
        return { value: 'ok' };
      },
      listTabs: () => [],
    };

    server = startWSServer(pageManager, 0);
    await server.ready;
    const actual = runtimeIdentity.getRuntimeIdentity();
    client = createWsClient({
      url: `ws://127.0.0.1:${server.port}`,
      timeout: 500,
      reconnectTimeout: 1000,
      hello: {
        label: 'identity-ok',
        key: 'identity-ok',
        scope: 'identity-ok',
        runtime_expectation: runtimeIdentity.makeRuntimeExpectation(actual),
      },
    });

    await client.call('ui.evaluate', { js: '1' });
    expect(groupCalls).toBe(1);
    expect(evaluateCalls).toBe(1);
  });

  it('rejects an old server that acknowledges hello but has no runtime identity', async () => {
    let evaluateCalls = 0;
    rawServer = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise((resolve) => rawServer.once('listening', resolve));
    rawServer.on('connection', (socket) => {
      socket.on('message', (data) => {
        const request = JSON.parse(String(data));
        if (request.method === 'ui.hello') {
          socket.send(JSON.stringify({
            jsonrpc: '2.0',
            id: request.id,
            result: { ok: true, agent: 'old-runtime' },
          }));
        } else if (request.method === 'ui.evaluate') {
          evaluateCalls += 1;
          socket.send(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { value: 1 } }));
        }
      });
    });
    const clientPort = rawServer.address().port;
    const actual = runtimeIdentity.getRuntimeIdentity();
    client = createWsClient({
      url: `ws://127.0.0.1:${clientPort}`,
      timeout: 500,
      reconnectTimeout: 1000,
      hello: {
        label: 'identity-old',
        runtime_expectation: runtimeIdentity.makeRuntimeExpectation(actual),
      },
    });

    await expect(client.call('ui.evaluate', { js: '1' }))
      .rejects.toMatchObject({ code: 'runtime_identity_missing' });
    expect(evaluateCalls).toBe(0);
  });
});


describe('server runtime identity enforcement', () => {
  let server;
  let client;

  afterEach(() => {
    try { client?.close(); } catch {}
    try { server?.close(); } catch {}
    client = null;
    server = null;
  });

  it('rejects a legacy hello without identity and blocks its later business RPCs', async () => {
    let evaluateCalls = 0;
    let groupCalls = 0;
    const pageManager = {
      registerClient() {},
      unregisterClient() {},
      ensureGroup() {
        groupCalls += 1;
        return { id: 'legacy', label: 'Legacy' };
      },
      evaluate: async () => {
        evaluateCalls += 1;
        return { value: 'must-not-run' };
      },
      listTabs: () => [],
    };
    server = startWSServer(pageManager, 0);
    await server.ready;
    client = new WebSocket(`ws://127.0.0.1:${server.port}`);
    await new Promise((resolve, reject) => {
      client.once('open', resolve);
      client.once('error', reject);
    });

    const sendRpc = (id, method, params) => new Promise((resolve) => {
      const onMessage = (data) => {
        const message = JSON.parse(String(data));
        if (message.id !== id) return;
        client.off('message', onMessage);
        resolve(message);
      };
      client.on('message', onMessage);
      client.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    });

    const hello = await sendRpc(1, 'ui.hello', {
      label: 'old-2.9.5-agent',
      key: 'old-2.9.5-agent',
      scope: 'old-2.9.5-agent',
    });
    expect(hello.result).toMatchObject({
      ok: false,
      error: 'runtime_identity_required',
    });

    const business = await sendRpc(2, 'ui.evaluate', { js: '1' });
    expect(business.error).toMatchObject({ message: 'runtime_identity_required' });
    expect(evaluateCalls).toBe(0);
    expect(groupCalls).toBe(0);
  });
});


describe('runtime build identity coverage', () => {
  it('changes when any nested packaged runtime dependency changes', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-browser-build-identity-'));
    const legacyFiles = [
      'package.json',
      'src/shared/version.js',
      'src/shared/config.js',
      'src/shared/runtime_identity.cjs',
      'src/main/index.js',
      'src/main/page_manager.js',
      'src/main/ws_server.js',
      'src/main/mcp_server.js',
      'src/main/mcp_ws.js',
      'src/main/mcp_tools.js',
      'src/main/mcp_args.js',
      'src/main/mcp_instructions.js',
      'src/shared/effect_state.js',
      'src/shared/hit_point.cjs',
      'src/shared/mcp_tool_validation.cjs',
      'scripts/start.cjs',
      'scripts/ensure_running.cjs',
      'scripts/cli_call.cjs',
    ];
    try {
      for (const relative of legacyFiles) {
        const file = path.join(root, relative);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, relative === 'package.json'
          ? JSON.stringify({ version: '3.0.0' })
          : 'baseline:' + relative);
      }
      for (const dir of ['bin', 'skills']) fs.mkdirSync(path.join(root, dir), { recursive: true });
      const transitiveDependency = path.join(root, 'src/shared/profile.cjs');
      fs.writeFileSync(transitiveDependency, 'module.exports = "before";');

      const files = runtimeIdentity.collectBuildFiles(root);
      expect(files).toContain('src/shared/profile.cjs');
      expect(files).toEqual([...files].sort());
      const before = runtimeIdentity.buildId(root);
      fs.writeFileSync(transitiveDependency, 'module.exports = "after";');
      const after = runtimeIdentity.buildId(root);

      expect(after).not.toBe(before);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});


describe('server rejects a failed profile handshake', () => {
  let server;
  let client;

  afterEach(() => {
    try { client?.close(); } catch {}
    try { server?.close(); } catch {}
    client = null;
    server = null;
  });

  it('blocks business RPC after a first identity-valid hello fails profile validation', async () => {
    let evaluateCalls = 0;
    let ensureGroupCalls = 0;
    const pageManager = {
      registerClient() {},
      unregisterClient() {},
      ensureGroup() {
        ensureGroupCalls += 1;
        return { id: 'profile-group', label: 'Profile' };
      },
      evaluate: async () => {
        evaluateCalls += 1;
        return { value: 'must-not-run' };
      },
      listTabs: () => [],
    };
    server = startWSServer(pageManager, 0);
    await server.ready;
    client = new WebSocket(`ws://127.0.0.1:${server.port}`);
    await new Promise((resolve, reject) => {
      client.once('open', resolve);
      client.once('error', reject);
    });

    const actual = runtimeIdentity.getRuntimeIdentity({
      userDataDir: process.env.AI_BROWSER_USER_DATA || undefined,
    });
    const sendRpc = (id, method, params) => new Promise((resolve) => {
      const onMessage = (data) => {
        const message = JSON.parse(String(data));
        if (message.id !== id) return;
        client.off('message', onMessage);
        resolve(message);
      };
      client.on('message', onMessage);
      client.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    });

    // Legacy MCP clients used an id-less notification and could not observe
    // applyHello's return value; the connection must still become fail-closed.
    client.send(JSON.stringify({
      jsonrpc: '2.0',
      method: 'ui.hello',
      params: {
        label: 'bad-profile-client',
        key: 'bad-profile-client',
        scope: 'bad-profile-client',
        profile: 'invalid profile name',
        runtime_expectation: runtimeIdentity.makeRuntimeExpectation(actual),
      },
    }));
    const business = await sendRpc(2, 'ui.evaluate', { js: '1' });
    expect(business.error).toMatchObject({ message: 'invalid_profile' });
    expect(evaluateCalls).toBe(0);
    expect(ensureGroupCalls).toBe(0);
  });

});


describe('server keeps accepted identity atomic across re-hello', () => {
  let server;
  let client;

  afterEach(() => {
    try { client?.close(); } catch {}
    try { server?.close(); } catch {}
    client = null;
    server = null;
  });

  it('keeps the accepted connection identity unchanged after an invalid re-hello', async () => {
    const groups = [];
    const pageManager = {
      registerClient() {},
      unregisterClient() {},
      ensureGroup(key, label, options) {
        groups.push({ key, label, options });
        return { id: 'group-1', label };
      },
      sessionTabOf: () => null,
      bindSessionTab() {},
      newTab: () => 'owned-tab',
      evaluate: async () => ({ value: 'ok' }),
      listTabs: () => [],
      resolveTargetTab: () => ({ tab: null, source: 'unknown' }),
    };
    server = startWSServer(pageManager, 0);
    await server.ready;
    client = new WebSocket(`ws://127.0.0.1:${server.port}`);
    await new Promise((resolve, reject) => {
      client.once('open', resolve);
      client.once('error', reject);
    });
    const actual = runtimeIdentity.getRuntimeIdentity({
      userDataDir: process.env.AI_BROWSER_USER_DATA || undefined,
    });
    const sendRpc = (id, method, params) => new Promise((resolve) => {
      const onMessage = (data) => {
        const message = JSON.parse(String(data));
        if (message.id !== id) return;
        client.off('message', onMessage);
        resolve(message);
      };
      client.on('message', onMessage);
      client.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    });

    const expectation = runtimeIdentity.makeRuntimeExpectation(actual);
    const first = await sendRpc(1, 'ui.hello', {
      label: 'Original Agent',
      key: 'original-key',
      scope: 'original-scope',
      profile: 'Acct-1',
      runtime_expectation: expectation,
    });
    expect(first.result).toMatchObject({ ok: true, profile: 'acct-1' });

    const rejected = await sendRpc(2, 'ui.hello', {
      label: 'Injected Agent',
      key: 'injected-key',
      scope: 'injected-scope',
      profile: 'invalid profile name',
      runtime_expectation: expectation,
    });
    expect(rejected.result).toMatchObject({ ok: false, error: 'invalid_profile' });

    const business = await sendRpc(3, 'ui.evaluate', { js: '1' });
    expect(business.result.value).toEqual({ value: 'ok' });
    expect(business.result.workspace.group).toBe('Original Agent');
    expect(groups).toHaveLength(2);
    expect(groups[1]).toMatchObject({
      key: 'original-key',
      label: 'Original Agent',
      options: { scope: 'original-scope', profile: 'acct-1' },
    });
  });

});
