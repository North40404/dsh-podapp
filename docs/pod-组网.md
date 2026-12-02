# Pod 组网（外网访问）

> **⚠️ 本文写于直连时代（2026-12-01 前）。直连模式已移除，客户端只连中继。**
> 当前架构、安装与配置请以仓库根 README 为准；本文仅作历史参考。

让手机在任何网络下都能连到家里的 Pod 桥接。

> **本文记录的是当前实际在用的具体方案（自用配置），仅供参考。**
> 换成别的服务器、别的端口同样适用，替换相应参数即可。

## 一、拓扑

```
手机（4G/5G 或任意 Wi-Fi）
   │  HTTP  http://203.0.113.10:18787
   ▼
阿里云轻量服务器 203.0.113.10
   │  frps 监听 7000（控制）/ 18787（映射）
   │  ↓ frp 隧道
   ▼
家里电脑 frpc → 127.0.0.1:8787（桥接服务端）
```

关键点：**家里电脑主动连出去**。所以：

- 家里不需要公网 IP
- 不需要路由器端口映射
- 运营商 CGNAT 环境下也能用

## 二、选型记录

| 方案 | 结论 |
|---|---|
| **frp（采用）** | 两端同版本 0.65.0；断线自动重连；一个配置可映射多个端口 |
| SSH 反向隧道（备选） | 曾经用过并验证稳定（探针 60 秒无断）；零下载、只需 `GatewayPorts clientspecified`。脚本保留为 `<目录>\putty\tunnel.ps1.bak` |
| Tailscale | 控制面在境外，打洞失败会走境外中继，**排除** |
| WireGuard | 仍是中转，且要装客户端，对"只连一个服务"过重 |

选 frp 而不是继续用 SSH 隧道的原因：断线重连更可靠（内置心跳 20s/90s 超时）、
配置集中、将来要映射多个端口（如 DSH Web 界面）时只加一段 `[[proxies]]`。

## 三、服务器侧

| 项 | 值 |
|---|---|
| 公网 IP | `203.0.113.10` |
| 系统 | Ubuntu 24.04（轻量应用服务器，2核2G / 200M 峰值 / 无固定流量） |
| 登录 | `root`，**仅密钥**（密码登录已关闭） |
| 放行端口 | 22、18787、7000（控制台防火墙） |

`/root/frp/frps.toml`：

```toml
bindPort = 7000

auth.method = "token"
auth.token = "<YOUR_FRP_TOKEN>"

# 只允许映射 18787，避免被当成跳板
allowPorts = [{ start = 18787, end = 18787 }]

log.to = "/root/frp/frps.log"
log.level = "info"
log.maxDays = 7
```

服务管理：

```bash
systemctl status frps      # 状态
systemctl restart frps     # 重启
ss -lntp | grep -E '7000|18787'
tail -f /root/frp/frps.log
```

## 四、电脑侧

| 文件 | 作用 |
|---|---|
| `<目录>\frp\frpc.exe` | 客户端（0.65.0） |
| `<目录>\frp\frpc.toml` | 配置 |
| `<目录>\frp\frpc.log` | 日志 |
| `<目录>\frp\start-tunnel.bat` | **手动启动**（已在运行则不重复启动） |
| `<目录>\frp\stop-tunnel.bat` | 停止隧道 |
| `<目录>\frp\run-hidden.vbs` | 以**完全隐藏**方式启动 frpc（由 start 脚本调用） |
| 桌面 `Pod隧道.lnk` | 指向 start-tunnel.bat |

**不做开机自启**（刻意的选择）：

- 不用时 frpc 不在后台跑，不占资源、不产生流量
- 需要时双击桌面快捷方式
- 启动脚本会先 `tasklist` 检查，已经在跑就不重复启动

**进程是完全隐藏的**：frpc 由 `run-hidden.vbs` 以 `WshShell.Run(..., 0, False)` 拉起，
**没有控制台窗口**（连最小化窗口都没有），任务管理器里能看到 `frpc.exe`。
停止只能靠 `stop-tunnel.bat`（或任务管理器结束进程），**没有窗口可关**。

> 不要用 `start /min` 启动 frpc：它只是把窗口最小化，窗口依然存在，
> 而 frpc 的日志走 `log.to` 写文件，控制台永远是黑的——用户会看到一个莫名的全黑窗口。

要确认是否在跑，最直接的是访问 `http://203.0.113.10:18787/health`；
也可以在任务管理器看 `frpc.exe`，或 `netstat -ano | findstr 203.0.113.10` 看有没有到 7000 的连接。

`frpc.toml`：

```toml
serverAddr = "203.0.113.10"
serverPort = 7000

auth.method = "token"
auth.token = "<YOUR_FRP_TOKEN>"

transport.heartbeatInterval = 20
transport.heartbeatTimeout = 90

log.to = "<目录>/frp/frpc.log"
log.level = "info"
log.maxDays = 7

[[proxies]]
name = "podbridge"
type = "tcp"
localIP = "127.0.0.1"
localPort = 8787
remotePort = 18787
```

验证：

```powershell
Invoke-RestMethod http://203.0.113.10:18787/health
# → {"ok":true,...,"clients":1}
```

日志里应出现 `start proxy success`。

## 五、手机侧

设置 → 服务器地址：

```
http://203.0.113.10:18787
```

**不需要重新配对**：token 存在手机本地，与地址无关。

## 六、必须允许混合内容（安卓）

App 界面由 `WebViewAssetLoader` 以 **https** 提供
（`https://appassets.androidplatform.net`），而桥接地址是 **http**。
HTTPS 页面请求 HTTP 资源属于 Mixed Content，WebView **默认拦截且静默失败**，
表现为"已配对但连不上"，日志里连请求都看不到。

所以壳里必须有：

```kotlin
webView.settings.mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
```

注意 `http://127.0.0.1` 不会触发这个问题（回环地址属于"可信来源"，被豁免），
所以 USB 方式测试正常、换成公网 IP 才暴露——这个差异很容易误判成网络故障。

## 七、限制与代价

| 项 | 说明 |
|---|---|
| 电脑必须开机联网 | 隧道从家里电脑发起；睡眠/关机则手机连不上 |
| **需要手动启动** | 开机后要双击一次启动脚本；隧道不常驻 |
| 带宽 | 服务器 4 Mbps ≈ 512 KB/s；2 MB 图片约 4 秒，大视频不可用 |
| 流量 | 全部经服务器中转（实测 2.1MB 图片秒传，未触发限速） |
| 单点 | 服务器故障即断；frpc 会在服务器恢复后自动重连 |
| 安全 | 服务器仅密钥登录；frp 有 token；桥接本身仍需 token + 配对码 |

## 八、故障排查顺序

1. `Invoke-RestMethod http://203.0.113.10:18787/health` 是否返回 JSON
2. 不通 → 看 `<目录>\frp\frpc.log` 最后几行
3. 出现 `port unavailable` → 服务器上 18787 被别的进程占着（例如旧 SSH 隧道没断）
4. 出现 `login to server failed` → token 不一致，或 7000 端口被防火墙拦
5. 全都不对 → 服务器上 `systemctl status frps` 和 `ss -lntp | grep 7000`

## 九、换回 SSH 隧道（备选）

1. `systemctl stop frps`（或 `disable --now`）
2. 恢复 `<目录>\putty\tunnel.ps1.bak` 为 `tunnel.ps1`
3. 在启动文件夹放快捷方式：

```
powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "<目录>\putty\tunnel.ps1"
```

4. 服务器需保留 `GatewayPorts clientspecified`（已在 `sshd_config` 中）
