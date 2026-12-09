package expo.modules.orpheus.service

import androidx.media3.common.util.UnstableApi
import expo.modules.orpheus.service.TransitionAnalyzer.Companion.BLOCK_US
import expo.modules.orpheus.service.TransitionAnalyzer.Envelope

/**
 * 根据响度包络决定一次过渡怎么接：
 *
 * - 上一首：找到最后有声音的地方（尾部静音去掉）和自然淡出的起点，交叉的长度取自然淡出的长度，
 *   限制在 [MIN_OVERLAP_MS] 到用户设置的时长之间，并且让上一首刚好在声音结束处淡完。
 *   结尾没有淡出（戛然而止）时就只做很短的交叉。
 * - 下一首：跳过开头的静音。
 */
@UnstableApi
object TransitionPlanner {
    /**
     * @param cutMs 上一首从哪里开始淡出（媒体时间）
     * @param fadeMs 交叉多长
     * @param source analyzed 表示按分析结果，fixed 表示没有分析结果，按固定时长
     * @param audioEndMs 上一首最后有声音的地方，没有分析时为 null
     * @param naturalFadeMs 上一首自然淡出的长度，没有分析时为 null
     */
    class Plan(
        val cutMs: Long,
        val fadeMs: Long,
        val source: String,
        val audioEndMs: Long? = null,
        val naturalFadeMs: Long? = null,
    )

    fun fixed(durationMs: Long, maxFadeMs: Long) = Plan(durationMs - maxFadeMs, maxFadeMs, "fixed")

    fun planTail(tail: Envelope, durationMs: Long, maxFadeMs: Long): Plan? {
        val db = tail.db
        val loud = db.filter { !it.isNaN() && it > FLOOR_DB }.sorted()
        if (loud.isEmpty()) return null
        // 这一段里“正常响”的水平：取高分位，不受个别峰值影响
        val reference = loud[((loud.size - 1) * LOUD_PERCENTILE).toInt()]
        val silence = maxOf(reference - SILENCE_BELOW_DB, FLOOR_DB)

        val lastSound = db.indexOfLast { !it.isNaN() && it > silence }
        if (lastSound < 0) return null
        val endUs = minOf(tail.blockStartUs(lastSound + 1), tail.endUs, durationMs * 1000)

        // 用一秒左右的滑动平均看趋势，找最后一次还在正常响度附近的位置，之后就是自然淡出
        val smoothed = smooth(db, SMOOTH_BLOCKS)
        var fadeStart = lastSound
        while (fadeStart > 0 && !(smoothed[fadeStart] >= reference - FADE_DROP_DB)) fadeStart--
        val fadeStartUs = tail.blockStartUs(fadeStart) + BLOCK_US / 2
        val naturalFadeMs = ((endUs - fadeStartUs) / 1000).coerceAtLeast(0)

        val minOverlap = minOf(MIN_OVERLAP_MS, maxFadeMs)
        val overlapMs = naturalFadeMs.coerceIn(minOverlap, maxFadeMs)
        val endMs = endUs / 1000
        return Plan(
            cutMs = endMs - overlapMs,
            fadeMs = overlapMs,
            source = "analyzed",
            audioEndMs = endMs,
            naturalFadeMs = naturalFadeMs,
        )
    }

    /** 下一首从哪里开始放：跳过开头的静音，太短的静音不跳 */
    fun headStartMs(head: Envelope?): Long {
        if (head == null) return 0
        val peak = head.db.filter { !it.isNaN() }.maxOrNull() ?: return 0
        val silence = maxOf(peak - HEAD_SILENCE_BELOW_DB, HEAD_FLOOR_DB)
        val first = head.db.indexOfFirst { !it.isNaN() && it > silence }
        if (first <= 0) return 0
        val startMs = (head.blockStartUs(first) / 1000 - HEAD_MARGIN_MS).coerceAtLeast(0)
        return if (startMs < MIN_HEAD_SKIP_MS) 0 else startMs
    }

    private fun smooth(db: FloatArray, radius: Int): FloatArray = FloatArray(db.size) { i ->
        var sum = 0.0
        var n = 0
        for (j in maxOf(0, i - radius)..minOf(db.size - 1, i + radius)) {
            val v = db[j]
            sum += if (v.isNaN()) FLOOR_DB.toDouble() else maxOf(v, FLOOR_DB).toDouble()
            n++
        }
        (sum / n).toFloat()
    }

    /** 低于这个当作没有声音 */
    private const val FLOOR_DB = -65f

    private const val LOUD_PERCENTILE = 0.9

    /** 比正常响度低这么多算尾部静音 */
    private const val SILENCE_BELOW_DB = 40f

    /** 平滑后比正常响度低这么多，算进入了淡出 */
    private const val FADE_DROP_DB = 6f
    private const val SMOOTH_BLOCKS = 10

    /** 再短的过渡也至少交叉这么久，免得听起来像硬切 */
    private const val MIN_OVERLAP_MS = 1500L

    private const val HEAD_FLOOR_DB = -60f
    private const val HEAD_SILENCE_BELOW_DB = 35f

    /** 开头静音跳过时在声音前面留一点 */
    private const val HEAD_MARGIN_MS = 50L
    private const val MIN_HEAD_SKIP_MS = 300L
}
