// tests/test_bug3_agent_docs.js — Bug 3：agent-facing 文档 / browse_tabs schema
// 不得再残留 pre-Bug-2 / pre-merge 的 stale 语义。
//
// 背景（2026-10-28 修完 Bug 1 / Bug 2 后自查）：
//   · src/main/mcp_tools.js 的 browse_tabs **顶层** description 已改写；
//   · src/main/mcp_server.js 的 switch handler 已改传 show；
//   · skills/ai-browser/references/tasks.md 已改写；
//   · ……
// 但 agent 真正会读到的另一层 —— **schema 里 op property 的 description**，
// 以及 agent 常会优先读的 **README.md / llms-install.md** —— 仍停留在旧规则：
//   · op description 只提 list / switch / window，没提 new / close；
//   · README / llms 还把“省略 tab = active tab”写进工具说明；
//   · browse_tabs 的 op 列表漏掉 window，且 switch 没讲 show:true。
//
// Bug 3 的修法：把这三类 stale 文案全部清掉，使 source of truth 与 agent 文档
// 真正同义，而不是只修了一半。
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MCP_TOOLS } from '../src/main/mcp_tools.js';

const ROOT = process.cwd();
const read = (p) => readFileSync(join(ROOT, p), 'utf8');

const browseTabs = MCP_TOOLS.find((t) => t.name === 'browse_tabs');
const navigate = MCP_TOOLS.find((t) => t.name === 'browse_navigate');
const opDesc = browseTabs?.inputSchema?.properties?.op?.description;

describe('Bug 3 — agent-facing tab docs / browse_tabs schema must not stay stale', () => {
  it('BUG3-1: source browse_navigate 描述不得把“省略 tab”定义成 active tab', () => {
    expect(navigate.description, 'browse_navigate 的 description 不应出现 stale 文案').not.toContain(
      'active tab'
    );
    expect(navigate.description, 'browse_navigate 应描述自己的 tab').toContain('your tab');
  });

  it('BUG3-2: browse_tabs.op description 必须覆盖全部五个 op，且不能是旧的“list+switch+window only”写法', () => {
    expect(browseTabs.inputSchema.properties.op.enum, 'op enum').toEqual([
      'list',
      'new',
      'close',
      'switch',
      'window',
    ]);
    expect(opDesc, 'browse_tabs.op description').toContain('new');
    expect(opDesc, 'browse_tabs.op description').toContain('close');
    expect(opDesc, 'browse_tabs.op description').toContain('switch');
    expect(opDesc, 'browse_tabs.op description').toContain('window');
    expect(opDesc, 'browse_tabs.op description').not.toContain('switch = set default; window = hide/show');
  });

  it('BUG3-3: README.md 不得把“省略 tab = active tab”写进 agent 工具说明', () => {
    const readme = read('README.md');
    expect(readme, 'README tool table 仍出现 pre-Bug-2 文案').not.toContain(
      'Load a URL in the active (or given) tab.'
    );
    expect(readme, 'README 默认 tab 解析仍指向 active tab').not.toContain(
      'without it they target the active tab'
    );
  });

  it('BUG3-4: llms-install.md 不得把“省略 tab = active tab”写进最短 agent 入口', () => {
    const llms = read('llms-install.md');
    expect(llms, 'llms-install 仍出现 pre-Bug-2 文案').not.toContain(
      'load a URL in the active or given tab.'
    );
    expect(llms, 'llms-install 的 browse_tabs op 仍缺 window / show 语义').not.toContain(
      '{op: "list" | "new" | "close" | "switch"}'
    );
  });

  it('BUG3-5: agent-facing 文档必须同步新的 own-tab / show:true / window 语义', () => {
    const readme = read('README.md');
    const llms = read('llms-install.md');

    // 新语义的关键锚点：省略 tab = session default（自己这一路）。
    expect(readme, 'README 必须说明省略 tab 打自己工作页').toContain('omit `tab`');
    expect(readme, 'README 必须说明省略 tab 打自己工作页').toContain('your own');

    // browse_tabs 必须完整列出五个 op，且 switch 必须带 show:true 语义。
    expect(readme, 'README browse_tabs 必须包含 window').toContain('`window`');
    expect(readme, 'README browse_tabs switch 必须说明 show:true').toContain('show:true');

    // llms-install 是 agent 最短入口，不能比 source schema 更 stale。
    expect(llms, 'llms-install 必须包含 window op').toContain('"window"');
    expect(llms, 'llms-install 必须说明 switch show:true').toContain('show:true');
  });
});

// 2026-11-29：装了 app/技能但 agent 没注册 MCP → 工具清单里没有 browse_*，
// agent 退回通用电脑操作，走系统辅助功能改 DOM，保存旧值。三份 agent 常读的
// 安装文档都必须把"MCP 必配 + 新开会话"写成硬提示，不能只放进 Connect 章节。
describe('安装文档必须声明 MCP 是必配项（2026-11-29）', () => {
  it('DOC-MCP-1: README 安装章节有醒目警告，且指向 Connect 章节', () => {
    const readme = read('README.md');
    const install = readme.slice(readme.indexOf('## Install'), readme.indexOf('### Option A'));
    expect(install, '安装章节顶部没有 MCP 必配警告').toMatch(/NOT enough|mandatory/i);
    expect(install, '没点出"退回电脑操作 → 保存旧值"的后果').toMatch(/OLD value|accessibility/i);
    expect(install).toContain('Connect your agent');
  });

  it('DOC-MCP-2: README 的 Connect 章节覆盖各客户端 + 新会话 + 验证方法', () => {
    const readme = read('README.md');
    for (const c of ['Claude Desktop', 'Cursor', 'Codex', 'Trae CN', 'mcpServers']) {
      expect(readme, `没写 ${c} 的配置位置`).toContain(c);
    }
    expect(readme, '没说新开会话').toMatch(/NEW session/i);
    expect(readme, '没给 30 秒验证清单').toMatch(/30-second check/i);
  });

  it('DOC-MCP-3: 中文 README 与 llms-install 也要有同一条硬提示', () => {
    const cn = read('README-CN.md');
    expect(cn, '中文版没写 MCP 必配').toMatch(/都不算完|必须.*注册/);
    expect(cn).toMatch(/新开会话|新会话/);
    expect(cn).toContain('Trae 中文版');

    const llms = read('llms-install.md');
    expect(llms, 'llms-install 没写 Mandatory').toMatch(/Mandatory/i);
    expect(llms, 'llms-install 没说新会话').toMatch(/new session/i);
  });

  it('DOC-MCP-4: 三份文档的工具数都同步到 18', () => {
    for (const f of ['README.md', 'llms-install.md']) {
      expect(read(f), `${f} 仍写 17 个工具`).not.toMatch(/17 (browse_\*|tools)|The 17 tools|There are 17/);
    }
    expect(read('README-CN.md'), '中文 README 工具数没同步').toContain('18 个 MCP 工具');
  });
});

// 2026-11-29：MCP 注册决定 agent 的工具清单。MCP 没配 → 没有 browse_* →
// agent 退回 computer-use，走系统辅助功能改 DOM，保存旧值。
// 关键是 agent 自己读到的文档也要讲这条 —— MCP 没配时 MCP instructions
// 根本到不了 agent，只能靠技能副本和兜底指令。四份 agent-facing 文档都钉住。
describe('所有 agent 文档必须声明 MCP 是必配项（不分客户端）', () => {
  it('DOC-MCP-5: SKILL.md（所有客户端共享的技能副本）要有"没工具 = MCP 没配"的判据', () => {
    const skill = read('skills/ai-browser/SKILL.md');
    expect(skill, '技能没说清"工具不在 = MCP 没配"').toMatch(/工具不在 = MCP 没配/);
    expect(skill, '技能没要求用户注册 MCP').toMatch(/要求用户注册 MCP/);
    expect(skill, '技能没禁止退回电脑操作工具').toMatch(/别用电脑操作工具凑合/);
  });

  it('DOC-MCP-6: AGENT_INSTRUCTIONS（贴进系统提示的兜底）同样要有', () => {
    const ai = read('examples/AGENT_INSTRUCTIONS.md');
    expect(ai, '兜底指令没要求先确认 browse_*').toMatch(/先确认 browse_\* 在工具清单里/);
    expect(ai, '兜底指令没说 MCP 没配').toMatch(/MCP 没配/);
    expect(ai, '兜底指令没禁止电脑操作凑合').toMatch(/别用电脑操作凑合/);
  });

  it('DOC-MCP-7: llms-install 不许再说"skip MCP / CLI 优先"', () => {
    const llms = read('llms-install.md');
    expect(llms, '还在说零注册最快路径').not.toMatch(/works with zero registration|skip the MCP section entirely/i);
    expect(llms, '还在说 CLI 优于 MCP').not.toMatch(/Prefer the \*\*CLI\*\* unless/i);
    expect(llms, '没说注册 MCP 后才用 browse_*').toMatch(/Register MCP first and use the `browse_\*` tools/);
    expect(llms, '没把 CLI 定位成应急').toMatch(/emergency fallback/);
  });

  it('DOC-MCP-8: README 双语都要写"任何 MCP agent 都要配，非某客户端专属"', () => {
    expect(read('README.md'), '英文 README 没说通用').toMatch(/Every MCP-capable agent needs this/i);
    expect(read('README-CN.md'), '中文 README 没说通用').toMatch(/任何支持 MCP 的 agent 都要配/);
    for (const c of ['Windsurf', 'Gemini CLI', 'Zed', 'Any other MCP client']) {
      expect(read('README.md'), `英文 README 客户端表缺 ${c}`).toContain(c);
    }
    for (const c of ['Windsurf', 'Gemini CLI', 'Zed', '其它 MCP 客户端']) {
      expect(read('README-CN.md'), `中文 README 客户端表缺 ${c}`).toContain(c);
    }
  });
});

// 2026-12-01：标签组的交互从"悬停横向摊开 / 点击钉住"换成了
// "悬停竖列表 / 点击缩略图宫格"。文档里那两句旧描述如果留着，
// 用户会照着去找一个已经不存在的"钉住"。
describe('标签组交互的文档描述（2026-12-01 换过模型）', () => {
  it('DOC-GRP-1: 双语 README 都写清 悬停=竖列表 / 点击=缩略图宫格', () => {
    const en = read('README.md');
    expect(en, '英文 README 没提悬停列表').toMatch(/Hover\*\* the pill for a vertical list/);
    expect(en, '英文 README 没提缩略图宫格').toMatch(/thumbnail grid/);
    const cn = read('README-CN.md');
    expect(cn, '中文 README 没提悬停竖列表').toMatch(/悬停\*\* pill 竖着列出/);
    expect(cn, '中文 README 没提缩略图宫格').toMatch(/缩略图宫格/);
  });

  it('DOC-GRP-2: 不许再写"点击钉住 / pins on click"', () => {
    expect(read('README.md')).not.toMatch(/pins on click|expands on hover/);
    expect(read('README-CN.md')).not.toMatch(/点击钉住|悬停展开/);
  });
});
