package com.pod.app

import android.Manifest
import android.annotation.SuppressLint
import android.app.DownloadManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.util.Base64
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.webkit.WebViewAssetLoader
import java.io.ByteArrayInputStream
import java.io.File
import java.io.FileInputStream
import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL

/**
 * Pod Android shell.
 *
 * Three responsibilities, same as the desktop shell:
 *  1. Load the bundled UI from assets/web
 *  2. Provide the local file library through a JS bridge (PodShell)
 *  3. Provide native notifications
 *
 * Also implements onShowFileChooser: WebView has NO default file picker,
 * so every <input type="file"> is dead until the host app handles it.
 */
class MainActivity : AppCompatActivity() {

    private lateinit var webView: WebView
    private lateinit var files: FileStore
    private lateinit var assetLoader: WebViewAssetLoader
    /** `/files/<id>` 读取器（B5）：PathHandler 拿不到 Range，Range 请求由 shouldInterceptRequest 直接调它。 */
    private val fileHandler = FileStorePathHandler()
    private var fileCallback: ValueCallback<Array<Uri>>? = null
    /** 点通知后待执行的跳转：等页面加载完再切到对话页 */
    private var pendingOpenChat = false
    /** 通知点进来时要打开哪个对话（空 = 上次停留的） */
    private var pendingOpenChatId = ""
    /** WebView 发起的麦克风请求：等系统运行时权限结果回来后再 grant/deny */
    private var pendingAudioRequest: PermissionRequest? = null

    /**
     * 按网页的 accept 构造选择器。
     *
     * 为什么不用 params.createIntent()：本机（vivo）上它忽略 accept，
     * 结果点"选图片"和"选文件"弹出的是同一个界面。这里自己映射 MIME。
     */
    @Suppress("DEPRECATION")
    private fun buildPickerIntent(params: WebChromeClient.FileChooserParams?): Intent {
        val accept = params?.acceptTypes?.firstOrNull { it.isNotBlank() } ?: ""
        val mime = when {
            accept.isEmpty() -> "*/*"
            accept.contains("image") -> "image/*"
            accept.contains("video") -> "video/*"
            accept.contains("audio") -> "audio/*"
            else -> "*/*"
        }
        val multiple = params?.mode == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE
        return Intent(Intent.ACTION_GET_CONTENT).apply {
            type = mime
            addCategory(Intent.CATEGORY_OPENABLE)
            if (multiple) putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
        }
    }
    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        files = FileStore(this)
        createNotificationChannel()

        assetLoader = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            // 同源文件地址（B5）：https://appassets.androidplatform.net/files/<id>
            // <img>/<audio>/<video> 直接用它，不再 readFile → base64 → Blob → objectURL。
            .addPathHandler(FILES_PREFIX, fileHandler)
            .build()

        webView = WebView(this)
        setContentView(webView)

        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            mediaPlaybackRequiresUserGesture = false
            // 页面来自 https://appassets...，桥接是 http://（公网 IP 不在"安全来源"豁免名单里），
            // 不放开混合内容的话，所有请求都会被静默拦截，表现为"已配对但连不上"。
            mixedContentMode = android.webkit.WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
        }

        webView.addJavascriptInterface(Bridge(), "PodShell")
        webView.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                webView: WebView?,
                callback: ValueCallback<Array<Uri>>?,
                params: FileChooserParams?,
            ): Boolean {
                fileCallback?.onReceiveValue(null)
                fileCallback = callback
                return try {
                    @Suppress("DEPRECATION")
                    startActivityForResult(buildPickerIntent(params), REQUEST_PICK)
                    true
                } catch (error: Exception) {
                    fileCallback = null
                    false
                }
            }

            /**
             * getUserMedia 的宿主侧授权。
             *
             * WebView 默认把 PermissionRequest 交给宿主：不实现这个回调，
             * 网页里的录音永远拿到 NotAllowedError。这里只放行麦克风；
             * 摄像头等其它资源一律拒绝（App 不需要）。
             */
            override fun onPermissionRequest(request: PermissionRequest) {
                if (!request.resources.contains(PermissionRequest.RESOURCE_AUDIO_CAPTURE)) {
                    request.deny()
                    return
                }
                if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) ==
                    PackageManager.PERMISSION_GRANTED
                ) {
                    request.grant(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE))
                    return
                }
                // 还没授权：挂起这次请求，等 onRequestPermissionsResult 再给它答复。
                // 同一时刻只保留最新一次，旧请求直接拒绝，避免回调串台。
                pendingAudioRequest?.deny()
                pendingAudioRequest = request
                requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), REQUEST_AUDIO)
            }
        }
        webView.webViewClient = object : WebViewClient() {
            /**
             * `/files/<id>`（B5）在壳内直接读 FileStore：
             *  - 只接受 GET，其它方法 405（不落到文件系统）；
             *  - WebViewAssetLoader.PathHandler.handle(String) 只能拿到 path，拿不到请求头，
             *    而音视频 seek 依赖 `Range`；这里把请求头里的 Range 传给 handler 的同线程
             *    `serve(path, rangeHeader)`（shouldInterceptRequest 与 handle 都是同步的 worker 线程调用）。
             * 其余路径（/assets/）继续交给 WebViewAssetLoader。
             */
            override fun shouldInterceptRequest(
                view: WebView,
                request: WebResourceRequest,
            ): WebResourceResponse? {
                val url = request.url
                if (isFilesUrl(url)) {
                    if (request.method != "GET") return errorResponse(405, "Method Not Allowed")
                    val range = headerValue(request.requestHeaders, "Range")
                    return fileHandler.serve(url.path.orEmpty(), range)
                }
                return assetLoader.shouldInterceptRequest(url)
            }

            override fun onPageFinished(view: WebView, url: String?) {
                flushPendingOpenChat()
            }
        }

        pendingOpenChat = intent?.getBooleanExtra(EXTRA_OPEN_CHAT, false) == true
        if (pendingOpenChat) pendingOpenChatId = intent?.getStringExtra(EXTRA_CHAT_ID) ?: ""
        webView.loadUrl("https://appassets.androidplatform.net/assets/web/index.html")
        requestNotificationPermission()
    }

    override fun onNewIntent(intent: Intent?) {
        super.onNewIntent(intent)
        // App 已在运行：不走 onCreate，这里直接处理跳转
        if (intent?.getBooleanExtra(EXTRA_OPEN_CHAT, false) == true) {
            pendingOpenChat = true
            pendingOpenChatId = intent?.getStringExtra(EXTRA_CHAT_ID) ?: ""
            flushPendingOpenChat(0)
        }
    }

    /** 页面就绪后再执行跳转；否则 evaluateJavascript 会打到还没初始化的页面。 */
    /**
     * 页面就绪后再执行跳转。
     *
     * @param delayMs 冷启动要等页面加载（200ms）；暖启动（App 已在后台）立刻执行，
     *   否则会先露出上一次停留的对话、再跳过去（明显的"闪一下"）。
     */
    private fun flushPendingOpenChat(delayMs: Long = 200) {
        if (!pendingOpenChat) return
        pendingOpenChat = false
        val chatId = pendingOpenChatId
        pendingOpenChatId = ""
        val js = "window.__podOpenChat && window.__podOpenChat('" + chatId.replace("'", "") + "')"
        val run = Runnable { webView.evaluateJavascript(js, null) }
        if (delayMs <= 0) webView.post(run) else webView.postDelayed(run, delayMs)
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        if (requestCode != REQUEST_PICK) {
            super.onActivityResult(requestCode, resultCode, data)
            return
        }
        val callback = fileCallback
        fileCallback = null
        if (callback == null) return
        if (resultCode != RESULT_OK) {
            callback.onReceiveValue(null)
            return
        }
        // 多选时结果在 clipData 里，单选在 data 里
        val clip = data?.clipData
        val result: Array<Uri>? = when {
            clip != null && clip.itemCount > 0 -> Array(clip.itemCount) { clip.getItemAt(it).uri }
            data?.data != null -> arrayOf(data.data!!)
            else -> null
        }
        callback.onReceiveValue(result)
    }

    /** 麦克风运行时权限结果：授权了就答复挂起的 WebView 请求，否则明确拒绝。 */
    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray,
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode != REQUEST_AUDIO) return
        val request = pendingAudioRequest ?: return
        pendingAudioRequest = null
        val granted = grantResults.isNotEmpty() &&
            grantResults[0] == PackageManager.PERMISSION_GRANTED
        if (granted) {
            request.grant(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE))
        } else {
            request.deny()
        }
    }

    @Suppress("DEPRECATION")
    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        // 先问界面：图片预览层 / 对话页 / 资料页 各能消费一次返回；
        // 返回 "false" 才交给系统（退到上一页或退出 App）。
        // 这样返回键是"逐层退出"，而不是直接把 SPA 顶回列表并重载。
        webView.evaluateJavascript(
            "(function(){try{return window.__podBack ? String(window.__podBack()) : 'false'}catch(e){return 'false'}})()",
        ) { result ->
            if (result?.trim('"') == "true") return@evaluateJavascript
            if (webView.canGoBack()) webView.goBack() else finish()
        }
    }

    /** Exposed to the web UI as window.PodShell. */
    inner class Bridge {

        @JavascriptInterface
        fun filesDir(): String = files.dirPath()

        @JavascriptInterface
        fun saveFile(id: String, name: String, mime: String, base64: String): Int =
            runCatching {
                files.save(id, name, mime, Base64.decode(base64, Base64.DEFAULT))
            }.getOrElse { -1 }

        @JavascriptInterface
        fun readFile(id: String): String = runCatching {
            val data = files.read(id)
            if (data == null) {
                "{\"ok\":false}"
            } else {
                val meta = files.meta(id) ?: "{}"
                val name = Regex("\"name\"\\s*:\\s*\"([^\"]*)\"").find(meta)?.groupValues?.get(1) ?: ""
                val mime = Regex("\"mime\"\\s*:\\s*\"([^\"]*)\"").find(meta)?.groupValues?.get(1)
                    ?: "application/octet-stream"
                val encoded = Base64.encodeToString(data, Base64.NO_WRAP)
                "{\"ok\":true,\"name\":\"$name\",\"mime\":\"$mime\",\"data\":\"$encoded\"}"
            }
        }.getOrElse { "{\"ok\":false}" }

        /**
         * 同源文件 URL（B5）：`https://appassets.androidplatform.net/files/<id>`。
         *
         * JS 侧 feature-detect：`typeof PodShell.fileUrl === 'function'` 才走新路径；
         * 同一个 id 可以直接塞给 <img>/<audio>/<video> 的 src（CSP 现有 `'self'` 已覆盖），
         * 不用再 readFile → base64 → Blob → objectURL。
         *
         * @return id 非法（不是 [A-Za-z0-9_-]{1,64}）返回空串；其它情况返回 URL
         *   （文件是否存在请先用 [hasFile] 判断，避免 404）。
         */
        @JavascriptInterface
        fun fileUrl(id: String): String =
            if (files.isValidId(id)) ASSET_ORIGIN + FILES_PREFIX + id else ""

        /**
         * 本地是否已有该 id 的完整文件（`.bin` + `.json` 都在）。
         * JS 用它决定"直接 fileUrl"还是"先 saveFileFromUrl / 回退旧 readFile"。
         */
        @JavascriptInterface
        fun hasFile(id: String): Boolean = runCatching { files.has(id) }.getOrDefault(false)

        /**
         * 从 http(s) URL 流式下载并落到文件库（B5）。
         *
         * 为什么不整读进内存：网盘/聊天附件可能 100MB 级；JS 侧 base64 一次要 ~1.33 倍峰值。
         * 下载在 JavaBridge 线程上同步执行：**会阻塞 JS**，大文件建议只在"用户明确点击"时调用。
         *
         * @param maxBytes > 0 时边下边计数，超过立即中止并返回 -1（如"自动预览只缓存小文件"传 16MB）；
         *   <= 0 表示不限制（用户明确点击下载）。上限受 Int 返回值约束（< 2GB）。
         * @return 实际落盘字节数；id/URL 非法、网络/超时/重定向失败、超限、落盘失败均返回 -1
         *   （异常一律吞掉，不把 Kotlin 异常抛回 JS）。失败不会留下半截文件，也不会破坏同 id 旧文件。
         */
        @JavascriptInterface
        fun saveFileFromUrl(id: String, name: String, mime: String, url: String, maxBytes: Int): Int =
            runCatching { downloadToStore(id, name, mime, url, maxBytes) }.getOrDefault(-1)

        @JavascriptInterface
        fun listFiles(): String = runCatching { files.list() }.getOrElse { "[]" }

        @JavascriptInterface
        fun clearFiles() {
            runCatching { files.clear() }
        }

        @JavascriptInterface
        fun notify(title: String, body: String, chatId: String) {
            postNotification(title, body, chatId)
        }

        /**
         * 交给系统下载管理器。
         *
         * WebView 自己不处理下载：遇到无法显示的类型（apk、zip、pdf…）点击后什么都不做，
         * 而且 <a download> 在 WebView 里也不会触发保存。必须由宿主接住（DownloadManager）。
         */
        @JavascriptInterface
        fun downloadFile(url: String, name: String, mime: String) {
            val safeName = name
                .replace(Regex("[\\\\/:*?\"<>|]"), "_")
                .ifBlank { "pod-download" }
            val request = DownloadManager.Request(Uri.parse(url))
                .setTitle(safeName)
                .setDescription("来自 Pod")
                .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                .setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, safeName)
            // octet-stream 没有意义，交给系统按扩展名判断
            if (mime.isNotBlank() && mime != "application/octet-stream") request.setMimeType(mime)
            runCatching {
                getSystemService(DownloadManager::class.java).enqueue(request)
            }
        }

        /**
         * 打开外部链接（聊天里 Markdown 渲染出的链接）。
         *
         * 为什么必须交给原生：WebView 里直接点 <a> 是一次整页导航（历史多一页、返回键会重载 SPA），
         * 而且 javascript:/data: 这类 scheme 不能交给系统解析。这里只放行 http/https/mailto，
         * 其余 scheme 直接忽略；启动失败（没有浏览器/邮件客户端）也吞掉——JS 侧会回退成复制链接。
         */
        @JavascriptInterface
        fun openUrl(url: String) {
            val raw = url.trim()
            val lower = raw.lowercase(java.util.Locale.ROOT)
            val allowed = lower.startsWith("http://") || lower.startsWith("https://") || lower.startsWith("mailto:")
            if (!allowed) return
            runCatching {
                val intent = Intent(Intent.ACTION_VIEW, Uri.parse(raw))
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                startActivity(intent)
            }
        }
    }

    // ── B5：/files/<id> 同源读取 + 流式下载 ─────────────────────────────

    /**
     * `/files/<id>` 的 PathHandler：只读、同源、支持单段 Range。
     *
     * 安全边界（方案 §B5 风险项）：
     *  - id 必须精确匹配 `[A-Za-z0-9_-]{1,64}`（FileStore.isValidId），`..`、`/`、`\`、
     *    `%2f` 解码后的多级路径都到不了文件系统；
     *  - 只从 FileStore 的 pod-files 目录取 blob，没有任何写入/删除入口。
     */
    private inner class FileStorePathHandler : WebViewAssetLoader.PathHandler {

        /**
         * PathHandler 只能拿到路径、拿不到请求头，所以经这条路由的请求按"无 Range"处理；
         * 实际请求由 [MainActivity.shouldInterceptRequest] 调 [serve] 并把 Range 传进来。
         */
        override fun handle(path: String): WebResourceResponse? = serve(path, null)

        /**
         * 处理一个 `/files/<id>` 请求。
         *
         * @param path WebViewAssetLoader 1.11 传的是去掉 `/files/` 前缀后的相对路径（如 `abc123`）；
         *   这里额外容忍带前缀的绝对形态，防止依赖库版本变化后路径语义不同。
         * @param rangeHeader 请求头 `Range`；null/非法/多段时退化为 200 整份返回。
         */
        fun serve(path: String, rangeHeader: String?): WebResourceResponse {
            val id = fileIdFromPath(path) ?: return errorResponse(404, "Not Found")
            val blob = files.blob(id) ?: return errorResponse(404, "Not Found")
            val total = blob.length()
            val mime = files.mimeOf(id)
            return when (val outcome = parseRange(rangeHeader, total)) {
                RangeOutcome.Ignore -> fullResponse(blob, mime, total)
                RangeOutcome.Unsatisfiable -> errorResponse(
                    416,
                    "Range Not Satisfiable",
                    mapOf("Content-Range" to "bytes */$total"),
                )
                is RangeOutcome.Bytes -> partialResponse(blob, mime, total, outcome.start, outcome.end)
            }
        }

        /** 200：整份返回。`Accept-Ranges: bytes` 让 Chromium 之后对音视频发 Range 请求。 */
        private fun fullResponse(blob: File, mime: String, total: Long): WebResourceResponse {
            val headers = linkedMapOf(
                "Content-Length" to total.toString(),
                "Accept-Ranges" to "bytes",
                "Cache-Control" to "no-cache",
            )
            return try {
                WebResourceResponse(mime, null, 200, "OK", headers, FileInputStream(blob))
            } catch (error: Exception) {
                errorResponse(500, "Internal Server Error")
            }
        }

        /** 206：只吐请求的那一段。body 长度必须等于 Content-Length，否则 Chromium 会判定响应损坏。 */
        private fun partialResponse(
            blob: File,
            mime: String,
            total: Long,
            start: Long,
            end: Long,
        ): WebResourceResponse {
            val length = end - start + 1
            val headers = linkedMapOf(
                "Content-Length" to length.toString(),
                "Content-Range" to "bytes $start-$end/$total",
                "Accept-Ranges" to "bytes",
                "Cache-Control" to "no-cache",
            )
            return try {
                WebResourceResponse(
                    mime,
                    null,
                    206,
                    "Partial Content",
                    headers,
                    openRangeStream(blob, start, length),
                )
            } catch (error: Exception) {
                errorResponse(500, "Internal Server Error")
            }
        }

        /**
         * 用 FileInputStream.skip 定位（seek，不读数据），再包一层只读 [length] 字节的限流流。
         * 大文件不会整份进内存。
         */
        private fun openRangeStream(blob: File, start: Long, length: Long): InputStream {
            val input = FileInputStream(blob)
            try {
                var skipped = 0L
                while (skipped < start) {
                    val step = input.skip(start - skipped)
                    if (step > 0) {
                        skipped += step
                    } else {
                        // skip 遇到 0（个别文件系统/超大偏移）时退回逐字节读，保证定位准确。
                        if (input.read() < 0) throw IOException("unexpected end of file")
                        skipped += 1
                    }
                }
            } catch (error: Exception) {
                runCatching { input.close() }
                throw error
            }
            return LimitedInputStream(input, length)
        }
    }

    /**
     * `/files/<id>` 的 id 解析 + 路径穿越防护。
     *
     * WebViewAssetLoader 已保证 URL 以 `/files/` 开头；id 仍必须精确匹配
     * `[A-Za-z0-9_-]{1,64}`，所以不存在 `..` / 多级路径 / 编码斜杠的生存空间。
     */
    private fun fileIdFromPath(path: String): String? {
        val suffix = when {
            path.startsWith(FILES_PREFIX) -> path.substring(FILES_PREFIX.length)
            path.startsWith("/") -> path.substring(1)
            else -> path
        }
        return suffix.takeIf { files.isValidId(it) }
    }

    /** 判断是否为本壳自己的 `/files/<id>` 虚拟地址（只认 https + 虚拟域名）。 */
    private fun isFilesUrl(url: Uri): Boolean =
        "https".equals(url.scheme, ignoreCase = true) &&
            ASSET_HOST.equals(url.host, ignoreCase = true) &&
            url.path?.startsWith(FILES_PREFIX) == true

    /** 请求头名大小写不敏感地取值（Chromium 有的版本给 "Range"，有的给 "range"）。 */
    private fun headerValue(headers: Map<String, String>, name: String): String? =
        headers.entries.firstOrNull { it.key.equals(name, ignoreCase = true) }?.value

    /** 空 body 错误响应；WebResourceResponse 的 6 参构造从 API 21 起可用（minSdk 26）。 */
    private fun errorResponse(
        statusCode: Int,
        reasonPhrase: String,
        extraHeaders: Map<String, String> = emptyMap(),
    ): WebResourceResponse {
        val headers = linkedMapOf("Content-Length" to "0", "Cache-Control" to "no-store")
        headers.putAll(extraHeaders)
        return WebResourceResponse(
            "text/plain",
            "utf-8",
            statusCode,
            reasonPhrase,
            headers,
            ByteArrayInputStream(ByteArray(0)),
        )
    }

    /**
     * 解析**单段** Range（RFC 7233）。
     *
     * 支持 `bytes=0-499` / `bytes=500-` / `bytes=-500` 三种形态；
     * 多段（含逗号）、语法错误一律按 [RangeOutcome.Ignore] 返回 200 整份——
     * 半吊子实现 multipart/byteranges 比"不支持 Range"更危险。
     */
    private fun parseRange(header: String?, total: Long): RangeOutcome {
        if (header == null) return RangeOutcome.Ignore
        val value = header.trim()
        if (value.isEmpty()) return RangeOutcome.Ignore
        if (!value.startsWith("bytes=", ignoreCase = true)) return RangeOutcome.Ignore
        val spec = value.substring(6).trim()
        if (spec.isEmpty() || spec.contains(',')) return RangeOutcome.Ignore
        // 空文件被要求 Range：按 RFC 返回 416（Content-Range: bytes */0）
        if (total <= 0) return RangeOutcome.Unsatisfiable
        val dash = spec.indexOf('-')
        if (dash < 0) return RangeOutcome.Ignore
        val startText = spec.substring(0, dash).trim()
        val endText = spec.substring(dash + 1).trim()
        if (startText.isEmpty()) {
            // bytes=-N：最后 N 字节
            val suffix = endText.toLongOrNull() ?: return RangeOutcome.Ignore
            if (suffix <= 0) return RangeOutcome.Unsatisfiable
            val start = if (suffix >= total) 0L else total - suffix
            return RangeOutcome.Bytes(start, total - 1)
        }
        val start = startText.toLongOrNull() ?: return RangeOutcome.Ignore
        if (start < 0 || start >= total) return RangeOutcome.Unsatisfiable
        val end = if (endText.isEmpty()) {
            total - 1
        } else {
            endText.toLongOrNull() ?: return RangeOutcome.Ignore
        }
        if (end < start) return RangeOutcome.Ignore
        return RangeOutcome.Bytes(start, minOf(end, total - 1))
    }

    /** 单段 Range 解析结果；[Ignore] 表示按无 Range 处理（200）。 */
    private sealed class RangeOutcome {
        object Ignore : RangeOutcome()
        object Unsatisfiable : RangeOutcome()
        class Bytes(val start: Long, val end: Long) : RangeOutcome()
    }

    /**
     * 只吐 [limit] 字节的包装流：Range 响应的 body 必须恰好等于 Content-Length，
     * 不能把文件剩余部分也写出去（否则 Chromium 会判定响应损坏/卡住）。
     */
    private class LimitedInputStream(
        private val inner: InputStream,
        private var remaining: Long,
    ) : InputStream() {
        override fun read(): Int {
            if (remaining <= 0) return -1
            val value = inner.read()
            if (value >= 0) remaining -= 1
            return value
        }

        override fun read(buffer: ByteArray, offset: Int, count: Int): Int {
            if (count == 0) return 0
            if (remaining <= 0) return -1
            val toRead = minOf(count.toLong(), remaining).toInt()
            if (toRead <= 0) return -1
            val read = inner.read(buffer, offset, toRead)
            if (read > 0) remaining -= read
            return read
        }

        override fun close() {
            runCatching { inner.close() }
        }
    }

    /**
     * `saveFileFromUrl` 的实体：在壳内用 HttpURLConnection 流式落盘（B5）。
     *
     * - 只允许 http/https；手动跟随最多 [MAX_DOWNLOAD_REDIRECTS] 次重定向（支持 http↔https）；
     * - 连接/读取超时各 15s；
     * - [maxBytes] > 0 时先看 `Content-Length`（声明超限直接拒绝），再边写边计数；
     * - 失败返回 -1，`.part` 由 FileStore 清掉，同 id 旧文件不受影响。
     */
    private fun downloadToStore(id: String, name: String, mime: String, url: String, maxBytes: Int): Int {
        if (!files.isValidId(id)) return -1
        var current = url.trim()
        if (current.isEmpty()) return -1
        var redirects = 0
        while (redirects <= MAX_DOWNLOAD_REDIRECTS) {
            val connection = openHttpConnection(current) ?: return -1
            var input: InputStream? = null
            try {
                val code = connection.responseCode
                if (code in 300..399) {
                    val location = connection.getHeaderField("Location")
                    if (location.isNullOrBlank()) return -1
                    current = resolveLocation(current, location) ?: return -1
                    redirects += 1
                    continue
                }
                if (code !in 200..299) return -1
                if (maxBytes > 0 && connection.contentLengthLong > maxBytes) return -1
                input = connection.inputStream ?: return -1
                val type = effectiveMime(mime, connection.contentType)
                return files.saveStream(id, name, type, input, maxBytes.toLong())
            } catch (error: Exception) {
                return -1
            } finally {
                runCatching { input?.close() }
                runCatching { connection.disconnect() }
            }
        }
        return -1
    }

    /** 建 HttpURLConnection；scheme 不是 http/https 返回 null。 */
    private fun openHttpConnection(raw: String): HttpURLConnection? = try {
        val scheme = Uri.parse(raw).scheme?.lowercase(java.util.Locale.ROOT)
        if (scheme != "http" && scheme != "https") {
            null
        } else {
            (URL(raw).openConnection() as? HttpURLConnection)?.apply {
                requestMethod = "GET"
                instanceFollowRedirects = false
                connectTimeout = DOWNLOAD_TIMEOUT_MS
                readTimeout = DOWNLOAD_TIMEOUT_MS
                setRequestProperty("User-Agent", DOWNLOAD_USER_AGENT)
                setRequestProperty("Accept", "*/*")
            }
        }
    } catch (error: Exception) {
        null
    }

    /** 解析重定向 Location（可能是相对地址）；非法 URL 返回 null。 */
    private fun resolveLocation(base: String, location: String): String? = try {
        URL(URL(base), location).toString()
    } catch (error: Exception) {
        null
    }

    /** 调用方没给 mime 时退回收到的 Content-Type（去掉 `; charset=...`），最后兜底 octet-stream。 */
    private fun effectiveMime(declared: String, contentType: String?): String {
        val declaredTrimmed = declared.trim()
        if (declaredTrimmed.isNotEmpty()) return declaredTrimmed
        val header = contentType.orEmpty().substringBefore(';').trim()
        return if (header.isEmpty()) "application/octet-stream" else header
    }

    private fun postNotification(title: String, body: String, chatId: String) {
        if (Build.VERSION.SDK_INT >= 33 &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            return
        }
        val intent = PendingIntent.getActivity(
            this, 0, Intent(this, MainActivity::class.java).apply {
                putExtra(EXTRA_OPEN_CHAT, true)
                putExtra(EXTRA_CHAT_ID, chatId)
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            }, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val notification = NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_pod)
            .setContentTitle(title)
            .setContentText(body)
            .setAutoCancel(true)
            .setContentIntent(intent)
            .build()
        runCatching { NotificationManagerCompat.from(this).notify(1, notification) }
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT < 26) return
        val manager = getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(
            NotificationChannel(CHANNEL_ID, "Pod", NotificationManager.IMPORTANCE_HIGH),
        )
    }

    private fun requestNotificationPermission() {
        if (Build.VERSION.SDK_INT >= 33 &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1)
        }
    }

    companion object {
        private const val CHANNEL_ID = "pod"
        private const val REQUEST_PICK = 1001
        private const val REQUEST_AUDIO = 1002
        private const val EXTRA_OPEN_CHAT = "open_chat"
        private const val EXTRA_CHAT_ID = "chat_id"

        // B5：WebViewAssetLoader 默认虚拟域名；页面与 /files/ 同源
        private const val ASSET_HOST = "appassets.androidplatform.net"
        private const val ASSET_ORIGIN = "https://appassets.androidplatform.net"
        private const val FILES_PREFIX = "/files/"

        // B5：saveFileFromUrl 的下载参数
        private const val DOWNLOAD_TIMEOUT_MS = 15_000
        private const val MAX_DOWNLOAD_REDIRECTS = 5
        private const val DOWNLOAD_USER_AGENT = "PodAndroidShell"
    }
}
