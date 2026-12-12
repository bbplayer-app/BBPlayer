package expo.modules.orpheus.service

import kotlin.math.abs
import kotlin.math.log10
import kotlin.math.max
import kotlin.math.min
import kotlin.math.pow
import kotlin.math.sqrt

/**
 * 把一次候选过渡解析成 [FeatureSchema] 的 37 维向量。
 *
 * 只依赖已经解码好的 [Envelope] 和可选的整曲语义数据；不读数据库、不做 Android IO，
 * 因此离线 bench 和手机上可以调用同一个实现。
 */
object TransitionFeatureResolver {
    private const val FLOOR_DB = -70.0
    private const val WINDOW_STEP_US = 50_000L
    private const val EDGE_SEC = 4.0

    /**
     * 一侧的输入。HEAD/TAIL 的 Envelope 始终可用；[lufs] 只有 FULL 有；
     * [effnet] 和 [tags] 只有两侧都有 FULL 时才应该传入。
     */
    class SideProfile(
        val envelope: Envelope? = null,
        val lufs: Double? = null,
        val effnet: FloatArray? = null,
        val tags: Map<String, Double> = emptyMap(),
    )

    fun resolve(
        plan: TransitionPlanner.Plan,
        tail: SideProfile,
        head: SideProfile,
    ): DoubleArray {
        val f = FeatureSchema.blank()
        val mode = plan.mode

        f[FeatureSchema.IS_BEAT_MIX] = bool(mode == TransitionPlanner.Mode.BEAT_MIX)
        f[FeatureSchema.IS_ECHO_OUT] = bool(mode == TransitionPlanner.Mode.ECHO_OUT)
        f[FeatureSchema.IS_FADE_THEN_CUT] = bool(mode == TransitionPlanner.Mode.FADE_THEN_CUT)
        f[FeatureSchema.IS_CROSSFADE] = bool(mode == TransitionPlanner.Mode.CROSSFADE)
        f[FeatureSchema.IS_HARD_CUT] = bool(mode == TransitionPlanner.Mode.HARD_CUT)
        f[FeatureSchema.IS_FADE_IN] = bool(mode == TransitionPlanner.Mode.FADE_IN)

        val overlap = overlapWindow(plan)
        val speed = if (plan.mode == TransitionPlanner.Mode.BEAT_MIX) plan.auxSpeed.coerceAtLeast(0.1) else 1.0
        val overlapSec = overlap?.let { (it.second - it.first).coerceAtLeast(0) / 1000.0 / speed } ?: 0.0
        f[FeatureSchema.OVERLAP_SEC] = overlapSec
        f[FeatureSchema.OVERLAP_BEATS] = plan.mixBeats?.toDouble() ?: Double.NaN
        f[FeatureSchema.STRETCH_RATIO_ABS] = abs(plan.auxSpeed - 1.0)
        f[FeatureSchema.IS_OCTAVE_FOLDED] = bool(plan.halved != null)

        val audioEndMs = plan.audioEndMs
        f[FeatureSchema.CUT_OUTRO_SEC] = if (audioEndMs == null) {
            Double.NaN
        } else {
            val used = plan.cutMs + plan.outHoldMs + (plan.outFadeMs * speed).toLong()
            (audioEndMs - used).coerceAtLeast(0) / 1000.0
        }
        f[FeatureSchema.CUT_INTRO_SEC] = plan.inStartMs.coerceAtLeast(0) / 1000.0

        val tailVocal = tail.envelope?.vocal
        val headVocal = head.envelope?.vocal
        if (overlap == null) {
            // 没有重叠窗口时，重叠时长和能量鼓包的真实值就是 0，而不是“缺失”。
            // 均值没有窗口可统计，仍保留为 NaN，避免被模型读成“交接时完全没人声”。
            f[FeatureSchema.WIN_VOCAL_OVERLAP_SEC] = 0.0
            f[FeatureSchema.WIN_VOCAL_A_MEAN] = Double.NaN
            f[FeatureSchema.WIN_VOCAL_B_MEAN] = Double.NaN
            f[FeatureSchema.WIN_ENERGY_BUMP_DB] = 0.0
        } else {
            val from = overlap.first
            val to = overlap.second
            val aMean = meanVocal(tailVocal, (plan.cutMs + from) * 1000, (plan.cutMs + to) * 1000)
            val bFrom = bMediaMs(plan, from, speed)
            val bTo = bMediaMs(plan, to, speed)
            val bMean = meanVocal(headVocal, bFrom * 1000, bTo * 1000)
            f[FeatureSchema.WIN_VOCAL_A_MEAN] = aMean ?: Double.NaN
            f[FeatureSchema.WIN_VOCAL_B_MEAN] = bMean ?: Double.NaN
            f[FeatureSchema.WIN_VOCAL_OVERLAP_SEC] = if (tailVocal != null && headVocal != null) {
                overlapVocal(
                    tailVocal,
                    headVocal,
                    (plan.cutMs + from) * 1000,
                    bFrom * 1000,
                    ((to - from) / speed).toLong(),
                ) ?: Double.NaN
            } else {
                Double.NaN
            }
            f[FeatureSchema.WIN_ENERGY_BUMP_DB] = energyBump(plan, tail.envelope, head.envelope, from, to, speed)
                ?: Double.NaN
        }

        val aEdge = medianDb(tail.envelope, plan.cutMs - EDGE_SEC * 1000, plan.cutMs.toDouble())
        val bEdge = medianDb(head.envelope, plan.inStartMs.toDouble(), plan.inStartMs + EDGE_SEC * 1000)
        f[FeatureSchema.WIN_LOUD_JUMP_ABS_DB] =
            if (aEdge != null && bEdge != null) abs(bEdge - aEdge) else Double.NaN

        // 对拍候选是按拍点直接摆好的，残差为 0；其他模式记录为了对齐把入口挪了多远
        f[FeatureSchema.GRID_ALIGN_ERR_MS] = plan.beats?.let {
            if (plan.mode == TransitionPlanner.Mode.BEAT_MIX) 0.0 else abs(it.shiftMs).toDouble()
        } ?: Double.NaN
        f[FeatureSchema.IS_PHRASE_ALIGNED] = if (plan.beats == null) {
            Double.NaN
        } else {
            bool(plan.tailGrid != null && plan.headGrid != null && plan.tailGrid != "beat" && plan.headGrid != "beat")
        }

        val tailBpm = tail.envelope?.beats?.bpm
        val headBpm = head.envelope?.beats?.bpm
        val ratio = foldRatio(tailBpm, headBpm)
        f[FeatureSchema.BPM_MEAN] =
            if (tailBpm != null && headBpm != null && ratio != null) (tailBpm + headBpm * ratio) / 2 else Double.NaN
        f[FeatureSchema.BPM_DIFF_PCT] =
            if (tailBpm != null && headBpm != null && ratio != null) abs(headBpm * ratio / tailBpm - 1.0) * 100 else Double.NaN

        val tailConf = tail.envelope?.beats?.confidence
        val headConf = head.envelope?.beats?.confidence
        f[FeatureSchema.BEAT_CONF_MIN] =
            if (tailConf != null && headConf != null) min(tailConf, headConf) else Double.NaN

        val tailBar = tail.envelope?.beats?.grid?.structure?.barBeats
        val headBar = head.envelope?.beats?.grid?.structure?.barBeats
        f[FeatureSchema.BAR_MATCH] =
            if (tailBar != null && headBar != null) bool(tailBar == headBar) else Double.NaN

        val tailKey = tail.envelope?.key
        val headKey = head.envelope?.key
        f[FeatureSchema.CAMELOT_DIST] =
            if (tailKey != null && headKey != null) camelotDistance(tailKey, headKey) else Double.NaN
        f[FeatureSchema.KEY_CONF_MIN] =
            if (tailKey != null && headKey != null) min(tailKey.confidence, headKey.confidence) else Double.NaN

        f[FeatureSchema.A_TAIL_FADE_SEC] =
            plan.naturalFadeMs?.let { it / 1000.0 } ?: Double.NaN
        f[FeatureSchema.B_HEAD_IS_SHARP] = when (TransitionPlanner.head(head.envelope)?.shape) {
            null -> Double.NaN
            TransitionPlanner.HeadShape.SHARP -> 1.0
            else -> 0.0
        }

        f[FeatureSchema.A_PERC] = finiteOrNaN(tail.envelope?.beats?.grid?.percussion)
        f[FeatureSchema.B_PERC] = finiteOrNaN(head.envelope?.beats?.grid?.percussion)
        f[FeatureSchema.MACRO_LOUD_DIFF_ABS_DB] = macroLoudDiff(tail, head)

        f[FeatureSchema.EFFNET_COSINE_SIM] =
            if (tail.effnet != null && head.effnet != null) cosine(tail.effnet, head.effnet) else Double.NaN
        f[FeatureSchema.TAG_WEIGHTED_JACCARD] = weightedJaccard(tail.tags, head.tags)
        f[FeatureSchema.GENRE_ELEC_MIN] = genreExtreme(tail.tags, head.tags, "electronic", min = true)
        f[FeatureSchema.GENRE_ROCK_MAX] = genreExtreme(tail.tags, head.tags, "rock", min = false)
        f[FeatureSchema.GENRE_BALLAD_MAX] = balladMax(tail.tags, head.tags)

        f[FeatureSchema.A_BLOCK_MS] = tail.envelope?.blockUs?.takeIf { it > 0 }?.let { it / 1000.0 } ?: Double.NaN
        f[FeatureSchema.B_BLOCK_MS] = head.envelope?.blockUs?.takeIf { it > 0 }?.let { it / 1000.0 } ?: Double.NaN

        return FeatureSchema.check(f)
    }

    private fun bool(value: Boolean): Double = if (value) 1.0 else 0.0

    private fun finiteOrNaN(value: Double?): Double =
        if (value != null && value.isFinite()) value else Double.NaN

    private fun overlapWindow(plan: TransitionPlanner.Plan): Pair<Long, Long>? {
        val start = max(0L, plan.inOffsetMs)
        val outEnd = plan.outHoldMs + plan.outFadeMs
        val inEnd = plan.inOffsetMs + plan.inFadeMs
        val end = min(outEnd, inEnd)
        return if (end > start) start to end else null
    }

    /** B 歌在重叠窗 [fromMs]（相对切点）时播到的媒体时间。跟对拍时的变速一致 */
    private fun bMediaMs(plan: TransitionPlanner.Plan, fromMs: Long, speed: Double): Long =
        plan.inStartMs + ((fromMs - plan.inOffsetMs) / speed).toLong()

    private fun blockIndex(env: Envelope, mediaMs: Double): Int? {
        if (env.blockUs <= 0) return null
        val i = ((mediaMs * 1000 - env.startUs) / env.blockUs).toInt()
        return i.takeIf { it in env.db.indices }
    }

    private fun medianDb(env: Envelope?, fromMs: Double, toMs: Double): Double? {
        if (env == null || toMs <= fromMs) return null
        val first = blockIndex(env, fromMs) ?: return null
        val last = blockIndex(env, toMs) ?: return null
        val values = (first..last).mapNotNull { i ->
            env.db.getOrNull(i)?.takeIf { it.isFinite() && it > FLOOR_DB }?.toDouble()
        }.sorted()
        return values.getOrNull((values.size - 1) / 2)
    }

    private fun meanPowerDb(env: Envelope?, fromMs: Double, toMs: Double): Double? {
        if (env == null || toMs <= fromMs) return null
        val first = blockIndex(env, fromMs) ?: return null
        val last = blockIndex(env, toMs) ?: return null
        var sum = 0.0
        var n = 0
        for (i in first..last) {
            val v = env.db.getOrNull(i) ?: continue
            if (!v.isFinite()) continue
            sum += 10.0.pow(v / 10.0)
            n++
        }
        return if (n == 0) null else 10 * log10(sum / n)
    }

    private fun loudP90(env: Envelope?): Double? {
        val values = env?.db?.asSequence()
            ?.filter { it.isFinite() && it > FLOOR_DB }
            ?.map { it.toDouble() }
            ?.sorted()
            ?.toList()
            ?: return null
        return values.getOrNull(((values.size - 1) * 0.9).toInt())
    }

    private fun macroLoudDiff(tail: SideProfile, head: SideProfile): Double {
        if (tail.lufs != null && head.lufs != null) return abs(head.lufs - tail.lufs)
        val a = loudP90(tail.envelope)
        val b = loudP90(head.envelope)
        return if (a != null && b != null) abs(b - a) else Double.NaN
    }

    private fun meanVocal(curve: VocalCurve?, fromUs: Long, toUs: Long): Double? {
        if (curve == null || toUs <= fromUs) return null
        var sum = 0.0
        var n = 0
        var t = fromUs
        while (t <= toUs) {
            curve.at(t)?.let {
                sum += it
                n++
            }
            t += WINDOW_STEP_US
        }
        return if (n == 0) null else sum / n
    }

    private fun overlapVocal(
        tail: VocalCurve,
        head: VocalCurve,
        tailFromUs: Long,
        headFromUs: Long,
        durationMs: Long,
    ): Double? {
        if (durationMs <= 0) return null
        var sum = 0.0
        var n = 0
        var offset = 0L
        while (offset <= durationMs * 1000) {
            val a = tail.at(tailFromUs + offset)
            val b = head.at(headFromUs + offset)
            if (a != null && b != null) {
                sum += a * b
                n++
            }
            offset += WINDOW_STEP_US
        }
        return if (n == 0) null else sum * WINDOW_STEP_US / 1_000_000.0
    }

    private fun energyBump(
        plan: TransitionPlanner.Plan,
        tail: Envelope?,
        head: Envelope?,
        fromMs: Long,
        toMs: Long,
        speed: Double,
    ): Double? {
        if (tail == null || head == null || toMs <= fromMs) return null
        var peak = 0.0
        var n = 0
        var t = fromMs
        while (t <= toMs) {
            val a = blockValue(tail, (plan.cutMs + t).toDouble())
            val b = blockValue(head, bMediaMs(plan, t, speed).toDouble())
            if (a != null && b != null) {
                peak = max(peak, 10.0.pow(a / 10.0) + 10.0.pow(b / 10.0))
                n++
            }
            t += WINDOW_STEP_US / 1000
        }
        if (n == 0 || peak <= 0.0) return null
        val aRef = meanPowerDb(tail, plan.cutMs - EDGE_SEC * 1000, plan.cutMs.toDouble())
        val bRef = meanPowerDb(head, plan.inStartMs.toDouble(), plan.inStartMs + EDGE_SEC * 1000)
        val ref = listOfNotNull(aRef, bRef).maxOrNull() ?: return null
        return 10 * log10(peak) - ref
    }

    private fun blockValue(env: Envelope, mediaMs: Double): Double? {
        val i = blockIndex(env, mediaMs) ?: return null
        return env.db.getOrNull(i)?.takeIf { it.isFinite() }?.toDouble()
    }

    private fun foldRatio(tailBpm: Double?, headBpm: Double?): Double? {
        if (tailBpm == null || headBpm == null || tailBpm <= 0 || headBpm <= 0) return null
        return listOf(0.5, 1.0, 2.0).minByOrNull { abs(headBpm * it / tailBpm - 1.0) }
    }

    private fun camelotDistance(a: KeyDetector.Key, b: KeyDetector.Key): Double {
        val d = abs(a.camelotNumber - b.camelotNumber)
        return (min(d, 12 - d) + if (a.minor != b.minor) 1 else 0).toDouble()
    }

    private fun cosine(a: FloatArray, b: FloatArray): Double {
        if (a.size != b.size || a.isEmpty()) return Double.NaN
        var dot = 0.0
        var aa = 0.0
        var bb = 0.0
        for (i in a.indices) {
            dot += a[i] * b[i]
            aa += a[i] * a[i]
            bb += b[i] * b[i]
        }
        return if (aa <= 0 || bb <= 0) Double.NaN else dot / (sqrt(aa) * sqrt(bb))
    }

    private fun weightedJaccard(a: Map<String, Double>, b: Map<String, Double>): Double {
        if (a.isEmpty() || b.isEmpty()) return Double.NaN
        val keys = a.keys + b.keys
        var mins = 0.0
        var maxs = 0.0
        for (k in keys) {
            val x = a[k] ?: 0.0
            val y = b[k] ?: 0.0
            mins += min(x, y)
            maxs += max(x, y)
        }
        return if (maxs <= 0) Double.NaN else mins / maxs
    }

    private fun genreExtreme(
        a: Map<String, Double>,
        b: Map<String, Double>,
        root: String,
        min: Boolean,
    ): Double {
        if (a.isEmpty() || b.isEmpty()) return Double.NaN
        fun score(tags: Map<String, Double>): Double? =
            tags.filterKeys { it.substringBefore("---").equals(root, ignoreCase = true) }
                .values.maxOrNull()
        val x = score(a) ?: return Double.NaN
        val y = score(b) ?: return Double.NaN
        return if (min) min(x, y) else max(x, y)
    }

    private fun balladMax(a: Map<String, Double>, b: Map<String, Double>): Double {
        if (a.isEmpty() || b.isEmpty()) return Double.NaN
        fun score(tags: Map<String, Double>): Double? =
            tags.filterKeys { label ->
                val sub = label.substringAfter("---", label)
                sub.contains("Ballad", ignoreCase = true) ||
                    sub.contains("Acoustic", ignoreCase = true) ||
                    sub.contains("Classical", ignoreCase = true)
            }.values.maxOrNull()
        val x = score(a) ?: return Double.NaN
        val y = score(b) ?: return Double.NaN
        return max(x, y)
    }
}
