---
name: ai-browser
description: >-
  ai-browser —— 真实、可见、带登录态、跑 JS、人可随时接管的浏览器。
  触发词：要打开网址、要操作网站。反过来——不打开网址（本地文件、命令、代码、纯写作、跑测试）就别用我。
---

# ai-browser

## 兄弟技能

- 发文章（CSDN/知乎/掘金/公众号）→ `content-publish` 技能
- 读文章正文 → `read-webpage` 技能

## 顺序：读树 → 点 id

```
browse_navigate {"url":"https://example.com"}
browse_get_tree {"subset":"interactive"}  // 先这个形态，不够再 full
browse_act {"action":"click","target":"e:a-3"} // target 只认树里的 id，传文字报 target_not_found
browse_fill {"field":"商品标题","value":"新标题"}  // 改字段首选：按名字填，回读 matched
```

改字段**首选 `fill`**：键形输入+blur+回读，`matched:false` 即没存上。
**别用** `evaluate` 的 `el.value=`/`el.click()` 或外部电脑工具改 DOM：
绕过合成事件，看着变了、提交的仍是旧值（见 `references/hard-pages.md`）。

工具不在就 CLI（没这命令加 `npx -y @glittering0717/ai-browser`），方法名 = 工具名把 `browse_` 换成 `ui.`：

```
ai-browser call ui.get_tree '{"subset":"interactive"}'
ai-browser call ui.act '{"action":"click","target":"e:a-3"}'
```

## 你的标签组

第一次动手给你一页**空白工作页**（归你的组）；省略 `tab` 就打它，不碰用户的页。
用完的页随手关掉（`browse_tabs {"op":"close","tab":N}`）：上限 8，攒着不关就一直挂在用户标签栏上。

## 操作后看 effect_state

`committed` 继续｜`none` 换 target 或重读树｜`unknown` **先重读树**再决定，盲试会提交两次。

## 卡住时

| 现象 | 先做什么 |
|---|---|
| 树里没有要点 | 等 `{"condition":"text_contains","text":"关键词"}` 再重读 |
| `target_not_found` + `stale_ref` | 页面变了 → 重读树拿新 id |
| `target_not_found` + `never_seen` | id 本身错 → 别重读，改参数 |
| 点了没反应 | `screenshot` 看画面；`network_list` 看请求 |
| 怀疑掉登录 | `auth_state` |
| 以上都不对 | `errors` |

## 需要人帮忙

登录扫码滑块支付：请人操作，好了再读树；没有 chat 工具，勿编密码。

## 按需深挖

- `references/tabs.md` 标签组/人接管 · `references/cli.md` CLI 全量
- `references/hard-pages.md` 难搞页面/表单 · `references/network.md` 抓请求
- `references/tasks.md` 发文章/读正文 · `references/troubleshooting.md` 排查
