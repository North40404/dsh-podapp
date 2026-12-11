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
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.webkit.WebViewAssetLoader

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
            override fun shouldInterceptRequest(
                view: WebView,
                request: android.webkit.WebResourceRequest,
            ) = assetLoader.shouldInterceptRequest(request.url)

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
    }
}
