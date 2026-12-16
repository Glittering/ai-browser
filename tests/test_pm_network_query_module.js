// tests/test_pm_network_query_module.js — S3a：从 page_manager 拆出的网络抓包查询协作者
import { describe, it, expect } from 'vitest';
import { networkQueryMethods } from '../src/main/pm_network_query.js';

function makeCtx(over = {}) {
  const calls = { configure: [], list: [], get: [], clear: [] };
  return {
    calls,
    networkMonitor: {
      sensitiveAllowed: false,
      list(filter) { calls.list.push(filter); return { requests: [], pagination: {} }; },
      async get(id, opts) { calls.get.push([id, opts]); return { id }; },
      clear(tabId) { calls.clear.push(tabId); return { cleared: 2 }; },
      configure(tabId, opts) { calls.configure.push([tabId, opts]); return { enabled: true, capture_bodies: true }; },
      captureInfo() { return { limits: { maxBodyLimit: 1000 }, active_tab: 1, body_bytes: 10, max_body_bytes: 1000 }; },
    },
    _ensureNetworkCaptureCalls: [],
    _getView() { return { webContents: {} }; },
    _ensureNetworkCapture(tabId, view) { this._ensureNetworkCaptureCalls.push([tabId, !!view]); },
    ...over,
  };
}

describe('S3a pm_network_query', () => {
  it('networkList / networkGet 直接委派给 networkMonitor', async () => {
    const ctx = makeCtx();
    networkQueryMethods.networkList.call(ctx, { tab: 2 });
    await networkQueryMethods.networkGet.call(ctx, 'n1', { include_response_body: true });
    expect(ctx.calls.list).toEqual([{ tab: 2 }]);
    expect(ctx.calls.get).toEqual([['n1', { include_response_body: true }]]);
  });

  it('networkClear 只清内存日志，并明确声明未清浏览器缓存/cookie/storage', () => {
    const ctx = makeCtx();
    const r = networkQueryMethods.networkClear.call(ctx, 3);
    expect(ctx.calls.clear).toEqual([3]);
    expect(r).toMatchObject({
      ok: true, cleared: 2,
      cleared_browser_cache: false, cleared_cookies: false, cleared_storage: false,
      scope: 'in_memory_request_log_only',
    });
  });

  it('networkConfigure：enabled 时确保该 tab 启用抓包，回执带能力与限额', () => {
    const ctx = makeCtx();
    const r = networkQueryMethods.networkConfigure.call(ctx, 5, {});
    expect(ctx.calls.configure).toEqual([[5, {}]]);
    expect(ctx._ensureNetworkCaptureCalls).toEqual([[5, true]]);
    expect(r).toMatchObject({
      enabled: true,
      capture_bodies: true,
      effective: 'future_requests',
      capabilities: { request_headers: true, request_body: true, sensitive_headers_optin: false },
      limits: { maxBodyLimit: 1000 },
      active_tab: 1,
    });
  });

  it('networkConfigure：disabled 时不触发 _ensureNetworkCapture，effective=disabled', () => {
    const ctx = makeCtx();
    ctx.networkMonitor.configure = () => ({ enabled: false, capture_bodies: false });
    const r = networkQueryMethods.networkConfigure.call(ctx, 5, {});
    expect(ctx._ensureNetworkCaptureCalls).toEqual([]);
    expect(r.enabled).toBe(false);
    expect(r.effective).toBe('disabled');
  });
});
