package expo.modules.orpheus.service

import android.content.Context
import android.os.Handler
import android.os.Looper
import androidx.room.Room
import expo.modules.bbplayernative.telemetry.NativeLog
import expo.modules.orpheus.telemetry.LogTags
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlin.math.abs

/**
 * 分析结果的磁盘缓存（原生侧自己的 SQLite，用 Room，表结构见 [AnalysisDatabase]；和 JS 侧的数据库无关）。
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
    private val appContext = context.applicationContext
    private val io = Executors.newSingleThreadExecutor { r -> Thread(r, "orpheus-analysis-store") }
    private val main = Handler(Looper.getMainLooper())

    /** 第一次用到时才打开（在 IO 线程上） */
    private val database: AnalysisDatabase by lazy {
        Room.databaseBuilder(appContext, AnalysisDatabase::class.java, DB_NAME)
            // 只是缓存：降级（装回旧版本）时整个重建，不写反向迁移
            .fallbackToDestructiveMigrationOnDowngrade(dropAllTables = true)
            // 只是缓存，结构变了直接重建（重新分析就行），不写迁移
            .fallbackToDestructiveMigration(dropAllTables = true)
            .build()
    }
    private val dao: AnalysisDao get() = database.dao()

    @Volatile private var closed = false

    /** 写入以后累计的明细字节，超过一定量再检查一次是否要淘汰 */
    private var bytesSinceEvict = 0L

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
        val row = dao.payload(mediaId, kind, STATUS_OK) ?: return null
        if (row.analyzerVersion != TransitionAnalyzer.ANALYZER_VERSION) return null
        if (kind == TransitionAnalyzer.Kind.TAIL.name &&
            (durationMs <= 0 || abs(row.durationMs - durationMs) > DURATION_TOLERANCE_MS)
        ) {
            return null
        }
        val payload = row.payload ?: return null
        val envelope = runCatching { AnalysisCodec.decode(payload) }
            .onFailure { NativeLog.warning(LogTags.AUDIO, "analysis_store.decode_failed", error = it) }
            .getOrNull() ?: return null
        val now = System.currentTimeMillis()
        database.runInTransaction {
            dao.touchTrack(mediaId, now)
            dao.touchSegment(mediaId, kind, now)
        }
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

    /**
     * 读全曲分析的中间结果（阻塞，只在全曲分析线程上调用）。没有、版本不对、解不开都给 null；时长由调用方比对。
     */
    fun loadPartial(mediaId: String): PartialAnalysis? {
        if (closed) return null
        return runCatching {
            io.submit<PartialAnalysis?> {
                val row = dao.payload(mediaId, KIND_PARTIAL, STATUS_OK) ?: return@submit null
                if (row.analyzerVersion != TransitionAnalyzer.ANALYZER_VERSION) return@submit null
                val payload = row.payload ?: return@submit null
                val partial = runCatching { PartialAnalysis.decode(payload) }
                    .onFailure { NativeLog.warning(LogTags.AUDIO, "analysis_store.decode_failed", error = it) }
                    .getOrNull() ?: return@submit null
                dao.touchSegment(mediaId, KIND_PARTIAL, System.currentTimeMillis())
                partial
            }.get(IO_WAIT_SECONDS, TimeUnit.SECONDS)
        }.onFailure { NativeLog.warning(LogTags.AUDIO, "analysis_store.read_failed", error = it) }
            .getOrNull()
    }

    /**
     * 存全曲分析的中间结果（异步，不等），覆盖旧的。[embedding]、[styles] 是目前听过部分的平均，
     * 写进 embedding 表（scope FULL）和 tag_score 表。
     */
    fun savePartial(
        mediaId: String,
        durationMs: Long,
        payload: ByteArray,
        embedding: FloatArray? = null,
        styles: FloatArray? = null,
    ) {
        if (closed) return
        io.execute {
            runCatching {
                val now = System.currentTimeMillis()
                database.runInTransaction {
                    upsertTrack(mediaId, durationMs, now)
                    dao.putSegment(
                        SegmentRow(
                            mediaId = mediaId,
                            kind = KIND_PARTIAL,
                            analyzerVersion = TransitionAnalyzer.ANALYZER_VERSION,
                            status = STATUS_OK,
                            startUs = 0L,
                            endUs = durationMs * 1000,
                            blockUs = PartialAnalysis.BLOCK_US,
                            payload = payload,
                            payloadBytes = payload.size.toLong(),
                            updatedAt = now,
                            lastUsedAt = now,
                        ),
                    )
                    putEffnet(mediaId, SCOPE_FULL, 0L, durationMs * 1000, embedding, styles, now)
                }
                afterWrite(payload.size)
            }.onFailure { NativeLog.warning(LogTags.AUDIO, "analysis_store.write_failed", error = it) }
        }
    }

    /** 开头分析不知道时长（≤ 0）：不覆盖结尾分析存下的 */
    private fun upsertTrack(mediaId: String, durationMs: Long, now: Long) {
        if (dao.updateTrack(mediaId, durationMs, now) == 0) {
            dao.insertTrack(TrackRow(mediaId = mediaId, durationMs = durationMs.coerceAtLeast(0), createdAt = now, lastUsedAt = now))
        }
    }

    /**
     * 全曲分析晋升：写一行 FULL 段（只有网格、调性这些列，明细留在 PARTIAL 里）和 FULL 特征。
     */
    fun saveFull(mediaId: String, durationMs: Long, summary: FullTrackSummary.Summary) {
        if (closed) return
        io.execute {
            runCatching {
                saveSync(
                    mediaId,
                    KIND_FULL,
                    durationMs,
                    summary.envelope,
                    payload = null,
                    extra = {
                        // 整首没听到开头、结尾的话，用头尾分析各自的结果
                        val head = summary.headShape ?: dao.features(mediaId, TransitionAnalyzer.Kind.HEAD.name)?.headShape
                        val tail = summary.tailFadeMs ?: dao.features(mediaId, TransitionAnalyzer.Kind.TAIL.name)?.tailFadeMs
                        it.copyWith(summary.integratedLufs, head, tail)
                    },
                )
            }.onFailure { NativeLog.warning(LogTags.AUDIO, "analysis_store.save_full_failed", error = it) }
        }
    }

    private fun saveSync(
        mediaId: String,
        kind: String,
        durationMs: Long,
        e: Envelope,
        payload: ByteArray?,
        extra: (FeaturesRow) -> FeaturesRow = { it },
    ) {
        val now = System.currentTimeMillis()
        val b = e.beats
        val st = b?.grid?.structure
        val k = e.key
        database.runInTransaction {
            upsertTrack(mediaId, durationMs, now)
            dao.putSegment(
                SegmentRow(
                    mediaId = mediaId,
                    kind = kind,
                    analyzerVersion = TransitionAnalyzer.ANALYZER_VERSION,
                    status = STATUS_OK,
                    startUs = e.startUs,
                    endUs = e.endUs,
                    blockUs = e.blockUs,
                    bpm = b?.bpm,
                    beatConfidence = b?.confidence,
                    periodUs = b?.periodUs,
                    firstBeatUs = b?.firstBeatUs,
                    beatCount = b?.count,
                    beatModel = b?.grid?.model,
                    percussion = b?.grid?.percussion,
                    barBeats = st?.barBeats,
                    downbeat = st?.downbeat,
                    downbeatConfidence = st?.downbeatConfidence,
                    phraseStart = st?.phraseStart,
                    phraseConfidence = st?.phraseConfidence,
                    keyTonic = k?.tonic,
                    keyMinor = k?.minor,
                    keyConfidence = k?.confidence,
                    payload = payload,
                    payloadBytes = payload?.size?.toLong() ?: 0L,
                    updatedAt = now,
                    lastUsedAt = now,
                ),
            )
            dao.putFeatures(extra(features(mediaId, kind, e, now)))
            e.vocal?.let { putEffnet(mediaId, kind, e.startUs, e.endUs, it.embedding, it.styles, now) }
        }
        afterWrite(payload?.size ?: 0)
    }

    /** 一段的 EffNet 平均 embedding 和风格分数；风格只留够高的几类进 tag_score（全曲的才写），完整向量也存一份 */
    private fun putEffnet(
        mediaId: String,
        scope: String,
        startUs: Long,
        endUs: Long,
        embedding: FloatArray?,
        styles: FloatArray?,
        now: Long,
    ) {
        if (embedding != null) {
            dao.putEmbedding(vectorRow(mediaId, "$MODEL_EFFNET/$scope", startUs, endUs, embedding, now))
        }
        if (styles != null) {
            dao.putEmbedding(vectorRow(mediaId, "$MODEL_STYLES/$scope", startUs, endUs, styles, now))
            if (scope == SCOPE_FULL) {
                val labels = styleLabels()
                dao.deleteTagScores(mediaId, MODEL_STYLES)
                val rows = styles.indices
                    .filter { styles[it] >= TAG_MIN_SCORE && it < labels.size }
                    .sortedByDescending { styles[it] }
                    .take(TAG_MAX_COUNT)
                    .map { TagScoreRow(mediaId, MODEL_STYLES, labels[it], styles[it].toDouble(), now) }
                if (rows.isNotEmpty()) dao.putTagScores(rows)
            }
        }
    }

    private var styleLabelsCache: List<String>? = null

    private fun styleLabels(): List<String> = styleLabelsCache ?: runCatching {
        appContext.assets.open(STYLE_LABELS_ASSET).bufferedReader().use { r -> r.readLines().filter { it.isNotBlank() } }
    }.getOrElse { emptyList() }.also { styleLabelsCache = it }

    /**
     * 和 [mediaId] 听起来最像的歌（整首 embedding 的余弦相似度，从高到低）。阻塞，调用方放在 IO 协程里。
     * 这首还没有整首 embedding 时给空表。
     */
    fun similar(mediaId: String, limit: Int): List<Pair<String, Double>> = io.submit<List<Pair<String, Double>>> {
        val model = "$MODEL_EFFNET/$SCOPE_FULL"
        val self = dao.vector(mediaId, model, DTYPE_F32)?.let { unit(decodeF32(it.vector)) } ?: return@submit emptyList()
        dao.vectors(model, DTYPE_F32)
            .asSequence()
            .filter { it.mediaId != mediaId }
            .mapNotNull { row ->
                val v = unit(decodeF32(row.vector))
                if (v.size != self.size) null else row.mediaId to dot(self, v)
            }
            .sortedByDescending { it.second }
            .take(limit)
            .toList()
    }.get()

    /** 整首的摘要（晋升过的才有） */
    fun fullFeatures(mediaId: String): FeaturesRow? = io.submit<FeaturesRow?> { dao.features(mediaId, SCOPE_FULL) }.get()

    /** 整首的风格前几名（标签, 分数） */
    fun topStyles(mediaId: String, limit: Int): List<Pair<String, Double>> = io.submit<List<Pair<String, Double>>> {
        dao.topTags(mediaId, MODEL_STYLES, limit).map { it.label to it.score }
    }.get()

    private fun afterWrite(bytes: Int) {
        bytesSinceEvict += bytes
        if (bytesSinceEvict > EVICT_CHECK_BYTES) {
            bytesSinceEvict = 0
            evict()
        }
    }

    /** 明细超过上限时删掉最久没用的，直到降到上限的 90%；摘要（track、track_features）留着 */
    private fun evict() {
        val total = dao.detailBytes()
        if (total <= detailCapBytes) return
        var toFree = total - detailCapBytes * 9 / 10
        val victims = ArrayList<SegmentSize>()
        for (row in dao.segmentsByAge()) {
            if (toFree <= 0) break
            victims.add(row)
            toFree -= row.payloadBytes
        }
        database.runInTransaction {
            for (v in victims) dao.deleteSegment(v.mediaId, v.kind)
        }
        NativeLog.info(
            LogTags.AUDIO,
            "analysis_store.evicted",
            mapOf("store.segments" to victims.size, "store.total_bytes" to total, "store.cap_bytes" to detailCapBytes),
        )
    }

    /** 调试用统计（阻塞，调用方放在 IO 协程里） */
    fun stats(): Map<String, Any?> = io.submit<Map<String, Any?>> {
        val out = LinkedHashMap<String, Any?>()
        out["tracks"] = dao.trackCount()
        out["segments"] = dao.kindStats(TransitionAnalyzer.ANALYZER_VERSION).associate {
            it.kind to mapOf("count" to it.count, "bytes" to it.bytes, "current" to it.current)
        }
        out["features"] = dao.featuresCount()
        out["embeddings"] = dao.embeddingCount()
        out["tagScores"] = dao.tagScoreCount()
        out["detailBytes"] = dao.detailBytes()
        out["detailCapBytes"] = detailCapBytes
        out["fileBytes"] = databaseFileBytes()
        out["analyzerVersion"] = TransitionAnalyzer.ANALYZER_VERSION
        out["schemaVersion"] = database.openHelper.readableDatabase.version
        out
    }.get()

    /** 清空全部（阻塞） */
    fun clear() {
        // clearAllTables 自己处理外键顺序，事务外调用时顺带 VACUUM
        io.submit { database.clearAllTables() }.get()
    }

    fun close() {
        closed = true
        io.execute { runCatching { if (database.isOpen) database.close() } }
        io.shutdown()
    }

    private fun databaseFileBytes(): Long {
        val f = appContext.getDatabasePath(DB_NAME)
        return listOf(f, java.io.File(f.path + "-wal"), java.io.File(f.path + "-shm")).sumOf { if (it.exists()) it.length() else 0L }
    }

    companion object {
        const val DB_NAME = "orpheus_analysis.db"
        const val DEFAULT_DETAIL_CAP_BYTES = 64L * 1024 * 1024
        private const val EVICT_CHECK_BYTES = 512L * 1024
        private const val DURATION_TOLERANCE_MS = 1000L
        private const val STATUS_OK = "OK"

        /** embedding / tag_score 的 model 列：模型名/段（TAIL、HEAD、FULL） */
        const val MODEL_EFFNET = "discogs-effnet"
        const val MODEL_STYLES = "discogs-styles"
        const val SCOPE_FULL = "FULL"
        private const val DTYPE_F32 = "f32"
        private const val STYLE_LABELS_ASSET = "discogs_styles.txt"
        private const val TAG_MIN_SCORE = 0.05f
        private const val TAG_MAX_COUNT = 12

        private fun vectorRow(mediaId: String, model: String, startUs: Long, endUs: Long, v: FloatArray, now: Long): EmbeddingRow {
            val buf = java.nio.ByteBuffer.allocate(v.size * 4).order(java.nio.ByteOrder.LITTLE_ENDIAN)
            buf.asFloatBuffer().put(v)
            return EmbeddingRow(mediaId, model, startUs, endUs, v.size, DTYPE_F32, null, buf.array(), now)
        }

        private fun decodeF32(bytes: ByteArray): FloatArray {
            val out = FloatArray(bytes.size / 4)
            java.nio.ByteBuffer.wrap(bytes).order(java.nio.ByteOrder.LITTLE_ENDIAN).asFloatBuffer().get(out)
            return out
        }

        private fun unit(v: FloatArray): FloatArray {
            var n = 0.0
            for (x in v) n += x * x
            val k = if (n > 0) (1 / kotlin.math.sqrt(n)).toFloat() else 0f
            return FloatArray(v.size) { v[it] * k }
        }

        private fun dot(a: FloatArray, b: FloatArray): Double {
            var s = 0.0
            for (i in a.indices) s += a[i] * b[i]
            return s
        }

        /** 全曲流式分析的中间结果，见 [PartialAnalysis] */
        const val KIND_PARTIAL = "PARTIAL"
        const val KIND_FULL = "FULL"
        private const val IO_WAIT_SECONDS = 5L

        /** 速度折到 [80, 160) 里，半速、倍速的歌放在一起比 */
        fun normalizeBpm(bpm: Double): Double {
            if (bpm <= 0 || bpm.isNaN()) return bpm
            var x = bpm
            while (x < 80) x *= 2
            while (x >= 160) x /= 2
            return x
        }

        private fun FeaturesRow.copyWith(lufs: Double?, head: String?, tailFade: Long?) = FeaturesRow(
            mediaId = mediaId, scope = scope, analyzerVersion = analyzerVersion, bpm = bpm, bpmNorm = bpmNorm,
            beatConfidence = beatConfidence, barBeats = barBeats, camelotNumber = camelotNumber, camelotMinor = camelotMinor,
            keyConfidence = keyConfidence, loudnessMedianDb = loudnessMedianDb, loudnessP90Db = loudnessP90Db,
            vocalRatio = vocalRatio, percussion = percussion, integratedLufs = lufs, headShape = head, tailFadeMs = tailFade,
            updatedAt = updatedAt,
        )

        private fun features(mediaId: String, scope: String, e: Envelope, now: Long): FeaturesRow {
            val b = e.beats
            val k = e.key
            // 响度只看有声音的块：太静的（< -70dB，淡入淡出、静音）不算
            val loud = e.db.filter { it.isFinite() && it > -70f }.sorted()
            return FeaturesRow(
                mediaId = mediaId,
                scope = scope,
                analyzerVersion = TransitionAnalyzer.ANALYZER_VERSION,
                bpm = b?.bpm,
                bpmNorm = b?.let { normalizeBpm(it.bpm) },
                beatConfidence = b?.confidence,
                barBeats = b?.grid?.structure?.barBeats,
                camelotNumber = k?.camelotNumber,
                camelotMinor = k?.minor,
                keyConfidence = k?.confidence,
                loudnessMedianDb = loud.takeIf { it.isNotEmpty() }?.let { it[it.size / 2].toDouble() },
                loudnessP90Db = loud.takeIf { it.isNotEmpty() }?.let { it[(it.size * 9 / 10).coerceAtMost(it.size - 1)].toDouble() },
                vocalRatio = e.vocal?.probs?.filter { it.isFinite() }?.takeIf { it.isNotEmpty() }?.let { p -> p.count { it >= 0.5f }.toDouble() / p.size },
                percussion = b?.grid?.percussion?.takeIf { it.isFinite() },
                headShape = if (scope == TransitionAnalyzer.Kind.HEAD.name) runCatching { TransitionPlanner.head(e)?.shape?.name }.getOrNull() else null,
                tailFadeMs = if (scope == TransitionAnalyzer.Kind.TAIL.name) {
                    runCatching { TransitionPlanner.tailShape(e)?.let { (it.audioEndUs - it.fadeStartUs) / 1000 } }.getOrNull()
                } else {
                    null
                },
                updatedAt = now,
            )
        }
    }
}
