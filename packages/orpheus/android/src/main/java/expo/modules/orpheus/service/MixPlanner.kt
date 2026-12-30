package expo.modules.orpheus.service

import androidx.media3.common.util.UnstableApi
import expo.modules.orpheus.mixer.MixLane
import expo.modules.orpheus.mixer.MixPoint
import expo.modules.orpheus.mixer.MixProgram
import expo.modules.orpheus.mixer.MixSide
import expo.modules.orpheus.mixer.MixTarget

@UnstableApi
internal object MixPlanner {
    private const val MIN_OVERLAP_US = 1_500_000L

    fun compose(plan: TransitionPlanner.Plan): MixProgram? {
        if (plan.mode != TransitionPlanner.Mode.BEAT_MIX && plan.mode != TransitionPlanner.Mode.CROSSFADE) return null
        if (plan.wash || plan.echoDelayMs != null || plan.auxSpeed !in 0.92..1.08) return null
        if (plan.outHoldMs !in 0L..120_000L || plan.inOffsetMs !in 0L..120_000L ||
            plan.outFadeMs !in 1L..120_000L || plan.inFadeMs !in 1L..120_000L ||
            plan.bassSwapMs?.let { it !in 0L..120_000L } == true
        ) return null

        val tail = density(plan.tailDensityDb)
        val head = density(plan.headDensityDb)
        val clash = plan.vocalClash
        if (clash != null && clash !in 0.0..1.0) return null
        val crowding = minOf(tail, head)
        val vocal = VocalDuck.amount(clash).toFloat()

        // 每帧一微秒。hold、进歌和换低音由 transitionShape 映射一次，淡出已是输出时长。
        val shape = plan.transitionShape(1_000_000)
        val start = shape.inOffsetFrames
        val end = shape.holdFrames + shape.fadeFrames
        val overlap = end - start
        if (end > 120_000_000L || overlap < MIN_OVERLAP_US) return null
        val swap = shape.bassSwapFrames
        val aligned = swap in (start + overlap / 5)..(end - overlap / 5)
        val center = if (aligned) swap else start + (shape.inFadeFrames / 2).coerceIn(overlap / 4, overlap / 2)
        val release = end - overlap / 10
        val lanes = mutableListOf<MixLane>()

        fun trim(side: MixSide, target: MixTarget, peak: Long, depth: Float) {
            if (depth < 0.005f) return
            lanes += MixLane(side, target, listOf(
                MixPoint(start, 1f), MixPoint(peak, 1f - depth), MixPoint(release, 1f),
            ))
        }

        // 换低音和 VocalDuck 已处理主要冲突。入歌高频稍早让位，出歌中频稍晚收。
        val rise = center - start
        val fall = release - center
        trim(MixSide.IN, MixTarget.HIGH, center - rise / 3, tail * 0.08f)
        trim(MixSide.OUT, MixTarget.LOW, center, crowding * if (aligned) 0.05f else 0.16f)
        trim(MixSide.OUT, MixTarget.GAIN, center, crowding * 0.06f + vocal * 0.04f)
        trim(MixSide.OUT, MixTarget.MID, center + fall / 4, head * 0.06f + vocal * 0.10f)

        if (crowding > 0.45f) {
            lanes += MixLane(MixSide.OUT, MixTarget.HIGH_PASS_HZ, listOf(
                MixPoint(start, 0f), MixPoint(center, 120f * crowding), MixPoint(end, 650f * crowding),
            ))
        }
        if (tail > 0.6f && rise >= 750_000L) {
            lanes += MixLane(MixSide.IN, MixTarget.LOW_PASS_HZ, listOf(
                MixPoint(start, 12_000f - 8_000f * tail), MixPoint(center, 21_000f),
                MixPoint(center + fall / 2, 0f),
            ))
        }

        // 对拍淡出占后半段拍数。仅在两侧都有小节依据、冲突低且有足够衰减空间时送出。
        val beats = plan.mixBeats ?: 0
        val beatUs = if (beats >= 8) shape.fadeFrames * 2 / beats else 0L
        val onGrid = aligned && swap == shape.holdFrames && plan.beats != null &&
            structured(plan.tailGrid) && structured(plan.headGrid) && beats % 2 == 0
        val enoughTime = beatUs in 250_000L..1_000_000L && rise >= 2 * beatUs && overlap >= 4_000_000L
        val measured = plan.tailDensityDb?.isFinite() == true && plan.headDensityDb?.isFinite() == true
        if (onGrid && enoughTime && measured && clash != null && clash < 0.15 && crowding < 0.75f) {
            val space = (1f - crowding / 0.75f) * (1 - clash / 0.15).toFloat()
            lanes += MixLane(MixSide.OUT, MixTarget.DELAY_SEND, listOf(
                MixPoint(center - beatUs, 0f), MixPoint(center, 0.08f * space), MixPoint(center + beatUs, 0f),
            ))
            if (head < 0.7f) {
                lanes += MixLane(MixSide.OUT, MixTarget.REVERB_SEND, listOf(
                    MixPoint(center, 0f), MixPoint(center + beatUs, 0.12f * space), MixPoint(end, 0f),
                ))
            }
            return MixProgram(lanes, delayUs = beatUs, tailUs = beatUs)
        }
        return if (lanes.isEmpty()) null else MixProgram(lanes)
    }

    data class Option(val program: MixProgram, val features: DoubleArray)

    val featureNames = arrayOf("exit", "sweep", "delay", "room", "exit_clash", "exit_head", "wet_density")

    internal data class Timing(val start: Long, val pivot: Long, val end: Long, val beat: Long)

    private fun timing(plan: TransitionPlanner.Plan): Timing? {
        if (plan.mode != TransitionPlanner.Mode.BEAT_MIX || plan.beats == null) return null
        if (plan.headDensityDb?.isFinite() != true || plan.tailDensityDb?.isFinite() != true) return null
        val beats = plan.mixBeats ?: return null
        if (plan.vocalClash == null) return null
        if (beats < 8 || beats % 2 != 0 || !structured(plan.tailGrid) || !structured(plan.headGrid)) return null
        val shape = plan.transitionShape(1_000_000)
        val start = shape.inOffsetFrames
        val pivot = shape.holdFrames
        val end = pivot + shape.fadeFrames
        val beat = shape.fadeFrames * 2 / beats
        if (beat !in 250_000L..1_000_000L || pivot - start <= 2 * beat || pivot != shape.bassSwapFrames) return null
        return Timing(start, pivot, end, beat)
    }

    internal fun Timing.exit(depth: Float, sustain: Boolean = false): List<MixLane> {
        val mid = if (sustain) {
            listOf(MixPoint(start, 1f), MixPoint(pivot - beat, .9f),
                MixPoint(pivot, .55f), MixPoint(pivot + beat, .17f))
        } else {
            listOf(MixPoint(start, 1f), MixPoint(pivot - 2 * beat, 1f - .73f * depth),
                MixPoint(pivot, 1f - .83f * depth))
        }
        val gain = if (sustain) {
            listOf(MixPoint(start, 1f), MixPoint(pivot - beat, .95f),
                MixPoint(pivot + beat, .25f), MixPoint(end, 0f))
        } else {
            listOf(MixPoint(start, 1f), MixPoint(pivot - beat, 1f - .4f * depth),
                MixPoint(pivot, 1f - .75f * depth), MixPoint(end, 0f))
        }
        return listOf(MixLane(MixSide.OUT, MixTarget.MID, mid), MixLane(MixSide.OUT, MixTarget.GAIN, gain))
    }

    fun adaptiveExit(
        plan: TransitionPlanner.Plan, base: MixProgram, tail: Envelope?, head: Envelope?,
        threshold: Double, observe: ((ExitWindow) -> Unit)?,
    ): MixProgram {
        val timing = timing(plan) ?: return base
        val window = TransitionFeatureResolver.exitWindow(plan, tail, head, timing.pivot, timing.beat)
        if (window != null) observe?.invoke(window)
        val sustain = window != null && window.score >= threshold
        return MixProgram(timing.exit(1f, sustain), timing.beat)
    }

    fun options(plan: TransitionPlanner.Plan, base: MixProgram): List<Option> {
        val options = mutableListOf(Option(base, DoubleArray(featureNames.size)))
        val timing = timing(plan) ?: return options
        val (start, pivot, end, beat) = timing
        val clash = plan.vocalClash ?: return options
        val head = density(plan.headDensityDb).toDouble()
        val crowding = minOf(head, density(plan.tailDensityDb).toDouble())
        // 0 = dry, 1 = echo, 2 = room. Keep the two sends mutually exclusive.
        for (depth in listOf(0f, 0.5f, 1f)) {
            for (sweep in listOf(0f, 0.5f, 1f)) {
                for (send in 0..2) {
                    if (depth == 0f && sweep == 0f && send == 0) continue
                    val lanes = mutableListOf<MixLane>()
                    fun lane(target: MixTarget, vararg points: MixPoint) {
                        lanes += MixLane(MixSide.OUT, target, points.toList())
                    }
                    if (depth > 0f) lanes += timing.exit(depth)
                    if (sweep > 0f) {
                        lane(MixTarget.HIGH_PASS_HZ, MixPoint(start, 0f), MixPoint(pivot - 2 * beat, 180f * sweep),
                            MixPoint(pivot, 1900f * sweep), MixPoint(end, 4800f * sweep))
                    }
                    if (send == 1) {
                        lane(MixTarget.DELAY_SEND, MixPoint(pivot - beat, 0f), MixPoint(pivot - beat / 2, .85f),
                            MixPoint(pivot, .85f), MixPoint(pivot + beat / 4, 0f))
                    }
                    if (send == 2) {
                        lane(MixTarget.REVERB_SEND, MixPoint(pivot - 2 * beat, 0f), MixPoint(pivot - beat, .8f),
                            MixPoint(pivot, .6f), MixPoint(pivot + beat, 0f))
                    }
                    val features = doubleArrayOf(
                        depth.toDouble(), sweep.toDouble(), if (send == 1) 1.0 else 0.0, if (send == 2) 1.0 else 0.0,
                        depth * clash, depth * head, if (send == 0) 0.0 else crowding,
                    )
                    options += Option(MixProgram(lanes, beat, if (send == 0) 0L else 3 * beat), features)
                }
            }
        }
        return options
    }

    private fun density(db: Double?): Float =
        if (db != null && db.isFinite()) ((db + 10) / 10).coerceIn(0.0, 1.0).toFloat() else 0f

    private fun structured(grid: String?) = grid == "bar" || grid == "half_phrase" || grid == "phrase"
}
