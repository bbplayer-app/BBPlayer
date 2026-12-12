package expo.modules.orpheus.service

import android.content.Context
import androidx.room.Room
import expo.modules.bbplayernative.telemetry.NativeLog
import expo.modules.orpheus.telemetry.LogTags
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.concurrent.Executors

/**
 * 过渡历史（内部调试页用）：每次过渡有了结果（完成、跳过、取消、打断、没接上）记一条。
 *
 * 存在应用私有的小 Room 库里（见 [TransitionDatabase]），按时间倒序分页读；
 * 只保留最近 [MAX_RECORDS] 条。第一次启动会把旧的 `transition_history.jsonl` 导进来再删掉。
 * 读写都在自己的单线程上做，调用方（主线程）不等磁盘。
 */
class TransitionHistory(context: Context) {
    private val appContext = context.applicationContext
    private val io = Executors.newSingleThreadExecutor { r -> Thread(r, "orpheus-transition-history") }

    /** 第一次用到时才打开（在 IO 线程上） */
    private val database: TransitionDatabase by lazy {
        Room.databaseBuilder(appContext, TransitionDatabase::class.java, DB_NAME).build()
    }

    private val dao: TransitionDao get() = database.dao()

    /** 只在 [io] 线程上访问 */
    private var migrated = false
    private var insertsSinceTrim = 0

    fun add(record: Map<String, Any?>) {
        val line = runCatching { toJson(record).toString() }.getOrNull() ?: return
        val at = (record["at"] as? Number)?.toLong() ?: System.currentTimeMillis()
        val outcome = record["outcome"]?.toString().orEmpty()

        io.execute {
            ensureMigrated()
            runCatching {
                dao.insert(TransitionRow(at = at, outcome = outcome, payload = line))
                insertsSinceTrim += 1
                if (insertsSinceTrim >= TRIM_EVERY) {
                    insertsSinceTrim = 0
                    dao.trim(MAX_RECORDS)
                }
            }.onFailure { NativeLog.warning(LogTags.AUDIO, "crossfade.history_write_failed", error = it) }
        }
    }

    /** 一页记录（从新到旧）的 JSON 数组文本 */
    fun json(limit: Int, offset: Int): String = io.submit<String> {
        ensureMigrated()
        val safeLimit = limit.coerceIn(1, MAX_PAGE_SIZE)
        val safeOffset = offset.coerceAtLeast(0)
        val rows = dao.page(safeLimit, safeOffset)

        buildString {
            append('[')
            rows.forEachIndexed { index, row ->
                if (index > 0) append(',')
                append(row)
            }
            append(']')
        }
    }.get()

    /** 全库总数和按结果拆分的条数，调试页的筛选计数用 */
    fun counts(): Map<String, Any?> = io.submit<Map<String, Any?>> {
        ensureMigrated()

        mapOf(
            "total" to dao.count(),
            "outcomes" to dao.outcomeCounts().associate { it.outcome to it.n },
        )
    }.get()

    /** 最近一条记录的单行 JSON，没有时 null（评价弹窗用） */
    fun last(): String? = io.submit<String?> {
        ensureMigrated()
        dao.last()
    }.get()

    fun clear() {
        io.submit {
            ensureMigrated()
            dao.clear()
            insertsSinceTrim = 0
        }.get()
    }

    /** 老的 JSONL 只在第一次用到时导入一次，失败就留着文件下次再试 */
    private fun ensureMigrated() {
        if (migrated) return

        val legacy = File(appContext.filesDir, LEGACY_FILE_NAME)
        if (!legacy.exists()) {
            migrated = true
            return
        }

        runCatching {
            val lines = legacy.readLines().filter { it.isNotBlank() }

            database.runInTransaction {
                for (line in lines) {
                    val obj = runCatching { JSONObject(line) }.getOrNull() ?: continue
                    dao.insert(
                        TransitionRow(
                            at = obj.optLong("at", 0L),
                            outcome = obj.optString("outcome", ""),
                            payload = line,
                        ),
                    )
                }
                dao.trim(MAX_RECORDS)
            }

            migrated = true
            runCatching { legacy.delete() }
        }.onFailure {
            NativeLog.warning(LogTags.AUDIO, "crossfade.history_migrate_failed", error = it)
        }
    }

    companion object {
        const val DB_NAME = "orpheus_transitions.db"
        const val LEGACY_FILE_NAME = "transition_history.jsonl"
        const val MAX_RECORDS = 5000
        private const val MAX_PAGE_SIZE = 2000
        private const val TRIM_EVERY = 200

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
