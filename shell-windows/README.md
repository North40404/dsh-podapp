# Pod App · Windows 桌面壳

用 Electron 把 `../web` 包成桌面软件：独立窗口、托盘常驻、关闭窗口不退出。

## 它负责什么

| 职责 | 说明 |
|---|---|
| **窗口** | 每次启动都用**默认尺寸**（不记忆上次），按屏幕工作区算：宽 = `min(1100, 屏宽×0.62)`、高 = `min(820, 屏高×0.78)`，最小 420×480，居中 |
| **内部静态服务器** | **固定端口 17878**，把界面供成 http 源，并提供 `/local/*` 本机文件接口 |
| **托盘** | 左键 = 显示窗口；右键菜单：显示 / 重新加载界面 / 开机自启 / 退出 |
| **关闭行为** | 关窗口 = 收进托盘，进程继续跑；退出走托盘菜单 |
| **单实例** | 重复启动会激活已有窗口；拿不到锁时写日志说明 |
| **开机自启** | 托盘菜单勾选，**默认关闭**；状态存在系统登录项 |

**不负责**：业务逻辑、消息收发、界面渲染——那些都在 `../web` 里。壳里没有一行业务代码。

## 为什么端口必须固定

界面存在 `localStorage` 里（token、消息缓存），而 **localStorage 按"源"隔离**。
之前用随机端口，每次启动源都不同，配对的 token 就丢了，等于每次都要重新配对。
固定 17878 后，配对一次长期有效。

端口被占用时会退回随机端口并打印警告（此时本次需要重新配对）。

## 开发运行

```powershell
cd <仓库>\shell-windows
.\node_modules\electron\dist\electron.exe .
```

如果报"已有实例在运行"，先从托盘退出。

## 构建可双击的 exe

```powershell
node build-portable.mjs
```

产出 `dist\Pod-win32-x64\Pod.exe`。

它做四步：复制 Electron 运行时 → 把 `electron.exe` 改名 `Pod.exe` → 把 `main.js`/`icon.png`/`web/` 放进 `resources/app/` → 完成。

> **为什么不用 electron-packager**：它要去 GitHub 下载 Electron，本机连不上。
> 我们已经把 Electron 解压在 `node_modules/electron/dist`，直接复用即可。

## 重要：成品不要放在工作区里

实测结论：把构建产物放在受沙箱约束的工作区（如本仓库所在目录）下，
**双击无法启动**；移出工作区后一切正常。

原因：工作区目录被加过 ACL——

```
Everyone                  DeleteSubdirectoriesAndFiles            Deny
S-1-4-xxxx（沙箱自己的 SID） DeleteSubdirectoriesAndFiles, Write, Delete   Allow
```

Explorer 双击用的是另一个令牌，与这些规则不匹配；而 PowerShell 启动（当前用户令牌）反而能跑，
所以之前出现"命令行能开、双击开不了"。

**因此：开发在工作区，构建产物放工作区外的普通目录（下文用 `D:\PodApp` 举例）。**

覆盖命令（先退出 Pod）：

```powershell
robocopy "<仓库>\shell-windows\dist\Pod-win32-x64" `
         "D:\PodApp" /E /NFL /NDL /NJH /NJS
```

桌面快捷方式 `Pod.lnk` 指向 `D:\PodApp\Pod.exe`。

## 本机文件目录

界面把文件写到哪里，由壳提供的 `/local/*` 接口决定（与界面同源，普通 fetch 即可）：

| 接口 | 作用 |
|---|---|
| `GET /local/dir` | 返回目录绝对路径 |
| `POST /local/save?id&name&mime` | 保存（body 是字节） |
| `GET /local/get?id` | 读取 |
| `GET /local/list` | 列表（只读元数据） |
| `POST /local/clear` | 清空 |
| `POST /local/reveal` | 在资源管理器打开 |

存储位置：`%APPDATA%\Pod\files\<id>.bin` + `<id>.json`。

**为什么不用 preload**：preload 在本机反复静默跳过且不报错；HTTP 接口失败时有明确状态码和错误体，
可观测性好得多。安卓壳将来用同样的接口形状（原生侧实现）。

## 已知限制

| 限制 | 说明 |
|---|---|
| 通知 | 界面用的是浏览器 `Notification` API；"程序关掉也能收到"需要接主进程通知通道，未做 |
| 窗口尺寸 | 刻意**不记忆**，每次默认尺寸（按屏幕算） |
| 菜单栏 | 暂时保留（含开发者工具），正式版再删 |
| 打包 | 目前是便携目录，没有安装程序、没有签名 |
| 托盘图标 | 由仓库根目录 `make-icons.py` 生成（裁鲸鱼娘头部，32px） |

## 与网页版的关系

网页版和壳跑的是**同一份 `../web`**。
壳只多做：独立窗口、托盘、关窗口不退出、开机自启。
