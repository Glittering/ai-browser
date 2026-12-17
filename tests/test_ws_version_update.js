import { describe, it, expect, afterEach } from 'vitest';
import WebSocket from 'ws';
import { startWSServer } from '../src/main/ws_server.js';
import { makePageManager } from './_page_manager_stub.js';
import { VERSION } from '../src/shared/version.js';

function openClient(port) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://localhost:${port}`);
    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
  });
}

function rpc(ws, method, params = {}) {
  const id = Math.floor(Math.random() * 1e9);
  return new Promise((resolve, reject) => {
    const onMsg = (data) => {
      const msg = JSON.parse(data.toString());
      if (msg.id !== id) return;
      ws.off('message', onMsg);
      resolve(msg);
    };
    ws.on('message', onMsg);
    ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    setTimeout(() => { ws.off('message', onMsg); reject(new Error('rpc timeout')); }, 4000);
  });
}

const servers = [];
async function start(opts) {
  const server = startWSServer(makePageManager(), 0, null, opts);
  await server.ready;
  const client = await openClient(server.port);
  servers.push({ server, client });
  return { server, client };
}
afterEach(() => {
  while (servers.length) {
    const { server, client } = servers.pop();
    try { client.close(); } catch (_) {}
    try { server.close(); } catch (_) {}
  }
});

describe('WS 版本号与在线更新检测接口', () => {
  it('WU-1 ui.server_info 带应用版本号与更新快照', async () => {
    const snap = {
      current: VERSION, latest: '9.9.9', status: 'update', update_available: true,
      checked_at: '2026-12-17T00:00:00.000Z', release_url: 'https://github.com/Glittering/ai-browser/releases/latest',
    };
    const { client } = await start({
      updateChecker: { snapshot: () => snap, check: async () => ({ ok: true, ...snap }) },
    });
    const info = await rpc(client, 'ui.server_info');
    expect(info.result.version).toBe(VERSION);
    expect(info.result.update).toEqual(snap);
  });

  it('WU-2 ui.check_update 强制绕过缓存并返回检查结果（不要求已有标签页）', async () => {
    const calls = [];
    const result = {
      ok: true, cached: false, error: null, current: VERSION, latest: '9.9.9',
      status: 'update', update_available: true, checked_at: '2026-12-17T00:00:00.000Z',
    };
    const { client } = await start({
      updateChecker: {
        snapshot: () => ({ current: VERSION, latest: null, status: 'unknown', update_available: false, checked_at: null }),
        check: async (o) => { calls.push(o); return result; },
      },
    });
    const r = await rpc(client, 'ui.check_update');
    expect(calls).toEqual([{ force: true }]);
    expect(r.result).toEqual(result);
  });

  it('WU-3 未注入 checker 时：server_info 有版本号无 update；check_update 明确报 unavailable', async () => {
    const { client } = await start({});
    const info = await rpc(client, 'ui.server_info');
    expect(info.result.version).toBe(VERSION);
    expect(info.result.update).toBeUndefined();
    const r = await rpc(client, 'ui.check_update');
    expect(r.result).toMatchObject({ ok: false, error: 'update checker unavailable', current: VERSION, update_available: false });
  });
});
