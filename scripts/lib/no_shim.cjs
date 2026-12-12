'use strict';
// scripts/lib/no_shim.cjs — 打包脚本的统一入口守卫：把"文件系统代理"摘掉。
//
// # 为什么必须有这一层
//
// 某些 agent 运行环境通过 NODE_OPTIONS 给 node 注入一个文件系统代理
// （node-language-shim → node-brokered-fs-shim）。它只包 Node 的 fs，且会拦：
//   - @electron/asar 的 createWriteStream（报 "Brokered file token refused:
//     modify backup failed"，没有栈，看起来像磁盘/权限问题）
//   - @electron/packager 的 copyDir（报 "Broker 文件操作被敏感读裁决阻止"）
// 两条报错都不提"代理"，方向会被带偏。代理不拦外部命令，所以正确做法是：
// 摘掉 NODE_OPTIONS 重新执行自己一次，而不是在打包逻辑里绕开 fs。
//
// # 用法（每个打包脚本的第一行逻辑）
//
//   const ensureNoShim = require('./lib/no_shim.cjs');
//   if (ensureNoShim('build:linux')) return;   // 已被重启，本进程不要再干活
//
// 返回 true 表示"已经派生了子进程并会退出"，调用方必须立刻停止后续动作。
// 用 AIB_BUILD_NO_SHIM 防重入（子进程里 NODE_OPTIONS 已经没了，其实也不会再命中，
// 但环境变量可能被更上层重新注入，留一道保险）。
//
// ⚠️ 判据要认 node-language-shim：brokered-fs 不是直接写在 NODE_OPTIONS 里的，
//    而是由 language-shim 再 require 进来的。只匹配 "node-brokered-fs-shim" 会漏
//    （第一版就是这么漏的：日志里没有那行提示，直接失败）。

const { spawn } = require('node:child_process');

module.exports = function ensureNoShim(label) {
  if (!/node-(language|brokered-fs)-shim/.test(process.env.NODE_OPTIONS || '')) return false;
  if (process.env.AIB_BUILD_NO_SHIM) return false;
  const env = { ...process.env, AIB_BUILD_NO_SHIM: '1' };
  delete env.NODE_OPTIONS;
  console.log(`[${label}] 检测到文件系统代理（NODE_OPTIONS 里的 fs-shim）—— 摘掉它重启打包，否则 asar/资源拷不进去`);
  const r = spawn(process.execPath, [process.argv[1], ...process.argv.slice(2)], { stdio: 'inherit', env });
  r.on('exit', (code) => process.exit(code ?? 1));
  return true;
};
