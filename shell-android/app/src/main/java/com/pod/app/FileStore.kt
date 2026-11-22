package com.pod.app

import android.content.Context
import java.io.File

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

    fun save(id: String, name: String, mime: String, data: ByteArray): Int {
        blobFile(id).writeBytes(data)
        metaFile(id).writeText(
            buildString {
                append("{\"id\":\"").append(id).append("\",")
                append("\"name\":\"").append(escape(name)).append("\",")
                append("\"mime\":\"").append(escape(mime)).append("\",")
                append("\"size\":").append(data.size).append(",")
                append("\"savedAt\":").append(System.currentTimeMillis()).append("}")
            },
            Charsets.UTF_8,
        )
        return data.size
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

    private fun escape(value: String): String = value
        .replace("\\", "\\\\")
        .replace("\"", "\\\"")
        .replace("\n", " ")
}
