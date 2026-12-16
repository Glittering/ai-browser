// tests/test_page_manager_contract.js — S2：ws_server ↔ PageManager 的显式契约
//
// 以前 ws_server 里 25 处 `typeof pageManager.x === 'function' ? ... : 降级值`：
// 真 PageManager 永远有这些方法，守卫唯一的实际效果是——方法被改名/漏实现时
// 调用点不报错，而是悄悄走另一条分支（例如不路由、不绑会话、不建组）。
// 现在：启动时一次核对；缺方法 = 启动即有名字的 TypeError。
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { PAGE_MANAGER_METHODS, assertPageManagerContract } from '../src/main/page_manager_contract.js';
import { startWSServer } from '../src/main/ws_server.js';
import { makePageManager } from './_page_manager_stub.js';

const root = path.resolve(import.meta.dirname || path.dirname(new URL(import.meta.url).pathname), '..');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');

describe('S2 PageManager 启动契约', () => {
  it('满足契约的对象通过', () => {
    expect(() => assertPageManagerContract(makePageManager())).not.toThrow();
  });

  it('缺任一方法 → TypeError 且错误消息点名缺失的方法', () => {
    const pm = makePageManager();
    delete pm.getTree;
    expect(() => assertPageManagerContract(pm)).toThrow(/getTree/);
  });

  it('tabs 不是 Map-like（has/keys/get）→ 拒绝', () => {
    const pm = makePageManager();
    pm.tabs = {};
    expect(() => assertPageManagerContract(pm)).toThrow(/tabs/);
  });

  it('startWSServer 在开始监听前同步拒绝不完整对象', () => {
    const pm = makePageManager();
    delete pm.listTabs;
    expect(() => startWSServer(pm, 0)).toThrow(/listTabs/);
  });

  it('ws_server.js 不再有 typeof pageManager.* 的运行时守卫', () => {
    const src = read('src/main/ws_server.js');
    expect(src).not.toMatch(/typeof pageManager\./);
  });

  it('契约清单覆盖 ws_server 调用的每一个 pageManager 方法（名字不会两边漂移）', () => {
    const src = read('src/main/ws_server.js');
    const called = [...src.matchAll(/pageManager\.([A-Za-z_$][\w$]*)\s*\(/g)].map((m) => m[1]);
    const missing = [...new Set(called)].filter((m) => !PAGE_MANAGER_METHODS.includes(m));
    expect(missing).toEqual([]);
  });
});
