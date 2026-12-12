'use strict';
// src/shared/test_faults.cjs — ER-013 测试故障注入闸门（唯一的判定权威）。
//
// # 为什么要有这个文件
//
// ER-013 要证明两条真实读法（默认 DOM / AX）在"采集器半途失败"时的公开契约，
// 而这类失败在真实页面上没法稳定制造。故障注入因此是**测试专用**能力：它由
// 主进程 env 配置、在真实 Electron 里执行、经公开 WS API 观测 —— 不是模拟。
//
// # 三层门，缺一不可
//
//   1. process.env.NODE_ENV === 'test'
//   2. process.env.AI_BROWSER_ENABLE_TEST_FAULTS === '1'
//   3. 变量名**恰好**在下面这张封闭白名单里，且它的值恰好是 '1'
//
// 三条同时成立才返回 true。所以：
//   - 生产/日常开发（NODE_ENV 不是 test）天然关闭；
//   - 只设了总闸但没设具体故障名，仍然关闭；
//   - 名字拼错 / 前缀相近 / 未登记的新名字，一律 false —— **没有通配、
//     没有前缀匹配、没有"任意 name 都算"的通用注入口**。
//
// # 纯函数、无副作用
//
// 不读文件、不写 env、不缓存、不注册监听。调用方每次现问现答。
// 新增一个故障必须在这张表里显式登记 —— 这一步就是评审点。

// 封闭白名单：变量名 → 固定的私有错误文案。
// 文案只用于本进程日志；公开载荷走 DTO 的封闭理由码（bridge_read_error /
// enumeration_failed），绝不会把这条字符串透给调用方。
const TEST_FAULT_NAMES = Object.freeze({
  FAIL_DOM_CONTEXT: 'AI_BROWSER_TEST_FAIL_DOM_CONTEXT',
  FAIL_AX_FRAME_ENUMERATION: 'AI_BROWSER_TEST_FAIL_AX_FRAME_ENUMERATION',
});

const TEST_FAULT_MESSAGES = Object.freeze({
  AI_BROWSER_TEST_FAIL_DOM_CONTEXT: '[er013-test-fault] dom-context collector forced failure',
  AI_BROWSER_TEST_FAIL_AX_FRAME_ENUMERATION: '[er013-test-fault] ax frame enumeration forced failure',
});

const ALLOWED_FAULT_NAMES = new Set(Object.values(TEST_FAULT_NAMES));

/**
 * 这个测试故障现在是否启用。
 *
 * @param {string} name 必须是 TEST_FAULT_NAMES 里的那个确切变量名。
 * @returns {boolean}
 */
function isTestFaultEnabled(name) {
  if (typeof name !== 'string' || !ALLOWED_FAULT_NAMES.has(name)) return false;
  if (process.env.NODE_ENV !== 'test') return false;
  if (process.env.AI_BROWSER_ENABLE_TEST_FAULTS !== '1') return false;
  // 值必须**恰好**是 '1'：'true' / 'yes' / '2' 一律不算。
  return process.env[name] === '1';
}

module.exports = { isTestFaultEnabled, TEST_FAULT_NAMES, TEST_FAULT_MESSAGES };
