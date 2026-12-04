// tests/test_mcp_ws.js — Persistent WS JSON-RPC client (mcp_ws.js) unit tests.
// A real WS server (ws_server.js) is started on an ephemeral port with a mock
// PageManager; the mock counts registerClient() calls to observe how many
// physical connections the client opens. Confirms connection reuse, correct
// routing under concurrency, error mapping, and reconnect after a close.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import net from 'node:net';
import { startWSServer } from '../src/main/ws_server.js';
import { createWsClient } from '../src/main/mcp_ws.js';

// Grab a deterministic port that is momentarily free (not listening), so the WS
// client provably fails to connect to it.
function closedPort() {
  return new Promise((res) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => res(p));
    });
  });
}

function makeServer(pm) {
  const server = startWSServer(pm, 0);
  return { server, port: server.port };
}

function makeMockPM() {
  let n = 0;
  const obj = {
    _connections: 0,
    _evalValue: 0,
    registerClient: () => { obj._connections += 1; },
    unregisterClient: () => {},
    addSubscription: () => {},
    removeSubscription: () => {},
    evaluate: async (js) => { obj._evalValue += 1; return obj._evalValue; },
    getTree: async () => ({ tree: {}, context: {} }),
    executeAction: async () => ({ success: true }),
    navigate: async () => true,
    newTab: () => 1,
    closeTab: () => true,
    setActive: () => true,
    listTabs: () => [],
    getFocused: async () => null,
    getNetworkBody: async () => null,
    _evalCount: () => n, // unused placeholder kept out of hot path
  };
  return obj;
}

// A pageManager whose evaluate never resolves — used to force a client timeout.
function makeHangingPM() {
  return {
    _connections: 0,
    registerClient: function () { this._connections += 1; },
    unregisterClient: () => {},
    addSubscription: () => {},
    removeSubscription: () => {},
    evaluate: () => new Promise(() => {}),
    getTree: async () => ({ tree: {}, context: {} }),
    executeAction: async () => ({ success: true }),
    navigate: async () => true,
    newTab: () => 1,
    closeTab: () => true,
    setActive: () => true,
    listTabs: () => [],
    getFocused: async () => null,
    getNetworkBody: async () => null,
  };
}

let pm;
let serverInfo;
let client;

beforeAll(async () => {
  pm = makeMockPM();
  serverInfo = makeServer(pm);
  await serverInfo.server.ready;
  client = createWsClient({ url: `ws://127.0.0.1:${serverInfo.server.port}`, timeout: 800 });
});

afterAll(() => {
  try { client.close(); } catch (_e) {}
  try { serverInfo.server.close(); } catch (_e) {}
});

describe('mcp_ws persistent client', () => {
  it('MW-1 reuses a single connection across sequential calls', async () => {
    await client.call('ui.evaluate', { js: 'a' });
    await client.call('ui.evaluate', { js: 'b' });
    await client.call('ui.evaluate', { js: 'c' });
    expect(pm._connections).toBe(1); // one WebSocket served all three
    expect(pm._evalValue).toBe(3);
  });

  it('MW-2 resolves concurrent calls to their own responses on one connection', async () => {
    const before = pm._connections;
    const results = await Promise.all(
      [1, 2, 3].map((i) => client.call('ui.evaluate', { js: `x${i}` }))
    );
    // Each returns { value: n } with distinct, incrementing n in arrival order.
    const values = results.map((r) => r.value);
    expect(new Set(values).size).toBe(3);
    expect(pm._connections).toBe(before); // no new physical connection was opened
  });

  it('MW-3 maps a server error to a rejected promise', async () => {
    await expect(client.call('ui.no_such_method', {})).rejects.toThrow('Method not found');
  });

  // 为什么钉这条：服务端把可操作的细节放在 error.data 里（reason / profile /
  // hint）。客户端只把 message 提出来，agent 收到的就是 `Error: profile_limit`
  // —— 知道错了，但不知道该删池、该改名字还是该换 tab。
  it('MW-5 服务端 error.data / code 一并挂到 rejected Error 上', async () => {
    const bad = makeMockPM();
    bad.newTab = () => {
      const e = new Error('profile limit reached (16); delete one first');
      e.code = 'profile_limit';
      throw e;
    };
    const s2 = makeServer(bad);
    await s2.server.ready;
    const c2 = createWsClient({ url: `ws://127.0.0.1:${s2.server.port}`, timeout: 800 });
    try {
      let err = null;
      try { await c2.call('ui.new_tab', { url: 'about:blank', profile: 'a1' }); } catch (e) { err = e; }
      expect(err, '服务端报错时 call 必须 reject').toBeTruthy();
      expect(err.message).toBe('profile_limit');
      expect(err.data && err.data.reason).toBe('profile_limit');
      expect(err.data && err.data.profile).toBe('a1');
      expect(err.data && err.data.message).toContain('delete one first');
    } finally {
      try { c2.close(); } catch (_e) {}
      try { s2.server.close(); } catch (_e) {}
    }
  });

  it('MW-4 reconnects after the underlying socket is closed', async () => {
    const before = pm._connections;
    client.close();
    await client.call('ui.evaluate', { js: 'again' });
    expect(pm._connections).toBe(before + 1); // fresh connection for the next call
  });
});

describe('mcp_ws lazy launch', () => {
  it('MW-6 invokes ensureRunning on connection failure, then keeps retrying', async () => {
    const p = await closedPort();
    let launches = 0;
    const lazy = createWsClient({
      url: `ws://127.0.0.1:${p}`,
      timeout: 200,
      reconnectTimeout: 600, // tiny budget so the test fails fast
      retryBase: 50,
      maxRetryDelay: 100,
      ensureRunning: async () => { launches += 1; },
    });
    try {
      await expect(lazy.call('ui.evaluate', { js: 'x' })).rejects.toThrow('WS reconnect timeout');
    } finally {
      lazy.close();
    }
    expect(launches).toBeGreaterThan(0); // lazy launch hook fired during retries
  });
});

// ---------------------------------------------------------------------------
// 启动失败必须可诊断（2026-10-12 实测的问题）
//
// 改之前 ensureRunning 的失败被 `catch (_e) {}` 吞掉，于是"浏览器根本没起来"与
// "浏览器起来但 WS 还没好"表现完全一样：重试满 reconnectTimeout 后只报
// "WS reconnect timeout: connection refused"。实测场景：环境里带着
// ELECTRON_RUN_AS_NODE=1 时 `npm start` 会崩（拿 Node 加载 ESM 入口），端口永不
// 监听 —— 而 agent 从错误信息里看不出任何与此相关的线索。
// 可证伪：把 mcp_ws.js 里那行 `catch (e) { launchErr = e; }` 改回 `catch (_e) {}`，
// 下面两条立刻红。
// ---------------------------------------------------------------------------
describe('mcp_ws launch failure diagnosability', () => {
  it('LAUNCH-1: ensureRunning 抛错时，最终错误里带上启动失败的原因', async () => {
    const p = await closedPort();
    const lazy = createWsClient({
      url: `ws://127.0.0.1:${p}`,
      timeout: 200,
      reconnectTimeout: 600,
      retryBase: 50,
      maxRetryDelay: 100,
      ensureRunning: async () => { throw new Error('Electron exited early (code=1) — ELECTRON_RUN_AS_NODE?'); },
    });
    try {
      await expect(lazy.call('ui.evaluate', { js: 'x' })).rejects.toThrow(/WS reconnect timeout/);
      await expect(lazy.call('ui.evaluate', { js: 'x' })).rejects.toThrow(/browser launch failed/);
      await expect(lazy.call('ui.evaluate', { js: 'x' })).rejects.toThrow(/ELECTRON_RUN_AS_NODE/);
    } finally {
      lazy.close();
    }
  });

  it('LAUNCH-2: ensureRunning 成功时不虚报启动失败', async () => {
    const p = await closedPort();
    const lazy = createWsClient({
      url: `ws://127.0.0.1:${p}`,
      timeout: 200,
      reconnectTimeout: 600,
      retryBase: 50,
      maxRetryDelay: 100,
      ensureRunning: async () => {},   // 起来了（或本就该在跑），只是端口仍不通
    });
    try {
      await expect(lazy.call('ui.evaluate', { js: 'x' })).rejects.toThrow(/WS reconnect timeout/);
      await expect(lazy.call('ui.evaluate', { js: 'x' })).rejects.toThrow(/^((?!browser launch failed).)*$/);
    } finally {
      lazy.close();
    }
  });
});

describe('mcp_ws timeout', () => {
  it('MW-5 rejects with WS timeout when the server never responds', async () => {
    const hpm = makeHangingPM();
    const server = makeServer(hpm).server;
    await server.ready;
    const slow = createWsClient({ url: `ws://127.0.0.1:${server.port}`, timeout: 200 });
    try {
      await expect(slow.call('ui.evaluate', { js: 'hang' })).rejects.toThrow('WS timeout');
    } finally {
      slow.close();
      server.close();
    }
  });
});