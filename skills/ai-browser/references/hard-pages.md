# 难搞的页面

## 表单与输入（改完点保存，提交的还是旧值）

**不要用 `browse_evaluate` 里的 `el.value = "…"` / `el.click()` 代替 `browse_act`。**
三个坑叠在一起，任何一个都足以让你"改成功了、保存不上去"：

1. **值没进框架状态。** React 受控输入把值放在 `_valueTracker` 里。直接赋 `el.value` 只改 DOM 表象，
   下一次渲染就被改回去；即便补一个 `input` 事件，追踪器也可能认为"值没变"而吞掉 change。
2. **键形缺失。** CDP 派发的事件若没有 `code` / `windowsVirtualKeyCode`，页面照样收到 input，
   但依赖 `keydown`/`keypress` 的组件（联想下拉、金额格式化、输入法组合）不认。
3. **没有失焦 = 没有提交。** 不少表单层（如阿里的 `SellOInput`）只在 **blur** 时把内层草稿
   提交给数据源。实测：type 完内层 Input 已是新值、外层还是旧的，手动 blur 一下整条链立刻刷新。
   不 blur 就点保存 = POST 出去旧值，页面还把输入框回滚。

所以优先走 `browse_fill {field:"商品标题", value:"新标题"}` —— 它按字段名定位，
复用同一套键形输入 + blur，还**回读比对**：回执 `matched:false` 就是"填进去了但读回来
不是期望值"，这时候先别保存。它没有 target 参数，不用先读树找 id。

需要更多控制才退回 act：

```
browse_act { action:"setContent", target:"<id>", text:"新标题" }   // 覆盖整段
browse_act { action:"type", target:"<id>", text:"追加" }           // 光标处追加
browse_act { action:"click", target:"<保存按钮 id>" }
```

`act` 派发完整键形，且输入成功后自动 blur（回执里 `committed_by_blur`）—— 这就是它比
`evaluate` 可靠的地方。改完先看 `effect_state`，`committed` 才算落地。

**验收口径**：页面显示变了不算数，必须 **保存 → 刷新 → 再读**，服务端才是真相。
这类页面点保存**可能不发 XHR**，抓不到包 ≠ 没保存。

## canvas（纯绘制，没有 DOM 节点）

**先找应用模型，再退到绘制层。**「图是 canvas」不等于「没有结构」：

1. **`browse_capabilities {deep:true}`** —— 扫库指纹（fabric / Konva / paper / Excalidraw /
   CodeMirror / Monaco）。实例即使**关在闭包里**也能抓出来（hook 原型方法 + 一条合成事件）。
   命中就给 `read_expr`（**顶层可求值的完整表达式**，直接喂 `browse_evaluate`）。
   有模型 → 读整张图的结构（图形类型/坐标/尺寸/文本），写完能**回读校验**。**这是首选。**
2. 没有已知库 → `browse_canvas {operation:"list"}` + `read` 截获 `fillText` 文本
   （**默认关闭**：包一层 `getContext` 是站点一次 `toString` 就能看见的痕迹，不能让全站付这个
   代价。当前 tab 用 `browse_canvas {operation:"configure", reload:true}` 现装现读；长期按域开
   用 `AI_BROWSER_CANVAS_HOOK=host1,host2`，全站开用 `=1`。**WebGL 是黑盒**，捕获不到文本，
   只能 `capture` 拿 PNG，自己承担视觉成本）。纯 canvas 应用**不要 OCR**。
3. 都没有 → 只能靠坐标动作 + 帧指纹确认"画面变了"，但**读不出"画的是什么"**（如实告知，别假装）。

在 canvas 上落点用坐标动作，不要找元素：

```
browse_act { action:"click", drag:{to:{x:420,y:180}} }   // 绝对值
browse_act { action:"wheel", wheel:{dx:0, dy:-240, hold:["Control"]} }  // 缩放
browse_act { action:"drag", drag:{from:{x:100,y:100}, to:{x:300,y:260}} } // 平移/框选
```

## 富文本编辑器（Draft.js / ProseMirror / Quill / CKEditor / 各类 contenteditable）

**不要逐字符输入，也不要设 `innerHTML`。** 用 paste，让编辑器走自己的粘贴管线：

```
browse_act { action:"paste", target:"<id>", html:"<h2>标题</h2><p>正文…</p>" }
```

`html` 优先；只给 `text` 会退化成纯文本，标题/列表/代码块/加粗全丢。
所有主流编辑器共用同一条 CDP 通道，不需要站点特判。

## 跨进程 iframe（OOPIF）

iframe 里的节点在读层有独立 id（形如 `axf-3-1`），`browse_get_tree` 未必带出来。

- 先 `browse_get_tree {ax: true}` —— AX 层把 iframe 内容也纳进来了
- 仍然没有 → `browse_capabilities` 看 `iframes` 清单
- 动作可以直接瞄准 `axf-3-1` 这类 id，跨进程也能点到

## 上传

```
browse_act { action:"upload", target:"<id>", file:"/abs/path/to/file.pdf" }
```

`target` 可以是文件输入框、触发选择器的按钮、**或者 CSS 选择器**（唯一允许选择器的动作，
因为纯 div 的上传控件常常没有语义节点）。跨进程 iframe 里同样可用。
`file` 必须是绝对路径。

## 弹窗与浮层

树里的 `context` 会带 modal / required hint / toast / 登录态 / 统计。
点了之后先看 `context.modals`，不要靠截图猜弹窗有没有出现。

`context.modals` 是**源特定**的两张表，不合并（ER-008）：

- DOM 读法（默认）：记录来自 DOM 提取；`header` 只认权威来源
  （`aria-label` / `aria-labelledby`），没有就如实是 `null`，不从按钮文案猜。
- AX 读法（`ax:true`）：记录只来自可访问性 `dialog`/`alertdialog` 节点，
  `header` 只认节点自己的可访问名；**零按钮的语义弹窗照样保留**（形状
  `{header, buttons:[]}`）。CSS 弹窗（无 role=dialog）只出现在 DOM 表里。

等待弹窗用 `browse_wait {"condition":"modal_appeared"}` —— 它只认 **DOM**
候选，AX 里的弹窗不满足它；且读失败是**未知**不是阴性：

- `satisfied:null` + `observation_status:"unavailable"` + 封闭 `last_error`
  （`bridge_read_error|ipc_error|deadline_exceeded`）= 一次完整观察都没有，
  该做的是重读/重试，不是断定"没有弹窗"。
- `satisfied:false` + `observation_status:"complete"` = 看过且确认没有。
- 瞬时失败轮如实计进 `read_errors`。

老站写法 `var w = window.open(""); w.location = url`（先开空窗再赋值地址）默认**不通**：
原生路径下 `window.open` 返回 null。兼容垫片会替换页面可见的原生 `window.open`，
站点一次 `Function.prototype.toString` 就看得出来，所以它**默认关**，只给点名的域开：

```
AI_BROWSER_POPUP_SHIM=example-old.com npm start   // 逗号分隔，含子域；=1 全站开
```

判断依据：

```
browse_evaluate {js:"/\\[native code\\]/.test(Function.prototype.toString.call(window.open))"}
```

`true` 说明这一页拿到的是原生 `window.open`（没装垫片）。别为了让某个弹窗出来就把 `=1`
当默认配置——那是把全站的风控代价换成一页的方便。
