package expo.modules.orpheus.service

import androidx.room.ColumnInfo
import androidx.room.Dao
import androidx.room.Database
import androidx.room.Entity
import androidx.room.ForeignKey
import androidx.room.Index
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.PrimaryKey
import androidx.room.Query
import androidx.room.RoomDatabase

/**
 * 分析缓存的表结构（Room）。读写都经过 [AnalysisStore]，别的地方不要直接用。
 *
 * 改表时：[AnalysisDatabase] 的 version 加一，在 `autoMigrations` 里加一条（或写手动的 Migration），
 * 编译后把 `packages/orpheus/android/schemas` 下新生成的 JSON 一起提交。
 */
@Database(
    entities = [
        TrackRow::class,
        SegmentRow::class,
        FeaturesRow::class,
        EmbeddingRow::class,
        TagScoreRow::class,
    ],
    version = 2,
    exportSchema = true,
)
abstract class AnalysisDatabase : RoomDatabase() {
    abstract fun dao(): AnalysisDao
}

/** 每首歌一行，记分析时音频的时长和格式 */
@Entity(tableName = "track")
class TrackRow(
    @ColumnInfo(name = "media_id") @PrimaryKey val mediaId: String,
    @ColumnInfo(name = "duration_ms", defaultValue = "0") val durationMs: Long,
    @ColumnInfo(name = "sample_rate") val sampleRate: Int? = null,
    @ColumnInfo(name = "channels") val channels: Int? = null,
    /** 以后用来认出“同一个 id 换了音源” */
    @ColumnInfo(name = "source_fingerprint") val sourceFingerprint: String? = null,
    @ColumnInfo(name = "created_at", defaultValue = "0") val createdAt: Long,
    @ColumnInfo(name = "last_used_at", defaultValue = "0") val lastUsedAt: Long,
)

/** 一段完整结果：[TransitionAnalyzer.Kind] 的头尾，或全曲的中间结果 [AnalysisStore.KIND_PARTIAL] */
@Entity(
    tableName = "analysis_segment",
    primaryKeys = ["media_id", "kind"],
    foreignKeys = [ForeignKey(TrackRow::class, ["media_id"], ["media_id"], onDelete = ForeignKey.CASCADE)],
    indices = [Index(value = ["last_used_at"], name = "analysis_segment_last_used")],
)
class SegmentRow(
    @ColumnInfo(name = "media_id") val mediaId: String,
    @ColumnInfo(name = "kind") val kind: String,
    @ColumnInfo(name = "analyzer_version") val analyzerVersion: Int,
    @ColumnInfo(name = "status") val status: String,
    @ColumnInfo(name = "reason") val reason: String? = null,
    @ColumnInfo(name = "attempts", defaultValue = "1") val attempts: Int = 1,
    @ColumnInfo(name = "start_us") val startUs: Long,
    @ColumnInfo(name = "end_us") val endUs: Long,
    @ColumnInfo(name = "block_us") val blockUs: Long,
    @ColumnInfo(name = "bpm") val bpm: Double? = null,
    @ColumnInfo(name = "beat_confidence") val beatConfidence: Double? = null,
    @ColumnInfo(name = "period_us") val periodUs: Double? = null,
    @ColumnInfo(name = "first_beat_us") val firstBeatUs: Long? = null,
    @ColumnInfo(name = "beat_count") val beatCount: Int? = null,
    @ColumnInfo(name = "beat_model") val beatModel: Boolean? = null,
    @ColumnInfo(name = "percussion") val percussion: Double? = null,
    @ColumnInfo(name = "bar_beats") val barBeats: Int? = null,
    @ColumnInfo(name = "downbeat") val downbeat: Int? = null,
    @ColumnInfo(name = "downbeat_confidence") val downbeatConfidence: Double? = null,
    @ColumnInfo(name = "phrase_start") val phraseStart: Int? = null,
    @ColumnInfo(name = "phrase_confidence") val phraseConfidence: Double? = null,
    @ColumnInfo(name = "key_tonic") val keyTonic: Int? = null,
    @ColumnInfo(name = "key_minor") val keyMinor: Boolean? = null,
    @ColumnInfo(name = "key_confidence") val keyConfidence: Double? = null,
    /** [AnalysisCodec] 或 [PartialAnalysis] 的编码，自己管格式版本 */
    @ColumnInfo(name = "payload", typeAffinity = ColumnInfo.BLOB) val payload: ByteArray? = null,
    @ColumnInfo(name = "payload_bytes", defaultValue = "0") val payloadBytes: Long,
    @ColumnInfo(name = "updated_at") val updatedAt: Long,
    @ColumnInfo(name = "last_used_at") val lastUsedAt: Long,
)

/** 每段一行摘要（scope 是段的 kind，以后加全曲），带索引，查询、排歌单用；不参与淘汰 */
@Entity(
    tableName = "track_features",
    primaryKeys = ["media_id", "scope"],
    foreignKeys = [ForeignKey(TrackRow::class, ["media_id"], ["media_id"], onDelete = ForeignKey.CASCADE)],
    indices = [
        Index(value = ["scope", "bpm_norm"], name = "track_features_bpm"),
        Index(value = ["scope", "camelot_number", "camelot_minor"], name = "track_features_camelot"),
    ],
)
class FeaturesRow(
    @ColumnInfo(name = "media_id") val mediaId: String,
    @ColumnInfo(name = "scope") val scope: String,
    @ColumnInfo(name = "analyzer_version") val analyzerVersion: Int,
    @ColumnInfo(name = "bpm") val bpm: Double? = null,
    /** 折到 [80, 160) 的速度，见 [AnalysisStore.normalizeBpm] */
    @ColumnInfo(name = "bpm_norm") val bpmNorm: Double? = null,
    @ColumnInfo(name = "beat_confidence") val beatConfidence: Double? = null,
    @ColumnInfo(name = "bar_beats") val barBeats: Int? = null,
    @ColumnInfo(name = "camelot_number") val camelotNumber: Int? = null,
    @ColumnInfo(name = "camelot_minor") val camelotMinor: Boolean? = null,
    @ColumnInfo(name = "key_confidence") val keyConfidence: Double? = null,
    @ColumnInfo(name = "loudness_median_db") val loudnessMedianDb: Double? = null,
    @ColumnInfo(name = "loudness_p90_db") val loudnessP90Db: Double? = null,
    @ColumnInfo(name = "vocal_ratio") val vocalRatio: Double? = null,
    @ColumnInfo(name = "percussion") val percussion: Double? = null,
    /** 整首的积分响度（BS.1770 门限），只有 FULL 有 */
    @ColumnInfo(name = "integrated_lufs") val integratedLufs: Double? = null,
    /** 开头起音：SHARP / NORMAL / SLOW（[TransitionPlanner.HeadShape]），HEAD 和 FULL 有 */
    @ColumnInfo(name = "head_shape") val headShape: String? = null,
    /** 结尾自然渐弱多长（毫秒，很短就是戛然而止），TAIL 和 FULL 有 */
    @ColumnInfo(name = "tail_fade_ms") val tailFadeMs: Long? = null,
    @ColumnInfo(name = "updated_at") val updatedAt: Long,
)

/** 给以后的 EffNet 等模型向量留的表，现在不写 */
@Entity(
    tableName = "embedding",
    primaryKeys = ["media_id", "model", "start_us"],
    foreignKeys = [ForeignKey(TrackRow::class, ["media_id"], ["media_id"], onDelete = ForeignKey.CASCADE)],
)
class EmbeddingRow(
    @ColumnInfo(name = "media_id") val mediaId: String,
    @ColumnInfo(name = "model") val model: String,
    @ColumnInfo(name = "start_us") val startUs: Long,
    @ColumnInfo(name = "end_us") val endUs: Long,
    @ColumnInfo(name = "dim") val dim: Int,
    /** f32 / f16 / i8（i8 时配 [scale]） */
    @ColumnInfo(name = "dtype") val dtype: String,
    @ColumnInfo(name = "scale") val scale: Double? = null,
    @ColumnInfo(name = "vector", typeAffinity = ColumnInfo.BLOB) val vector: ByteArray,
    @ColumnInfo(name = "updated_at") val updatedAt: Long,
)

/** 给以后的分类分数（风格、情绪等）留的表，现在不写 */
@Entity(
    tableName = "tag_score",
    primaryKeys = ["media_id", "model", "label"],
    foreignKeys = [ForeignKey(TrackRow::class, ["media_id"], ["media_id"], onDelete = ForeignKey.CASCADE)],
    indices = [Index(value = ["model", "label", "score"], name = "tag_score_label")],
)
class TagScoreRow(
    @ColumnInfo(name = "media_id") val mediaId: String,
    @ColumnInfo(name = "model") val model: String,
    @ColumnInfo(name = "label") val label: String,
    @ColumnInfo(name = "score") val score: Double,
    @ColumnInfo(name = "updated_at") val updatedAt: Long,
)

class StoredVector(
    @ColumnInfo(name = "media_id") val mediaId: String,
    @ColumnInfo(name = "vector", typeAffinity = ColumnInfo.BLOB) val vector: ByteArray,
)

class StoredPayload(
    @ColumnInfo(name = "payload") val payload: ByteArray?,
    @ColumnInfo(name = "analyzer_version") val analyzerVersion: Int,
    @ColumnInfo(name = "duration_ms") val durationMs: Long,
)

class StoredSegmentInfo(
    @ColumnInfo(name = "analyzer_version") val analyzerVersion: Int,
    @ColumnInfo(name = "duration_ms") val durationMs: Long,
    @ColumnInfo(name = "has_payload") val hasPayload: Boolean,
)

class SegmentSize(
    @ColumnInfo(name = "media_id") val mediaId: String,
    @ColumnInfo(name = "kind") val kind: String,
    @ColumnInfo(name = "payload_bytes") val payloadBytes: Long,
    @ColumnInfo(name = "last_used_at") val lastUsedAt: Long,
)

class EmbeddingSize(
    @ColumnInfo(name = "media_id") val mediaId: String,
    @ColumnInfo(name = "model") val model: String,
    @ColumnInfo(name = "start_us") val startUs: Long,
    @ColumnInfo(name = "bytes") val bytes: Long,
    @ColumnInfo(name = "updated_at") val updatedAt: Long,
)

class KindStats(
    @ColumnInfo(name = "kind") val kind: String,
    @ColumnInfo(name = "segment_count") val count: Long,
    @ColumnInfo(name = "total_bytes") val bytes: Long,
    @ColumnInfo(name = "current_count") val current: Long,
)

/** 全是同步方法：只在 [AnalysisStore] 自己的 IO 线程上调用 */
@Dao
interface AnalysisDao {
    @Query(
        "SELECT s.payload, s.analyzer_version, t.duration_ms FROM analysis_segment s " +
            "JOIN track t ON t.media_id = s.media_id WHERE s.media_id = :mediaId AND s.kind = :kind AND s.status = :status",
    )
    fun payload(mediaId: String, kind: String, status: String): StoredPayload?

    @Query(
        "SELECT s.analyzer_version, t.duration_ms, s.payload IS NOT NULL AS has_payload FROM analysis_segment s " +
            "JOIN track t ON t.media_id = s.media_id WHERE s.media_id = :mediaId AND s.kind = :kind AND s.status = :status",
    )
    fun segmentInfo(mediaId: String, kind: String, status: String): StoredSegmentInfo?

    @Query("UPDATE track SET last_used_at = :now WHERE media_id = :mediaId")
    fun touchTrack(mediaId: String, now: Long)

    @Query("UPDATE analysis_segment SET last_used_at = :now WHERE media_id = :mediaId AND kind = :kind")
    fun touchSegment(mediaId: String, kind: String, now: Long)

    /** 时长 ≤ 0（开头分析不知道时长）时不覆盖已有的；返回改了几行 */
    @Query(
        "UPDATE track SET last_used_at = :now, " +
            "duration_ms = CASE WHEN :durationMs > 0 THEN :durationMs ELSE duration_ms END WHERE media_id = :mediaId",
    )
    fun updateTrack(mediaId: String, durationMs: Long, now: Long): Int

    @Insert(onConflict = OnConflictStrategy.IGNORE)
    fun insertTrack(track: TrackRow)

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    fun putSegment(segment: SegmentRow)

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    fun putFeatures(features: FeaturesRow)

    @Query("SELECT COALESCE(SUM(payload_bytes), 0) FROM analysis_segment")
    fun detailBytes(): Long

    @Query("SELECT media_id, kind, payload_bytes, last_used_at FROM analysis_segment ORDER BY last_used_at ASC")
    fun segmentsByAge(): List<SegmentSize>

    @Query("DELETE FROM analysis_segment WHERE media_id = :mediaId AND kind = :kind")
    fun deleteSegment(mediaId: String, kind: String)

    @Query("DELETE FROM analysis_segment WHERE analyzer_version != :version")
    fun deleteStaleSegments(version: Int): Int

    @Query("SELECT COUNT(*) FROM track")
    fun trackCount(): Long

    @Query("SELECT COUNT(*) FROM track_features")
    fun featuresCount(): Long

    @Query("SELECT * FROM track_features WHERE media_id = :mediaId AND scope = :scope")
    fun features(mediaId: String, scope: String): FeaturesRow?

    @Query(
        "SELECT kind, COUNT(*) AS segment_count, COALESCE(SUM(payload_bytes), 0) AS total_bytes, " +
            "SUM(CASE WHEN analyzer_version = :version THEN 1 ELSE 0 END) AS current_count FROM analysis_segment GROUP BY kind",
    )
    fun kindStats(version: Int): List<KindStats>

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    fun putEmbedding(row: EmbeddingRow)

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    fun putTagScores(rows: List<TagScoreRow>)

    @Query("DELETE FROM tag_score WHERE media_id = :mediaId AND model = :model")
    fun deleteTagScores(mediaId: String, model: String)

    @Query("SELECT COUNT(*) FROM embedding")
    fun embeddingCount(): Long

    @Query("SELECT COUNT(*) FROM tag_score")
    fun tagScoreCount(): Long

    @Query("SELECT media_id, vector FROM embedding WHERE model = :model AND dtype = :dtype AND start_us = :startUs")
    fun vectors(model: String, dtype: String, startUs: Long): List<StoredVector>

    @Query(
        "SELECT media_id, vector FROM embedding WHERE media_id = :mediaId AND model = :model AND dtype = :dtype " +
            "AND start_us = :startUs LIMIT 1",
    )
    fun vector(mediaId: String, model: String, dtype: String, startUs: Long): StoredVector?

    @Query("SELECT label, score FROM tag_score WHERE media_id = :mediaId AND model = :model ORDER BY score DESC LIMIT :limit")
    fun topTags(mediaId: String, model: String, limit: Int): List<TagScore>

    @Query("SELECT COALESCE(SUM(length(vector)), 0) FROM embedding")
    fun embeddingBytes(): Long

    @Query("DELETE FROM embedding WHERE model NOT IN (:models)")
    fun deleteEmbeddingsExcept(models: List<String>): Int

    @Query("DELETE FROM embedding WHERE model IN (:models) AND start_us >= 0")
    fun deleteWindowRowsForModels(models: List<String>): Int

    @Query("DELETE FROM tag_score WHERE model NOT IN (:models)")
    fun deleteTagScoresExcept(models: List<String>): Int

    @Query(
        "SELECT e.media_id, e.model, e.start_us, length(e.vector) AS bytes, e.updated_at FROM embedding e " +
            "WHERE e.start_us >= 0 AND EXISTS (" +
            "SELECT 1 FROM analysis_segment s WHERE s.media_id = e.media_id AND s.kind = 'FULL' AND s.analyzer_version = :version" +
            ") ORDER BY e.updated_at ASC",
    )
    fun redundantWindowEmbeddings(version: Int): List<EmbeddingSize>

    @Query(
        "SELECT e.media_id, e.model, e.start_us, length(e.vector) AS bytes, e.updated_at FROM embedding e " +
            "JOIN track t ON t.media_id = e.media_id WHERE e.start_us = -1 ORDER BY t.last_used_at ASC",
    )
    fun fullEmbeddingsByTrackAge(): List<EmbeddingSize>

    @Query("DELETE FROM embedding WHERE media_id = :mediaId AND model = :model AND start_us = :startUs")
    fun deleteEmbedding(mediaId: String, model: String, startUs: Long)
}

class TagScore(
    @ColumnInfo(name = "label") val label: String,
    @ColumnInfo(name = "score") val score: Double,
)
