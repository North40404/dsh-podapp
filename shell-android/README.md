# Pod App · 安卓壳

用系统 WebView 加载打包进 APK 的 `web/`，并提供本机文件目录与原生通知。

## 它做什么

| 职责 | 实现 |
|---|---|
| 加载界面 | `WebViewAssetLoader` 把 `assets/web` 挂到 `https://appassets.androidplatform.net` |
| 本机文件库 | `addJavascriptInterface` 暴露 `window.PodShell`，写 `Context.filesDir/pod-files` |
| 通知 | `NotificationChannel` + `NotificationManagerCompat`，JS 调 `PodShell.notify()` |
| 返回键 | 先 `webView.goBack()`，无历史再退出 |

### 文件选择器（必需）

Android WebView **没有默认的文件选择器**：宿主不实现 `onShowFileChooser`，
页面里所有 `<input type="file">` 都是死的（点了毫无反应，也不报错）。

实现要点：

```kotlin
override fun onShowFileChooser(...): Boolean {
    fileCallback = callback
    startActivityForResult(buildPickerIntent(params), REQUEST_PICK)
    return true
}
```

`buildPickerIntent` 按网页的 `accept` 映射 MIME（image/video/audio），
**不要用 `params.createIntent()`**——本机（vivo）上它忽略 accept，
"选图片"和"选文件"会弹出同一个界面。

多选结果在 `data.clipData` 里，单选在 `data.data`，两者都要处理。

**不需要任何存储权限**：`ACTION_GET_CONTENT` 走系统选择器，权限由选择器持有。

### 必须允许混合内容

界面由 `WebViewAssetLoader` 以 https 提供，桥接地址是 http。
HTTPS 页面请求 HTTP 属于 Mixed Content，WebView **默认拦截且不报错**，
表现为"已配对但连不上"，日志里连请求都没有：

```kotlin
webView.settings.mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
```

`http://127.0.0.1` 不会触发（回环地址被视为可信来源），所以 USB 测试正常、
换公网 IP 才暴露——这个差异极易误判成网络故障。

### 通知

Android WebView **不实现浏览器的 Notification API**（`typeof Notification === 'undefined'`），
所以设置页的推送开关在安卓上必须认原生桥 `PodShell.notify(title, body)`。

点通知跳转：PendingIntent 带 `open_chat` extra → Activity 在 `onPageFinished`
之后调 `window.__podOpenChat()` → 客户端切到对话页。
需要 `launchMode="singleTask"` 与 `onNewIntent`，否则点通知会新开一个 Activity。

**为什么不用 HTTP 拦截**：`shouldInterceptRequest` **拿不到 POST 请求体**，
写文件必须先收到字节。JS 桥是 Android 为这种场景提供的机制，字节以 base64 传递。

## 目录

```
shell-android/
├── settings.gradle.kts      仓库镜像（阿里云优先）
├── build.gradle.kts         AGP 8.5.2 + Kotlin 1.9.24
├── gradle.properties        android.useAndroidX=true（缺了会直接构建失败）
├── local.properties         sdk.dir=<Android SDK 目录>（自备，不提交）
├── build-apk.mjs            同步 web/ 并调用 Gradle
└── app/src/main/
    ├── AndroidManifest.xml
    ├── assets/web/          构建时从 ../web 同步
    ├── res/xml/network_security_config.xml   允许明文 HTTP（桥接无证书）
    └── java/com/pod/app/
        ├── MainActivity.kt   WebView + 文件桥 + 通知桥
        └── FileStore.kt      文件读写，元数据与字节分文件
```

## 构建与安装

```powershell
cd shell-android
# 1. 同步界面（build-apk.mjs 会自动做，也可手动复制 ../web 到 assets/web）
# 2. 构建
node build-apk.mjs
# 3. 安装
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

环境要求：

| 项 | 位置 |
|---|---|
| JDK | 21（`JAVA_HOME` 指向它） |
| Android SDK | `ANDROID_HOME`（含 platform-tools / platforms;android-34 / build-tools;34.0.0） |
| Gradle | `GRADLE_BIN` 指向 `gradle.bat`；不设则用 PATH 里的 `gradle` |

## 测试连接（重要）

手机与电脑往往**不在同一个可达网络**（尤其是开了客户端隔离的 Wi-Fi、或手机切到流量）。
最省事的是用 USB 直通：

```powershell
adb reverse tcp:8787 tcp:8787
```

然后在 App 里把服务器地址填成：

```
http://127.0.0.1:8787
```

`adb reverse` 是临时的：拔线或 adb 重启后失效，需要重新执行。

局域网直连要求：同一网段、无 AP 隔离、Windows 防火墙放行 8787：

```powershell
netsh advfirewall firewall add rule name="Pod Bridge 8787" dir=in action=allow protocol=TCP localport=8787 profile=private
```

## 文件接口（与桌面壳对应）

| JS 调用 | 行为 |
|---|---|
| `PodShell.filesDir()` | 返回目录绝对路径 |
| `PodShell.saveFile(id, name, mime, base64)` | 保存，返回字节数或 -1 |
| `PodShell.readFile(id)` | 返回 `{ok,name,mime,data(base64)}` |
| `PodShell.listFiles()` | 返回元数据 JSON 数组 |
| `PodShell.clearFiles()` | 清空 |
| `PodShell.notify(title, body)` | 发系统通知 |

客户端有三条存储路径，按能力探测依次降级：

```
window.PodShell（安卓） → /local/*（桌面壳） → IndexedDB（网页）
```

## 应用图标

图源是仓库根目录的 `icon-source.jpg`（鲸鱼娘趴在 `pod` 字母上，浅蓝背景；
用户 AI 出图后裁切去水印的版本）。由根目录 `make-icons.py` 生成：

| 资源 | 用途 | 尺寸 |
|---|---|---|
| `mipmap-*/ic_launcher.png` | 传统图标 / Android 8 以下回退 | 48 / 72 / 96 / 144 / 192px |
| `mipmap-*/ic_launcher_foreground.png` | 自适应图标前景（整幅插画铺满） | 108 / 162 / 216 / 324 / 432px |
| `mipmap-anydpi-v26/ic_launcher.xml` | 自适应图标（Android 8+） | — |
| `drawable/ic_launcher_background.xml` | 自适应图标背景（图源边缘色） | — |
| `drawable/ic_stat_pod.xml` | 通知栏小图标（白色剪影） | 24dp |
| `../web/icon.png` | 网页 favicon / 添加到主屏 | 180px |
| `../shell-windows/icon.png` | Windows 托盘（裁头部） | 32px |

```powershell
python make-icons.py    # 需要 Pillow；在仓库根目录执行
```

AndroidManifest 里 `android:icon` 与 `android:roundIcon` 都指向 `@mipmap/ic_launcher`
（Android 8+ 自动使用自适应图标）。通知小图标用 `@drawable/ic_stat_pod`。

## 文件库在安卓上放哪（重要）

Android 有两个"私有目录"，可访问性差别很大：

| 类型 | 路径 | 文件管理器可达 | App 是否需要权限 |
|---|---|---|---|
| 内部私有 | `/data/data/<包名>/files/` | ❌ 需 root | 不需要 |
| 外部私有 | `/storage/emulated/0/Android/data/<包名>/files/` | ✅ 多数 OEM 文件管理器可进 | 不需要 |

QQ、迅雷等把数据放在**外部私有**（`Android/data/com.tencent.mobileqq`），
所以用户能用文件管理器直接翻改。

### 当前实现用的是外部私有（v1.1 起）

```kotlin
val base = context.getExternalFilesDir(null) ?: context.filesDir
File(base, "pod-files")
```

实际路径：

```
/storage/emulated/0/Android/data/com.pod.app/files/pod-files/
```

- 文件管理器可进（和 QQ/迅雷同级），可直接查看、塞入文件
- **不需要任何权限**（app-specific 外部目录免权限）
- 卸载时随 App 一并删除
- 外部存储不可用（未挂载）时回落到内部 `filesDir`

界面上「打开文件库目录」会显示这个真实路径。

> 历史：早期版本用的是 `context.filesDir`（内部私有 `/data/data/...`），
> 文件管理器进不去，只能提示、打不开。改为外部私有后才有"能翻"的体验。
> 切换目录不会迁移旧文件，旧数据留在内部目录里（本项目尚未正式使用，未做迁移）。

### 「清空文件库」按钮的作用

删的是 App 私有目录里的文件副本。因为该目录用户进不去，**只能靠这个按钮清**，
所以它一直是有用的——换成外部私有目录后依然有用（否则用户得手动去 `Android/data` 里删）。

## 已知限制

| 限制 | 说明 |
|---|---|
| 后台通知 | 只在 App 存活时有效；被系统杀掉就收不到（没有前台服务，也没接厂商推送） |
| 文件目录 | 应用私有目录，卸载即清除；`reveal` 打开目录在安卓上不支持 |
| 内核版本 | 依赖系统 WebView，需 ≥ 88（Android 12 上是 91） |
| 网络 | 需要 `adb reverse` 或同网段无隔离；跨网段需 Tailscale / frp |
