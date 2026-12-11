# Pod App

一个人和几个 agent 的聊天客户端。界面只有一套（纯 HTML/JS），外面套了三个壳：

## 三个仓库的关系

| 仓库 | 角色 | 地址 |
|---|---|---|
| **dsh-podapp**（本仓库） | 客户端：手机 / 网页 / Windows | <https://github.com/North40404/dsh-podapp> |
| **dsh-podchat-server** | 中继：账号、联系人、群、漫游、文件（唯一权威） | <https://github.com/North40404/dsh-podchat-server> |
| **dsh-podbridge** | 桥接：把 Pod 消息接进 DSH 会话 | <https://github.com/North40404/dsh-podbridge> |

```
Pod App（网页 / Windows / 安卓）
      │  HTTP + SSE
      ▼
  Pod 中继（账号、联系人、群、漫游、文件）
      │  HTTP + SSE
      ▼
dsh-podbridge（DSH 插件，出站桥接）
      │  prompt / 会话事件
      ▼
  DSH 会话（模型）
```

App **不直连 DSH，也不直连桥接**：所有请求都发给中继，中继按 `chatId → 账号 → 桥接连接` 路由。
桥接反向连中继，所以手机在任何网络下只要有中继地址就能用。

当前版本 **0.8.1**（安卓 `versionCode 25`）。

---

## 现在能做什么

| 能力 | 状态 |
|---|---|
| **账号**：中继地址 + 昵称 + 密码注册，中继发号（`u1` 这种）；账号号是唯一登录凭证 | ✅ |
| **多设备**：同一账号可在多台设备登录，各自按 `seq` 补拉；自己的消息不回推给自己 | ✅ |
| **私聊**：和 agent 的 1:1 对话、`[[split]]` 分段气泡、断线重连 | ✅ |
| **群聊**：建群、成员管理（加/移除/解散）、结构化 `mentions`（@）、群气泡里显示 @ 了谁 | ✅ |
| **云端群文件**：主动上传到群里的长期文件，固定 30 天；单文件 100 MB、单群 500 MB | ✅ |
| **群设置**：群名、群头像、成员列表、邀请成员、移除成员、解散群 | ✅ |
| **资料同步**：昵称/头像以服务器为准；群名/群头像改动同步给所有成员 | ✅ |
| **语音消息**：60 秒上限、录完可试听再发、气泡内播放 | ✅ |
| **文件通道**：图片/GIF 内联、其它文件卡片、点击下载；本地文件库留存 | ✅ |
| **表情包 / 聊天背景 / 头像裁剪** | ✅ |
| **动态**：本地笔记，不经过服务器 | ✅ |
| **系统通知** | 🟡 只在页面活着时提醒；App 未打开收不到（没有厂商推送） |
| **群规则面板** | ✅ 适用范围 / 触发器 / 限额 / 免打扰，在 DSH 的「Pod 桥接」里改（判定在桥接，客户端只负责 @ 与展示） |
| **聊天页**：持久 DOM + 增量渲染，首屏 40 条、上滑加载更早、一键回到底部 | ✅ |
| **Markdown 渲染**：agent 消息渲染 GFM 表格（可横向滑动）、KaTeX 公式、Prism 代码高亮；用户消息保持纯文本 | ✅ |
| **长消息阅读器**：超过 200 字折叠为摘要，点「查看详情」进全屏阅读器 | ✅ |
| **附件预览**：`.md` / `.markdown` / `.txt`（2 MB 内）点卡片本体在应用内预览；右侧圆形按钮单独下载 | ✅ |
| **外链**：Markdown 里的链接交给系统浏览器打开（网页端复制链接提示） | ✅ |
| **内容安全策略**：页面级 CSP（`script-src 'self'`、脚本属性 `'none'`，connect/img 按 `http:`/`https:` 放行自建中继）；无 eval/new Function；设置 → 关于 → 诊断显示 CSP 违规计数 | ✅ |

**还没有**：跨账号加群（邀请+同意）、群公告/投票、已读回执、离线推送。

### 群触发规则不在客户端

「谁被唤醒」是桥接的事：中继只存 `rules`，桥接执行「适用范围 → 触发器 → 限额」四段判定
（`mention-only` / `human-only` / `all` + 例外名单 + 每分钟次数/回合预算/免打扰 + 缓冲组包）。
客户端只做两件事：把 `mentions` 填对、把规则命中日志显示给人看。改规则去 DSH 设置 →「Pod 桥接」。

---

## 快速开始

三步：起中继（服务器）→ App 填地址注册 → 桥接连上并配对。

### 1. 起一个中继

中继不在本仓库：用 `pod-server` 仓库，`node bin/relay.mjs`（默认 `http://0.0.0.0:8800`）。

首次启动会生成 `relay.json`，里面有一串随机 `serverPassword`（注册门槛）。
中继没有内置 TLS，公网部署必须套 HTTPS / Tailscale，详见 `pod-server` 的 README。

### 2. App 里填**中继**地址，先注册

```
设置 → 账号与连接 → 服务器地址
  本机同机调试：http://127.0.0.1:8800
  局域网：      http://192.168.x.x:8800
  公网（有 TLS）：https://relay.example.com
  服务器密码：relay.json 里的 serverPassword
```

填完注册账号（中继发 `u1` 这种号）。**这一步不依赖桥接**，桥接还没连也能先注册。

**这个地址是中继，不是桥接的 8787**——8787 只留本机调试的 `/health`，
App 连过去只会拿到 404 `直连接口已移除，客户端请连中继`。

### 3. 让桥接连上中继并配对

DSH 设置 →「Pod 桥接」→ 填**同一个中继地址** + 刚注册的账号密码 → 连接。

然后在 App 里新建一个联系人（agent），拿到中继发的 `chatId`，
填进桥接的「会话 ↔ chatId 配对」（一个会话只接一个号）。

---

## 三端

| 端 | 入口 | 构建 |
|---|---|---|
| 网页 | `node serve.mjs` → `http://127.0.0.1:8899` | 无（纯静态） |
| Windows | Electron 壳：托盘常驻、关窗口不退出、内部静态服务 | `cd shell-windows && node build-portable.mjs` |
| 安卓 | 系统 WebView + JS 桥：文件选择器、原生通知、外链 openUrl | `cd shell-android && node build-apk.mjs` |

三端跑的是**同一份 `web/`**，业务代码零分叉；壳只提供能力（文件库、通知、窗口、外链）。
安卓构建需要 JDK 21 + Android SDK + Gradle，见 [`shell-android/README.md`](shell-android/README.md)。

**构建产物不要放在工作区里**（ACL 会让双击失效），放到任意普通目录。
仓库里没有 APK、没有 keystore——安装包走 GitHub Releases，签名密钥自己保管（见 `.gitignore`）。

### 直接下载

**最新版：[Releases · dsh-podapp](https://github.com/North40404/dsh-podapp/releases/latest)**

点进最新 Release，下载 assets 里的 `pod-app-*.apk` 即可（Android，release 签名，可直接覆盖旧版）。

- 历史版本都在 [Releases 页](https://github.com/North40404/dsh-podapp/releases)，旧版 debug 包不建议再装
- 装之前先在手机里把中继地址填好：`http://<中继地址>:8800` + 服务器密码，再注册/登录

---

## 目录

```
web/                 界面（三端共用，唯一的界面源码）
├── index.html
├── app.js           门禁/路由、SSE、缓存、群聊、群文件、设置
├── message-rows.mjs 消息行 / 气泡 / 附件卡片
├── markdown.mjs     Markdown 渲染（GFM 子集）
├── md-math.mjs      KaTeX 公式（懒加载）
├── md-highlight.mjs Prism 代码高亮（懒加载）
├── md-hydrate.mjs   公式 / 代码块的水合调度
├── reader.mjs       全屏阅读器
├── reader.css       阅读器样式
├── boot-check.js    旧内核检测（classic ES5，CSP 下无 eval）
├── csp.mjs          CSP 策略单一事实来源
├── csp-report.mjs   CSP 违规记录/格式化（诊断页用）
├── vendor/          离线渲染依赖（KaTeX、Prism，含字体与 LICENSE）
├── archive.mjs      本地归档
└── voice.mjs        录音与语音气泡
shell-windows/       Electron 壳（窗口 / 托盘 / 内部静态服务 / 开机自启）
shell-android/       安卓壳（WebView + FileStore + 通知桥 + 外链）
test/                node:test 单测（渲染、阅读器、附件卡片、归档、语音）
serve.mjs            浏览器预览用静态服务器
docs/                设计需求、组网、客户端使用说明、渲染方案
```

## 数据存在哪

| 区 | 位置 | 内容 |
|---|---|---|
| 凭证 | localStorage `pod.*` | 中继地址、账号、token（密码不落盘） |
| 消息缓存 | localStorage `pod.chat.*` / `pod.group.*` | 私聊与群聊消息、`seq` 水位 |
| 文件库 | IndexedDB `pod-files`（桌面壳走 `/local/*`，安卓走 `PodShell`） | 收到的文件 + 发出的副本 |
| 动态 | localStorage `pod.notes` | 本地笔记 |

清缓存只清本机消息，不影响服务器上的账号与漫游；文件库要单独清。

## 文件的生命周期

- 中继只做中转：聊天附件跟消息同寿命（默认 7 天 / 500 条），缓冲大文件下载后 5 分钟删。
- **云端群文件是例外**：用户主动传进群的，固定 30 天，不跟消息条数走。
- 本机下载过的文件永久留存（直到手动清），中继删了也能再打开。

## 与协议的关系

客户端只认《Pod 中继协议 v2》，不引用任何桥接内部概念（会话、插件、DSH 都不认识）。
协议正本在 `dsh-podbridge` 仓库的 `docs/podbridge-协议-v2.md`。

| 用途 | 接口 |
|---|---|
| 注册 / 登录 | `POST /register`、`POST /login` |
| 收推送 | `GET /events?since=<chatId>:<seq>,...`（SSE） |
| 发消息 | `POST /send`（私聊与群共用，群用 `kind:"group"`） |
| 游标 | `POST /ack` |
| 全量同步 | `GET /sync`（bridges / contacts / groups / cursors） |
| 文件 | `POST /upload`、`GET /files/:id` |
| 群文件 | `POST/GET/DELETE /accounts/:a/groups/:g/files[/:id]` |

## 已知限制

- 依赖系统 WebView ≥ 88；录音要求安全上下文（`127.0.0.1` / `https`），局域网 HTTP 录不了音。
- 通知只在 App 存活时有效。
- 群成员上限 5 个 agent + 1 个账号（中继侧限制）。
- 同一账号的私聊回复会推给该账号所有设备；绑定会话的所有助手输出都会进 App，建议给桥接绑专用聊天会话。
- Markdown 只渲染常用子集（原始 HTML 不 passthrough）；过宽的表格在气泡内与阅读器里都靠横向滑动查看。

## 文档导航

| 文档 | 内容 |
|---|---|
| `README.md` | 本文：架构、能力、快速开始、边界 |
| [`shell-windows/README.md`](shell-windows/README.md) | Electron 壳：托盘、内部服务器、构建 |
| [`shell-android/README.md`](shell-android/README.md) | 安卓壳：WebView、JS 桥、文件选择器、混合内容 |
| `docs/pod-app-设计需求.md` | 完整设计：解耦、存储分层、文件策略、错误提示边界 |
| `docs/客户端使用说明.md` | 面向用户的操作说明（含早期直连时代的章节，地址以本文为准） |
| `docs/聊天页Markdown渲染.md` | 聊天气泡 / 阅读器的 Markdown 渲染范围与安全约定 |
| `docs/CSP安全策略升级.md` | 页面 CSP 策略、三壳投递方式、放行清单与验证方法 |
| `docs/pod-组网.md` | 外网访问：拓扑与排错顺序 |

## License

MIT，见 [`LICENSE`](LICENSE)。
