# Pod App CSP 安全策略

> 适用于 Pod App 0.8.1 及以后。本文描述**客户端页面**的内容安全策略：为什么加、加了什么、
> 哪些资源需要放行、怎么验证与回退。协议、桥接、中继都没有变化。

## 1. 背景

0.8.0 的 Markdown 渲染已经有三层防注入：消息文本先转义再拼装、渲染器只输出白名单标签、
阅读器 iframe 不给脚本权限。CSP 是第四层：即使某处转义漏了，浏览器也拒绝执行内联/外部脚本、
拒绝把数据发到白名单外的地址。

0.8.1 的目标：

1. 三端客户端（Windows Electron / Android WebView / 浏览器）都有生效的 CSP；
2. 清掉唯一的 eval 依赖（页首特性检测脚本里的 `new Function`），让 `script-src 'self'` 成立；
3. 不破坏任何既有能力（Markdown/公式/代码/表格、图片、语音、附件预览、阅读器、外链）；
4. 有可回归的自动化测试、可单独回退。

不做：浏览器站点的响应头加固、`report-to` 上报端点、Trusted Types（见 §9）。

## 2. 三端的页面来源

| 运行环境 | 页面加载方式 | 页面 origin（`'self'`） | 本地接口 |
|---|---|---|---|
| Windows Electron | 主进程内置静态服务 + `loadURL` | `http://127.0.0.1:<port>` | 同源 `/local/*` |
| Android WebView | `WebViewAssetLoader` | `https://appassets.androidplatform.net` | 无网络接口，走 `window.PodShell` 桥 |
| 浏览器 | 静态服务（`serve.mjs` 或自建站点） | 页面自身 origin | 无（IndexedDB 兜底） |

三端都**不用 `file://`**，所以 `<meta http-equiv="Content-Security-Policy">` 在三端都能生效，
`'self'` 语义明确；`frame-ancestors` 等只支持响应头的指令用不上（本批次不涉及）。

中继地址由用户配置（本机、局域网、内网穿透、公网 https 都可能），因此 connect/img 不能写死某个
origin——CSP 也无法表达私网网段，只能按 scheme 放行。

## 3. 定稿策略

写在 `web/index.html` 的 `<meta http-equiv="Content-Security-Policy">`（三端共用同一份 `web/`）：

```
default-src 'self'; script-src 'self'; script-src-attr 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: http: https:; media-src 'self' blob: data:; font-src 'self'; connect-src 'self' http: https:; frame-src 'self'; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'
```

`web/csp.mjs` 导出同一串作为**单一事实来源**，单测 `test/csp-policy.test.mjs` 断言两者逐字相同
（meta 必须在 HTML 里、且在第一个 `<link>/<script>` 之前，运行时拼 meta 不可行，所以字符串存两份、用测试锁一致性）。

### 3.1 逐条理由

| 指令 | 值 | 理由 |
|---|---|---|
| `default-src` | `'self'` | 兜底：未知类型资源一律同源 |
| `script-src` | `'self'` | 入口与懒加载的 KaTeX/Prism 都是同源；无 eval 后不需要 `'unsafe-eval'`；不给 `'unsafe-inline'` |
| `script-src-attr` | `'none'` | 全项目没有内联事件属性（`makeNode` 的 `on*` 走 `addEventListener`），显式封死 |
| `style-src` | `'self' 'unsafe-inline'` | `'self'` 管外部样式表；`'unsafe-inline'` 是 KaTeX 内联 `style` 属性、色板/诊断面板、旧内核提示页的必需品（渲染器无法产出 `<style>` 标签） |
| `img-src` | `'self' data: blob: http: https:` | 头像/背景是 `data:`，附件/表情是 `blob:`，图片附件首帧可能是中继直链；中继可 http 或 https |
| `media-src` | `'self' blob: data:` | 语音条是 `blob:`；`'self'` 兜住草稿语音空 `src` |
| `font-src` | `'self'` | KaTeX 的 woff2 字体是相对路径，同源 |
| `connect-src` | `'self' http: https:` | `/local/*` 同源；中继地址用户可配；SSE 走 fetch 流式读取，同属 connect-src |
| `frame-src` | `'self'` | 唯一 iframe 是阅读器 `srcdoc`（Chromium 不按 frame-src 拦截 `about:srcdoc`） |
| `worker-src` | `'none'` | 业务代码无 Worker；Prism 的 worker 分支不可达 |
| `object-src` / `base-uri` / `form-action` | `'none'` | 无 `<object>/<embed>`、无 `<base>`、无 `<form>` |

**明确不写**：

- `'unsafe-eval'`：本批次的目的就是消灭它；
- `upgrade-insecure-requests` / `block-all-mixed-content`：Android 页面是 https 而中继常是 http
  （壳层靠 `mixedContentMode` 放行），加了会**全站断网**；
- `frame-ancestors` / `report-uri` / `report-to` / `sandbox`：meta 投递会被忽略；
- `strict-dynamic`：脚本全是同源静态注入，收益低。

### 3.2 为什么用 meta 而不加响应头

三端共用一个 `web/index.html`，meta 是唯一一份能覆盖三端的投递方式。在 Electron 的内部静态服务、
浏览器预览服务上再加响应头会形成两份策略（重叠维护、容易漂移），本批次有意不加。
`frame-ancestors` 只能靠响应头，但当前没有"客户端页面被第三方嵌入"的场景，留给后续站点部署时处理。

## 4. 去 eval：`web/boot-check.js`

旧内核检测原来的实现在 `<head>` 内联，用 4 次 `new Function(...)` 试解析语法。CSP 的
`script-src 'self'` 下内联脚本和运行时编译都不允许，而且 `'unsafe-eval'` 等于放弃 `script-src` 的一半价值。

0.8.1 改成：

- `web/boot-check.js`：classic 脚本（不是 module，老内核也能执行）、**只用 ES5 语法**、零 eval；
- 检测方式：UA 内核版本（Chromium/Firefox 88+、Safari 14+）+ 能力探测
  （`CSS.supports('aspect-ratio')`、`fetch`/`AbortController`、`indexedDB`）；
- 不满足时仍把 body 换成原来的「浏览器版本过低」提示页（提示块用内联 style 属性，已由 `style-src 'unsafe-inline'` 放行）。

## 5. CSP 违规观测

真机上 CSP 违规是静默的（资源不加载、无提示），所以客户端加了观测：

- `web/csp-report.mjs`（纯函数）：`cspViolationEntry(event)`、`pushCspViolation(list, entry)`、
  `formatCspViolations(list)`，最多保留最近 20 条；
- `web/app.js`：启动时注册一次 `securitypolicyviolation` 监听，写入 `state.debug.cspViolations`；
- 设置 → 关于 → 诊断显示 `CSP 违规 N 条 · 最近 <directive> <blockedURI>`。

首次上线验收就是看这一行是否为 `CSP 违规 0 条`；若出现违规，按 directive 逐项放行并补测试。

## 6. 改动清单

| 文件 | 改动 |
|---|---|
| `web/csp.mjs`（新增） | 策略字符串单一事实来源 |
| `web/index.html` | `<head>` 里 charset 之后插入 CSP meta；内联检测脚本替换为 `<script src="./boot-check.js">` |
| `web/boot-check.js`（新增） | ES5 classic 旧内核检测，零 eval |
| `web/csp-report.mjs`（新增） | 违规记录/格式化纯函数 |
| `web/app.js` | 违规监听 + 诊断页一行统计（最小改动，无重构） |
| `test/csp-policy.test.mjs`（新增） | 策略一致性、无内联脚本/样式/事件属性、无 eval、指令齐全 |
| `test/boot-check.test.mjs`（新增） | vm 里跑 boot-check：现代 UA 不误报、旧 UA/缺能力触发提示 |
| `test/csp-report.test.mjs`（新增） | 纯函数单测（字段截断、上限、格式化） |

壳目录里的 `web/` 副本是构建期从 `web/` 同步的产物，不手动改。

## 7. 测试与验证

- 单测：仓库 `test/` 共 13 个文件、**213 例全过**（原有 175 + 新增 38）；
- 静态扫描：`web/` 下全部 js/mjs（含 vendor）无 `eval(` / `new Function(` / `document.write`；
  `index.html` 无内联脚本、无 `<style>`、无 `on*` 属性；
- `node --check web/*.js web/*.mjs` 语法门禁；
- 无头 Chrome 冒烟（用同一策略以响应头下发）：Markdown 渲染、KaTeX（含内联 style、字体就绪）、
  Prism 高亮、5 列表格 `nowrap`、外部样式表、阅读器 `srcdoc`（`contentDocument` 可访问、iframe 内 0 脚本）、
  `blob:` 图片与音频全部通过，**CSP 违规 0 条**；
- 真实 `index.html` 只靠 meta（无响应头）加载：`boot-check` 不误报、`app.js` 正常渲染；
- 真机：安卓覆盖安装后，设置 → 关于 → 诊断显示 `CSP 违规 0 条`。

## 8. 回退

改动集中在 `web/` 的 5 个文件 + 3 个测试文件。回退 = 还原 `index.html`（删 meta、恢复内联检测脚本）+
删除 `boot-check.js`/`csp.mjs`/`csp-report.mjs`（`app.js` 的监听与诊断行可留，无策略时不触发）；
壳产物用构建脚本从 `web/` 重新生成。

## 9. 后续（不在本批次）

1. 浏览器站点正式部署客户端页面时，在站点响应头加 `Content-Security-Policy: frame-ancestors 'none'`
   与 `X-Content-Type-Options: nosniff`，并评估 header 与 meta 双写的一致性测试；
2. 登录页的中继地址加 scheme 白名单（只允许 http/https、去掉路径），之后可把 `connect-src`
   从 `http: https:` 收敛为 `https:` + 本机/局域网例外；
3. `style-src` 拆 `style-src-attr 'unsafe-inline'` + `style-src-elem 'self'`（KaTeX 仍是唯一理由，收益有限）；
4. 评估 Trusted Types（先改 `innerHTML` 注入点：提示页、阅读器渲染、Prism 高亮结果）；
5. 可选：接 `report-to` 端点做集中观测。
