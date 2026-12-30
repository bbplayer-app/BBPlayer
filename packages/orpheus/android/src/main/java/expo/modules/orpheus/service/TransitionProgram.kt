package expo.modules.orpheus.service

import androidx.media3.common.util.UnstableApi
import expo.modules.orpheus.mixer.MixLane
import expo.modules.orpheus.mixer.MixPoint
import expo.modules.orpheus.mixer.MixProgram
import expo.modules.orpheus.mixer.MixSide
import expo.modules.orpheus.mixer.MixTarget
import expo.modules.orpheus.mixer.TempoRamp
import expo.modules.orpheus.service.MixPlanner.exit
import expo.modules.orpheus.service.TransitionPlanner.Mode
import expo.modules.orpheus.service.TransitionPlanner.Plan
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.roundToLong

/** Gen 8. All scheduling decisions precede the legacy display label. */
@UnstableApi
internal data class TransitionProgram(
    val clock: Clock,
    val fadeInMs: Long,
    val bassSwapMs: Long?,
    val automation: MixProgram,
) {
    /** Deck A media times in ms. Fade lengths and automation are on the output clock. */
    data class Clock(
        val cutMs: Long,
        val entryMs: Long,
        val holdMs: Long,
        val fadeMs: Long,
        val startMs: Long,
        val rate: Double,
        val sync: Sync? = null,
    ) {
        fun outputUs(mediaMs: Long) = TempoRamp.inputToOutput(
            mediaMs * 1000.0, rate, TempoRamp.DURATION_MS * 1000.0,
        ).roundToLong()

        val overlapMs get() = fadeMs + (outputUs(holdMs) - outputUs(entryMs)) / 1000
    }

    data class Sync(
        val match: TransitionPlanner.BeatMatch,
        val count: Int,
        val periodUs: Long,
        val tailGrid: String,
        val headGrid: String,
        val driftMs: Double,
    )

    fun compile(endMs: Long, naturalFadeMs: Long): Plan {
        val sync = clock.sync
        val label = when {
            sync != null -> Mode.BEAT_MIX
            automation.lanes.any { it.target == MixTarget.DELAY_SEND } -> Mode.ECHO_OUT
            clock.overlapMs <= 0 && clock.fadeMs <= TransitionPlanner.MICRO_FADE_MS -> Mode.HARD_CUT
            clock.overlapMs <= 0 -> Mode.FADE_THEN_CUT
            clock.fadeMs < fadeInMs -> Mode.FADE_IN
            else -> Mode.CROSSFADE
        }
        return Plan(
            cutMs = clock.cutMs, outHoldMs = clock.holdMs, outFadeMs = clock.fadeMs,
            inOffsetMs = clock.entryMs, inFadeMs = fadeInMs, inStartMs = clock.startMs,
            source = "analyzed", mode = label, audioEndMs = endMs, naturalFadeMs = naturalFadeMs,
            beats = sync?.match, auxSpeed = clock.rate, mixBeats = sync?.count,
            tailGrid = sync?.tailGrid, headGrid = sync?.headGrid, bassSwapMs = bassSwapMs,
            automation = automation,
        )
    }

    companion object {
        private fun grid(beats: Beats?): Beats? {
            if (beats == null || beats.confidence !in TransitionPlanner.MIN_BEAT_CONFIDENCE..1.0 ||
                beats.periodUs !in 150_000.0..2_000_000.0 || beats.bpm !in 30.0..400.0) return null
            return if (TransitionPlanner.suspectDoubled(beats)) beats.halved() else beats
        }

        private fun Beats.meter() = grid.structure?.takeIf {
            it.downbeatConfidence >= TransitionPlanner.MIN_DOWNBEAT_CONFIDENCE && it.barBeats in 2..12
        }?.barBeats

        // Project two reliable grid intervals onto a common output clock. No EQ or fade-in decision here.
        private fun align(
            a: Beats, b: Beats, end: Long, start: Long, rate: Double, ratio: Double, count: Int,
        ): Clock? {
            val period = a.periodUs / rate
            val drift = abs(b.bpm * ratio / (a.bpm * rate) - 1) * count * period / 2000
            if (drift > TransitionPlanner.MAX_DRIFT_MS) return null
            val last = floor((end * 1000.0 - a.firstBeatUs) / a.periodUs).toLong()
            val first = ceil((start * 1000.0 - b.firstBeatUs) / b.periodUs).toLong()
            val outGrid = TransitionPlanner.gridUnit(a.grid.structure, count, last, true)
            val inGrid = TransitionPlanner.gridUnit(b.grid.structure, count, first, false)
            val stop = a.firstBeatUs + (outGrid?.snapped ?: last) * a.periodUs
            val begin = b.firstBeatUs + (inGrid?.snapped ?: first) * b.periodUs
            if (stop - count * a.periodUs < a.validFromUs - a.periodUs || stop > a.validToUs.toDouble() + a.periodUs ||
                begin < b.validFromUs - b.periodUs || begin + count * period > b.validToUs.toDouble() + b.periodUs) return null
            val half = count / 2
            val pivotA = stop - half * a.periodUs
            val pivotB = begin + (half * period / b.periodUs).roundToLong() * b.periodUs
            val entry = ((pivotA - (pivotB - start * 1000) * rate) / 1000).roundToLong()
            val hold = (pivotA / 1000).roundToLong()
            val lead = if (rate == 1.0) 800L else TransitionPlanner.TEMPO_RAMP_LEAD_MS
            if (entry >= hold || hold - entry > 30_000 || entry <= lead) return null
            val match = TransitionPlanner.BeatMatch(
                0, abs(b.bpm * ratio / a.bpm - 1) * 100, hold, (pivotB / 1000).roundToLong(),
            )
            return Clock(entry - lead, lead, hold - entry + lead, (half * period / 1000).roundToLong(),
                start, rate, Sync(match, count, period.roundToLong(), outGrid?.label ?: "beat", inGrid?.label ?: "beat", drift))
        }

        private fun clocks(
            end: Long, natural: Long, start: Long, maxFadeMs: Long, a: Beats?, b: Beats?, clash: Boolean,
        ): List<Clock> = buildList {
            val micro = TransitionPlanner.MICRO_FADE_MS
            val limit = maxFadeMs.coerceIn(micro, 30_000)
            val lengths = listOf(0L, limit / 2, limit, natural.coerceIn(micro, limit)).distinct()
            for (overlap in lengths) {
                val span = maxOf(500L, overlap, natural.coerceAtMost(limit))
                for (fade in listOf(micro, span.coerceAtMost(limit), minOf(overlap, limit)).distinct()) {
                    if (fade < micro) continue
                    add(Clock(end - span, span - overlap, span - fade, fade, start, 1.0))
                }
            }
            if (a == null || b == null) return@buildList
            val meterA = a.meter()
            val meterB = b.meter()
            if (meterA != null && meterB != null && maxOf(meterA, meterB) % minOf(meterA, meterB) != 0) return@buildList
            val bar = maxOf(meterA ?: 0, meterB ?: 0).takeIf { it > 0 } ?: BeatTracker.BAR
            val ratio = listOf(.5, 1.0, 2.0).minBy { abs(b.bpm * it / a.bpm - 1) }
            val matched = b.bpm * ratio / a.bpm
            if (abs(matched - 1) > TransitionPlanner.MAX_STRETCH) return@buildList
            val rates = mutableListOf(1.0)
            if (abs(matched - 1) > TransitionPlanner.MIN_STRETCH) rates += matched
            // Tempo matching can stand alone when phase extrapolation is unreliable.
            if (rates.size > 1 && !clash && limit >= 1500) {
                val lead = TransitionPlanner.TEMPO_RAMP_LEAD_MS
                val fade = minOf(limit, (4 * b.periodUs / 1000).roundToLong())
                val cut = end - lead - ceil(fade * matched).toLong()
                add(Clock(cut, lead, lead, fade, start, matched))
            }
            val starts = mutableListOf(start)
            val skip = b.validFromUs / 1000 - start
            if (TransitionPlanner.allowIntroSkip && skip > b.periodUs / 1000 && skip <= TransitionPlanner.MAX_INTRO_SKIP_MS) {
                starts += start + skip
            }
            for (intro in starts) for (rate in rates) for (bars in 2..4) {
                val count = bars * bar
                if (count % 2 != 0 || count > 18 || (bars > 2 && (clash || a.bpm >= 160))) continue
                align(a, b, end - natural, intro, rate, ratio, count)?.let { add(it) }
            }
        }

        /** Compute independent controls over the available output interval, including unquantized overlaps. */
        private data class Arrangement(val automation: MixProgram, val cost: Double)
        private data class Controls(val choices: List<Arrangement>, val conflict: Double)

        private fun controls(clock: Clock, tail: Envelope, head: Envelope?, beatUs: Long?, threshold: Double): Controls {
            val start = clock.outputUs(clock.entryMs)
            val end = clock.outputUs(clock.holdMs) + clock.fadeMs * 1000
            val length = end - start
            if (length < 500_000) return Controls(listOf(Arrangement(MixProgram(emptyList()), 0.0)), 0.0)
            val pivot = clock.outputUs(clock.holdMs).coerceIn(start + length / 3, end - length / 3)
            val step = minOf(beatUs ?: 500_000, (pivot - start) / 3, (end - pivot) / 3)
            val window = TransitionFeatureResolver.exitWindow(
                clock.cutMs, clock.startMs, clock.rate, start, tail, head, pivot, step,
            )
            val lanes = mutableListOf<MixLane>()
            val conflict = window?.let { it.incoming * it.outgoing } ?: 0.0
            val depth = (0.35 + conflict).coerceAtMost(1.0)
            if (window != null && length >= 1_500_000) {
                val timing = MixPlanner.Timing(start, pivot, end, step)
                val weight = maxOf(depth, (length / 6_000_000.0).coerceAtMost(1.0))
                lanes += timing.exit(weight.toFloat(), window.score >= threshold)
            }
            if (conflict >= .20) {
                lanes += MixLane(MixSide.OUT, MixTarget.HIGH_PASS_HZ, listOf(
                    MixPoint(start, 0f), MixPoint(pivot, 120f), MixPoint(end, 950f),
                ))
            }
            if (window != null && window.riseDb > 3 && length >= 2_000_000) {
                lanes += MixLane(MixSide.IN, MixTarget.LOW_PASS_HZ, listOf(
                    MixPoint(start, 8000f), MixPoint(pivot, 21000f), MixPoint(pivot + step, 0f),
                ))
            }
            val space = window?.takeIf { it.incoming < .2 && it.riseDb < 3 }
            val delay = space != null && space.outgoing < .25 && beatUs != null &&
                beatUs in 250_000L..1_000_000L && length >= 4 * beatUs
            val room = space != null
            if (delay) {
                lanes += MixLane(MixSide.OUT, MixTarget.DELAY_SEND, listOf(
                    MixPoint(pivot - step, 0f), MixPoint(pivot, .32f), MixPoint(pivot + step, 0f),
                ))
            }
            if (room) {
                lanes += MixLane(MixSide.OUT, MixTarget.REVERB_SEND, listOf(
                    MixPoint(pivot - step, 0f), MixPoint(pivot, .24f), MixPoint(pivot + step, 0f),
                ))
            }
            // Each eligible lane can be omitted independently. A quiet window
            // admits sends, a crowded or rising window admits filters (at most four lanes).
            val benefits = lanes.map { lane ->
                val w = requireNotNull(window)
                when (lane.target) {
                    MixTarget.MID -> .24 * conflict + .08 * w.incoming - .025
                    MixTarget.GAIN -> .12 * depth + .07 * w.incoming - .06
                    MixTarget.HIGH_PASS_HZ -> .3 * (depth - .65)
                    MixTarget.LOW_PASS_HZ -> (.015 * (w.riseDb - 6)).coerceAtMost(.15)
                    MixTarget.DELAY_SEND -> .08 - .32 * w.outgoing
                    MixTarget.REVERB_SEND -> (.25 * (w.score - threshold)).coerceIn(-.1, .1)
                    else -> error("Unexpected automation target")
                }
            }
            val choices = (0 until (1 shl lanes.size)).map { mask ->
                var cost = 0.0
                val selected = lanes.filterIndexed { index, _ ->
                    val enabled = mask and (1 shl index) != 0
                    if (enabled != (benefits[index] > 0)) cost += abs(benefits[index])
                    enabled
                }
                val echo = selected.any { it.target == MixTarget.DELAY_SEND }
                val wet = echo || selected.any { it.target == MixTarget.REVERB_SEND }
                val automation = MixProgram(
                    selected, if (echo) requireNotNull(beatUs) else 375_000L, if (wet) 3 * step else 0L,
                )
                Arrangement(automation, cost)
            }
            return Controls(choices, conflict)
        }

        /** Gen 8.0 uses a deterministic timing cost. The legacy tree's mode columns never enter it. */
        fun rank(
            raw: Plan, tail: Envelope, head: Envelope?, maxFadeMs: Long, threshold: Double,
            biases: Map<String, Double>,
            continuity: TransitionContinuity? = null,
        ): List<AutoMixScorer.ScoredPlan> {
            val end = raw.audioEndMs ?: return emptyList()
            val natural = raw.naturalFadeMs ?: 0L
            val a = grid(tail.beats)
            val b = grid(head?.beats)
            val attack = TransitionPlanner.head(head)
            val sharp = attack?.shape == TransitionPlanner.HeadShape.SHARP
            val clash = TransitionPlanner.keyClash(tail.key, head?.key)
            val clocks = clocks(end, natural, raw.inStartMs, maxFadeMs, a, b, clash)
            val ranked = mutableListOf<AutoMixScorer.ScoredPlan>()
            for (clock in clocks) {
                if (clock.cutMs < clock.holdMs + clock.fadeMs + 1500) continue
                val overlap = clock.overlapMs
                val sync = clock.sync
                val beat = sync?.periodUs ?: a?.let { (it.periodUs / clock.rate).roundToLong() }
                val (choices, conflict) = controls(clock, tail, head, beat, threshold)
                val rise = overlap - clock.fadeMs
                val targetFade = when {
                    rise >= 1000 -> rise
                    sharp -> TransitionPlanner.MICRO_FADE_MS
                    else -> overlap.coerceAtLeast(TransitionPlanner.MICRO_FADE_MS)
                }
                val fades = listOf(TransitionPlanner.MICRO_FADE_MS, targetFade, overlap).distinct()
                val swaps = mutableListOf<Long?>(null)
                if (overlap >= 1500) {
                    val pivot = clock.holdMs.takeIf { it > clock.entryMs } ?:
                        clock.entryMs + overlap / 2
                    val shift = (beat ?: 500_000) / 1000
                    for (time in listOf(pivot, pivot - shift, pivot + shift)) {
                        if (time - clock.entryMs >= 250 && clock.holdMs + clock.fadeMs - time >= 250) swaps += time
                    }
                }
                val targetOverlap = when {
                    sharp -> 0L
                    clash -> minOf(2000L, maxFadeMs)
                    else -> maxOf(natural, attack?.attackMs ?: 0L, maxFadeMs / 2).coerceAtMost(maxFadeMs)
                }
                val targetOut = if (natural < 500 && sharp) TransitionPlanner.MICRO_FADE_MS else
                    maxOf(natural, overlap / 2).coerceIn(10L, maxFadeMs.coerceAtLeast(10L))
                val timingCost = if (sync == null) {
                    abs(overlap - targetOverlap) / 6000.0 + abs(clock.fadeMs - targetOut) / 4000.0
                } else {
                    // A coherent grid supports a longer blend; competing voices shorten it.
                    val confidence = minOf(requireNotNull(a).confidence, requireNotNull(b).confidence)
                    val structure = listOf(sync.tailGrid, sync.headGrid).count { it != "beat" }
                    val support = confidence + .25 * structure - .55
                    val duration = overlap / 1000.0
                    val omitted = (end - clock.cutMs - clock.holdMs - clock.fadeMs * clock.rate).coerceAtLeast(0.0)
                    sync.driftMs / 90 + omitted / 12000 + (clock.startMs - raw.inStartMs) / 4000.0 -
                        support + duration * (.19 * conflict - .07 * support) + (duration - 12).coerceAtLeast(0.0) * .3
                }
                val rateCost = abs(clock.rate - 1) * 4
                val tempoBenefit = if (sync == null && clock.rate != 1.0) .35 else 0.0
                val preferSwap = overlap >= 2500 && a != null && b != null &&
                    minOf(a.grid.percussion, b.grid.percussion) >= TransitionPlanner.MIN_PERCUSSION
                for (fade in fades) for (swap in swaps) for (choice in choices) {
                    if (fade <= 0L) continue
                    val fadeCost = abs(fade - targetFade) / 3000.0
                    val bassCost = if ((swap != null) == preferSwap) 0.0 else .2
                    val shiftCost = if (swap != null && swap != swaps[1]) .06 else 0.0
                    val score = tempoBenefit - rateCost - timingCost - fadeCost - bassCost - shiftCost - choice.cost
                    val program = TransitionProgram(clock, fade, swap, choice.automation)
                    val plan = program.compile(end, natural)
                    val bias = biases[plan.mode.name] ?: 0.0
                    val cost = continuity?.measure(plan)
                    ranked += AutoMixScorer.ScoredPlan(
                        plan, doubleArrayOf(), score - (cost?.total ?: 0.0), bias, score, cost,
                    )
                }
            }
            return ranked.sortedByDescending { it.biasedScore }
        }
    }
}
