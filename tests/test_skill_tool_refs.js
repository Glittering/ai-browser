// tests/test_skill_tool_refs.js — 文档里说的工具名必须真的存在。
//
// 起因（2026-10-19）：两个技能里写着 `browse_subscribe` / `browse_network_body`，
// 而这两个 MCP 工具**根本不存在**（订阅是 WS-only 的能力，从来没做成 MCP 工具）。
// 后果不对称：
//   · 强模型照着调一次，报错，然后自己换工具；
//   · 弱模型调一次报错，就认定"这个能力用不了"，直接放弃 —— 用户看到的就是
//     「它死活认不出来」。
// 所以这类腐坏必须由测试挡住，不能靠人记得同步文档。
//
// 顺便挡第二条：技能里必须有一个**可照抄的字面调用**（`browse_xxx {...}` 或
// `browse_xxx(...)`）。写"你应该读树然后操作"这种散文，弱模型学不会；给它一行
// 能直接改参数的调用，它才学得会。
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { MCP_TOOLS } from '../src/main/mcp_tools.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const KNOWN = new Set(MCP_TOOLS.map((t) => t.name));

/** 递归收集某个目录下的 .md 文件。 */
function mdFiles(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...mdFiles(p));
    else if (/\.md$/i.test(e.name)) out.push(p);
  }
  return out;
}

/** 文档里提到的所有 browse_* 名字。 */
function toolRefs(text) {
  return [...text.matchAll(/browse_[a-z_]+/g)].map((m) => m[0]);
}

describe('技能 / 文档里提到的工具必须存在', () => {
  const docs = [...mdFiles(join(ROOT, 'skills')), ...mdFiles(join(ROOT, 'examples'))];

  it('R-0: 确实扫到了文档（否则下面的断言会因为"没东西可测"而假绿）', () => {
    expect(docs.length).toBeGreaterThan(3);
  });

  it('R-1: skills/ 与 examples/ 里不出现不存在的 browse_* 工具名', () => {
    const bad = [];
    for (const f of docs) {
      const text = readFileSync(f, 'utf8');
      for (const name of toolRefs(text)) {
        if (!KNOWN.has(name)) bad.push(`${name} ← ${f.replace(ROOT + '/', '')}`);
      }
    }
    // 报错信息里带上全部已知工具名，改的人不用再翻代码
    expect(bad, `不存在的工具被写进文档：\n${bad.join('\n')}\n\n现有工具：${[...KNOWN].join(', ')}`)
      .toEqual([]);
  });
});

describe('交接契约：没有 chat 工具（2026-10-31）', () => {
  // 起因：有 agent 把文档里的"ask the user in chat"读成一个叫 `chat` 的指令去调用，
  // 并困惑"它是不是用完就自动关闭"。事实是这个项目**从来没有**这种工具：
  // MCP 17 个全是 browse_*，RPC 全是 ui.*，CLI 也没有这个子命令。
  //
  // 下面两条是**文档闸门**（文本本身就是交付物，grep 是唯一可验的东西），
  // 另两条钉住事实来源，防止"文档说没有、代码里其实有"或反过来。
  const HANDOFF_DOCS = [
    'skills/ai-browser/SKILL.md',
    'skills/ai-browser/references/tabs.md',
    'llms-install.md',
    'examples/AGENT_INSTRUCTIONS.md',
  ];

  it('H-1: 注册表里确实没有 chat / message / ask 类工具（事实来源）', () => {
    const chatter = [...KNOWN].filter((n) => /chat|message|ask_user|ask$/.test(n));
    expect(chatter, `MCP 注册表里出现了对话类工具：${chatter.join(', ')}；` +
      '若真的新增了，必须同步改 SKILL.md 里"没有 chat 工具"的断言').toEqual([]);

    const ws = readFileSync(join(ROOT, 'src/main/ws_server.js'), 'utf8');
    const rpc = [...ws.matchAll(/case 'ui\.([a-z_]+)'/g)].map((m) => m[1]);
    expect(rpc.length, '一个 ui.* 都没解析出来 —— 闸门失去意义').toBeGreaterThan(20);
    expect(rpc.filter((n) => /chat|message|ask/.test(n)), 'RPC 层也不该有对话类方法').toEqual([]);
  });

  it('H-2: 四份交接文档都必须写明"没有 chat 工具 / 别调一次性会话"', () => {
    const missing = [];
    for (const rel of HANDOFF_DOCS) {
      // 先剥掉 markdown 强调/反引号再匹配 —— 否则 "**没有** `chat`" 这种正常写法
      // 会把闸门挡红（第一次就踩了：文档是对的，正则太字面）。
      const text = readFileSync(join(ROOT, rel), 'utf8').replace(/[`*]/g, '');
      // 只认否定式断言，不认"提到 chat 就算"——否则写给 agent 的正确做法也会顶包
      const denies = /没有\s*chat|无\s*chat|there is no\s*chat|no\s*chat\s*\/|别调.{0,10}(一次性|临时)/i.test(text);
      if (!denies) missing.push(rel);
    }
    expect(missing, `这些文档没写清"没有 chat 工具"，agent 会继续臆造：\n${missing.join('\n')}`)
      .toEqual([]);
  });

  it('H-3: 文档里不许出现把 chat 当工具的调用形态（如 chat {...}）', () => {
    const hits = [];
    for (const f of [...mdFiles(join(ROOT, 'skills')), ...mdFiles(join(ROOT, 'examples')),
      join(ROOT, 'llms-install.md'), join(ROOT, 'README.md')]) {
      const text = readFileSync(f, 'utf8');
      // `chat(` / `chat {` / `chat "..."` —— 会教弱模型照着调
      if (/(^|[^a-z_])chat\s*[({"]/im.test(text)) hits.push(f.replace(ROOT + '/', ''));
    }
    expect(hits, `这些文档教了"调用 chat"的形态：\n${hits.join('\n')}`).toEqual([]);
  });
});

describe('技能的形态（决定弱模型能不能用起来）', () => {
  const skillDirs = existsSync(join(ROOT, 'skills'))
    ? readdirSync(join(ROOT, 'skills'), { withFileTypes: true })
      .filter((d) => d.isDirectory() && existsSync(join(ROOT, 'skills', d.name, 'SKILL.md')))
      .map((d) => d.name)
    : [];

  function read(name) {
    // CRLF → LF：frontmatter 判据与字节数都按发布内容（LF）算，
    // 否则 Windows 上 core.autocrlf=true 的检出会误报"缺 frontmatter/超预算"。
    return readFileSync(join(ROOT, 'skills', name, 'SKILL.md'), 'utf8').replace(/\r\n/g, '\n');
  }

  it('S-1: 每个技能都至少有一个可直接照抄的字面调用（弱模型靠模仿，不靠推理）', () => {
    for (const name of skillDirs) {
      const text = read(name);
      // `browse_xxx {"k":"v"}` / `browse_xxx({ k: v })` / `browse_xxx {k:"v"}` 都算。
      // 判据只有一条：工具名后面紧跟着一段花括号参数 —— 那是"能直接改着用"的信号。
      const literal = /browse_[a-z_]+\s*[({]?[^\n]{0,40}\{/.test(text);
      expect(literal, `${name}/SKILL.md 里没有可照抄的字面调用示例（应有一行形如 browse_x {"k":"v"} 的调用）`)
        .toBe(true);
    }
  });

  it('S-2: description 里必须带中文触发词（客户端靠它做技能匹配）', () => {
    for (const name of skillDirs) {
      const text = read(name);
      const m = text.match(/^---\n[\s\S]*?description:[\s\S]*?\n---/);
      expect(m, `${name}/SKILL.md 缺 frontmatter description`).toBeTruthy();
      expect(/触发词|Use when|用于/.test(m[0]), `${name} 的 description 里没有触发条件`).toBe(true);
    }
  });

  it('S-3: description 不超过 600 字符 —— 越长的描述在弱模型上匹配越糊', () => {
    for (const name of skillDirs) {
      const text = read(name);
      const m = text.match(/description:\s*>-?\s*([\s\S]*?)\n---/);
      const len = (m ? m[1].trim() : '').length;
      expect(len, `${name} 的 description 有 ${len} 字符，超过 600`).toBeLessThanOrEqual(600);
    }
  });

  // 依据（2026-11-25 实测，不是推测）：造一个 description 恰好 374 字符的技能，
  // 让干净 agent 逐字照抄它从技能索引里看到的内容 —— 它抄到第 201 字符
  // （...PROBE18 PROB…）就断了，末尾是客户端加的省略号，后面 173 字符它完全看不到，
  // 并主动声明"不是我省略，我看到的就到这里"。
  // 结论：超过约 200 字符的部分对"模型选不选这个技能"零贡献，
  // 只是白占冷启动体积。所以 S-3 的 600 是反模糊的软上限，这条 200 才是硬边界。
  it('S-4: description 不超过 200 字符 —— 超出部分在技能索引里被截断，对匹配零贡献', () => {
    const LIMIT = 200;
    for (const name of skillDirs) {
      const text = read(name);
      const m = text.match(/description:\s*>-?\s*([\s\S]*?)\n---/);
      const desc = (m ? m[1].trim() : '').replace(/\s+/g, ' ');
      const len = desc.length;
      expect(
        len,
        `${name} 的 description 有 ${len} 字符，超过索引可见窗口 ${LIMIT}。\n` +
          `被截掉的部分是：「${desc.slice(LIMIT)}」\n` +
          `这段模型看不到。要么压进前 ${LIMIT} 字符，要么挪到 SKILL.md 正文里。`
      ).toBeLessThanOrEqual(LIMIT);
    }
  });
});

// ── 执行路径的优先级（2026-11-29 事故，别让 evaluate 变回默认近路）──────
// 经过：用户让 agent 改阿里商品标题，agent 手里同时挂着电脑操作类 MCP，
// 全程用 set_value / el.value= 直接改 DOM，一次 browse_* 都没调 —— 页面显示变了，
// POST 出去的还是旧值。原技能只在"点东西"那节写了"只认 id"，没管"改值"，
// 于是 evaluate 就成了默认近路。光有工具不够，入口得把顺序和禁令写死。
describe('执行路径的优先级（别让 evaluate 变回默认近路）', () => {
  const ROOT_DIR = join(ROOT, 'skills/ai-browser');
  const entry = readFileSync(join(ROOT_DIR, 'SKILL.md'), 'utf8').replace(/\r\n/g, '\n');
  const hard = readFileSync(join(ROOT_DIR, 'references/hard-pages.md'), 'utf8').replace(/\r\n/g, '\n');
  const fallback = readFileSync(join(ROOT, 'examples/AGENT_INSTRUCTIONS.md'), 'utf8').replace(/\r\n/g, '\n');

  it('E-1: 入口第一个示例就是 navigate → get_tree({subset:"interactive"}) → act', () => {
    const iNav = entry.indexOf('browse_navigate {');
    const iTree = entry.indexOf('browse_get_tree {"subset":"interactive"}');
    const iAct = entry.indexOf('browse_act {');
    expect(iNav, '入口没有 browse_navigate 的字面示例').toBeGreaterThan(-1);
    expect(iTree, '入口的 get_tree 示例不是 {"subset":"interactive"} 首发形态（全量树烧 token）').toBeGreaterThan(-1);
    expect(iAct, '入口没有 browse_act 的字面示例').toBeGreaterThan(-1);
    expect(iNav < iTree && iTree < iAct, '三个示例的顺序不是 navigate → get_tree → act').toBe(true);
  });

  it('E-2: 入口点名禁止用 evaluate 里的 DOM 赋值代替 act（并写出后果）', () => {
    expect(/别用[\s\S]{0,30}evaluate/.test(entry), '入口没有"别用 evaluate"的判据').toBe(true);
    expect(/el\.value\s*=/.test(entry), '入口没点名 el.value= 这个具体形态 —— 只说"别乱用 js"等于没说').toBe(true);
    expect(/旧值|没提交/.test(entry), '入口没写后果：页面看着变了、提交的还是旧值').toBe(true);
  });

  it('E-3: 理由放 references，别搬回入口（入口有 S-3 字节闸门）', () => {
    expect(entry, '入口已经开始讲实现细节了，挪到 references/hard-pages.md').not.toMatch(/_valueTracker/);
    expect(hard, 'hard-pages.md 没有"表单与输入"那节的原理（_valueTracker）').toMatch(/_valueTracker/);
    expect(hard, 'hard-pages.md 没说清 blur 才是提交点').toMatch(/blur/);
    expect(hard, 'hard-pages.md 没提回执里的 committed_by_blur').toMatch(/committed_by_blur/);
  });

  it('E-4: 验收口径必须是「保存 → 刷新 → 再读」', () => {
    expect(hard, 'hard-pages.md 没写"刷新后重读"的验收口径').toMatch(/刷新/);
    expect(/服务端才是真相/.test(hard), 'hard-pages.md 没写"页面显示变了不算数"').toBe(true);
  });

  it('E-5: 兜底说明书（AGENT_INSTRUCTIONS）也带同样的禁令', () => {
    // 它是不装技能的客户端唯一的说明书，同一条路不能只在 SKILL.md 里堵
    expect(fallback, '兜底说明书没提 setContent').toMatch(/setContent/);
    expect(/不要[\s\S]{0,20}evaluate|browse_evaluate[\s\S]{0,40}el\.value/.test(fallback), '兜底说明书没有"别用 el.value=" 的禁令').toBe(true);
    expect(/旧值/.test(fallback), '兜底说明书没写后果').toBe(true);
  });
});

describe('语义级 fill：改字段的首选入口（2026-11-29）', () => {
  const ROOT_DIR = join(ROOT, 'skills/ai-browser');
  const entry = readFileSync(join(ROOT_DIR, 'SKILL.md'), 'utf8').replace(/\r\n/g, '\n');
  const hard = readFileSync(join(ROOT_DIR, 'references/hard-pages.md'), 'utf8').replace(/\r\n/g, '\n');
  const fallback = readFileSync(join(ROOT, 'examples/AGENT_INSTRUCTIONS.md'), 'utf8').replace(/\r\n/g, '\n');

  it('F-1: 入口必须把 browse_fill 写成改字段的首选', () => {
    expect(entry).toMatch(/browse_fill\s*\{"field":"[^"]+","value":"[^"]+"\}/);
    expect(/改字段\*\*首选 `fill`/.test(entry), '入口没说"首选 fill"').toBe(true);
    expect(/matched/.test(entry), '入口没提 matched 回执').toBe(true);
  });

  it('F-2: 深层文档要讲清 fill 的契约（字段名定位 / 回读 / 不点保存）', () => {
    expect(hard).toMatch(/browse_fill \{field:/);
    expect(/回读/.test(hard)).toBe(true);
    expect(/没有 target 参数/.test(hard), '没说清 fill 不用先读树找 id').toBe(true);
  });

  it('F-3: 兜底说明书（不装技能的客户端）也要有 fill', () => {
    expect(fallback).toMatch(/browse_fill \{field,value\}/);
  });
});
