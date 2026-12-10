package expo.modules.orpheus.service

import androidx.media3.common.util.UnstableApi
import expo.modules.orpheus.service.TransitionAnalyzer.Beats
import expo.modules.orpheus.service.TransitionAnalyzer.Envelope
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.log10
import kotlin.math.pow
import kotlin.math.roundToLong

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
 *
 * 两首都有清楚的节拍、速度差在 [MAX_STRETCH] 以内时（超过 [MAX_TEMPO_DIFF] 就让上一首变速对上），[alignBeats] 改成 [Mode.BEAT_MIX]：
 * 像 DJ 那样在上一首渐弱之前、两首都满音量时对着拍子交接，交接点换低音；做不了时退回只把下一首进来的时间挪到拍子上。
 * 能认出小节和乐句时，交接对在乐句（16 拍）或小节上：上一首最后一个完整乐句和下一首第一个乐句叠在一起。
 * 两首在交接那段都很满（人声、主要乐器都在）时不做，叠在一起只会糊。
 */
@UnstableApi
object TransitionPlanner {
    enum class Mode { CROSSFADE, FADE_THEN_CUT, HARD_CUT, FADE_IN, BEAT_MIX }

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
     * @param inStartMs 下一首从它的哪个位置开始放（跳过开头静音）
     * @param beats 对上拍时的结果，没对拍时为 null
     * @param beatSkip 没对拍的原因
     * @param auxSpeed 接过去之后辅助播放器把上一首变到多少倍速（不变调），让它的拍速跟下一首一致；1 表示不变速。
     *   [Mode.BEAT_MIX] 时 [outHoldMs]、[inOffsetMs]、[bassSwapMs] 是上一首的媒体时间（相对切点），
     *   [outFadeMs]、[inFadeMs] 是实际听到的时长
     */
    data class Plan(
        val cutMs: Long,
        val outHoldMs: Long,
        val outFadeMs: Long,
        val inOffsetMs: Long,
        val inFadeMs: Long,
        val mode: Mode,
        val source: String,
        val audioEndMs: Long? = null,
        val naturalFadeMs: Long? = null,
        val inStartMs: Long = 0,
        val beats: BeatMatch? = null,
        val beatSkip: String? = null,
        val bassSwapMs: Long? = null,
        val mixBeats: Int? = null,
        val auxSpeed: Double = 1.0,
        /** 交接对齐到什么上：上一首/下一首各一个（phrase、half_phrase、bar、beat） */
        val tailGrid: String? = null,
        val headGrid: String? = null,
        /** 交接那段两首的编曲密度（中频响度相对这段里响的部分，dB） */
        val tailDensityDb: Double? = null,
        val headDensityDb: Double? = null,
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

    /**
     * 对拍的结果。
     *
     * @param shiftMs 下一首进来的时间比按响度定的晚了多少（负数是提前）
     * @param tempoDiffPct 两首速度差（2 倍关系算同一速度）
     * @param tailBeatMs 下一首的拍子对上的是上一首的哪一拍（上一首的媒体时间）
     * @param headBeatMs 对上的是下一首的哪一拍（下一首的媒体时间）
     */
    class BeatMatch(val shiftMs: Long, val tempoDiffPct: Double, val tailBeatMs: Long, val headBeatMs: Long)

    /** 上一首结尾的形态：最后有声音的地方，以及自然渐弱从哪开始（都是媒体时间） */
    class TailShape(val audioEndUs: Long, val fadeStartUs: Long)

    fun tailShape(tail: Envelope, durationMs: Long = Long.MAX_VALUE / 1000): TailShape? {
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
        val fadeStartUs = minOf(tail.blockStartUs(fadeStart) + tail.blockUs / 2, endUs)
        return TailShape(endUs, fadeStartUs)
    }

    /** [head] 为 null 表示下一首还没分析出来，按普通开头处理 */
    fun plan(tail: Envelope, durationMs: Long, maxFadeMs: Long, head: Head?): Plan? {
        val ending = tailShape(tail, durationMs) ?: return null
        val endUs = ending.audioEndUs
        val naturalFadeMs = ((endUs - ending.fadeStartUs) / 1000).coerceAtLeast(0)
        val endMs = endUs / 1000

        val tailAbrupt = naturalFadeMs < ABRUPT_TAIL_MS
        val minOverlap = minOf(MIN_OVERLAP_MS, maxFadeMs)
        val shape = head?.shape ?: HeadShape.NORMAL
        val base = { cut: Long, hold: Long, fade: Long, inOffset: Long, inFade: Long, mode: Mode ->
            Plan(cut, hold, fade, inOffset, inFade, mode, "analyzed", endMs, naturalFadeMs, head?.startMs ?: 0)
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

    /**
     * 把下一首进来的时间挪到拍子上：下一首的某一拍正好落在上一首的某一拍上。
     *
     * 下一首照样从 [Plan.inStartMs] 开始放（前奏不丢），只挪它进来的时间，最多挪半拍左右。
     * 交叉淡化选交叉中间附近的那拍对齐，速度有一点差时两边误差各摊一半；
     * 淡出后进入和硬切选下一首的第一拍，对在上一首结束附近的那拍上，让节奏接着走。
     * 交叉过长时，两首速度的微小差异会累积成听得出的错拍，所以按速度差缩短交叉。
     */
    /**
     * @param tailKey 上一首结尾的调性、[headKey] 下一首开头的调性，都有把握又不和谐时不做长对拍
     *   （两首长时间叠在一起会打架），只试短的
     */
    fun alignBeats(
        plan: Plan,
        tail: Beats?,
        next: Beats?,
        tailKey: KeyDetector.Key? = null,
        headKey: KeyDetector.Key? = null,
    ): Plan {
        if (plan.source != "analyzed") return plan
        if (tail == null || next == null) return plan.copy(beatSkip = "no_beats")
        if (tail.confidence < MIN_BEAT_CONFIDENCE || next.confidence < MIN_BEAT_CONFIDENCE) {
            return plan.copy(beatSkip = "low_confidence")
        }
        // 没有鼓的慢歌（钢琴弹唱、清唱）拍子常被认成两倍快。只有认出来的速度偏快、
        // 一半也说得通时才拿鼓点判断；速度本来就不快的，鼓不明显也照样对拍
        if (suspectDoubled(tail) || suspectDoubled(next)) {
            return plan.copy(beatSkip = "no_drums")
        }
        val ratio = listOf(0.5, 1.0, 2.0).minBy { abs(next.bpm * it / tail.bpm - 1) }
        val diff = abs(next.bpm * ratio / tail.bpm - 1)
        if (diff > MAX_STRETCH) return plan.copy(beatSkip = "tempo_diff")
        // 先试不变速的长交接；速度对不上时让上一首变速对上，再不行退到短交接
        val matched = next.bpm * ratio / tail.bpm
        val skips = ArrayList<String>()
        if (keyClash(tailKey, headKey)) {
            skips.add("key_clash")
        } else {
            beatMix(plan, tail, next, ratio, MIX_BEATS_LONG, 1.0, skips)?.let { return it }
            if (diff > MIN_STRETCH) beatMix(plan, tail, next, ratio, MIX_BEATS_LONG, matched, skips)?.let { return it }
        }
        beatMix(plan, tail, next, ratio, MIX_BEATS_SHORT, 1.0, skips)?.let { return it }
        val mixSkip = skips.lastOrNull()?.let { "mix_$it" }
        if (diff > MAX_TEMPO_DIFF) return plan.copy(beatSkip = mixSkip ?: "tempo_diff")
        if (plan.mode == Mode.FADE_IN) return plan.copy(beatSkip = "mode")

        var p = plan.copy(beatSkip = mixSkip)
        if (p.mode == Mode.CROSSFADE && diff > 0) {
            // 两头错开的时间不超过 MAX_DRIFT_MS：从中间对齐，每边最多累积 overlap/2 * diff
            val limit = (2 * MAX_DRIFT_MS / diff).toLong().coerceAtLeast(MIN_ALIGNED_OVERLAP_MS)
            if (p.outFadeMs > limit) {
                val cut = p.cutMs + (p.outFadeMs - limit)
                p = p.copy(cutMs = cut, outFadeMs = limit, inFadeMs = limit)
            }
        }

        val h = p.inStartMs * 1000.0
        val entry = (p.cutMs + p.inOffsetMs) * 1000.0
        // 下一首对哪一拍：交叉选淡入中间附近的，其他选开头后的第一拍
        val headAnchor = if (p.mode == Mode.CROSSFADE) h + p.inFadeMs * 1000.0 / 2 else h - BEAT_SLACK_US
        val j = if (p.mode == Mode.CROSSFADE) {
            Math.round((headAnchor - next.firstBeatUs) / next.periodUs).toDouble()
        } else {
            ceil((headAnchor - next.firstBeatUs) / next.periodUs)
        }
        val headBeat = next.firstBeatUs + j * next.periodUs
        val d = headBeat - h
        // 不挪时下一首这拍落在上一首的什么位置，取最近的上一首的拍子
        val k = Math.round((entry + d - tail.firstBeatUs) / tail.periodUs).toDouble()
        var newEntry = tail.firstBeatUs + k * tail.periodUs - d
        // 硬切要给主播放器留出切歌的时间，太早就对下一拍
        val minEntry = (p.cutMs + MIN_ENTRY_LEAD_MS) * 1000.0
        var tailBeat = tail.firstBeatUs + k * tail.periodUs
        while (p.mode != Mode.CROSSFADE && newEntry < minEntry) {
            newEntry += tail.periodUs
            tailBeat += tail.periodUs
        }
        val shiftMs = ((newEntry - entry) / 1000).roundToLong()
        val match = BeatMatch(shiftMs, diff * 100, (tailBeat / 1000).roundToLong(), (headBeat / 1000).roundToLong())
        return when (p.mode) {
            Mode.CROSSFADE -> {
                // 上一首的淡出和下一首的淡入一起挪，保持对称；切点提前一点，让下一首先到、在混音器里等着准时进
                val e = (newEntry / 1000).roundToLong()
                val cut = minOf(p.cutMs, e - CROSSFADE_ENTRY_LEAD_MS)
                p.copy(cutMs = cut, outHoldMs = e - cut, inOffsetMs = e - cut, beats = match)
            }

            Mode.FADE_THEN_CUT -> p.copy(inOffsetMs = p.inOffsetMs + shiftMs, beats = match)

            Mode.HARD_CUT -> {
                val inOffset = p.inOffsetMs + shiftMs
                p.copy(inOffsetMs = inOffset, outHoldMs = inOffset - p.outFadeMs, beats = match)
            }

            Mode.FADE_IN, Mode.BEAT_MIX -> p
        }
    }

    /**
     * DJ 式的对拍交接，一共 [beats] 拍（上一首的拍子），在上一首开始渐弱的地方结束：
     * 前一半上一首满音量、下一首推上来；中间那拍两首都满音量，换低音（上一首的低音切掉，下一首的放出来）；
     * 后一半下一首满音量、上一首推下去。
     *
     * 对齐点放在中间那拍，速度的微小差异让两头各错开 beats/2 * 周期 * 速度差，超过 [MAX_DRIFT_MS] 就不做。
     * 下一首仍从 [Plan.inStartMs] 开始放，它的第一拍大致落在交接开始的那拍上。
     *
     * [speed] 不是 1 时，上一首接过去后在辅助播放器上逐渐变到这个倍速（不变调），拍速和下一首一致，
     * 切点提前 [TEMPO_RAMP_LEAD_MS] 留出变速的时间。时间点都按上一首的媒体时间排，混音器按实际写进来的时间对准。
     */
    private fun beatMix(
        plan: Plan,
        tail: Beats,
        next: Beats,
        ratio: Double,
        beats: Int,
        speed: Double,
        skips: MutableList<String>,
    ): Plan? {
        val audioEnd = plan.audioEndMs ?: return null
        val fadeStartUs = (audioEnd - (plan.naturalFadeMs ?: 0)) * 1000.0
        val pA = tail.periodUs
        val half = beats / 2
        // 变速后还剩的速度差
        val residual = abs(next.bpm * ratio / (tail.bpm * speed) - 1)
        if (half * pA / speed * residual > MAX_DRIFT_MS * 1000) {
            skips += "drift"
            return null
        }

        // 上一首：交接在渐弱开始前的最后一拍结束；能认出乐句/小节就退到它的边界上，交接正好是最后一个完整的乐句
        val kEnd0 = Math.floor((fadeStartUs - tail.firstBeatUs) / pA).toLong()
        val tailUnit = gridUnit(tail.grid.structure, beats, kEnd0, floor = true)
        val kEnd = tailUnit?.snapped ?: kEnd0
        val kMid = kEnd - half
        val midA = tail.firstBeatUs + kMid * pA

        // 下一首：从开头后的第一拍（能认出来就是第一个乐句/小节的开头）开始数，它对上上一首交接开始的那拍
        val h = plan.inStartMs * 1000.0
        val j0 = ceil((h - BEAT_SLACK_US - next.firstBeatUs) / next.periodUs).toLong()
        val headUnit = gridUnit(next.grid.structure, beats, j0, floor = false)
        val jFirst = headUnit?.snapped ?: j0
        val firstB = next.firstBeatUs + jFirst * next.periodUs
        val jMid = Math.round((firstB + half * pA / speed - next.firstBeatUs) / next.periodUs).toDouble()
        val midB = next.firstBeatUs + jMid * next.periodUs

        // 两首在交接那段都很满就不叠：人声叠人声、整套编曲叠整套编曲，对上拍也是糊的
        val tailDensity = tail.grid.structure?.meanDensity((kEnd - beats).toInt(), beats)
        val headBeats = Math.round(beats * pA / speed / next.periodUs).toInt().coerceAtLeast(1)
        val headDensity = next.grid.structure?.meanDensity(jFirst.toInt(), headBeats)
        if (tailDensity != null && headDensity != null && tailDensity > -DENSE_DB && headDensity > -DENSE_DB) {
            skips += "dense"
            return null
        }
        // 下一首的 midB 落在上一首的 midA 上；下一首进来后放了 midB − h，上一首同时走了 speed 倍的媒体时间
        val entryUs = midA - speed * (midB - h)
        val entryMs = (entryUs / 1000).roundToLong()
        val midMs = (midA / 1000).roundToLong()
        val inFade = ((midB - h) / 1000).roundToLong()
        val lead = if (speed == 1.0) CROSSFADE_ENTRY_LEAD_MS else TEMPO_RAMP_LEAD_MS
        val cut = entryMs - lead
        if (cut <= 0 || inFade < MIN_MIX_FADE_IN_MS) return null
        val outFade = (half * pA / speed / 1000).roundToLong()
        return plan.copy(
            cutMs = cut,
            outHoldMs = midMs - cut,
            outFadeMs = outFade,
            inOffsetMs = entryMs - cut,
            inFadeMs = inFade,
            mode = Mode.BEAT_MIX,
            beats = BeatMatch(0, abs(next.bpm * ratio / tail.bpm - 1) * 100, midMs, (midB / 1000).roundToLong()),
            bassSwapMs = midMs - cut,
            mixBeats = beats,
            auxSpeed = speed,
            tailGrid = tailUnit?.label ?: "beat",
            headGrid = headUnit?.label ?: "beat",
            tailDensityDb = tailDensity,
            headDensityDb = headDensity,
        )
    }

    private class GridUnit(val label: String, val snapped: Long)

    /**
     * 把拍序号 [k] 对到乐句或小节的边界上（[floor] 往前，否则往后）。
     * 乐句可信、交接够长（16 拍）用整句，8 拍用半句；退得太远（超过交接一半）或乐句不可信时用小节；都不可信返回 null。
     */
    private fun gridUnit(s: BeatTracker.Structure?, beats: Int, k: Long, floor: Boolean): GridUnit? {
        if (s == null) return null
        fun snap(mod: Int, offset: Int): Long {
            val r = Math.floorMod(k - offset, mod.toLong())
            return if (floor) k - r else if (r == 0L) k else k + (mod - r)
        }
        if (s.phraseConfidence >= MIN_PHRASE_CONFIDENCE) {
            val mod = if (beats >= PHRASE_BEATS) PHRASE_BEATS else beats
            val label = if (mod == PHRASE_BEATS) "phrase" else "half_phrase"
            val snapped = snap(mod, s.phraseStart % mod)
            if (abs(snapped - k) <= beats / 2) return GridUnit(label, snapped)
        }
        if (s.downbeatConfidence >= MIN_DOWNBEAT_CONFIDENCE) return GridUnit("bar", snap(BAR_BEATS, s.downbeat))
        return null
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

    /** 两首的节拍置信度都要到这个才对拍 */
    private const val MIN_BEAT_CONFIDENCE = 0.5

    /** 不变速时速度差（2 倍关系算同一速度）超过这个不对拍 */
    private const val MAX_TEMPO_DIFF = 0.02

    /** 让上一首变速去对下一首的最大速度差。变速不变调（Signalsmith Stretch），8% 以内听不出毛病 */
    private const val MAX_STRETCH = 0.08

    /** 速度差小于这个不值得变速 */
    private const val MIN_STRETCH = 0.002

    /** 变速的交接里，切点比下一首进来早这么久（上一首的媒体时间），变速在这段里做完 */
    const val TEMPO_RAMP_LEAD_MS = 3000L

    /** 交叉时两首拍子最多错开这么多，超过就缩短交叉 */
    private const val MAX_DRIFT_MS = 30.0
    private const val MIN_ALIGNED_OVERLAP_MS = 1500L

    /** 下一首进来至少比切点晚这么久，给主播放器切歌留时间 */
    private const val MIN_ENTRY_LEAD_MS = 200L

    /** DJ 式交接的拍数，先试长的，速度差太大时退到短的 */
    private const val MIX_BEATS_LONG = 16
    private const val MIX_BEATS_SHORT = 8

    /**
     * 高频起音占比低于这个算没有鼓。测试歌：有鼓的流行/摇滚/电子 0.034–0.064，
     * 钢琴弹唱（Someone Like You 开头）0.017–0.030，钢琴独奏、交响 0.001–0.02。
     * 只配合 [DOUBLED_SUSPECT_BPM] 用，不单独拦对拍
     */
    private const val MIN_PERCUSSION = 0.032

    /** 调性置信度到这么多才拿来判断和不和谐 */
    private const val MIN_KEY_CONFIDENCE = 0.8

    fun keyClash(a: KeyDetector.Key?, b: KeyDetector.Key?): Boolean =
        a != null && b != null && a.confidence >= MIN_KEY_CONFIDENCE && b.confidence >= MIN_KEY_CONFIDENCE &&
            !KeyDetector.compatible(a, b)

    /** 认出的速度不低于这个时，才怀疑是没鼓的慢歌被认成了两倍快（一半是 57 BPM 以上的慢歌） */
    private const val DOUBLED_SUSPECT_BPM = 115.0

    private fun suspectDoubled(b: Beats) = b.bpm >= DOUBLED_SUSPECT_BPM && b.grid.percussion < MIN_PERCUSSION

    /** 小节、乐句检测的置信度要到这个才用 */
    private const val MIN_DOWNBEAT_CONFIDENCE = 0.5
    private const val MIN_PHRASE_CONFIDENCE = 0.5
    private const val BAR_BEATS = 4
    private const val PHRASE_BEATS = 16

    /** 交接那段两首的中频响度都在这段响的部分以下这么多以内，算都很满 */
    private const val DENSE_DB = 3.0

    /** DJ 式交接里下一首推上来至少要这么久 */
    private const val MIN_MIX_FADE_IN_MS = 1500L

    /** 对拍的交叉淡化里，下一首至少比切点晚这么久进来 */
    private const val CROSSFADE_ENTRY_LEAD_MS = 800L

    /** 下一首“开头后的第一拍”允许比开始位置早一点（节拍检测的误差） */
    private const val BEAT_SLACK_US = 20_000.0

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
