package expo.modules.orpheus.service

import expo.modules.orpheus.mixer.MixTarget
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
        "program" to plan.automation?.let { program ->
            mapOf(
                "delayMs" to program.delayUs.takeIf {
                    program.lanes.any { lane -> lane.target == MixTarget.DELAY_SEND }
                }?.div(1000.0),
                "tailMs" to program.tailUs / 1000.0,
                "lanes" to program.lanes.map { lane ->
                    mapOf(
                        "side" to lane.side.name.lowercase(),
                        "target" to lane.target.name.lowercase(),
                        "points" to lane.points.map { point ->
                            mapOf("ms" to point.us / 1000.0, "value" to point.value.toDouble())
                        },
                    )
                },
            )
        },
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
        "wash" to plan.wash,
        "washBeforeMs" to if (plan.wash) TransitionPlanner.WASH_BEFORE_MS.toDouble() else null,
        "washAfterMs" to if (plan.wash) TransitionPlanner.WASH_AFTER_MS.toDouble() else null,
        // 上一首变速时倍率从 1 连续变到 auxSpeed 用的时长（实际听到的时间）
        "auxRampMs" to if (plan.auxSpeed != 1.0) CrossfadeController.TEMPO_RAMP_MS.toDouble() else null,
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

    /**
     * 节拍网格。[halved] 为 true 时发按一半速度的网格（[TransitionPlanner.Plan.halved]），
     * 和对拍实际用的一致；小节信息在减半后不可信，不发
     */
    fun beats(raw: Beats?, halved: Boolean = false): Map<String, Any?>? {
        raw ?: return null
        val b = if (halved) raw.halved() else raw
        val structure = b.grid.structure?.takeIf { it.downbeatConfidence >= TransitionPlanner.MIN_DOWNBEAT_CONFIDENCE }
        return mapOf(
            "firstBeatMs" to b.firstBeatUs / 1000.0,
            "periodMs" to b.periodUs / 1000,
            "bpm" to b.bpm,
            "count" to b.count,
            "downbeatMs" to downbeatUs(b)?.let { it / 1000 },
            "barBeats" to structure?.barBeats,
            "confidence" to b.confidence,
            "halved" to halved,
        )
    }

}
