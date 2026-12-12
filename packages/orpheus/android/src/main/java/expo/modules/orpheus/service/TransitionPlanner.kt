package expo.modules.orpheus.service

import androidx.media3.common.util.UnstableApi
import expo.modules.orpheus.service.TransitionAnalyzer.Envelope
import kotlin.math.log10
import kotlin.math.pow

/**
 * 根据两首歌的响度包络决定一次过渡怎么接。
 *
 * 上一首的结尾：找到最后有声音的地方（尾部静音去掉）和自然淡出的起点。淡出够长算「渐弱」，否则算「戛然而止」。
 *
 * 下一首的开头：跳过开头的静音，再量起音（从有声到接近正常响度用了多久）和第一秒有多响，
 * 分成猛起（[HeadShape.SHARP]）、普通、渐起（[HeadShape.SLOW]）。
 *
 * 两头组合起来选 [Mode]：
 *
 * | 上一首 | 下一首 | 方式 |
 * |---|---|---|
 * | 渐弱 | 猛起 | [Mode.FADE_THEN_CUT]：上一首照常淡出，下一首在它声音结束时满音量进，第一拍不被淡入抹平 |
 * | 戛然而止 | 猛起 | [Mode.HARD_CUT]：去掉两边静音后直接接上，只有极短的交叉防爆音 |
 * | 戛然而止 | 渐起 | [Mode.FADE_IN]：上一首原样放完，下一首在它最后一段下面淡入 |
 * | 其他 | | [Mode.CROSSFADE]：等功率交叉 |
 */
@UnstableApi
object TransitionPlanner {
    enum class Mode { CROSSFADE, FADE_THEN_CUT, HARD_CUT, FADE_IN }

    enum class HeadShape { SHARP, NORMAL, SLOW }

    /**
     * 下一首开头的分析结果。
     *
     * @param startMs 从哪里开始放（跳过开头静音）
     * @param attackMs 从有声到接近正常响度用了多久
     * @param firstSecondDb 第一秒的平均响度比正常响度低多少（负数）
     */
    class Head(val startMs: Long, val shape: HeadShape, val attackMs: Long, val firstSecondDb: Float)

    /**
     * 时间都是上一首的媒体时间，或者从切点算起的时长。
     *
     * @param cutMs 从哪里开始交给辅助播放器
     * @param outHoldMs 上一首接过去之后先保持原音量多久
     * @param outFadeMs 上一首随后淡出多长
     * @param inOffsetMs 下一首在切点之后多久进来
     * @param inFadeMs 下一首淡入多长，0 是直接满音量
     * @param source analyzed 表示按分析结果，fixed 表示没有分析结果，按固定时长
     * @param audioEndMs 上一首最后有声音的地方，没有分析时为 null
     * @param naturalFadeMs 上一首自然淡出的长度，没有分析时为 null
     */
    class Plan(
        val cutMs: Long,
        val outHoldMs: Long,
        val outFadeMs: Long,
        val inOffsetMs: Long,
        val inFadeMs: Long,
        val mode: Mode,
        val source: String,
        val audioEndMs: Long? = null,
        val naturalFadeMs: Long? = null,
    ) {
        /** 上一首从切点到放完一共多长 */
        val outTotalMs: Long get() = outHoldMs + outFadeMs
    }

    fun fixed(durationMs: Long, maxFadeMs: Long) = Plan(
        cutMs = durationMs - maxFadeMs,
        outHoldMs = 0,
        outFadeMs = maxFadeMs,
        inOffsetMs = 0,
        inFadeMs = maxFadeMs,
        mode = Mode.CROSSFADE,
        source = "fixed",
    )

    /** [head] 为 null 表示下一首还没分析出来，按普通开头处理 */
    fun plan(tail: Envelope, durationMs: Long, maxFadeMs: Long, head: Head?): Plan? {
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
        val radius = (TAIL_SMOOTH_US / tail.blockUs).toInt()
        val smoothed = smooth(db, radius)
        var fadeStart = lastSound
        while (fadeStart > 0 && !(smoothed[fadeStart] >= reference - FADE_DROP_DB)) fadeStart--
        val fadeStartUs = tail.blockStartUs(fadeStart) + tail.blockUs / 2
        val naturalFadeMs = ((endUs - fadeStartUs) / 1000).coerceAtLeast(0)
        val endMs = endUs / 1000

        val tailAbrupt = naturalFadeMs < ABRUPT_TAIL_MS
        val minOverlap = minOf(MIN_OVERLAP_MS, maxFadeMs)
        val shape = head?.shape ?: HeadShape.NORMAL
        val base = { cut: Long, hold: Long, fade: Long, inOffset: Long, inFade: Long, mode: Mode ->
            Plan(cut, hold, fade, inOffset, inFade, mode, "analyzed", endMs, naturalFadeMs)
        }
        return when {
            !tailAbrupt && shape == HeadShape.SHARP -> {
                val fade = naturalFadeMs.coerceIn(minOverlap, maxFadeMs)
                base(endMs - fade, 0, fade, fade, MICRO_FADE_MS, Mode.FADE_THEN_CUT)
            }

            tailAbrupt && shape == HeadShape.SHARP ->
                // 提前一点接过去，给主播放器切到下一首留出时间；上一首这段保持原样，到结尾才极短地收掉
                base(endMs - HARD_CUT_LEAD_MS, HARD_CUT_LEAD_MS - MICRO_FADE_MS, MICRO_FADE_MS, HARD_CUT_LEAD_MS, MICRO_FADE_MS, Mode.HARD_CUT)

            tailAbrupt && shape == HeadShape.SLOW && head != null -> {
                val overlap = head.attackMs.coerceIn(minOverlap, maxFadeMs)
                val outFade = minOf(ABRUPT_OUT_FADE_MS, overlap)
                base(endMs - overlap, overlap - outFade, outFade, 0, overlap, Mode.FADE_IN)
            }

            else -> {
                val overlap = naturalFadeMs.coerceIn(minOverlap, maxFadeMs)
                base(endMs - overlap, 0, overlap, 0, overlap, Mode.CROSSFADE)
            }
        }
    }

    /** 分析下一首的开头：从哪里开始放，起音快慢 */
    fun head(head: Envelope?): Head? {
        if (head == null) return null
        val db = head.db
        val peak = db.filter { !it.isNaN() }.maxOrNull() ?: return null
        val silence = maxOf(peak - HEAD_SILENCE_BELOW_DB, HEAD_FLOOR_DB)
        val first = db.indexOfFirst { !it.isNaN() && it > silence }
        if (first < 0) return null
        val blockMs = head.blockUs / 1000.0
        val startMs = (head.blockStartUs(first) / 1000 - HEAD_MARGIN_MS).coerceAtLeast(0)
            .let { if (it < MIN_HEAD_SKIP_MS) 0 else it }

        // 正常响度从平滑后的曲线上取，和量起音用的是同一条曲线；单个 10ms 块受鼓点影响太大
        val smoothed = smooth(db, (HEAD_SMOOTH_US / head.blockUs).toInt())
        val body = (first until smoothed.size).map { smoothed[it] }.filter { it > silence }.sorted()
        if (body.isEmpty()) return null
        val reference = body[((body.size - 1) * LOUD_PERCENTILE).toInt()]

        val reached = (first until smoothed.size).firstOrNull { smoothed[it] >= reference - ATTACK_DROP_DB }
        val attackMs = ((reached ?: smoothed.size) - first) * blockMs

        // 第一秒按能量平均，不按 dB 平均，免得几块静音把它拉得很低
        val firstSecondEnd = minOf(db.size, first + (1_000_000L / head.blockUs).toInt())
        var power = 0.0
        var n = 0
        for (i in first until firstSecondEnd) {
            power += if (db[i].isNaN()) 0.0 else 10.0.pow(db[i] / 10.0)
            n++
        }
        val firstSecondDb = (10 * log10(power / maxOf(n, 1) + 1e-12)).toFloat() - reference

        val shape = when {
            attackMs <= SHARP_ATTACK_MS && firstSecondDb >= SHARP_FIRST_SECOND_DB -> HeadShape.SHARP
            attackMs >= SLOW_ATTACK_MS || firstSecondDb < SLOW_FIRST_SECOND_DB -> HeadShape.SLOW
            else -> HeadShape.NORMAL
        }
        return Head(startMs, shape, attackMs.toLong(), firstSecondDb)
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
    private const val TAIL_SMOOTH_US = 500_000L

    /** 自然淡出短于这个算戛然而止 */
    private const val ABRUPT_TAIL_MS = 1000L

    /** 再短的交叉也至少这么久，免得听起来像硬切（硬切和淡出后进入除外） */
    private const val MIN_OVERLAP_MS = 1500L

    /** 两首直接接上时防爆音的极短交叉 */
    private const val MICRO_FADE_MS = 10L

    /** 硬切时提前多久交给辅助播放器：主播放器切到下一首要一点时间，下一首先到就等着，到点准时进 */
    private const val HARD_CUT_LEAD_MS = 500L

    /** 戛然而止的上一首在结尾收掉的时长 */
    private const val ABRUPT_OUT_FADE_MS = 50L

    private const val HEAD_FLOOR_DB = -60f
    private const val HEAD_SILENCE_BELOW_DB = 35f

    /** 开头静音跳过时在声音前面留一点 */
    private const val HEAD_MARGIN_MS = 50L
    private const val MIN_HEAD_SKIP_MS = 300L

    /** 量起音用的平滑半径（前后各这么长） */
    private const val HEAD_SMOOTH_US = 20_000L

    /** 平滑后到正常响度以下这么多以内，算起音完成 */
    private const val ATTACK_DROP_DB = 6f

    private const val SHARP_ATTACK_MS = 150.0
    private const val SHARP_FIRST_SECOND_DB = -8f
    private const val SLOW_ATTACK_MS = 1000.0
    private const val SLOW_FIRST_SECOND_DB = -15f
}
