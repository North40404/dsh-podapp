# pod-app

一个人和一个 agent 的聊天客户端。界面同一套，三个壳：

| 端 | 实现 | 本机文件库 |
|---|---|---|
| 网页 | 纯 HTML/JS + ES modules | IndexedDB |
| Windows | Electron 壳 + 内部静态服务器 | `%APPDATA%\Pod\files` |
| 安卓 | 系统 WebView + JS 桥 | `Android/data/com.pod.app/files/pod-files` |

## 目录

```
web/                界面（三端共用，唯一的真源码）
├── index.html
├── app.js          路由、SSE、缓存、四个 tab
└── style.css

shell-windows/      Electron 壳
├── main.js         窗口 / 托盘 / 内部服务器(17878) / 开机自启
├── build-portable.mjs
├── make-icon.mjs
└── download-electron.mjs

shell-android/      安卓壳
├── app/src/main/java/com/pod/app/    MainActivity / FileStore
├── app/src/main/assets/web/          ← 构建时由 ../web 生成（本包未含）
├── build-apk.mjs
└── make-icons.mjs

docs/               设计与组网副本
├── pod-app-设计需求.md
└── pod-组网.md

serve.mjs           浏览器预览用静态服务器（node serve.mjs）
README.md           完整使用说明（配对、收发文件、表情、设置）
```

## 三端能力探测

客户端不假设自己跑在哪，按能力依次降级：

```
window.PodShell（安卓 JS 桥） → /local/*（桌面内部 HTTP） → IndexedDB（网页）
```

业务代码只调用统一的 `getClientFile / saveClientFile`，不关心底层。

## 构建

| 端 | 命令 |
|---|---|
| 网页 | `node serve.mjs`（默认 8899） |
| Windows | `cd shell-windows && node download-electron.mjs … && node build-portable.mjs` |
| 安卓 | `cd shell-android && node build-apk.mjs`（需 JDK 21 + Android SDK + Gradle） |

安卓构建依赖见 `shell-android/README.md`；本包已剔除 `local.properties`，
需要自己指定 `sdk.dir`。

## 设计上的几条硬约束

- **界面文案不描述服务端内部**（"会从桥接重新拉取"这类句子被删掉了）
- **不做 LRU 自动清理**：自动删用户文件是危险操作，只提示不处理
- **表情不走 canvas**：过一遍裁剪会把 GIF 变成静态 JPEG
- **安卓必须允许混合内容**：界面是 https，桥接是 http，否则请求被静默拦截

## 已知限制

- 后台通知只在 App 存活时有效（没有前台服务，也没接厂商推送）
- 安卓文件库在 `Android/data/com.pod.app/files`，卸载即清
- 依赖系统 WebView ≥ 88

## 为什么仓库里没有 APK

**刻意的。** 安卓安装包是构建产物，不进源码仓库：

- `shell-android/app/build/` 已被 `.gitignore` 排除
- 二进制一旦进 git，会永久留在历史里，仓库越来越重，且每次发版都多一份几 MB 的 diff
- 发布方式应当是 **GitHub Releases**：把 `app-release.apk` 作为附件挂到对应 tag 下

自己构建：`cd shell-android && node build-apk.mjs`（需要 JDK + Android SDK + Gradle，见 `shell-android/README.md`）。

签名说明：仓库里**没有** keystore（也不该有）。没有签名配置时 `assembleRelease` 仍可产出未签名包；
要出可安装的签名包，需自备 keystore 并写 `shell-android/keystore.properties`（该文件已被 gitignore）。

## 文档导航

| 文档 | 内容 | 谁该读 |
|---|---|---|
| `README.md` | 本文：三端结构、能力探测、构建方式、硬约束 | 所有人先看 |
| `docs/客户端使用说明.md` | 怎么配对、收发文件、表情、设置项 | 端用户 |
| `shell-windows/README.md` | Electron 壳：内部服务器、托盘、构建 | 改桌面端的人 |
| `shell-android/README.md` | 安卓壳：WebView、JS 桥、文件选择器、混合内容 | 改安卓端的人 |
| `docs/pod-app-设计需求.md` | 完整设计：解耦、存储分层、文件策略、错误提示边界 | 想改产品行为的人 |
| `docs/pod-组网.md` | 外网访问：拓扑、frp、服务器配置、排错顺序 | 要远程用的人 |

一句话：**用 → 客户端使用说明；搭网络 → 组网；改端 → 对应 shell 的 README。**
