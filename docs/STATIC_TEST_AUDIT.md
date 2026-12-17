# 静态测试断言审计（S4，2026-12-17）

> 范围：`tests/` 中不直接 `import ../src` 的 22 个测试文件（评审发现 22 个文件只读源码文本）。
> 目的：把「真正跑行为的」与「只锁源码字面量的」分开，说明保留理由与改写建议。
> **本轮不改任何行为测试**；属于 Docker 效率专项未提交工作的文件（`test_docker_deployment.js`、
> `test_docker_build_context.js`）不在本专项修改范围内。

## 分类结论

### A. 行为 / DOM 测试（不 import src，但真正执行代码）—— 保留
通过 jsdom 加载 HTML、spawn 子进程、写临时夹具后执行脚本，断言可观察结果：

| 文件 | 判据形态 |
|---|---|
| test_downloads_manager_ui.js | jsdom 加载 downloads_manager.html 断言渲染/交互 |
| test_group_panel_ui.js | jsdom 加载 group_panel.html |
| test_tab_bar_ui.js | jsdom 加载 tab_bar.html |
| test_loading_page.js | jsdom 加载 loading.html |
| test_asar_verify.js | 运行打包产物校验脚本 |
| test_er010b_output.js / test_er010b_run.js | spawn 运行 supervisor/子进程 |
| test_kasmvnc_viewer_patch.js | 用夹具执行 patch 脚本并回读结果（兼有少量字面量断言） |
| test_icon_geometry.js | 解析生成图标的像素尺寸 |
| test_profile_clone.js | 在临时目录跑 clone 逻辑并比对文件 |
| test_skill_upgrade.js | 在临时目录跑技能升级逻辑并比对结果 |
| test_viewer_auth.js / test_viewer_admin_auth.js / test_viewer_management_page.js | 用临时目录 + spawn bash 跑凭据脚本（兼有字面量断言） |
| test_bug4_group_full_mcp_error.js | 读取 mcp_server 源码后以受控上下文验证 group-full 结果形状 |

### B. 结构不变量闸门 —— 保留
锁的是**不能漂移的契约面**（工具预算、入口描述、导入存在性、人可见不变量），
改动面小、误报低：

| 文件 | 保留理由 |
|---|---|
| test_imports.js | 具名导入必须真实存在（本次 S3 拆模块时多次靠它兜底） |
| test_invariants.js | "人可见可操作"不变量；部分断言读 index.js 文本，后续可改为行为断言 |
| test_release_loop.js | 发版渠道清单完整性；属"脚本覆盖了哪些步骤"的流程闸门 |

### C. 实现耦合的源码字面量断言 —— 建议收敛（本轮不改）
| 文件 | 问题 | 建议 |
|---|---|---|
| test_docker_build_context.js（未提交，Docker 专项） | 断言 `COPY --chown=node:node ...`、`USER node` 的先后顺序等 Dockerfile 字面量 | **2026-12-17：用户要求暂不做 Docker 相关测试**，维持原样 | 
| test_docker_deployment.js（未提交，Docker 专项） | 115 处 `toContain`，大量锁脚本/配置字面量；本次 Dockerfile 调序就需要同步改测试 | **2026-12-17：用户要求暂不做 Docker 相关测试**，维持原样 |
| test_multi_worker_deployment.js | 用 `toContain` 检查 compose/worker 脚本的行文 | **2026-12-17：属 Docker worker 部署，用户要求暂不做 Docker 相关测试**，维持原样 |

### 2026-12-17 收敛记录
- `tests/test_invariants.js` 不变量 3：`WATCHDOG_FAIL_LIMIT` 原为读 `index.js` 源码的正则断言，已改为
  `src/shared/watchdog.js` 单源导出 + 测试断言真实值（`tests/test_watchdog.js` WD-LIMIT-1 同步覆盖）。
- Docker / worker 部署相关测试文件本轮按用户要求未改动。

## 维护规则（自 S1–S3 起生效）
1. 新增测试优先断言**行为或不可破坏的结构不变量**（契约清单、预算、安全边界）。
2. 禁止用 `toContain` 锁"当前怎么写"：正则/字面量断言必须能在"换一种等价写法但行为不变"时仍然通过，
   或明确注明它是结构不变量闸门。
3. 方法从 `page_manager.js` 拆到同原型的 `pm_*.js` 协作者后，读取"整个 PageManager 实现"的闸门
   （TS-13、PM-94）统一读取 `page_manager.js + pm_*.js`，不按单文件写死。
