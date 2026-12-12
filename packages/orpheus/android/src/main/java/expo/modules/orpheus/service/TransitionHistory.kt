package expo.modules.orpheus.service

import android.content.Context
import expo.modules.bbplayernative.telemetry.NativeLog
import expo.modules.orpheus.telemetry.LogTags
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.concurrent.Executors

/**
 * 过渡历史（内部调试页用）：每次过渡有了结果（完成、跳过、取消、打断、没接上）记一条。
 *
 * 每条一行 JSON 存在应用私有目录里，最多留 [MAX_RECORDS] 条，旧的丢掉。
 * 读写都在自己的单线程上做，调用方（主线程）不等磁盘。
 */
class TransitionHistory(context: Context) {
    private val file = File(context.filesDir, FILE_NAME)
    private val io = Executors.newSingleThreadExecutor { r -> Thread(r, "orpheus-transition-history") }

    /** 内存里的记录，第一次用到时从文件读；只在 [io] 线程上访问 */
    private var records: ArrayList<String>? = null

    private fun loaded(): ArrayList<String> = records ?: ArrayList<String>().also { list ->
        runCatching {
            if (file.exists()) file.forEachLine { if (it.isNotBlank()) list.add(it) }
        }.onFailure { NativeLog.warning(LogTags.AUDIO, "crossfade.history_read_failed", error = it) }
        while (list.size > MAX_RECORDS) list.removeAt(0)
        records = list
    }

    fun add(record: Map<String, Any?>) {
        val line = runCatching { toJson(record).toString() }.getOrNull() ?: return
        io.execute {
            val list = loaded()
            list.add(line)
            runCatching {
                if (list.size > MAX_RECORDS + TRIM_SLACK) {
                    // 超出太多才整体重写一次，平时只追加
                    while (list.size > MAX_RECORDS) list.removeAt(0)
                    file.writeText(list.joinToString("\n", postfix = "\n"))
                } else {
                    file.appendText(line + "\n")
                }
            }.onFailure { NativeLog.warning(LogTags.AUDIO, "crossfade.history_write_failed", error = it) }
        }
    }

    /** 全部记录（从旧到新）的 JSON 数组文本 */
    fun json(): String = io.submit<String> {
        val list = loaded()
        val start = maxOf(0, list.size - MAX_RECORDS)
        buildString {
            append('[')
            for (i in start until list.size) {
                if (i > start) append(',')
                append(list[i])
            }
            append(']')
        }
    }.get()

    /** 最近一条记录的单行 JSON，没有时 null（评价弹窗用） */
    fun last(): String? = io.submit<String?> { loaded().lastOrNull() }.get()

    fun clear() {
        io.submit {
            records = ArrayList()
            runCatching { file.delete() }
        }.get()
    }

    companion object {
        const val FILE_NAME = "transition_history.jsonl"
        const val MAX_RECORDS = 1000
        private const val TRIM_SLACK = 200

        private fun toJson(value: Any?): Any = when (value) {
            null -> JSONObject.NULL
            is Map<*, *> -> JSONObject().also { o ->
                value.forEach { (k, v) -> if (v != null) o.put(k.toString(), toJson(v)) }
            }
            is Iterable<*> -> JSONArray().also { a -> value.forEach { a.put(toJson(it)) } }
            is Double -> if (value.isNaN() || value.isInfinite()) JSONObject.NULL else value
            is Float -> if (value.isNaN() || value.isInfinite()) JSONObject.NULL else value.toDouble()
            is Number, is Boolean, is String -> value
            else -> value.toString()
        }
    }
}
