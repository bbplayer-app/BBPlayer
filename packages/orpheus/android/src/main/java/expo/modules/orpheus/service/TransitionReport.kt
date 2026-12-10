package expo.modules.orpheus.service

import kotlin.math.abs
import kotlin.math.log10
import kotlin.math.pow

/**
 * 把过渡计划和节拍分析整理成发给 JS 的数据（界面上的过渡徽章、包络图和背景跟拍用）。
 *
 * 时间都是毫秒；上一首的时间是它的媒体时间，下一首的时间是下一首的媒体时间。
 */
object TransitionReport {
    /** 包络发给界面的时间分辨率 */
    private const val ENVELOPE_STEP_US = 100_000L

    /** 没数据的块按这个响度发 */
    private const val SILENT_DB = -90.0

    /** 头尾两段的速度差在这个范围内才试着连成整首的网格 */
    private const val LINK_TEMPO_TOLERANCE = 0.004

    /** 连起来以后的周期和两段各自测出来的差不能超过这个比例 */
    private const val LINK_PERIOD_TOLERANCE = 0.0015

    private const val BAR_BEATS = 4

    fun plan(plan: TransitionPlanner.Plan): Map<String, Any?> = mapOf(
        "mode" to plan.mode.name.lowercase(),
        "source" to plan.source,
        "beatSkip" to plan.beatSkip,
        "cutMs" to plan.cutMs.toDouble(),
        "outHoldMs" to plan.outHoldMs.toDouble(),
        "outFadeMs" to plan.outFadeMs.toDouble(),
        "inOffsetMs" to plan.inOffsetMs.toDouble(),
        "inFadeMs" to plan.inFadeMs.toDouble(),
        "inStartMs" to plan.inStartMs.toDouble(),
        "bassSwapMs" to plan.bassSwapMs?.toDouble(),
        "mixBeats" to plan.mixBeats,
        "auxSpeed" to plan.auxSpeed,
        "tempoDiffPct" to plan.beats?.tempoDiffPct,
        "tailGrid" to plan.tailGrid,
        "headGrid" to plan.headGrid,
    )

    /** 包络降到 [ENVELOPE_STEP_US] 一个点（按能量平均），{ startMs, stepMs, db[] } */
    fun envelope(env: TransitionAnalyzer.Envelope?): Map<String, Any?>? {
        env ?: return null
        val per = (ENVELOPE_STEP_US / env.blockUs).toInt().coerceAtLeast(1)
        val n = (env.db.size + per - 1) / per
        val out = ArrayList<Double>(n)
        for (i in 0 until n) {
            var sum = 0.0
            var count = 0
            for (j in i * per until minOf(env.db.size, (i + 1) * per)) {
                val d = env.db[j]
                if (!d.isNaN()) {
                    sum += 10.0.pow(d / 10.0)
                    count++
                }
            }
            val db = if (count == 0) SILENT_DB else (10 * log10(sum / count + 1e-12)).coerceAtLeast(SILENT_DB)
            out.add(Math.round(db * 10) / 10.0)
        }
        return mapOf(
            "startMs" to env.startUs / 1000.0,
            "stepMs" to (env.blockUs * per) / 1000.0,
            "db" to out,
        )
    }

    /** 一段节拍网格：{ fromMs, toMs, firstBeatMs, periodMs, downbeatMs?, confidence, percussion, density[] } */
    private fun segment(
        b: TransitionAnalyzer.Beats,
        fromUs: Double,
        toUs: Double,
        periodUs: Double = b.periodUs,
        downbeatUs: Double? = downbeatUs(b),
    ): Map<String, Any?> = mapOf(
        "fromMs" to fromUs / 1000,
        "toMs" to toUs / 1000,
        "firstBeatMs" to b.firstBeatUs / 1000.0,
        "periodMs" to periodUs / 1000,
        "downbeatMs" to downbeatUs?.let { it / 1000 },
        "confidence" to b.confidence,
        "percussion" to b.grid.percussion,
        // 每拍的编曲密度（dB，0 是这段里最满的水平），第 i 个对应 firstBeatMs + i * periodMs
        "density" to (b.grid.structure?.density?.map { Math.round(it * 10) / 10.0 } ?: emptyList<Double>()),
    )

    private fun downbeatUs(b: TransitionAnalyzer.Beats): Double? {
        val s = b.grid.structure ?: return null
        if (s.downbeatConfidence < TransitionPlanner.MIN_DOWNBEAT_CONFIDENCE) return null
        return b.firstBeatUs + s.downbeat * b.periodUs
    }

    fun beats(b: TransitionAnalyzer.Beats?): Map<String, Any?>? {
        b ?: return null
        return mapOf(
            "firstBeatMs" to b.firstBeatUs / 1000.0,
            "periodMs" to b.periodUs / 1000,
            "count" to b.count,
            "downbeatMs" to downbeatUs(b)?.let { it / 1000 },
            "confidence" to b.confidence,
        )
    }

    /**
     * 当前这首的节拍网格，背景跟拍用。只分析了开头和结尾各 30 秒：
     * 两段速度一致、按开头的网格数到结尾正好落在结尾的拍子上时，认为全曲速度恒定，连成一段覆盖整首；
     * 否则只给两段各自的范围，中间不跟拍。
     */
    fun beatGrid(
        trackId: String,
        head: TransitionAnalyzer.Envelope?,
        tail: TransitionAnalyzer.Envelope?,
        durationMs: Long,
    ): Map<String, Any?> {
        val h = head?.beats?.takeIf { it.confidence >= TransitionPlanner.MIN_BEAT_CONFIDENCE }
        val t = tail?.beats?.takeIf { it.confidence >= TransitionPlanner.MIN_BEAT_CONFIDENCE }
        val durationUs = durationMs * 1000.0
        val segments = ArrayList<Map<String, Any?>>()
        var linked = false
        if (h != null && t != null && abs(t.periodUs / h.periodUs - 1) < LINK_TEMPO_TOLERANCE) {
            val n = Math.round((t.firstBeatUs - h.firstBeatUs) / h.periodUs)
            if (n > 0) {
                val period = (t.firstBeatUs - h.firstBeatUs).toDouble() / n
                if (abs(period / h.periodUs - 1) < LINK_PERIOD_TOLERANCE &&
                    abs(period / t.periodUs - 1) < LINK_PERIOD_TOLERANCE
                ) {
                    linked = true
                    // 小节首拍取更可信的一段，换算到连起来的网格上
                    val hs = h.grid.structure
                    val ts = t.grid.structure
                    val headDb = hs?.takeIf { it.downbeatConfidence >= TransitionPlanner.MIN_DOWNBEAT_CONFIDENCE }
                    val tailDb = ts?.takeIf { it.downbeatConfidence >= TransitionPlanner.MIN_DOWNBEAT_CONFIDENCE }
                    val downbeatIndex = when {
                        headDb != null && (tailDb == null || headDb.downbeatConfidence >= tailDb.downbeatConfidence) ->
                            headDb.downbeat.toLong()
                        tailDb != null -> n + tailDb.downbeat
                        else -> null
                    }
                    val downbeat = downbeatIndex?.let { h.firstBeatUs + Math.floorMod(it, BAR_BEATS.toLong()) * period }
                    segments += segment(h, 0.0, durationUs, period, downbeat) + mapOf(
                        // 结尾那段的密度从第 n 拍开始
                        "tailDensityFromBeat" to n,
                        "tailDensity" to (ts?.density?.map { Math.round(it * 10) / 10.0 } ?: emptyList<Double>()),
                    )
                }
            }
        }
        if (!linked) {
            h?.let { segments += segment(it, 0.0, it.firstBeatUs + it.count * it.periodUs) }
            t?.let { segments += segment(it, t.firstBeatUs - t.periodUs / 2, durationUs) }
        }
        return mapOf(
            "trackId" to trackId,
            "linked" to linked,
            "segments" to segments,
        )
    }

}
