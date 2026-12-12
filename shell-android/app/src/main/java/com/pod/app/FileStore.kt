package com.pod.app

import android.content.Context
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.InputStream

/**
 * Local file store (the client file library).
 *
 * Mirrors the desktop shell's /local/ API: the web UI asks for files through
 * the JS bridge, and bytes land in app-specific EXTERNAL storage:
 *
 *   /storage/emulated/0/Android/data/com.pod.app/files/pod-files/
 *
 * Why external rather than internal: internal (filesDir -> /data/data/...) is
 * unreachable for every file manager, while OEM file managers can browse
 * Android/data/<pkg>/ (the same place QQ and Xunlei use). Still needs no
 * permission and is removed on uninstall.
 *
 * Two write paths:
 *  - [save]: one-shot ByteArray (legacy bridge `PodShell.saveFile`);
 *  - [saveStream]: stream into `<id>.part`, rename to `<id>.bin` on success
 *    (B5 `PodShell.saveFileFromUrl`), so a 100MB download never has to be in
 *    memory as a whole.
 * Both write metadata to `<id>.json`; bytes live in `<id>.bin`.
 */
class FileStore(private val context: Context) {

    private val dir: File
        get() {
            // External storage can be unavailable (unmounted); fall back to internal.
            val base = context.getExternalFilesDir(null) ?: context.filesDir
            return File(base, "pod-files").apply { mkdirs() }
        }

    private fun blobFile(id: String) = File(dir, "$id.bin")
    private fun metaFile(id: String) = File(dir, "$id.json")

    /**
     * 文件 id 校验：只允许 `[A-Za-z0-9_-]{1,64}`。
     *
     * 中继生成的文件 id 是 `crypto.randomBytes(16).toString('hex')`（32 位十六进制），
     * 一定落在这个集合里。其它字符一律非法：`..`、`/`、`\`、`%2f`、空串都匹配不上，
     * 从根上堵住路径穿越（WebView `/files/<id>` 与 JS 桥都先过这一关）。
     */
    fun isValidId(id: String): Boolean = ID_PATTERN.matches(id)

    /** 供 AssetLoader / 流式读取按 id 取 blob 文件；id 非法或文件不存在返回 null。 */
    fun blob(id: String): File? {
        if (!isValidId(id)) return null
        val file = blobFile(id)
        return if (file.isFile) file else null
    }

    /** 按 id 打开字节流（大文件不要用 [read]）；调用方负责 close。 */
    fun inputStream(id: String): InputStream? {
        val file = blob(id) ?: return null
        return runCatching { FileInputStream(file) }.getOrNull()
    }

    /** `.bin` 与 `.json` 同时存在才算"本地已有完整文件"（防止 rename 后 meta 失败等半成品）。 */
    fun has(id: String): Boolean {
        if (!isValidId(id)) return false
        return blobFile(id).isFile && metaFile(id).isFile
    }

    /** 从 meta JSON 里取 mime；缺失/损坏时按二进制流处理（AssetLoader 用它填 Content-Type）。 */
    fun mimeOf(id: String): String {
        val text = meta(id) ?: return DEFAULT_MIME
        return MIME_PATTERN.find(text)?.groupValues?.get(1)?.takeIf { it.isNotBlank() }
            ?: DEFAULT_MIME
    }

    fun save(id: String, name: String, mime: String, data: ByteArray): Int {
        blobFile(id).writeBytes(data)
        writeMeta(id, name, mime, data.size.toLong())
        return data.size
    }

    /**
     * 按流写入：先写 `<id>.part`，成功后再 rename 成 `<id>.bin`，最后写 meta。
     * 失败（含超限/磁盘错误/id 非法）会清掉 `.part`，已有的 `<id>.bin` 不受影响。
     *
     * 注意：不关闭 [input]（调用方负责），只负责落盘。
     *
     * @return 写入的字节数；失败返回 -1。
     */
    fun saveStream(id: String, name: String, mime: String, input: InputStream): Int =
        saveStream(id, name, mime, input, 0L)

    /**
     * [saveStream] 的带大小上限版本。
     *
     * @param maxBytes > 0 时边写边计数，超过立即中止并返回 -1；<= 0 表示不限制
     *   （真实上限是 [Int.MAX_VALUE]，因为返回值是 Int）。
     */
    fun saveStream(
        id: String,
        name: String,
        mime: String,
        input: InputStream,
        maxBytes: Long,
    ): Int {
        if (!isValidId(id)) return -1
        val limit = if (maxBytes > 0) maxBytes else Int.MAX_VALUE.toLong()
        val target = blobFile(id)
        val part = File(dir, "$id.part")
        var output: FileOutputStream? = null
        return try {
            dir.mkdirs()
            if (part.exists()) part.delete()
            val out = FileOutputStream(part)
            output = out
            val buffer = ByteArray(BUFFER_SIZE)
            var total = 0L
            while (true) {
                val read = input.read(buffer)
                if (read < 0) break
                if (read == 0) continue
                total += read
                if (total > limit) {
                    out.close()
                    output = null
                    part.delete()
                    return -1
                }
                out.write(buffer, 0, read)
            }
            out.close()
            output = null
            // 返回值是 Int：超过 2GB 的文件没有可表达的字节数，按失败处理（JS 侧也传不了这么大的 maxBytes）。
            if (total > Int.MAX_VALUE.toLong()) {
                part.delete()
                return -1
            }
            if (!part.renameTo(target)) {
                // 一般文件系统 rename 会覆盖同名文件；个别情况下先删再试一次。
                target.delete()
                if (!part.renameTo(target)) {
                    part.delete()
                    return -1
                }
            }
            if (runCatching { writeMeta(id, name, mime, total) }.isFailure) {
                // meta 写不进去就当失败：不留"有字节没元数据"的半成品。
                runCatching { target.delete() }
                return -1
            }
            total.toInt()
        } catch (error: Exception) {
            -1
        } finally {
            runCatching { output?.close() }
            runCatching { if (part.exists()) part.delete() }
        }
    }

    fun read(id: String): ByteArray? = runCatching { blobFile(id).readBytes() }.getOrNull()

    fun meta(id: String): String? = runCatching { metaFile(id).readText(Charsets.UTF_8) }.getOrNull()

    /** JSON array text: metadata only, never the bytes. */
    fun list(): String {
        val items = dir.listFiles { file -> file.name.endsWith(".json") }
            ?.mapNotNull { runCatching { it.readText(Charsets.UTF_8) }.getOrNull() }
            ?: emptyList()
        return items.joinToString(",", "[", "]")
    }

    fun clear() {
        dir.listFiles()?.forEach { runCatching { it.delete() } }
    }

    fun dirPath(): String = dir.absolutePath

    private fun writeMeta(id: String, name: String, mime: String, size: Long) {
        metaFile(id).writeText(
            buildString {
                append("{\"id\":\"").append(id).append("\",")
                append("\"name\":\"").append(escape(name)).append("\",")
                append("\"mime\":\"").append(escape(mime)).append("\",")
                append("\"size\":").append(size).append(",")
                append("\"savedAt\":").append(System.currentTimeMillis()).append("}")
            },
            Charsets.UTF_8,
        )
    }

    private fun escape(value: String): String = value
        .replace("\\", "\\\\")
        .replace("\"", "\\\"")
        .replace("\n", " ")

    companion object {
        private const val DEFAULT_MIME = "application/octet-stream"
        private const val BUFFER_SIZE = 64 * 1024
        private val ID_PATTERN = Regex("^[A-Za-z0-9_-]{1,64}$")
        private val MIME_PATTERN = Regex("\"mime\"\\s*:\\s*\"([^\"]*)\"")
    }
}
