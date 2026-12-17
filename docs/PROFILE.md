# 身份池（profile）：一个浏览器里多份登录态

给人和 agent 看的完整说明。一页话版本：

> 建标签页时给一个名字，同一个名字共用一份 cookie / localStorage / 缓存，不同名字互相看不见。
> 不给名字就落在公共池（你平时用的那份登录态）。

```json
{"tool":"browse_tabs","args":{"op":"new","url":"https://example.com","profile":"shop-a"}}
```

---

## 1. 为什么不是一个标签页一份 cookie

Chromium 里**没有"标签页的 cookie"这层东西**。cookie 属于 `session`（一整套存储：cookie、
localStorage、IndexedDB、HTTP 缓存、Service Worker），而一个 `webContents` 在创建那一刻
就绑定了它的 `session`，**终身不能换**。

所以"每页独立 cookie"在物理上不成立。可行的最小粒度是"一页从出生起就选择一个 session"，
而这个 session 可以被多页共用 —— 这就是 profile。

由此得到两条硬规则，整套设计都建立在它们上面：

1. **身份是创建期属性**，运行期不可变。没有"把已有页换池"的接口。
2. **同名必然同池**。名字 → partition 是纯函数（sha256 前 16 位），不查注册表。

第二条尤其重要：如果映射依赖注册表，注册表丢一次就等于**所有账号静默掉登录**，而且不报错。
做成纯函数后，注册表只承担"这个名字什么时候出现过"这种可有可无的信息。

## 2. 名字怎么归一

| 输入 | 结果 |
|---|---|
| `Acct-1` / ` acct-1 ` / 全角 `ａｃｃｔ-１` | 都是 `acct-1`（NFKC + trim + 小写） |
| `账号一` | 合法；partition 用哈希，中文不进文件路径 |
| `public` | 保留字，指现存公共池 `persist:ai-browser` |
| 空串 / 全空白 / 含空格、`/`、`\`、控制字符 / 超过 32 码点 | `invalid_profile`，不建池、不建页 |

内部空白一律拒绝（允许的话会出现 `acct 1` 和 `acct  1` 两个池）。长度按**码点**算，中文一个算一个。

## 3. 一次建页，身份从哪来（顺序有语义）

```
显式 profile  >  opener 的 session  >  进程/连接默认  >  public
```

- **显式**：agent 点名的账号。
- **opener 优先于进程默认**：`a2` 的页弹出来的窗口必须留在 `a2`。跨 partition 的
  `window.opener` 是不存在的，继承错了 OAuth 的 `postMessage` 会**静默**失败。
- **`public` 是一个有效值，不是"没有"**：公共页弹窗必须留在公共池，不能被进程默认拽走。
- **进程默认**来自 MCP 进程的环境变量 `AI_BROWSER_PROFILE`（写进 `ui.hello`，连接级锁定）。
  想从默认里逃出来，显式传 `"profile":"public"`。

身份从 `wc.session` 用 WeakMap 反查，**不在标签上另存一份**。第二真相源会不同步，而不同步的
表现是"某一页悄悄进了错的池"，比报错难查得多。

## 4. 契约

### `ui.new_tab`

```
{"url":"https://example.com","profile":"shop-a","show":false}
→ {"ok":true,"tab":7,"group_id":"...","group":"Agent 2","profile":"shop-a","shown":false}
```

不传 `profile` 时回执是 `profile:"public"`。

### `ui.navigate` 带 profile

直接拒绝，不导航：

```
{"ok":false,"error":"profile_not_supported",
 "hint":"profile is fixed at tab creation: use browse_tabs {op:\"new\", profile:\"...\"} and act on that tab."}
```

静默忽略是最坏的选择：agent 会以为自己换池成功了。

### `ui.profile_list`

```
{"profiles":[{"profile":"shop-a","partition":"persist:ai-browser@p-3f2a…","tabs":2,
              "cookies":14,"created_at":"2026-12-04T…"}],"limit":16}
```

`public` 也在列。`cookies` 是**数量**，任何回执和日志都不返回 cookie 的值。

### `ui.profile_delete`

```
{"profile":"shop-a"} → {"ok":true,"profile":"shop-a","cleared":"persist:ai-browser@p-3f2a…"}
池里还有页 → {"ok":false,"error":"profile_in_use","profile":"shop-a","tabs":[{tab,url},…]}
```

删除是**逻辑删除 + 尽力清目录**：目录清不掉不影响下次启动（同名重开仍然是干净的空池，
因为 partition 由名字推导，磁盘残留的旧目录会被新 session 忽略/覆盖）。

### 错误码

| 码 | 何时 | agent 该怎么办 |
|---|---|---|
| `invalid_profile` | 名字不合法 | 改名字，别重试原样 |
| `profile_limit` | 池数量到顶（默认 16） | 先 `ui.profile_delete` 不用的池 |
| `profile_in_use` | 删池时池里还有页 | 先关页（回执里有 `tabs`） |
| `profile_not_supported` | `ui.navigate` 带了 profile | 改成开新页 |
| `profile_locked` | hello 已锁定连接身份后又换 | 身份在连接期不可变 |

## 5. 生命周期

- **关闭池内所有页**：池还在（`ui.profile_list` 可见），cookie 还在。
- **重启**：所有池的登录态都还在（`persist:` 前缀决定落盘）。退出时会按池并行 flush cookie，
  有总 deadline，单个池卡住不会拖死退出。
- **池上限**：`AI_BROWSER_MAX_PROFILES`，默认 16。到顶是明确报错，不会静默降级到 public。
- **升级兼容**：公共池的 partition 名是 `persist:ai-browser`，一个字都没改，所以老用户的
  登录态不受影响。

## 6. 无痕组（临时池）

人点标签栏 "+" 右边那个眼镜图标，或 agent 走 `ui.new_tab {"private":true}`，开的是
**临时池**：`profile` 形如 `~private-1`（前缀 `~` 是唯一判据）。

| 与具名池的差别 | 无痕组 | 具名池 |
|---|---|---|
| partition | `incognito@p-…`（**无** `persist:`）→ 内存 session | `persist:ai-browser@p-…` |
| 退出后 | 消失 | 登录态还在 |
| 注册表 `profiles.json` | 从不写入 | 记名字与创建时间 |
| 数量上限 | 不设上限（关最后一页即回收），**不占**具名池名额 | 16（`AI_BROWSER_MAX_PROFILES`） |
| 回收 | 关掉这组最后一页 → 组消失，清空 cookie/storage/cache 后**槽位回池**（下一组复用同一分区） | 手动 `ui.profile_delete` |
| `profile_list` | 带 `ephemeral: true` | 不带 |

### 在这个组里继续开页

一个无痕组只有一页时，人在这个身份下开不出第二页 —— 点标签栏的 "+" 会落到公共池，
那是**另一个人**。所以加页的入口挂在组上：

| 从哪儿点 | 结果 |
|---|---|
| 组浮层底部的「＋ 新建一页（同一身份）」 | 在这一组、这份身份里再开一页（竖列表与缩略图宫格都有） |
| 当前正看着无痕组的页时，点标签栏的 "+" | 同上 —— 新页仍进这个无痕组 |
| 当前看着人的页 / agent 的页时，点 "+" | 普通开页（公共池 / 那个 agent 的组），行为与以前完全一样 |
| 裸 WS / CLI：`ui.new_tab {"group":"private:1"}` | 直接在指定组里开一页（`group` 与 `profile` 互斥） |

关掉组里其中一页不影响其它页；**关掉最后一页**才回收组：清空 cookie/storage/cache 后把分区槽位放回池里，下一组无痕复用它（不再每次新建一个永不释放的 Electron Session；`~private-N` 名字可以复用，标签「无痕 N」编号仍单调递增）。

给 agent 的建议：**要复用登录态就用具名 pool**；无痕组是"这次用完什么都不留"的场景
（临时看一下、不想让 cookie 落盘）。它同样不是安全边界 —— 同机同用户、同 IP、同 UA。

## 7. 边界（务必先读）

1. 同池不能登两个账号 —— 池就是一份 cookie 罐。
2. 关页 ≠ 登出 —— 要清空得删池。
3. **不是安全边界**：能读同一台机器的人也能读那些目录。它解决"别串号"，不解决"防人"。
4. **不是 agent 间的 ACL**：知道名字就能进同一个池。互不干扰靠约定，不靠保密。
5. **代价是内存与 fd**：每个池是一份独立的 Chromium 存储分区，约等于多开一个浏览器上下文。
6. 隔离会让"渲染进程共享"失效：不同池的页不会共用一个 renderer process。

## 8. 排查

```bash
# 这个页在哪个池、这个池有几个页
ai-browser call ui.list_tabs | jq '.tabs[] | {tab,url,profile}'
ai-browser call ui.profile_list | jq '.profiles'

# 某个池的 partition 到底叫什么（尾号可用于对磁盘目录）
ai-browser call ui.profile_list | jq '.profiles[] | select(.profile=="shop-a").partition'
```

日志：`~/.ai-browser/logs/error.jsonl` 里有池的创建/删除记录（名字 + partition 尾号，不含 cookie 值）。

常见症状对照：

| 症状 | 根因 |
|---|---|
| 两个池看起来共用登录态 | 两个名字归一后相同（大小写/全角差异） |
| 新开的页没有登录态 | 没传 `profile`，落在公共池；或名字拼错成了新池 |
| 弹窗里的登录没回到父页 | 弹窗被显式传了别的 `profile`（跨池 `opener` 不存在） |
| `profile_limit` | 池到顶，先删不用的 |
| 内存明显涨了 | 每个池一份独立分区，属预期 |
