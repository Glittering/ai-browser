#!/usr/bin/env node
// scripts/start.cjs — 启动 Electron，并清掉会让它退化成 Node 的环境变量。
//
// # 为什么需要这个文件（2026-10-12 实测）
// 本机（以及某些 agent 运行环境）带着 `ELECTRON_RUN_AS_NODE=1`。这个变量会让
// Electron 的可执行文件**当作普通 Node 运行**，于是 `electron .` 变成"用 Node 去
// 加载 ESM 入口"，直接崩：
//
//     node:internal/modules/esm/translators:379
//     TypeError: Cannot read properties of undefined (reading 'exports')
//         at cjsPreparseModuleExports (node:internal/modules/esm/translators:379:81)
//
// 端口永不监听，应用等于没起来。而**报错完全不提 Electron** —— 看到这栈的人会去
// 查 Node 的 ESM 加载器，方向整个错掉。本机 shell 就带着这个变量，`npm start`
// 100% 复现。
//
// 之前 e2e 脚本全都 `delete childEnv.ELECTRON_RUN_AS_NODE`，但 `npm start` 本身
// 和 MCP 的自动拉起漏了。放在 launcher 里一次解决，且跨平台（不依赖 shell 的
// `env -u`，Windows 上没有）。
'use strict';

const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const root = path.resolve(__dirname, '..');

/**
 * Electron 子进程的 stderr 落点：<userData>/logs/stderr.log。
 * 为什么要重定向 fd 2（而不是 pipe 到控制台）：V8/Node 的 native fatal 在 C 层
 * 用 `fprintf(stderr, "FATAL ERROR: ...")` 输出，只有真正的 fd 2 能接到；而把
 * stderr 接到一个短命的管道（例如 `npm start | tee`，会话一结束读端就没了）时，
 * 崩溃那一刻的原文会直接丢失 —— 2026-11-08 的 SIGABRT 就是这么丢掉证据的。
 * 超过 5MB 时轮转一份 .1，避免长期运行把盘写满。
 */
function openStderrFd() {
  try {
    const base = process.env.AI_BROWSER_USER_DATA || path.join(os.homedir(), '.ai-browser');
    const dir = path.join(base, 'logs');
    fs.mkdirSync(dir, { recursive: true });
    const p = path.join(dir, 'stderr.log');
    try {
      if (fs.statSync(p).size > 5 * 1024 * 1024) fs.renameSync(p, p + '.1');
    } catch { /* 文件还不存在 */ }
    return { fd: fs.openSync(p, 'a'), path: p };
  } catch {
    return null;
  }
}

/**
 * Launch the Electron app in the foreground (stdio inherited).
 *
 * Works both from a git checkout and from an installed npm package: it resolves
 * the electron binary through Node's own resolution and points it at the app
 * root explicitly instead of relying on `electron .` + cwd conventions.
 *
 * Returns the child process. Callers may attach their own exit handling; when
 * run as a script the exit code is forwarded so npm/npx sees real failures.
 */
function buildElectronArgs(appRoot, env = process.env, platform = process.platform) {
  const args = [];
  // The app defaults to its restricted-container compatibility mode on Linux.
  // Pass the switch on the initial Electron argv, before Chromium creates its
  // zygote/sandbox helpers. app.commandLine.appendSwitch in main is retained
  // as a second explicit guard, but runs too late for early sandbox setup.
  if (platform === 'linux' && env.AI_BROWSER_SANDBOX !== '1') {
    args.push('--no-sandbox');
  }
  args.push(appRoot);
  return args;
}

function launchElectron() {
  const { resolveElectronBinary } = require('./electron_resolve.cjs');
  const electron = resolveElectronBinary();

  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;

  const err = openStderrFd();
  let stdio = 'inherit';
  if (err) {
    // 子进程直接持有这个 fd 的副本；父进程随后关掉自己的那份。
    stdio = ['inherit', 'inherit', err.fd];
    console.log('[start] Electron stderr → ' + err.path + '（崩溃时的 FATAL 原文会落到这里）');
  }
  const child = spawn(electron, buildElectronArgs(root, env), { cwd: root, stdio, env });
  if (err) { try { fs.closeSync(err.fd); } catch {} }
  return child;
}

module.exports = { launchElectron, buildElectronArgs, appRoot: root };

if (require.main === module) {
  const child = launchElectron();

  child.on('exit', (code, signal) => {
    // 子进程被信号杀死时 code 是 null，用 1 退出，避免 npm 认为成功。
    process.exit(code === null && signal ? 1 : (code ?? 0));
  });
  child.on('error', (e) => {
    console.error('[start] failed to launch Electron:', e.message);
    process.exit(1);
  });
}
