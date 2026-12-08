# 麦克风（Android WebView）采集失败排查与修复

- 日期：2026-12-09
- 版本：0.7.1 修复（versionCode 21）
- 相关：Pod App 0.6.2 起安卓端录音一直失败；网页 / Windows 壳未受影响

## 现象

- 安卓端点击录音报「麦克风被其他程序占用，请关闭通话/录音/语音助手后重试」。
- 底层错误：`getUserMedia` 抛出 `NotReadableError`（message: `Could not start audio source`）。
- 蓝牙开关、重启 App、重启手机、关闭其它可能占用录音的程序都无效。
- 同一台手机上用 Chrome 打开麦克风测试页：能枚举 3 个音频输入设备、授权弹窗正常、能测到音量。
- 结论：系统 / 硬件 / 权限本身没问题，问题只在 App 的 Android WebView 采集链路。

## 排查过的链路（都正常）

1. `AndroidManifest.xml` 已有 `RECORD_AUDIO`；
2. 运行时权限：`WebChromeClient.onPermissionRequest` → 检查 `RECORD_AUDIO` → 未授权时 `requestPermissions`，`onRequestPermissionsResult` 里 `request.grant(arrayOf(RESOURCE_AUDIO_CAPTURE))`；
3. 页面由 WebViewAssetLoader 以 HTTPS 虚拟源提供（`assets/web/index.html`），属于安全上下文；
4. 网页侧 `web/voice.mjs` 依次尝试 `{audio:true}`、关闭回声消除/降噪/自动增益、两种之间重试；仍报 `NotReadableError`。

## 根因

Android WebView 里的 `getUserMedia` 音频采集，**宿主除了 `RECORD_AUDIO` 还必须声明 `MODIFY_AUDIO_SETTINGS`**。缺后者时 Chromium 的音频栈无法选中输入设备，日志里是 `Unable to select communication device!`，对外表现就是 `NotReadableError: Could not start audio source`——权限全部通过，但就是打不开麦克风。

Chrome 作为完整浏览器本身持有该权限链路，所以同一台手机上 Chrome 正常、只有 App 的 WebView 失败。

参考同类问题：NativePHP mobile-air 的 issue #144（Android WebView: getUserMedia fails，缺 `onPermissionRequest` + `MODIFY_AUDIO_SETTINGS`）、tauri-apps 讨论 #12732（Tauri v2 Android getUserMedia 的同类修复）。

## 修复（0.7.1）

`shell-android/app/src/main/AndroidManifest.xml` 增加：

```xml
<uses-permission android:name="android.permission.MODIFY_AUDIO_SETTINGS" />
```

该权限是普通权限（normal），安装即授予，不需要运行时弹窗。

## 验证手段（0.7.1 内置）

设置 → 关于（诊断区）→ **麦克风自检**：

- 输出 UA / origin / `isSecureContext` / `navigator.mediaDevices` / `permissions.query('microphone')`；
- `enumerateDevices()` 的 `audioinput` 列表（deviceId 前 8 位 + label）；
- 依次尝试 `{audio:true}`、关闭回声消除/降噪/自动增益、`deviceId:'default'` 三种约束，记录成功/失败、错误 name + message、耗时；
- 成功时记录 `track.getSettings()` 并做 1 秒电平采样（峰值 0~1）；
- 整体 8 秒超时；结果可一键复制，便于排查定位。

正常预期：三种约束里至少一种成功，电平峰值随说话变化（安静时接近 0）。

## 验证结果（0.7.1 真机）

- 麦克风可用，已成功发出一条 8 秒语音消息（`voice-8s.webm`）；
- 诊断页同时确认连接与渲染计数正常（本地消息 317 条、重复 seq 0 条、渲染 13 次、聊天页挂载 1 次）。

结论：`MODIFY_AUDIO_SETTINGS` 就是根因；WebView 音频采集路径恢复正常。

后续确认：0.7.2 真机上 8 秒语音条播放正常，语音「录制 → 试听 → 发送 → 对方播放」全链路闭环。

> 首次打开聊天页的耗时与麦克风无关；若仍觉得首次打开慢，属于聊天页渲染优化范畴。

## 如果仍然失败（兜底方案）

部分 OEM（如 vivo）的 System WebView 存在已知的音频采集缺陷，权限齐全也会失败。届时的兜底方案：

1. Kotlin 侧用原生 `MediaRecorder` 录音（AAC/m4a，输出到缓存文件）；
2. 通过 `PodShell` 桥把文件分块/Base64 传回网页；
3. 网页走现有 `/upload` + 语音条渲染（`audio/mp4` 可播放）；
4. `web/voice.mjs` 增加「WebView 走原生录音」的分支，UI 交互（点击开始/再点结束、试听、发送）保持不变。

不做的事：不依赖隐藏 `<input type=file capture>` 录音（音质和格式不可控），也不强改系统音频路由。
