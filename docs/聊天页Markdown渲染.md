# 聊天页 Markdown 渲染

> 适用于 Pod App 0.8.0 及以后（CSP 部分自 0.8.1 起生效）。本文只描述**客户端显示层**的行为与约定：
> 协议、桥接、中继和存储格式都没有变，agent 发来的仍然是 Markdown 源码原文。

## 1. 背景

聊天正文以前是纯文本：`**粗体**`、列表、表格、公式、代码围栏都原样显示。
0.8.0 起在气泡内渲染常用 Markdown，长内容与 md 附件交给全屏阅读器，并给单条消息加 200 字上限来控制首屏开销。

## 2. 渲染范围

### 支持

**块级**：段落（单换行按 `<br>`）、`#`~`######` 标题、有序/无序列表（含任务列表只读复选框）、
引用、围栏代码块、分割线、GFM 管道表格（含对齐行）。

**行内**：粗体、斜体、删除线、行内代码、链接与裸 http(s) 链接、`$…$` 公式、反斜杠转义。

### 不支持

原始 HTML（一律转义后当文本显示，不 passthrough）、md 图片（图片仍走附件机制）、
脚注/定义列表等扩展语法。

### 边界兜底

| 情况 | 行为 |
|---|---|
| 单条解析异常 | 该气泡回退纯文本，不影响其它消息 |
| 未闭合代码围栏 | 视为代码直到文本结尾 |
| 表格缺分隔行 / 无表头 | 不当表格，按段落显示 |
| 未闭合 `$$`、落单 `$` | 不渲染，按原文显示 |
| 超长无空格串（长 URL） | `overflow-wrap: anywhere` 兜底 |
| 水合失败（公式/高亮） | 显示 LaTeX 原文 / 纯代码，不报错 |

## 3. 200 字规则

- 单条消息按 **code point** 计字数，超过 **200** 字（`SUMMARY_LIMIT`）时：
  气泡内只显示前 200 字 + `…`，下面出「查看详情」按钮。
- 点「查看详情」→ 全屏阅读器，完整渲染。
- 用户消息同样会被截断（只为防布局被单条撑大），但**不做 Markdown 渲染**。
- system 消息不截断。
- 调试旋钮：`localStorage['pod.debug.mdLimit']` 可改上限，`pod.debug.mdEnabled='0'` 可关闭渲染。

## 4. 公式与代码

- **KaTeX**（本地打包在 `web/vendor/katex/`，含 woff2 字体与 MIT LICENSE）：
  行内 `$…$`、块级 `$$…$$`，兼容 `\(...\)` / `\[...\]`；
  防"价格误判"：起始 `$` 后不能是空白/数字，闭合 `$` 前不能是空白。
- **Prism**（本地打包在 `web/vendor/prism/`，含主题 CSS 与 MIT LICENSE）：
  代码块按围栏语言高亮；语言别名归一（`js`→`javascript`、`py`→`python` 等），
  未知语言不高亮、不猜语言。
- 两者都是**懒加载**：首次出现公式/已知语言代码块时才注入资源，各注入一次并缓存 Promise；
  没出现就不加载。资源路径基于模块自身 URL，不依赖部署目录。
- 渲染交给库本身（`katex.render` 直接写进占位节点），不拼 HTML 字符串。

## 5. 表格

- 气泡内：`.md-table-wrap` 限宽 + `overflow-x:auto`，**列宽按内容撑开**（`width:max-content`，
  单元格 `nowrap`），过宽时左右滑动。这样窄气泡里中文不会被逐字竖排。
- 阅读器内：默认全宽；过宽时同样在表格自身容器里横滚。

## 6. 阅读器

```
.reader-overlay       全屏覆盖层（打开时锁 body 滚动）
├── .reader-header    .reader-title + button.reader-close（×）
└── .reader-body      iframe.reader-frame（sandbox="allow-same-origin"，不含 script）
```

- **入口**：气泡「查看详情」、可读附件卡片本体（`.md` / `.markdown` / `.txt`）。
- **数据流**：`renderMarkdown(text)` → 父页面完成公式/代码水合 → `innerHTML` →
  拼进 iframe 的 `srcdoc`；iframe 只引入 `reader.css`、KaTeX/Prism 的 CSS，**没有脚本**。
- **关闭**：×、Esc、安卓返回键（`window.__podBack` 的优先级是 阅读器 → 图片预览 → 导航栈）；
  关闭时恢复 body 滚动，并让在途加载失效（token 机制）。
- **链接**：父页面在 iframe 的 `contentDocument` 上挂捕获监听，`preventDefault` 后交给
  `PodShell.openUrl`；没有原生桥时复制链接并提示。只放行 `http/https/mailto`。

## 7. 附件卡片

| 卡片类型 | 点卡片本体 | 点右侧圆形按钮 |
|---|---|---|
| `.md` / `.markdown` / `.txt`，≤ 2 MB | 应用内预览（阅读器） | 下载 |
| 可读类型但 > 2 MB | 提示「文件过大，无法在应用内预览」 | 下载 |
| 其它类型 | 弹「该文件不支持预览，是否下载？」确认 | 下载 |

- 卡片是 `div`（不是 `<a>`）：WebView 里 `<a href>` 是一次页面导航，会让返回键重载整个页面。
- 下载按钮 `stopPropagation`，不会顺带触发预览；同一张卡的 `saved` 闭包防止重复下载。
- **预览 ≠ 下载**：预览把字节取到应用内渲染，不落系统「下载」目录。

## 8. 安全不变量

1. **原始 HTML 不 passthrough**：先转义再拼装；标签由渲染器显式构造。
2. **阅读器 iframe 不开 `allow-scripts`**（只开 `allow-same-origin` 供父页面挂链接监听）。
3. **KaTeX `trust:false`**：不开放 `\href` / `\htmlClass` / 自定义属性；`javascript:` 不会变成可点链接。
4. **外链白名单**：只放行 `http` / `https` / `mailto`。
5. **渲染失败逐条回退纯文本**，不产生空白气泡，也不影响其它消息。
6. **页面 CSP**（0.8.1 起）：`script-src 'self'`、`script-src-attr 'none'`，无 eval；详见 [CSP 安全策略升级](CSP安全策略升级.md)。

## 9. 测试与验收

单测（`node --test --test-isolation=none test/…`，随仓库提供）：

| 文件 | 覆盖 |
|---|---|
| `markdown.test.mjs` | 渲染子集、转义、表格、公式抽取、截断与字数口径 |
| `md-hydrate.test.mjs` | 懒加载只注入一次、失败降级、未出现不加载 |
| `message-rows-md.test.mjs` | 气泡渲染 / 截断 / 「查看详情」/ 用户消息纯文本 |
| `file-card.test.mjs` | 卡片本体预览、右侧按钮下载、超过 2 MB、不支持预览确认 |
| `reader.test.mjs` | srcdoc 结构、无脚本、样式引用、长文与 2 MB 上限 |
| `csp-policy.test.mjs` | CSP 策略与 meta 一致性、无内联脚本/样式/事件属性、无 eval |
| `boot-check.test.mjs` | 旧内核检测：现代 UA 不误报、旧 UA/缺能力触发提示 |
| `csp-report.test.mjs` | 违规记录截断、20 条上限、诊断文案 |

验收（真机已验证）：公式、代码、表格渲染正常；宽表格可横滑；下载按钮独立下载；
不支持预览的类型点本体弹确认；安卓返回键能关阅读器；长消息进阅读器完整显示。

## 10. 已知边界

- 桥接侧的 2000 字兜底切分是固定长度切片，可能切断表格/代码围栏/公式块；
  客户端只能做容错（回退纯文本），不能还原被切断的语义。
- 原始 HTML、md 图片、脚注等不在渲染范围。
- CSP 已启用（0.8.1）：页面策略、放行清单与验证方式见 [CSP 安全策略升级](CSP安全策略升级.md)。
