package expo.modules.orpheus.service

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import android.os.Handler
import android.os.Looper
import expo.modules.bbplayernative.telemetry.NativeLog
import expo.modules.orpheus.telemetry.LogTags
import java.util.concurrent.Executors
import kotlin.math.abs

/**
 * 分析结果的磁盘缓存（原生侧自己的 SQLite，和 JS 侧的数据库无关）。
 *
 * 分三层：
 * - `track`：每首歌一行，记分析时音频的时长和格式；
 * - `track_features`：每段（[TransitionAnalyzer.Kind] 加上以后的全曲）一行摘要，带索引，查询、排歌单用，一直保留；
 * - `analysis_segment`：完整结果（包络、拍点、结构、调性、人声曲线），超过 [detailCapBytes] 按最久没用的淘汰；
 * - `embedding`、`tag_score`：给以后的 EffNet 向量和分类分数留的表，现在不写。
 *
 * 所有数据库操作都在自己的单线程上做；回调回到主线程。写失败只记日志。
 */
class AnalysisStore(
    context: Context,
    private val detailCapBytes: Long = DEFAULT_DETAIL_CAP_BYTES,
) {
    private val helper = Helper(context.applicationContext)
    private val io = Executors.newSingleThreadExecutor { r -> Thread(r, "orpheus-analysis-store") }
    private val main = Handler(Looper.getMainLooper())

    @Volatile private var closed = false

    /** 写入以后累计的明细字节，超过一定量再检查一次是否要淘汰 */
    private var bytesSinceEvict = 0L

    private fun db(): SQLiteDatabase = helper.writableDatabase

    /**
     * 读一段结果，在主线程上回调。没有、版本不对、时长对不上（换了音源）都给 null。
     *
     * @param durationMs 结尾分析要和存下来的时长对得上；开头分析不看
     */
    fun load(mediaId: String, kind: TransitionAnalyzer.Kind, durationMs: Long, callback: (Envelope?) -> Unit) {
        if (closed) {
            callback(null)
            return
        }
        io.execute {
            val envelope = runCatching { loadSync(mediaId, kind.name, durationMs) }
                .onFailure { NativeLog.warning(LogTags.AUDIO, "analysis_store.read_failed", error = it) }
                .getOrNull()
            main.post { callback(envelope) }
        }
    }

    private fun loadSync(mediaId: String, kind: String, durationMs: Long): Envelope? {
        val db = db()
        val row = db.rawQuery(
            "SELECT s.payload, s.analyzer_version, t.duration_ms FROM analysis_segment s " +
                "JOIN track t ON t.media_id = s.media_id WHERE s.media_id = ? AND s.kind = ? AND s.status = ?",
            arrayOf(mediaId, kind, STATUS_OK),
        ).use { c ->
            if (!c.moveToFirst()) return null
            Triple(c.getBlob(0), c.getInt(1), c.getLong(2))
        }
        val (payload, version, storedDurationMs) = row
        if (version != TransitionAnalyzer.ANALYZER_VERSION) return null
        if (kind == TransitionAnalyzer.Kind.TAIL.name &&
            (durationMs <= 0 || abs(storedDurationMs - durationMs) > DURATION_TOLERANCE_MS)
        ) {
            return null
        }
        val envelope = runCatching { AnalysisCodec.decode(payload) }
            .onFailure { NativeLog.warning(LogTags.AUDIO, "analysis_store.decode_failed", error = it) }
            .getOrNull() ?: return null
        val now = System.currentTimeMillis()
        db.execSQL("UPDATE track SET last_used_at = ? WHERE media_id = ?", arrayOf<Any>(now, mediaId))
        db.execSQL(
            "UPDATE analysis_segment SET last_used_at = ? WHERE media_id = ? AND kind = ?",
            arrayOf<Any>(now, mediaId, kind),
        )
        return envelope
    }

    /** 存一段成功的结果（异步，不等） */
    fun save(mediaId: String, kind: TransitionAnalyzer.Kind, durationMs: Long, envelope: Envelope) {
        if (closed) return
        val payload = runCatching { AnalysisCodec.encode(envelope) }
            .onFailure { NativeLog.warning(LogTags.AUDIO, "analysis_store.encode_failed", error = it) }
            .getOrNull() ?: return
        io.execute {
            runCatching { saveSync(mediaId, kind.name, durationMs, envelope, payload) }
                .onFailure { NativeLog.warning(LogTags.AUDIO, "analysis_store.write_failed", error = it) }
        }
    }

    private fun saveSync(mediaId: String, kind: String, durationMs: Long, e: Envelope, payload: ByteArray) {
        val db = db()
        val now = System.currentTimeMillis()
        db.beginTransaction()
        try {
            // 开头分析不知道时长：不覆盖结尾分析存下的
            val track = ContentValues().apply {
                put("media_id", mediaId)
                put("last_used_at", now)
            }
            if (db.update("track", track.apply { if (durationMs > 0) put("duration_ms", durationMs) }, "media_id = ?", arrayOf(mediaId)) == 0) {
                track.put("duration_ms", if (durationMs > 0) durationMs else 0L)
                track.put("created_at", now)
                db.insertOrThrow("track", null, track)
            }

            val b = e.beats
            val st = b?.grid?.structure
            val k = e.key
            db.insertWithOnConflict(
                "analysis_segment",
                null,
                ContentValues().apply {
                    put("media_id", mediaId)
                    put("kind", kind)
                    put("analyzer_version", TransitionAnalyzer.ANALYZER_VERSION)
                    put("status", STATUS_OK)
                    put("start_us", e.startUs)
                    put("end_us", e.endUs)
                    put("block_us", e.blockUs)
                    if (b != null) {
                        put("bpm", b.bpm)
                        put("beat_confidence", b.confidence)
                        put("period_us", b.periodUs)
                        put("first_beat_us", b.firstBeatUs)
                        put("beat_count", b.count)
                        put("beat_model", if (b.grid.model) 1 else 0)
                        put("percussion", b.grid.percussion)
                    }
                    if (st != null) {
                        put("bar_beats", st.barBeats)
                        put("downbeat", st.downbeat)
                        put("downbeat_confidence", st.downbeatConfidence)
                        put("phrase_start", st.phraseStart)
                        put("phrase_confidence", st.phraseConfidence)
                    }
                    if (k != null) {
                        put("key_tonic", k.tonic)
                        put("key_minor", if (k.minor) 1 else 0)
                        put("key_confidence", k.confidence)
                    }
                    put("payload", payload)
                    put("payload_bytes", payload.size)
                    put("updated_at", now)
                    put("last_used_at", now)
                },
                SQLiteDatabase.CONFLICT_REPLACE,
            )
            db.insertWithOnConflict("track_features", null, features(mediaId, kind, e, now), SQLiteDatabase.CONFLICT_REPLACE)
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
        bytesSinceEvict += payload.size
        if (bytesSinceEvict > EVICT_CHECK_BYTES) {
            bytesSinceEvict = 0
            evict(db)
        }
    }

    /** 明细超过上限时删掉最久没用的，直到降到上限的 90%；摘要（track、track_features）留着 */
    private fun evict(db: SQLiteDatabase) {
        val total = db.rawQuery("SELECT COALESCE(SUM(payload_bytes), 0) FROM analysis_segment", null).use { c ->
            if (c.moveToFirst()) c.getLong(0) else 0L
        }
        if (total <= detailCapBytes) return
        var toFree = total - detailCapBytes * 9 / 10
        val victims = ArrayList<Pair<String, String>>()
        db.rawQuery("SELECT media_id, kind, payload_bytes FROM analysis_segment ORDER BY last_used_at ASC", null).use { c ->
            while (toFree > 0 && c.moveToNext()) {
                victims.add(c.getString(0) to c.getString(1))
                toFree -= c.getLong(2)
            }
        }
        db.beginTransaction()
        try {
            for ((id, kind) in victims) db.delete("analysis_segment", "media_id = ? AND kind = ?", arrayOf(id, kind))
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
        NativeLog.info(
            LogTags.AUDIO,
            "analysis_store.evicted",
            mapOf("store.segments" to victims.size, "store.total_bytes" to total, "store.cap_bytes" to detailCapBytes),
        )
    }

    /** 调试用统计（阻塞，调用方放在 IO 协程里） */
    fun stats(): Map<String, Any?> = io.submit<Map<String, Any?>> {
        val db = db()
        val out = LinkedHashMap<String, Any?>()
        out["tracks"] = db.longFor("SELECT COUNT(*) FROM track")
        val kinds = LinkedHashMap<String, Any?>()
        db.rawQuery(
            "SELECT kind, COUNT(*), COALESCE(SUM(payload_bytes), 0), " +
                "SUM(CASE WHEN analyzer_version = ? THEN 1 ELSE 0 END) FROM analysis_segment GROUP BY kind",
            arrayOf(TransitionAnalyzer.ANALYZER_VERSION.toString()),
        ).use { c ->
            while (c.moveToNext()) {
                kinds[c.getString(0)] = mapOf("count" to c.getLong(1), "bytes" to c.getLong(2), "current" to c.getLong(3))
            }
        }
        out["segments"] = kinds
        out["features"] = db.longFor("SELECT COUNT(*) FROM track_features")
        out["detailBytes"] = db.longFor("SELECT COALESCE(SUM(payload_bytes), 0) FROM analysis_segment")
        out["detailCapBytes"] = detailCapBytes
        out["fileBytes"] = helper.databaseFileBytes()
        out["analyzerVersion"] = TransitionAnalyzer.ANALYZER_VERSION
        out["schemaVersion"] = SCHEMA_VERSION
        out
    }.get()

    /** 清空全部（阻塞） */
    fun clear() {
        io.submit {
            val db = db()
            db.beginTransaction()
            try {
                for (t in TABLES) db.delete(t, null, null)
                db.setTransactionSuccessful()
            } finally {
                db.endTransaction()
            }
            runCatching { db.execSQL("VACUUM") }
        }.get()
    }

    fun close() {
        closed = true
        io.execute { runCatching { helper.close() } }
        io.shutdown()
    }

    private fun SQLiteDatabase.longFor(sql: String): Long = rawQuery(sql, null).use { c -> if (c.moveToFirst()) c.getLong(0) else 0L }

    private class Helper(private val context: Context) : SQLiteOpenHelper(context, DB_NAME, null, SCHEMA_VERSION) {
        override fun onConfigure(db: SQLiteDatabase) {
            db.enableWriteAheadLogging()
            db.setForeignKeyConstraintsEnabled(true)
        }

        override fun onCreate(db: SQLiteDatabase) = migrate(db, 0, SCHEMA_VERSION)

        override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) = migrate(db, oldVersion, newVersion)

        override fun onDowngrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
            // 只是缓存：降级时整个重建
            for (t in TABLES) db.execSQL("DROP TABLE IF EXISTS $t")
            migrate(db, 0, newVersion)
        }

        private fun migrate(db: SQLiteDatabase, from: Int, to: Int) {
            for (v in from until to) MIGRATIONS[v].forEach { db.execSQL(it) }
        }

        fun databaseFileBytes(): Long {
            val f = context.getDatabasePath(DB_NAME)
            return listOf(f, java.io.File(f.path + "-wal"), java.io.File(f.path + "-shm")).sumOf { if (it.exists()) it.length() else 0L }
        }
    }

    companion object {
        const val DB_NAME = "orpheus_analysis.db"
        private const val SCHEMA_VERSION = 1
        const val DEFAULT_DETAIL_CAP_BYTES = 64L * 1024 * 1024
        private const val EVICT_CHECK_BYTES = 512L * 1024
        private const val DURATION_TOLERANCE_MS = 1000L
        private const val STATUS_OK = "OK"

        /** 子表在前：清空、重建时按这个顺序 */
        private val TABLES = listOf("tag_score", "embedding", "track_features", "analysis_segment", "track")

        /** 第 i 项把库从版本 i 升到 i + 1。只追加，不改已有的 */
        private val MIGRATIONS: List<List<String>> = listOf(
            listOf(
                """
                CREATE TABLE track (
                    media_id TEXT PRIMARY KEY NOT NULL,
                    duration_ms INTEGER NOT NULL DEFAULT 0,
                    sample_rate INTEGER,
                    channels INTEGER,
                    source_fingerprint TEXT,
                    created_at INTEGER NOT NULL DEFAULT 0,
                    last_used_at INTEGER NOT NULL DEFAULT 0
                )
                """,
                """
                CREATE TABLE analysis_segment (
                    media_id TEXT NOT NULL REFERENCES track(media_id) ON DELETE CASCADE,
                    kind TEXT NOT NULL,
                    analyzer_version INTEGER NOT NULL,
                    status TEXT NOT NULL,
                    reason TEXT,
                    attempts INTEGER NOT NULL DEFAULT 1,
                    start_us INTEGER NOT NULL,
                    end_us INTEGER NOT NULL,
                    block_us INTEGER NOT NULL,
                    bpm REAL,
                    beat_confidence REAL,
                    period_us REAL,
                    first_beat_us INTEGER,
                    beat_count INTEGER,
                    beat_model INTEGER,
                    percussion REAL,
                    bar_beats INTEGER,
                    downbeat INTEGER,
                    downbeat_confidence REAL,
                    phrase_start INTEGER,
                    phrase_confidence REAL,
                    key_tonic INTEGER,
                    key_minor INTEGER,
                    key_confidence REAL,
                    payload BLOB,
                    payload_bytes INTEGER NOT NULL DEFAULT 0,
                    updated_at INTEGER NOT NULL,
                    last_used_at INTEGER NOT NULL,
                    PRIMARY KEY (media_id, kind)
                )
                """,
                "CREATE INDEX analysis_segment_last_used ON analysis_segment(last_used_at)",
                """
                CREATE TABLE track_features (
                    media_id TEXT NOT NULL REFERENCES track(media_id) ON DELETE CASCADE,
                    scope TEXT NOT NULL,
                    analyzer_version INTEGER NOT NULL,
                    bpm REAL,
                    bpm_norm REAL,
                    beat_confidence REAL,
                    bar_beats INTEGER,
                    camelot_number INTEGER,
                    camelot_minor INTEGER,
                    key_confidence REAL,
                    loudness_median_db REAL,
                    loudness_p90_db REAL,
                    vocal_ratio REAL,
                    percussion REAL,
                    updated_at INTEGER NOT NULL,
                    PRIMARY KEY (media_id, scope)
                )
                """,
                "CREATE INDEX track_features_bpm ON track_features(scope, bpm_norm)",
                "CREATE INDEX track_features_camelot ON track_features(scope, camelot_number, camelot_minor)",
                """
                CREATE TABLE embedding (
                    media_id TEXT NOT NULL REFERENCES track(media_id) ON DELETE CASCADE,
                    model TEXT NOT NULL,
                    start_us INTEGER NOT NULL,
                    end_us INTEGER NOT NULL,
                    dim INTEGER NOT NULL,
                    dtype TEXT NOT NULL,
                    scale REAL,
                    vector BLOB NOT NULL,
                    updated_at INTEGER NOT NULL,
                    PRIMARY KEY (media_id, model, start_us)
                )
                """,
                """
                CREATE TABLE tag_score (
                    media_id TEXT NOT NULL REFERENCES track(media_id) ON DELETE CASCADE,
                    model TEXT NOT NULL,
                    label TEXT NOT NULL,
                    score REAL NOT NULL,
                    updated_at INTEGER NOT NULL,
                    PRIMARY KEY (media_id, model, label)
                )
                """,
                "CREATE INDEX tag_score_label ON tag_score(model, label, score)",
            ),
        )

        /** 速度折到 [80, 160) 里，半速、倍速的歌放在一起比 */
        fun normalizeBpm(bpm: Double): Double {
            if (bpm <= 0 || bpm.isNaN()) return bpm
            var x = bpm
            while (x < 80) x *= 2
            while (x >= 160) x /= 2
            return x
        }

        private fun features(mediaId: String, scope: String, e: Envelope, now: Long) = ContentValues().apply {
            put("media_id", mediaId)
            put("scope", scope)
            put("analyzer_version", TransitionAnalyzer.ANALYZER_VERSION)
            e.beats?.let { b ->
                put("bpm", b.bpm)
                put("bpm_norm", normalizeBpm(b.bpm))
                put("beat_confidence", b.confidence)
                put("percussion", b.grid.percussion)
                b.grid.structure?.let { put("bar_beats", it.barBeats) }
            }
            e.key?.let { k ->
                put("camelot_number", k.camelotNumber)
                put("camelot_minor", if (k.minor) 1 else 0)
                put("key_confidence", k.confidence)
            }
            // 响度只看有声音的块：太静的（< -70dB，淡入淡出、静音）不算
            val loud = e.db.filter { it.isFinite() && it > -70f }.sorted()
            if (loud.isNotEmpty()) {
                put("loudness_median_db", loud[loud.size / 2].toDouble())
                put("loudness_p90_db", loud[(loud.size * 9 / 10).coerceAtMost(loud.size - 1)].toDouble())
            }
            e.vocal?.probs?.takeIf { it.isNotEmpty() }?.let { p ->
                put("vocal_ratio", p.count { it >= 0.5f }.toDouble() / p.size)
            }
            put("updated_at", now)
        }
    }
}
