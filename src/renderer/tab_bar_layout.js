// renderer/tab_bar_layout.js — 标签栏的分组布局（纯函数，无 DOM）。
//
// 为什么单独一个文件：把"哪些标签页属于哪个组、面板开着没有、开着的是哪一组、
// 标签条上要画成什么样"从 DOM 里抽出来，才能在 vitest 里钉住行为
// （tests/test_tab_bar_layout.js）。靠人肉把鼠标移上去验证一个折叠交互，
// 等于没验证 —— 它挂了也只会在某个没人注意的下午被发现。
//
// 组的展示模型：标签条上永远只有 pill（+ 当前正在看的那一页）。
//   · 悬停 pill  → 竖向浮层列表（轻量速览，不需要点击）
//   · 点击 pill  → 在内容区打开"标签组大页面"（与侧栏点击组头同一形态）
// 页面层与悬停浮层可以同时存在：页面开着时悬停 pill 仍可看竖向列表 / 单页预览。
// layoutState 记录两件事：hover 开着哪一组（open）、哪一组的大页面开着（page），
// 两者互不覆盖，一颗 pill 高亮条件是 open === 它 || page === 它。
//
// 两种加载方式：<script src> 挂到 window.TabBarLayout（标签栏），
// require() 拿到同一份对象（单测）。逻辑只有一处。
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.TabBarLayout = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const HUMAN = 'human';

  /** 初始状态：没有浮层、没有打开的组页面。 */
  function empty() {
    return { open: null, page: null };
  }

  function norm(s) {
    s = s || {};
    return {
      open: s.open || null,
      page: s.page || null,
    };
  }

  function dump(s) {
    return { open: s.open, page: s.page };
  }

  /**
   * 鼠标悬停到某个组：开竖向列表。
   * 同一个组已经开着竖列表就不动（在 pill 上挪一下鼠标会重复触发 hover）。
   * 大页面开着不影响：页面层与悬停浮层互不顶替，鼠标一晃就该能看速览。
   */
  function hover(state, group) {
    const s = norm(state);
    if (!group || group === HUMAN) return dump(s);
    if (s.open === group) return dump(s);
    return { open: group, page: s.page };
  }

  /** 收起当前悬停浮层（组页面由主进程状态单独控制）。 */
  function close(state) {
    const s = norm(state);
    return { open: null, page: s.page };
  }

  /**
   * 渲染清单。
   *
   * 标签条上只有两种东西：
   *   - 人的标签页（平铺）
   *   - 每个 agent 组一个 pill；**如果这个组里正有被看的那一页**，pill 后面跟
   *     那**一页**（不是整组），否则人看不出自己正在看谁家的页面、看的是哪一页。
   *
   * 返回 { items, state, activeGroup }。
   */
  function build(tabs, state) {
    const s = norm(state);
    const list0 = Array.isArray(tabs) ? tabs : [];
    const active = list0.find((t) => t.active);
    const activeGroup = active ? (active.group || HUMAN) : null;

    // 排序单位是「块」：人的每一页是一块，每个标签组整体是一块。
    // 块的位置 = 组里第一页出现的位置；组内其余页不再单独占位。
    // 侧栏（sidebar.html loadTabs）用的是同一条规则 —— 两个视图必须给出同一顺序，
    // 否则"新建的标签到底排在组前还是组后"会各说各话（用户 2026-12-18 报的就是这个）。
    const items = [];
    const seenGroups = new Set();
    for (const t of list0) {
      const g = t.group || HUMAN;
      if (g === HUMAN) {
        items.push({ type: 'tab', tab: t });
        continue;
      }
      if (seenGroups.has(g)) continue;
      seenGroups.add(g);
      const list = list0.filter((x) => (x.group || HUMAN) === g);
      const head = list[0];
      items.push({
        type: 'group',
        id: g,
        label: head.group_label || g,
        count: list.length,
        limit: head.group_limit || null,
        color: head.group_color || null,
        // 无痕组没有归属色（它不是某个 agent 的屋子），渲染层据此画空心徽标。
        // 判据来自 listTabs 的 `private: true`；agent 组带 group_kind: 'agent'。
        private: head.private === true,
        open: s.open === g || s.page === g,
        // 这一组里正有被看的页。**必须画得很明显**（2026-12-05 用户报的误操作）：
        // 标签条上只露出"当前那一页"，人看不出它属于哪组 —— 于是记成"我选中的是
        // 无痕组"，而标签栏显示的是组里那页的标题。以前「+」还会跟着这页走，
        // 就更把"我在哪组"搞混。现在「+」只开普通页（见 tab_new_action），
        // 而 pill 自己带 is-active 高亮，两个信号一起看就不会点错。
        active: g === activeGroup,
      });
      // 只把"正在看的那一页"露在外面：整组摊开会把标签条挤满，而那正是这次
      // 要解决的问题；一页则刚好回答"我在看哪一页"。
      if (g === activeGroup && active && active.id !== undefined) {
        items.push({ type: 'tab', tab: active, inGroup: true, color: head.group_color || null });
      }
    }
    return { items: items, state: dump(s), activeGroup: activeGroup };
  }

  /**
   * 结构签名：只有**结构**变了才重建 DOM（每 1.5s 重画会把滚动位置冲掉）。
   *
   * 浮层/页面开合（open/page）**故意不算结构**（2026-12-01 的 bug）：
   * 算进去的话，点击 pill 打开宫格 = 结构变化 = 重建 DOM = 鼠标底下那个 pill
   * 节点被换成新的 → 浏览器给被移除的节点补发一次 mouseout → 我们据此请求
   * 收起 → 宫格刚画出来就没了（用户看到的是"点一下闪一下"）。
   * 开合状态改成增量更新 class（renderTabs 里那段），DOM 一个节点都不换。
   *
   * 活跃页要算：换页会改变 pill 后面挂着的是哪一页。
   */
  function signature(tabs) {
    const list = Array.isArray(tabs) ? tabs : [];
    const active = list.find((t) => t.active);
    return list.map((t) => t.id + ':' + (t.group || HUMAN)).join(',') +
      '#' + (active ? active.id : '');
  }

  return {
    HUMAN: HUMAN,
    empty: empty,
    hover: hover,
    close: close,
    build: build,
    signature: signature,
  };
});
