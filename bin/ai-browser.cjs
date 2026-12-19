#!/usr/bin/env node
// bin/ai-browser.cjs — 兼容旧命令名 ai-browser，转发到主入口 bin/bface.cjs。
// 保留这个文件是为了让已经写进脚本/文档的 `ai-browser ...` 继续可用。
require('./bface.cjs');
