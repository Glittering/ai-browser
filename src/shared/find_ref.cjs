'use strict';
// shared/find_ref.cjs — 按 data-ai-id 找元素，**穿透影子根**。
//
// 为什么不能只用 document.querySelector：shadow boundary 是硬边界，顶层查询进不去。
// Web Component 里的元素（B站 opus 的 <bili-comments>、YouTube 的 <ytd-*>、
// 各设计系统的 <ui-*>）即使抽取层已经写了 data-ai-id，顶层也查不到 —— 报出来只是
// "no element with data-ai-id=..."，读起来像"元素不存在"，实际是"查询路径够不着"。
// 实测 2026-10-17：B站帖子详情页的评论输入框整个在 bili-comments 的 shadow root 里，
// 抽取层补了下探（extractor.cjs 的 childrenOf）之后，解析这一侧也必须跟着穿透，
// 否则就是"树里有、点不动"。
//
// 两半各自有存在的理由：
//   findRef     —— 运行时函数，给能在页面里直接跑的代码用（preload/actions.cjs 自己
//                  那份等价实现就是它，故意不跨界 require，避免一处路径写错连带
//                  整个 preload 起不来）。
//   findRefExpr —— 字符串表达式，给主进程"拼注入脚本"的地方用。返回自包含表达式，
//                  所以可以原地替换 `document.querySelector(...)`，不需要在每个
//                  IIFE 里补前置声明（这样的地方有十几处，漏一处就是一处静默失效）。

// 解析器函数源码。findRefExpr 与 probeRefExpr（ER-010B §4）共用**同一段**查找/遍历
// 源码 —— 探针绝不允许另立一套解析器，否则两边的命中口径迟早分叉。
// 抽出来只是为了复用；findRefExpr 返回的字符串与抽出前逐字节一致。
const FIND_REF_FN_SRC =
    "var f=function(r){var e=null;"
    + "try{e=r.querySelector('[data-ai-id=\"'+id+'\"]')}catch(x){e=null}"
    // 原生 id 兜底：抽取器在没有 data-ai-id 时用元素自己的 id 当句柄（`existingAiId ||
    // nativeId`），所以我们**报出过**的 id 有时就是 el.id。而 data-ai-id 是页面里的一个
    // 普通属性 —— React 类应用重渲染那个子树时会把它一起抹掉，元素本身还在（id 还在）。
    // 实测（Notion，2026-10-30）：空段落叶子 id=":r6:"、data-ai-id 读到后立刻变空，
    // 于是 get_tree 报 :r6: 而 type 报 "Target not found for ref: :r6:" —— 读得到、打不进。
    // getElementById 不受特殊字符影响（`:r6:` 用属性选择器也行，但元素 id 里带引号就不行），
    // 且 ShadowRoot 也有这个方法。找不到就是 null，不会误命中。
    + "if(!e){try{if(r.getElementById)e=r.getElementById(id)}catch(x){}}"
    + "if(e)return e;"
    + "var a;try{a=r.querySelectorAll('*')}catch(x){return null}"
    + "for(var i=0;i<a.length;i++){var s=a[i].shadowRoot;if(!s)continue;var h=f(s);if(h)return h}"
    + "return null}";

function findRefExpr(idJsExpr) {
  return "(function(id){" + FIND_REF_FN_SRC + ";return f(document)})(" + idJsExpr + ")";
}

// ER-010B Phase A（提案 §4 / P2）：目标感知快路径的**共享探针**。
//
// 参数契约与 findRefExpr 完全一致：传 JS **表达式字符串**（调用方传
// `JSON.stringify(id)`），返回一条自包含表达式；调用方在期望的顶层文档里用
// `Runtime.evaluate({returnByValue:true})` 恰好执行一次。
//
// 返回纯 JSON 可序列化 DTO（绝不让 Element / objectId 跨 CDP 边界）：
//   found     —— 旧解析器（与 findRefExpr 同一段 f，含早退顺序）是否命中非空元素；
//   count     —— data-ai-id 属性匹配的**全局**计数：document + 所有可达开放 shadow
//                root，前序遍历，每个元素只数一次；只认 `[data-ai-id="<id>"]` 属性
//                选择器（原生 id 命中不计）；某个 root 上选择器抛错（含引号 id）则
//                该 root 计 0；
//   connected —— found 且页内解析出的元素 isConnected；
//   matchedBy —— 'data-ai-id'（解析元素自身 getAttribute('data-ai-id') === id）|
//                'native-id'（getElementById 兜底且不带该属性）| null（未命中）。
//
// 快路径资格（fail-closed）：found && count===1 && matchedBy==='data-ai-id' &&
// connected。其余一律走旧准备路径。探针只读：不盖章、不改属性、不选候选。
function probeRefExpr(idJsExpr) {
  return "(function(id){" + FIND_REF_FN_SRC + ";"
    // 选择 pass：与旧 findRefExpr 逐字相同的早退解析，返回同一个首个命中。
    + "var first=f(document);"
    // 计数 pass（另一次只读遍历，P3-09-09）：document + 每个可达开放 shadow root
    // 前序收集，逐 root 用与旧解析器同款的属性选择器计数；选择器抛错的 root 计 0。
    + "var roots=[document];"
    + "var collect=function(r){var a;try{a=r.querySelectorAll('*')}catch(x){return}"
    + "for(var i=0;i<a.length;i++){var s=a[i].shadowRoot;if(!s)continue;roots.push(s);collect(s)}};"
    + "try{collect(document)}catch(x){}"
    + "var count=0;"
    + "for(var j=0;j<roots.length;j++){"
    + "try{count+=roots[j].querySelectorAll('[data-ai-id=\"'+id+'\"]').length}catch(x){}}"
    + "var dto={found:!!first,count:count,"
    + "connected:!!(first&&first.isConnected===true),matchedBy:null};"
    + "if(first){dto.matchedBy=(first.getAttribute&&first.getAttribute('data-ai-id')===id)?'data-ai-id':'native-id';}"
    + "return dto;})(" + idJsExpr + ")";
}

// 在**某个子树内**穿透影子根找一个后代（按选择器）。
//
// 为什么还需要这个：找到编辑器外壳（例如 B站 的 <bili-rich-text> 宿主）之后，
// 真正的 contenteditable 往往在它自己的 shadow root 里 —— `el.querySelector(
// '[contenteditable=true]')` 同样不跨边界，于是"清空校验"读到空、把已经清干净
// 的编辑器判成"没清掉"，接着又删一遍。读回口径必须和定位口径一样深。
function findDescExpr(rootJsExpr, selectorJsExpr) {
  return "(function(root,sel){var f=function(r){var e=null;"
    + "try{e=r.querySelector(sel)}catch(x){e=null}"
    + "if(e)return e;"
    + "var a;try{a=r.querySelectorAll('*')}catch(x){return null}"
    + "for(var i=0;i<a.length;i++){var s=a[i].shadowRoot;if(!s)continue;var h=f(s);if(h)return h}"
    + "return null};return f(root)})(" + rootJsExpr + "," + selectorJsExpr + ")";
}

module.exports = { findRefExpr, findDescExpr, probeRefExpr };
