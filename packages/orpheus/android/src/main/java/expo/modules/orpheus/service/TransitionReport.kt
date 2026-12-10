package expo.modules.orpheus.service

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
        "halved" to plan.halved,
        "cost" to plan.cost,
        "vocalClash" to plan.vocalClash,
        "echoDelayMs" to plan.echoDelayMs?.toDouble(),
        "echoSkip" to plan.echoSkip,
        "echoVocal" to plan.echoVocal,
        "echoBackMs" to plan.echoBackMs?.toDouble(),
    )

    /** 包络降到 [ENVELOPE_STEP_US] 一个点（按能量平均），{ startMs, stepMs, db[] } */
    fun envelope(env: Envelope?): Map<String, Any?>? {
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

    private fun downbeatUs(b: Beats): Double? {
        val s = b.grid.structure ?: return null
        if (s.downbeatConfidence < TransitionPlanner.MIN_DOWNBEAT_CONFIDENCE) return null
        return b.firstBeatUs + s.downbeat * b.periodUs
    }

    fun beats(b: Beats?): Map<String, Any?>? {
        b ?: return null
        return mapOf(
            "firstBeatMs" to b.firstBeatUs / 1000.0,
            "periodMs" to b.periodUs / 1000,
            "count" to b.count,
            "downbeatMs" to downbeatUs(b)?.let { it / 1000 },
            "confidence" to b.confidence,
        )
    }

}
