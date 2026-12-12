package expo.modules.orpheus.service

import androidx.media3.common.util.UnstableApi
import kotlin.math.abs
import kotlin.math.PI
import kotlin.math.ceil
import kotlin.math.cos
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
 * 两首都有清楚的节拍、速度差在 [MAX_STRETCH] 以内时（超过 [MIN_STRETCH] 就让上一首变速对上），[alignBeats] 改成 [Mode.BEAT_MIX]：
 * 像 DJ 那样在上一首渐弱之前、两首都满音量时对着拍子交接，交接点换低音；做不了时退回只把下一首进来的时间挪到拍子上。
 * 能认出小节和乐句时，交接对在乐句（16 拍）或小节上：上一首最后一个完整乐句和下一首第一个乐句叠在一起。
 * 两首在交接那段都很满（人声、主要乐器都在）时不做，叠在一起只会糊。
 */
@UnstableApi
object TransitionPlanner {
    /**
     * 下一首前奏没拍子时，允许跳过前奏、从拍子可信处开始放来对拍。
     * 会改掉歌的开头，默认关；留给以后更激进的 DJ 模式打开
     */
    @Volatile
    var allowIntroSkip = false

    /**
     * 上一首拍子可信、下一首拍子认不出来（前奏没拍子、自由速度）时，上一首也用 [Mode.ECHO_OUT] 收尾：
     * 回声只需要上一首的拍子。没打开时这种情况退回普通交叉
     */
    @Volatile
    var echoWhenHeadUnclear = false

    /**
     * 实验开关：关闭全部音乐性硬护栏（节拍置信度、速度差、拍号、变速上限、拍网格有效区、漂移、最短交接、
     * 回声的人声/淡出检查）。只保留时间轴安全：切点必须在歌内、必须有分析出的结尾。
     *
     * 用来观察模型在“候选池不受旧规则约束”时的选择，不代表这些方案能听。默认关。
     */
    @Volatile
    var ignoreGuards = false

    /**
     * [ECHO_OUT]：速度差太大或拍号对不上、没法对拍时，上一首在小节第一拍停下，最后一拍的回声按它的速度
     * 一下下衰减，下一首在停下的那一刻进来。回声替两首之间的节奏差“过桥”，比平淡的音量交叉有设计感
     */
    enum class Mode { CROSSFADE, FADE_THEN_CUT, HARD_CUT, FADE_IN, BEAT_MIX, ECHO_OUT }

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
        /** 怀疑认成了两倍速、按一半速度对拍的一侧：tail、head、both */
        val halved: String? = null,
        /** [Mode.ECHO_OUT] 的回声间隔（上一首的一拍或两拍） */
        val echoDelayMs: Long? = null,
        /** 对拍方案的代价（越小越好），各候选里选最小的 */
        val cost: Double? = null,
        /** 想回声收尾但没做的原因：no_end、too_early、outside_valid */
        val echoSkip: String? = null,
        /** 回声点附近的人声概率（没做时是找过的里面最大的） */
        val echoVocal: Double? = null,
        /** 为了避开人声，回声点比渐弱前最后一个小节提前了多久 */
        val echoBackMs: Long? = null,
        /** 对拍交接里两首人声同时出现的程度（逐拍人声概率乘积的平均，0～1） */
        val vocalClash: Double? = null,
        /** [Mode.FADE_THEN_CUT] 用滤波冲刷：上一首还没淡完下一首就进，上一首先变薄再收掉（时长见 [WASH_BEFORE_MS]、[WASH_AFTER_MS]） */
        val wash: Boolean = false,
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
        // 趋势要和平滑过的正常水平比：稀疏的打击声（点击、单个鼓点）平滑后整体都低于原始的高分位，会被当成整段在淡出
        val smoothLoud = smoothed.copyOfRange(0, lastSound + 1).filter { it > FLOOR_DB }.sorted()
        val smoothReference = smoothLoud.getOrNull(((smoothLoud.size - 1) * LOUD_PERCENTILE).toInt()) ?: reference
        var fadeStart = lastSound
        while (fadeStart > 0 && !(smoothed[fadeStart] >= smoothReference - FADE_DROP_DB)) fadeStart--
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
                val cut = endMs - fade
                // 上一首（连同淡出）降到比结尾前响的部分低 WASH_ENTRY_DROP_DB 时下一首就进，
                // 不再等淡完留一大段空白；上一首在下一首进来前后做滤波冲刷收掉
                val entry = washEntryMs(tail, cut, fade, endMs)
                if (entry == null) {
                    base(cut, 0, fade, fade, MICRO_FADE_MS, Mode.FADE_THEN_CUT)
                } else {
                    val washCut = minOf(cut, entry - WASH_BEFORE_MS).coerceAtLeast(0)
                    base(washCut, cut - washCut, fade, entry - washCut, MICRO_FADE_MS, Mode.FADE_THEN_CUT).copy(wash = true)
                }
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
     * @param tailVocal 上一首结尾的人声概率，回声收尾时优先用来避开人声；null 时直接用最后一小节
     * @param headVocal 下一首开头的人声概率，和 [tailVocal] 一起算对拍时两段人声叠在一起的代价
     */
    fun alignBeats(
        plan: Plan,
        tailBeats: Beats?,
        nextBeats: Beats?,
        tailKey: KeyDetector.Key? = null,
        headKey: KeyDetector.Key? = null,
        tailVocal: VocalCurve? = null,
        headVocal: VocalCurve? = null,
    ): Plan {
        if (plan.source != "analyzed") return plan
        val tailClear = tailBeats != null && (ignoreGuards || tailBeats.confidence >= MIN_BEAT_CONFIDENCE)
        val headClear = nextBeats != null && (ignoreGuards || nextBeats.confidence >= MIN_BEAT_CONFIDENCE)
        if (tailClear && !headClear && echoWhenHeadUnclear) {
            val reason = if (nextBeats == null) "no_beats" else "low_confidence"
            val doubled = suspectDoubled(tailBeats!!)
            val tail = if (doubled) tailBeats.halved() else tailBeats
            val bar = tail.grid.structure?.takeIf { it.downbeatConfidence >= MIN_DOWNBEAT_CONFIDENCE }?.barBeats ?: BeatTracker.BAR
            val echo = echoOut(plan, tail, bar, tailVocal, reason)
            return if (doubled) echo.copy(halved = "tail") else echo
        }
        if (tailBeats == null || nextBeats == null) return plan.copy(beatSkip = "no_beats")
        if (!tailClear || !headClear) return plan.copy(beatSkip = "low_confidence")
        // 没有鼓的慢歌（钢琴弹唱、清唱）拍子常被认成两倍快。只有认出来的速度偏快、鼓又不明显时，
        // 按一半速度对拍（小节信息不可信，只对到拍子上）
        val tailHalved = suspectDoubled(tailBeats)
        val headHalved = suspectDoubled(nextBeats)
        val tail = if (tailHalved) tailBeats.halved() else tailBeats
        val next = if (headHalved) nextBeats.halved() else nextBeats
        val halved = when {
            tailHalved && headHalved -> "both"
            tailHalved -> "tail"
            headHalved -> "head"
            else -> null
        }
        val result = alignGrids(plan, tail, next, tailKey, headKey, tailVocal, headVocal)
        return if (halved == null) result else result.copy(halved = halved)
    }

    private fun alignGrids(
        plan: Plan,
        tail: Beats,
        next: Beats,
        tailKey: KeyDetector.Key?,
        headKey: KeyDetector.Key?,
        tailVocal: VocalCurve?,
        headVocal: VocalCurve?,
    ): Plan {
        // 拍号：两边都认出来又不一样（3/4 接 4/4）就不做 DJ 式交接，对不上小节
        val tailBar = tail.grid.structure?.takeIf { it.downbeatConfidence >= MIN_DOWNBEAT_CONFIDENCE }?.barBeats
        val headBar = next.grid.structure?.takeIf { it.downbeatConfidence >= MIN_DOWNBEAT_CONFIDENCE }?.barBeats
        // 3 拍和 6 拍一组算同一类（6 拍里正好两个 3 拍小节），只有真不一样才算打架
        val meterClash = !ignoreGuards &&
            tailBar != null && headBar != null && maxOf(tailBar, headBar) % minOf(tailBar, headBar) != 0
        val bar = if (tailBar != null && headBar != null) maxOf(tailBar, headBar) else tailBar ?: headBar ?: BeatTracker.BAR
        // 交接拍数取整小节：4/4 是 16 和 8，3/4 是 15 和 9，6/8 是 18 和 6
        val longBeats = barMultiple(MIX_BEATS_LONG, bar)
        val shortBeats = barMultiple(MIX_BEATS_SHORT, bar)
        val ratio = listOf(0.5, 1.0, 2.0).minBy { abs(next.bpm * it / tail.bpm - 1) }
        val diff = abs(next.bpm * ratio / tail.bpm - 1)
        if (!ignoreGuards && diff > MAX_STRETCH) return echoOut(plan, tail, bar, tailVocal, "tempo_diff")
        // 代价寻优：交接长度 × 变不变速 × 上一首的出点往前退几小节，全部试一遍，取代价最小的
        val skips = ArrayList<String>()
        var best: Plan? = null
        if (meterClash) {
            skips.add("meter_clash")
        } else {
            best = mixCandidates(
                plan, tail, next, ratio, bar, longBeats, shortBeats, skips, tailKey, headKey, tailVocal, headVocal,
            ).minByOrNull { it.cost!! }
        }
        best?.let { return it }
        val mixSkip = skips.groupingBy { it }.eachCount().maxByOrNull { it.value }?.key?.let { "mix_$it" }
        // 拍号不同时对到拍子上也对不上小节（重拍错位更明显），保持原来的过渡不挪
        if (meterClash) return plan.copy(beatSkip = mixSkip)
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

            Mode.FADE_IN, Mode.BEAT_MIX, Mode.ECHO_OUT -> p
        }
    }

    private fun mixCandidates(
        plan: Plan,
        tail: Beats,
        next: Beats,
        ratio: Double,
        bar: Int,
        longBeats: Int,
        shortBeats: Int,
        skips: MutableList<String>,
        tailKey: KeyDetector.Key?,
        headKey: KeyDetector.Key?,
        tailVocal: VocalCurve?,
        headVocal: VocalCurve?,
    ): List<Plan> {
        val matched = next.bpm * ratio / tail.bpm
        val clash = keyClash(tailKey, headKey)
        if (clash) skips.add("key_clash")
        // 调性打架时不做长交接（两首长时间叠在一起会打架）
        // 快歌（两首都快）叠 16 拍太乱，也只做短交接
        val fast = minOf(tail.bpm, next.bpm * ratio) >= FAST_BPM
        val lengths = if (clash || fast) listOf(shortBeats) else listOf(longBeats, shortBeats)
        val speeds = if (abs(next.bpm * ratio / tail.bpm - 1) > MIN_STRETCH) listOf(1.0, matched) else listOf(1.0)
        // 下一首前奏没拍子（清唱、铺底）时，也试试从拍子可信处开始放，跳过前奏（代价里扣分）
        val introSkipMs = next.validFromUs / 1000 - plan.inStartMs
        val starts = if (allowIntroSkip && introSkipMs > next.periodUs / 1000 && introSkipMs <= MAX_INTRO_SKIP_MS) {
            listOf(plan, plan.copy(inStartMs = next.validFromUs / 1000))
        } else {
            listOf(plan)
        }
        val out = ArrayList<Plan>()
        for (start in starts) for (beats in lengths) for (speed in speeds) for (backBars in 0..MAX_BACK_BARS) {
            val p = beatMix(start, tail, next, ratio, beats, speed, backBars * bar, longBeats, skips, tailVocal, headVocal) ?: continue
            val cost = p.cost!! + if (start === plan) 0.0 else INTRO_SKIP_COST
            out += p.copy(cost = cost)
        }
        return out
    }

    /**
     * 枚举同一对歌所有合法的过渡候选（硬护栏已经在 [beatMix] / [echoOut] 里拦掉），按代价从低到高。
     *
     * 盲测导出和模型打分共用这一个入口；没有 FULL、只有 HEAD/TAIL 时也能正常返回候选。
     * 结果确定性：同样的输入得到同样的顺序。
     */
    fun candidates(
        plan: Plan,
        tailBeats: Beats?,
        nextBeats: Beats?,
        tailKey: KeyDetector.Key? = null,
        headKey: KeyDetector.Key? = null,
        tailVocal: VocalCurve? = null,
        headVocal: VocalCurve? = null,
        tailEnv: Envelope? = null,
        maxFadeMs: Long = 6000L,
        limit: Int = 20,
    ): List<Plan> {
        // 唯一全局 Bailout：没有分析结果或没有结尾，只有固定方案可选
        if (plan.source != "analyzed" || plan.audioEndMs == null) return listOf(plan)

        // 先保底：非对拍策略全部保留，不参与后面的名额竞争
        val out = LinkedHashMap<String, Plan>()
        fun keep(p: Plan?) {
            if (p != null) out.putIfAbsent(signature(p), p)
        }
        keep(alignBeats(plan, tailBeats, nextBeats, tailKey, headKey, tailVocal, headVocal))
        keep(plan)
        for (p in fadeThenCutCandidates(plan, tailEnv, maxFadeMs)) keep(p)
        for (p in crossfadeCandidates(plan, maxFadeMs)) keep(p)
        keep(hardCutCandidate(plan))
        keep(echoCandidate(plan, tailBeats, tailVocal))
        for (p in beatAlignedCandidates(plan, tailBeats, nextBeats)) keep(p)

        // 对拍候选不保底，只填剩余名额
        val beat = ArrayList<Plan>()
        val tailClear = tailBeats != null && (ignoreGuards || tailBeats.confidence >= MIN_BEAT_CONFIDENCE)
        val headClear = nextBeats != null && (ignoreGuards || nextBeats.confidence >= MIN_BEAT_CONFIDENCE)
        if (tailClear && headClear) {
            val tb = tailBeats!!
            val nb = nextBeats!!
            val tailHalved = suspectDoubled(tb)
            val headHalved = suspectDoubled(nb)
            val tail = if (tailHalved) tb.halved() else tb
            val next = if (headHalved) nb.halved() else nb
            val halved = when {
                tailHalved && headHalved -> "both"
                tailHalved -> "tail"
                headHalved -> "head"
                else -> null
            }
            val tailBar = tail.grid.structure?.takeIf { it.downbeatConfidence >= MIN_DOWNBEAT_CONFIDENCE }?.barBeats
            val headBar = next.grid.structure?.takeIf { it.downbeatConfidence >= MIN_DOWNBEAT_CONFIDENCE }?.barBeats
            val meterClash = !ignoreGuards &&
                tailBar != null && headBar != null && maxOf(tailBar, headBar) % minOf(tailBar, headBar) != 0
            val bar = if (tailBar != null && headBar != null) maxOf(tailBar, headBar) else tailBar ?: headBar ?: BeatTracker.BAR
            val ratio = listOf(0.5, 1.0, 2.0).minBy { abs(next.bpm * it / tail.bpm - 1) }
            val diff = abs(next.bpm * ratio / tail.bpm - 1)
            if (ignoreGuards || (!meterClash && diff <= MAX_STRETCH)) {
                val skips = ArrayList<String>()
                val mix = mixCandidates(
                    plan, tail, next, ratio, bar, barMultiple(MIX_BEATS_LONG, bar), barMultiple(MIX_BEATS_SHORT, bar),
                    skips, tailKey, headKey, tailVocal, headVocal,
                )
                for (p in mix) beat += if (halved == null) p else p.copy(halved = halved)
            }
        }
        // cost 里已经含漂移、变速、退小节、密度等代价，直接按它保留最稳的那批
        for (p in beat.sortedBy { it.cost ?: Double.MAX_VALUE }) {
            if (out.size >= limit) break
            out.putIfAbsent(signature(p), p)
        }
        return out.values.toList()
    }

    /** 纯包络的 FADE_THEN_CUT：自然淡出收尾，下一首在淡完那一刻满音量进；能算出冲刷点时多给一个 wash 变体 */
    private fun fadeThenCutCandidates(plan: Plan, tailEnv: Envelope?, maxFadeMs: Long): List<Plan> {
        val end = plan.audioEndMs ?: return emptyList()
        val minOverlap = minOf(MIN_OVERLAP_MS, maxFadeMs)
        val natural = plan.naturalFadeMs ?: 0L
        val fade = natural.coerceIn(minOverlap, maxFadeMs).coerceAtMost(end - 1)
        if (fade <= 0) return emptyList()
        val cut = end - fade
        val base = plan.copy(
            cutMs = cut,
            outHoldMs = 0,
            outFadeMs = fade,
            inOffsetMs = fade,
            inFadeMs = MICRO_FADE_MS,
            mode = Mode.FADE_THEN_CUT,
            beats = null,
            beatSkip = "fade_then_cut",
            bassSwapMs = null,
            mixBeats = null,
            auxSpeed = 1.0,
            wash = false,
            tailGrid = null,
            headGrid = null,
            cost = null,
            echoDelayMs = null,
            echoVocal = null,
            echoBackMs = null,
            vocalClash = null,
        )
        val out = ArrayList<Plan>(2)
        out += base
        if (tailEnv != null) {
            val entry = washEntryMs(tailEnv, cut, fade, end)
            if (entry != null) {
                val washCut = minOf(cut, entry - WASH_BEFORE_MS).coerceAtLeast(0)
                if (washCut > 0) {
                    out += base.copy(
                        cutMs = washCut,
                        outHoldMs = cut - washCut,
                        inOffsetMs = entry - washCut,
                        wash = true,
                    )
                }
            }
        }
        return out
    }

    /**
     * 纯包络的普通交叉：始终给用户设置的长交叉；maxFadeMs >= 4s 时再补一个 3s 短候选。
     * 用户把上限设成 3s 或更短时不会生成重复/超限的 3s 候选。
     */
    private fun crossfadeCandidates(plan: Plan, maxFadeMs: Long): List<Plan> {
        val end = plan.audioEndMs ?: return emptyList()
        fun make(fadeMs: Long): Plan? {
            val fade = fadeMs.coerceAtMost(end - 1)
            if (fade <= 0) return null
            return plan.copy(
                cutMs = end - fade,
                outHoldMs = 0,
                outFadeMs = fade,
                inOffsetMs = 0,
                inFadeMs = fade,
                mode = Mode.CROSSFADE,
                beats = null,
                beatSkip = "alt_crossfade",
                bassSwapMs = null,
                mixBeats = null,
                auxSpeed = 1.0,
                wash = false,
                tailGrid = null,
                headGrid = null,
                cost = null,
                echoDelayMs = null,
                echoVocal = null,
                echoBackMs = null,
                vocalClash = null,
            )
        }
        val out = ArrayList<Plan>(2)
        make(maxFadeMs)?.let { out += it }
        if (maxFadeMs >= 4000L) make(ALT_CROSSFADE_MS)?.let { out += it }
        return out
    }

    /** 去静音硬切：A 在结尾前 500ms 交给辅助 deck，B 在 A 的音频结尾那一刻满音量进入 */
    private fun hardCutCandidate(plan: Plan): Plan? {
        val end = plan.audioEndMs ?: return null
        if (end <= HARD_CUT_LEAD_MS + 1) return null
        return plan.copy(
            cutMs = end - HARD_CUT_LEAD_MS,
            outHoldMs = HARD_CUT_LEAD_MS - MICRO_FADE_MS,
            outFadeMs = MICRO_FADE_MS,
            inOffsetMs = HARD_CUT_LEAD_MS,
            inFadeMs = MICRO_FADE_MS,
            mode = Mode.HARD_CUT,
            beats = null,
            beatSkip = "hard_cut",
            bassSwapMs = null,
            mixBeats = null,
            auxSpeed = 1.0,
            wash = false,
            tailGrid = null,
            headGrid = null,
            cost = null,
            echoDelayMs = null,
            echoVocal = null,
            echoBackMs = null,
            vocalClash = null,
        )
    }

    /**
     * 不改变速度、只把切点踩在节拍网格上的两个方案：
     * - 格点硬切：A 收在最后一个完整小节/乐句线上，B 从它开头后的第一个小节第一拍进；
     * - 格点短交叉：同样的切点，重叠一拍。
     *
     * 速度差大（对拍做不了）时这是唯一还能“踩拍”的退路；1 拍的重叠里即使差 8% 也只会漂几十毫秒。
     */
    private fun beatAlignedCandidates(plan: Plan, tailBeats: Beats?, nextBeats: Beats?): List<Plan> {
        val end = plan.audioEndMs ?: return emptyList()
        val tb = tailBeats ?: return emptyList()
        val nb = nextBeats ?: return emptyList()
        if (!ignoreGuards && (tb.confidence < MIN_BEAT_CONFIDENCE || nb.confidence < MIN_BEAT_CONFIDENCE)) return emptyList()
        val tailHalved = suspectDoubled(tb)
        val headHalved = suspectDoubled(nb)
        val tail = if (tailHalved) tb.halved() else tb
        val next = if (headHalved) nb.halved() else nb
        val halved = when {
            tailHalved && headHalved -> "both"
            tailHalved -> "tail"
            headHalved -> "head"
            else -> null
        }
        val tailStruct = tail.grid.structure
        val headStruct = next.grid.structure
        val tailBar = tailStruct?.takeIf { it.downbeatConfidence >= MIN_DOWNBEAT_CONFIDENCE }?.barBeats
            ?: return emptyList()
        val headBar = headStruct?.takeIf { it.downbeatConfidence >= MIN_DOWNBEAT_CONFIDENCE }?.barBeats
            ?: return emptyList()
        if (!ignoreGuards && maxOf(tailBar, headBar) % minOf(tailBar, headBar) != 0) return emptyList()

        // A：结尾前最后一个完整小节/乐句线；离结尾超过 6s 就不算“结尾”了
        val latestUs = (end - BEAT_CUT_MIN_TAIL_MS) * 1000.0
        val earliestUs = (end - BEAT_CUT_MAX_TAIL_MS) * 1000.0
        val kLatest = kotlin.math.floor((latestUs - tail.firstBeatUs) / tail.periodUs).toLong()
        var unit = gridUnit(tailStruct, tailStruct.phraseBeats, kLatest, floor = true)
        if (unit == null || tail.firstBeatUs + unit.snapped * tail.periodUs < earliestUs) {
            unit = gridUnit(tailStruct, tailBar, kLatest, floor = true) ?: return emptyList()
        }
        val cutUs = tail.firstBeatUs + unit.snapped * tail.periodUs
        if (cutUs < earliestUs || cutUs > latestUs) return emptyList()
        // 结尾渐弱时网格可靠段可能提前结束；差几秒就按已拟合的周期外推，差太多才放弃
        if (cutUs < tail.validFromUs - tail.periodUs || cutUs > tail.validToUs + BEAT_CUT_VALID_SLACK_MS * 1000.0) {
            return emptyList()
        }
        val cutMs = (cutUs / 1000).roundToLong()
        if (cutMs <= 0) return emptyList()

        // B：从开头（跳过静音后）开始数的第一个小节第一拍
        val h = plan.inStartMs * 1000.0
        val j0 = ceil((h - BEAT_SLACK_US - next.firstBeatUs) / next.periodUs).toLong()
        val headUnit = gridUnit(headStruct, headBar, j0, floor = false) ?: return emptyList()
        val firstB = next.firstBeatUs + headUnit.snapped * next.periodUs
        if (firstB < next.validFromUs - next.periodUs || firstB > next.validToUs + next.periodUs) {
            return emptyList()
        }
        val bStartMs = (firstB / 1000).roundToLong()
        if (bStartMs < 0) return emptyList()

        val ratio = listOf(0.5, 1.0, 2.0).minBy { abs(next.bpm * it / tail.bpm - 1) }
        val drift = abs(next.bpm * ratio / tail.bpm - 1) * 100
        val match = BeatMatch(0, drift, cutMs, bStartMs)
        val crossMs = (tail.periodUs / 1000).roundToLong().coerceIn(150L, 1200L)

        val base = plan.copy(
            cutMs = cutMs,
            outHoldMs = 0,
            outFadeMs = MICRO_FADE_MS,
            inOffsetMs = 0,
            inFadeMs = MICRO_FADE_MS,
            inStartMs = bStartMs,
            mode = Mode.HARD_CUT,
            beats = match,
            beatSkip = "beat_cut",
            bassSwapMs = null,
            mixBeats = null,
            auxSpeed = 1.0,
            wash = false,
            tailGrid = unit.label,
            headGrid = headUnit.label,
            cost = null,
            echoDelayMs = null,
            echoVocal = null,
            echoBackMs = null,
            vocalClash = null,
            halved = halved,
        )
        return listOf(
            base,
            base.copy(
                mode = Mode.CROSSFADE,
                outFadeMs = crossMs,
                inFadeMs = crossMs,
                mixBeats = 1,
                beatSkip = "beat_cross",
            ),
        )
    }

    /** 回声只依赖上一首的 BPM 和结尾；低置信度节拍在默认策略下仍不参与 */
    private fun echoCandidate(plan: Plan, tailBeats: Beats?, tailVocal: VocalCurve?): Plan? {
        val tb = tailBeats ?: return null
        if (!ignoreGuards && tb.confidence < MIN_BEAT_CONFIDENCE) return null
        val doubled = suspectDoubled(tb)
        val tail = if (doubled) tb.halved() else tb
        val bar = tail.grid.structure?.takeIf { it.downbeatConfidence >= MIN_DOWNBEAT_CONFIDENCE }?.barBeats
            ?: BeatTracker.BAR
        val echo = echoOut(plan, tail, bar, tailVocal, "echo_candidate")
        return if (doubled) echo.copy(halved = "tail") else echo
    }

    private fun signature(p: Plan): String = listOf(
        p.mode.name, p.cutMs, p.outHoldMs, p.outFadeMs, p.inOffsetMs, p.inFadeMs,
        p.inStartMs, p.bassSwapMs ?: -1, (p.auxSpeed * 1_000_000).roundToLong(), p.mixBeats ?: -1,
        p.wash, p.echoDelayMs ?: -1,
    ).joinToString(":")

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
        backBeats: Int,
        longBeats: Int,
        skips: MutableList<String>,
        tailVocal: VocalCurve? = null,
        headVocal: VocalCurve? = null,
    ): Plan? {
        val audioEnd = plan.audioEndMs ?: return null
        val fadeStartUs = (audioEnd - (plan.naturalFadeMs ?: 0)) * 1000.0
        val pA = tail.periodUs
        val half = beats / 2
        // 变速后还剩的速度差
        val residual = abs(next.bpm * ratio / (tail.bpm * speed) - 1)
        if (!ignoreGuards && half * pA / speed * residual > MAX_DRIFT_MS * 1000) {
            skips += "drift"
            return null
        }

        // 上一首：交接在渐弱开始前的最后一拍结束；能认出乐句/小节就退到它的边界上，交接正好是最后一个完整的乐句
        val kEnd0 = Math.floor((fadeStartUs - tail.firstBeatUs) / pA).toLong()
        val tailUnit = gridUnit(tail.grid.structure, beats, kEnd0, floor = true)
        // 往前退整小节：结尾那段太满、出了有效区或者那里乐句不清楚时，早一点交接可能更好（代价里扣分）
        val kEnd = (tailUnit?.snapped ?: kEnd0) - backBeats
        val tailLabel = when {
            tailUnit == null -> "beat"
            backBeats == 0 -> tailUnit.label
            tailUnit.label == "phrase" && backBeats % beats == 0 -> "phrase"
            else -> "bar"
        }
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

        // 交接用到的拍子都要在拍子可信的一段里（前后各容一拍）：前奏、渐弱、自由速度的地方网格是外推的
        val tailFrom = midA - half * pA
        val tailTo = midA + half * pA
        val headTo = firstB + beats * pA / speed
        if (!ignoreGuards && (tailFrom < tail.validFromUs - pA || tailTo > tail.validToUs.toDouble() + pA ||
            firstB < next.validFromUs - next.periodUs || headTo > next.validToUs.toDouble() + next.periodUs)
        ) {
            skips += "outside_valid"
            return null
        }

        // 两首在交接那段有多满只进代价（满的叠在一起扣分），不硬拦：评测台上两首都满的 Daft Punk 对拍听着没问题
        val tailDensity = tail.grid.structure?.meanDensity((kEnd - beats).toInt(), beats)
        val headBeats = Math.round(beats * pA / speed / next.periodUs).toInt().coerceAtLeast(1)
        val headDensity = next.grid.structure?.meanDensity(jFirst.toInt(), headBeats)
        // 下一首的 midB 落在上一首的 midA 上；下一首进来后放了 midB − h，上一首同时走了 speed 倍的媒体时间
        val entryUs = midA - speed * (midB - h)
        val entryMs = (entryUs / 1000).roundToLong()
        val midMs = (midA / 1000).roundToLong()
        val inFade = ((midB - h) / 1000).roundToLong()
        val lead = if (speed == 1.0) CROSSFADE_ENTRY_LEAD_MS else TEMPO_RAMP_LEAD_MS
        val cut = entryMs - lead
        if (cut <= 0) {
            skips += "too_early"
            return null
        }
        // 快歌的拍子短，8 拍交接的前一半不到 1.5 秒；按下一首的拍子算也够 4 拍就行
        if (!ignoreGuards && inFade < minOf(MIN_MIX_FADE_IN_MS.toDouble(), MIN_MIX_FADE_IN_BEATS * next.periodUs / 1000)) {
            skips += "short_in_fade"
            return null
        }
        val outFade = (half * pA / speed / 1000).roundToLong()
        val headLabel = headUnit?.label ?: "beat"
        val cost = gridCost(tailLabel) + gridCost(headLabel) +
            (if (beats < longBeats) SHORT_MIX_COST else 0.0) +
            abs(speed - 1) / MAX_STRETCH * STRETCH_COST +
            half * pA / speed * residual / (MAX_DRIFT_MS * 1000) * DRIFT_COST +
            backBeats.toDouble() / beats * BACK_COST +
            densityCost(tailDensity, headDensity)
        // 两首都有人声的拍子叠在一起（两个人同时唱）扣分：逐拍取两边人声概率的乘积求平均，
        // 按交接长度折算（叠得越久越难听），几乎全程都在对唱时短交接会胜出
        val vocalClash = vocalClash(tailVocal, headVocal, tailFrom, pA, firstB, pA / speed, beats)
        val totalCost = cost + (vocalClash ?: 0.0) * VOCAL_CLASH_COST * beats / longBeats
        return plan.copy(
            cutMs = cut,
            outHoldMs = midMs - cut,
            outFadeMs = outFade,
            inOffsetMs = entryMs - cut,
            inFadeMs = inFade,
            mode = Mode.BEAT_MIX,
            wash = false,
            beats = BeatMatch(0, abs(next.bpm * ratio / tail.bpm - 1) * 100, midMs, (midB / 1000).roundToLong()),
            bassSwapMs = midMs - cut,
            mixBeats = beats,
            auxSpeed = speed,
            tailGrid = tailLabel,
            headGrid = headLabel,
            tailDensityDb = tailDensity,
            headDensityDb = headDensity,
            cost = totalCost,
            vocalClash = vocalClash,
        )
    }

    /**
     * 滤波冲刷时下一首进来的时间（媒体时间 ms）：上一首的响度（已含 [cutMs] 起 [fadeMs] 的等功率淡出，
     * 平滑 [WASH_SMOOTH_US]）第一次比切点前 [WASH_REFERENCE_US] 里响的部分低 [WASH_ENTRY_DROP_DB] 的地方，
     * 最早到切点前 [WASH_MAX_EARLY_MS]。找不到（结尾没分析到）时 null，照旧淡完再进
     */
    private fun washEntryMs(tail: Envelope, cutMs: Long, fadeMs: Long, endMs: Long): Long? {
        val n = tail.db.size
        if (n == 0) return null
        val cutUs = cutMs * 1000
        val level = DoubleArray(n) { i ->
            val t = tail.blockStartUs(i) + tail.blockUs / 2
            val f = ((t - cutUs).toDouble() / (fadeMs * 1000)).coerceIn(0.0, 1.0)
            val g = cos(PI / 2 * f)
            tail.db[i] + 20 * log10(maxOf(g, 1e-6))
        }
        val half = (WASH_SMOOTH_US / tail.blockUs / 2).toInt().coerceAtLeast(0)
        val smooth = DoubleArray(n) { i ->
            var p = 0.0
            var c = 0
            for (j in maxOf(0, i - half)..minOf(n - 1, i + half)) {
                p += Math.pow(10.0, level[j] / 10)
                c++
            }
            10 * log10(p / c + 1e-12)
        }
        val refFrom = cutUs - WASH_REFERENCE_US
        val ref = (0 until n).filter { tail.blockStartUs(it) in refFrom until cutUs }.map { smooth[it] }.sorted()
        if (ref.isEmpty()) return null
        val reference = ref[((ref.size - 1) * WASH_REFERENCE_PERCENTILE).toInt()]
        val earliestUs = (cutMs - WASH_MAX_EARLY_MS) * 1000
        for (i in 0 until n) {
            val t = tail.blockStartUs(i) + tail.blockUs / 2
            if (t < earliestUs) continue
            if (t > endMs * 1000) break
            if (smooth[i] < reference - WASH_ENTRY_DROP_DB) return (t / 1000).coerceAtLeast(WASH_BEFORE_MS)
        }
        return null
    }

    /** 交接里逐拍两首人声概率乘积的平均；任一边没有数据时 null */
    private fun vocalClash(
        tail: VocalCurve?,
        head: VocalCurve?,
        tailFromUs: Double,
        tailStepUs: Double,
        headFromUs: Double,
        headStepUs: Double,
        beats: Int,
    ): Double? {
        if (tail == null || head == null) return null
        var sum = 0.0
        var n = 0
        for (i in 0 until beats) {
            val a = tail.at((tailFromUs + i * tailStepUs).toLong()) ?: continue
            val b = head.at((headFromUs + i * headStepUs).toLong()) ?: continue
            sum += a * b
            n++
        }
        return if (n * 2 >= beats) sum / n else null
    }

    private fun gridCost(label: String) = when (label) {
        "phrase" -> 0.0
        "half_phrase" -> 0.15
        "bar" -> 0.3
        else -> 0.6
    }

    /** 两边越满越扣分：按没那么满的一边算（一边空、一边满叠起来没问题） */
    private fun densityCost(tail: Double?, head: Double?): Double {
        if (tail == null || head == null) return DENSITY_COST / 2
        return ((minOf(tail, head) + DENSITY_SPAN_DB) / DENSITY_SPAN_DB).coerceIn(0.0, 1.0) * DENSITY_COST
    }

    /**
     * 跨速的回声收尾：上一首在渐弱前最后一个小节（能认出就是乐句）第一拍停下，停之前那一下送进回声，
     * 回声按上一首的速度重复、每次变小变薄；下一首在停下那一刻进来。只需要上一首的拍子可信。
     * 上一首本身就是长淡出、或者下一首是慢慢起来的，就不用回声，返回原方案。
     *
     * 回声会把停下前那一拍反复放，那一拍里有人声就会一直重复半句歌词，很难听；停下那一刻还在唱也会把一句话切断。
     * 所以从最后一个小节往前一个个小节（最多 [ECHO_MAX_BACK_BARS] 小节、不超过 [ECHO_MAX_BACK_US]）找附近没有人声的，都有人声就不用回声。
     * 没有人声概率（模型没跑成）时也不用回声：宁可退回普通淡出。
     */
    private fun echoOut(plan: Plan, tail: Beats, bar: Int, vocal: VocalCurve?, reason: String): Plan {
        val skipped = plan.copy(beatSkip = reason)
        val audioEnd = plan.audioEndMs ?: return skipped.copy(echoSkip = "no_end")
        val fadeStartUs = (audioEnd - (plan.naturalFadeMs ?: 0)) * 1000.0
        val pA = tail.periodUs
        val k0 = Math.floor((fadeStartUs - tail.firstBeatUs) / pA).toLong()
        val unit = gridUnit(tail.grid.structure, bar * 2, k0, floor = true)
        val kLast = unit?.snapped ?: k0
        val delayUs = echoDelayUs(pA)
        // 往前找的步长：认出小节就一小节一小节退，不然按 [BeatTracker.BAR] 拍
        val step = if (unit != null && unit.label != "beat") bar.toLong() else BeatTracker.BAR.toLong()
        val lastAtUs = tail.firstBeatUs + kLast * pA
        // 结尾淡出时拍子常认不出来，网格往后外推一段：回声点差几十毫秒听不出来
        if (!ignoreGuards && lastAtUs > tail.validToUs + ECHO_MAX_EXTRAPOLATE_US) return skipped.copy(echoSkip = "outside_valid")
        var k = kLast
        // 有人声曲线时优先找附近没人声的小节；找不到就退回最后一小节，不再直接饿死回声
        var chosen: Long? = if (ignoreGuards || vocal == null) kLast else null
        var worst = 0f
        while (chosen == null) {
            val atUs = tail.firstBeatUs + k * pA
            if (atUs < tail.validFromUs || lastAtUs - atUs > minOf(ECHO_MAX_BACK_US, ECHO_MAX_BACK_BARS * bar * pA)) break
            // 送进回声的那一拍，加上停下之后一小会儿（人声被切断也难听）
            val p = vocal?.maxIn((atUs - delayUs - ECHO_VOCAL_MARGIN_US).toLong(), (atUs + ECHO_VOCAL_MARGIN_US).toLong())
            if (p != null && p < ECHO_MAX_VOCAL) {
                chosen = k
                worst = p
                break
            }
            if (p != null) {
                worst = maxOf(worst, p)
            }
            k -= step
        }
        if (chosen == null) chosen = kLast
        val echoAtUs = tail.firstBeatUs + chosen * pA
        if (!ignoreGuards && echoAtUs < tail.validFromUs) return skipped.copy(echoSkip = "outside_valid")
        val echoAt = (echoAtUs / 1000).roundToLong()
        val cut = echoAt - ECHO_LEAD_MS
        if (cut <= 0) return skipped.copy(echoSkip = "too_early")
        val hold = echoAt - cut
        val inFade = if (plan.mode == Mode.CROSSFADE) ECHO_IN_FADE_MS else MICRO_FADE_MS
        return plan.copy(
            cutMs = cut,
            outHoldMs = hold,
            outFadeMs = (delayUs * ECHO_REPEATS / 1000).roundToLong(),
            // 回声单独响一会儿下一首再进来，不然回声被盖住听着像切歌
            inOffsetMs = hold + (delayUs * maxOf(1L, Math.round(ECHO_SOLO_US / delayUs)) / 1000).roundToLong(),
            inFadeMs = inFade,
            mode = Mode.ECHO_OUT,
            wash = false,
            beats = null,
            beatSkip = reason,
            bassSwapMs = null,
            mixBeats = null,
            auxSpeed = 1.0,
            tailGrid = unit?.label ?: "beat",
            headGrid = null,
            echoDelayMs = (delayUs / 1000).roundToLong(),
            echoVocal = if (vocal != null) worst.toDouble() else null,
            echoBackMs = ((lastAtUs - echoAtUs) / 1000).roundToLong(),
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
            val phrase = s.phraseBeats
            val mod = if (beats >= phrase) phrase else beats
            val label = if (mod == phrase) "phrase" else "half_phrase"
            val snapped = snap(mod, s.phraseStart % mod)
            if (abs(snapped - k) <= beats / 2) return GridUnit(label, snapped)
        }
        if (s.downbeatConfidence >= MIN_DOWNBEAT_CONFIDENCE) return GridUnit("bar", snap(s.barBeats, s.downbeat))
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

        // 前奏比正文安静但一下子就起来（清音吉他、镲片数拍、拨弦）也算猛起：淡入会把这一下吃掉。
        // 按开头几秒自己的水平量起音，真正的渐起（铺底慢慢推上来）在这里也是慢的
        val introEnd = minOf(smoothed.size, first + (HEAD_INTRO_US / head.blockUs).toInt())
        val intro = (first until introEnd).map { smoothed[it] }.sorted()
        val introReference = intro[((intro.size - 1) * LOUD_PERCENTILE).toInt()]
        val introReached = (first until introEnd).firstOrNull { smoothed[it] >= introReference - ATTACK_DROP_DB }
        val introAttackMs = ((introReached ?: introEnd) - first) * blockMs
        val introFirstSecondDb = firstSecondDb + reference - introReference
        val sharpIntro = introAttackMs <= SHARP_ATTACK_MS && introFirstSecondDb >= SHARP_FIRST_SECOND_DB

        val shape = when {
            attackMs <= SHARP_ATTACK_MS && firstSecondDb >= SHARP_FIRST_SECOND_DB -> HeadShape.SHARP
            sharpIntro -> HeadShape.SHARP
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

    /** 候选枚举用：节拍不可靠时补一个这个长度的普通交叉 */
    private const val ALT_CROSSFADE_MS = 3000L

    /** 两首直接接上时防爆音的极短交叉 */
    private const val MICRO_FADE_MS = 10L

    /** 格点切：切点离 A 结尾至少留这么久，最多可以提前这么久（再早就是把结尾整段扔了） */
    private const val BEAT_CUT_MIN_TAIL_MS = 200L
    private const val BEAT_CUT_MAX_TAIL_MS = 6000L

    /** 结尾网格可靠段结束得比切点早时，最多按已拟合周期外推这么久 */
    private const val BEAT_CUT_VALID_SLACK_MS = 5000L

    /** 硬切时提前多久交给辅助播放器：主播放器切到下一首要一点时间，下一首先到就等着，到点准时进 */
    private const val HARD_CUT_LEAD_MS = 500L

    /** 戛然而止的上一首在结尾收掉的时长 */
    private const val ABRUPT_OUT_FADE_MS = 50L

    /** 两首的节拍置信度都要到这个才对拍；0.25 以下基本是噪声，剩下的交给 beat_conf_min 特征 */
    const val MIN_BEAT_CONFIDENCE = 0.25

    /** 让上一首变速去对下一首的最大速度差。变速不变调（Signalsmith Stretch），8% 以内听不出毛病 */
    private const val MAX_STRETCH = 0.08

    /** 速度差小于这个不值得变速 */
    private const val MIN_STRETCH = 0.002

    /** 变速的交接里，切点比下一首进来早这么久（上一首的媒体时间），变速在这段里做完 */
    const val TEMPO_RAMP_LEAD_MS = 3000L

    /** 交接期间两首拍子最多错开这么多：超过就缩短交叉/不做长交接，0～45ms 交给模型判断 */
    private const val MAX_DRIFT_MS = 45.0
    private const val MIN_ALIGNED_OVERLAP_MS = 1500L

    /** 下一首进来至少比切点晚这么久，给主播放器切歌留时间 */
    private const val MIN_ENTRY_LEAD_MS = 200L

    /** 代价寻优：上一首的出点最多往前退几小节 */
    private const val MAX_BACK_BARS = 2

    /** 代价的各项权重（量纲都是“分”，0 最好）：短交接、变速到上限、漂移到上限、退一整段交接、两边都满 */
    private const val SHORT_MIX_COST = 0.35
    private const val STRETCH_COST = 0.4
    private const val DRIFT_COST = 0.3
    private const val BACK_COST = 0.3

    /** 跳过下一首没拍子的前奏：最多跳这么长，代价 */
    private const val MAX_INTRO_SKIP_MS = 16_000L
    private const val INTRO_SKIP_COST = 0.5
    private const val DENSITY_COST = 0.5

    /**
     * 长交接里两首人声完全重叠（每拍都两边都在唱）时加的代价，短交接按拍数折半。
     * 取 0.8 时重叠程度超过约 0.875 短交接才胜出（[SHORT_MIX_COST] 0.35）：对唱略多的长交接听着仍然可以
     */
    private const val VOCAL_CLASH_COST = 0.8

    /** 密度从 -[DENSITY_SPAN_DB] dB（空）到 0 dB（满）线性扣分 */
    private const val DENSITY_SPAN_DB = 10.0

    /**
     * 回声间隔按速度挑拍数，落在 250–450 ms 的好听区间里：慢歌半拍；常规流行、电音附点八分（3/4 拍，
     * DJ 常用，自带切分感）；快歌 1、3/2、2 拍里挑最接近 350 ms 的
     */
    private fun echoDelayUs(beatUs: Double): Double {
        val bpm = 60_000_000.0 / beatUs
        val multiples = when {
            bpm < ECHO_SLOW_BPM -> listOf(0.5)
            bpm < ECHO_FAST_BPM -> listOf(0.75)
            else -> listOf(1.0, 1.5, 2.0)
        }
        return multiples.map { it * beatUs }.minBy { abs(it - ECHO_TARGET_DELAY_US) }
    }

    private const val ECHO_SLOW_BPM = 110.0
    private const val ECHO_FAST_BPM = 145.0
    private const val ECHO_TARGET_DELAY_US = 350_000.0

    /** 回声单独响大约这么久下一首才进来（取整到回声次数，至少一次） */
    private const val ECHO_SOLO_US = 700_000.0

    /** 两首都不低于这个速度时只做短交接 */
    private const val FAST_BPM = 160.0
    private const val ECHO_REPEATS = 6
    private const val ECHO_LEAD_MS = 1500L
    private const val ECHO_IN_FADE_MS = 300L

    /** 回声点最多比可信的节拍网格晚这么久 */
    private const val ECHO_MAX_EXTRAPOLATE_US = 10_000_000.0

    /** 回声点附近人声概率的上限（[VocalDetector] 在这个门槛上能挡住约 97% 的人声） */
    private const val ECHO_MAX_VOCAL = 0.75f

    /** 回声点最多往前挪多久去躲人声（再往前就丢太多了） */
    private const val ECHO_MAX_BACK_US = 5_000_000.0

    /** 滤波冲刷：下一首进来前多久开始冲刷上一首 */
    const val WASH_BEFORE_MS = 3000L

    /** 滤波冲刷：下一首进来后多久上一首收完 */
    const val WASH_AFTER_MS = 2000L

    /** 上一首降到比结尾前响的部分低这么多 dB 时下一首进来（试听 6 dB 比 12 dB 好：12 dB 时上一首已经基本听不见） */
    private const val WASH_ENTRY_DROP_DB = 6.0
    private const val WASH_SMOOTH_US = 300_000L
    private const val WASH_REFERENCE_US = 8_000_000L
    private const val WASH_REFERENCE_PERCENTILE = 0.8

    /** 结尾本身在渐弱时，下一首最多比原定开始淡出提前这么多进来 */
    private const val WASH_MAX_EARLY_MS = 4000L

    /** 回声点最多往前挪几个小节（再往前就不是"结尾"了，回声后面那段原曲被切掉太多） */
    private const val ECHO_MAX_BACK_BARS = 2

    /** 看人声时回声那一拍前后各多看多久 */
    private const val ECHO_VOCAL_MARGIN_US = 300_000.0

    /** DJ 式交接的拍数（4/4 时；其他拍号取最近的整小节），先试长的，速度差太大时退到短的 */
    private const val MIX_BEATS_LONG = 16
    private const val MIX_BEATS_SHORT = 8

    /**
     * 高频起音占比低于这个算没有鼓。测试歌：有鼓的流行/摇滚/电子 0.034–0.064，
     * 钢琴弹唱（Someone Like You 开头）0.017–0.030，钢琴独奏、交响 0.001–0.02。
     * 只配合 [DOUBLED_SUSPECT_BPM] 用，不单独拦对拍
     */
    const val MIN_PERCUSSION = 0.032

    /** 调性置信度到这么多才拿来判断和不和谐 */
    private const val MIN_KEY_CONFIDENCE = 0.8

    fun keyClash(a: KeyDetector.Key?, b: KeyDetector.Key?): Boolean =
        a != null && b != null && a.confidence >= MIN_KEY_CONFIDENCE && b.confidence >= MIN_KEY_CONFIDENCE &&
            !KeyDetector.compatible(a, b)

    /** 认出的速度不低于这个时，才怀疑是没鼓的慢歌被认成了两倍快（一半是 57 BPM 以上的慢歌） */
    private const val DOUBLED_SUSPECT_BPM = 115.0

    private fun suspectDoubled(b: Beats) = b.bpm >= DOUBLED_SUSPECT_BPM && b.grid.percussion < MIN_PERCUSSION

    /** 小节、乐句检测的置信度要到这个才用 */
    const val MIN_DOWNBEAT_CONFIDENCE = 0.5
    private const val MIN_PHRASE_CONFIDENCE = 0.5

    /** 离 [target] 拍最近的整小节拍数，至少一小节 */
    private fun barMultiple(target: Int, bar: Int) = (Math.round(target.toDouble() / bar).toInt() * bar).coerceAtLeast(bar)


    /** DJ 式交接里下一首推上来至少要这么久，或者至少下一首的这么多拍（快歌按拍数，取短的） */
    private const val MIN_MIX_FADE_IN_MS = 1500L
    private const val MIN_MIX_FADE_IN_BEATS = 4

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

    /** 按前奏自己的水平量起音时看开头多长 */
    private const val HEAD_INTRO_US = 3_000_000L
    private const val SHARP_FIRST_SECOND_DB = -8f
    private const val SLOW_ATTACK_MS = 1000.0
    private const val SLOW_FIRST_SECOND_DB = -15f
}
