package expo.modules.orpheus.service

import androidx.media3.common.util.UnstableApi
import expo.modules.orpheus.mixer.MixLane
import expo.modules.orpheus.mixer.MixPoint
import expo.modules.orpheus.mixer.MixProgram
import expo.modules.orpheus.mixer.MixSide
import expo.modules.orpheus.mixer.MixTarget
import kotlin.math.abs
import kotlin.math.roundToLong

/** Play the incoming attack dry. Start shaping the outgoing track before the attack. */
@UnstableApi
internal object ReleaseTransitions {
    private fun sends(start: Long, pivot: Long, end: Long, pulse: Long?): List<MixProgram> {
        fun lane(target: MixTarget, peak: Float) = MixLane(MixSide.OUT, target, listOf(
            MixPoint(start, 0f), MixPoint(pivot, peak), MixPoint(end, 0f),
        ))
        val room = lane(MixTarget.REVERB_SEND, .34f)
        val sweep = MixLane(MixSide.OUT, MixTarget.HIGH_PASS_HZ, listOf(
            MixPoint(start, 0f), MixPoint(pivot, 160f), MixPoint(end, 950f),
        ))
        val programs = mutableListOf(
            MixProgram(emptyList()), MixProgram(listOf(room), tailUs = 850_000),
            MixProgram(listOf(sweep, room), tailUs = 650_000),
        )
        if (pulse != null) {
            val echo = lane(MixTarget.DELAY_SEND, .30f)
            programs += MixProgram(listOf(echo), pulse, pulse * 2)
        }
        return programs
    }

    fun plans(
        raw: TransitionPlanner.Plan, tail: Envelope, head: Envelope?, maxFadeMs: Long,
    ): List<TransitionPlanner.Plan> {
        val end = raw.audioEndMs ?: return emptyList()
        if (head == null || head.blockUs <= 0 || tail.blockUs <= 0 || end > tail.endUs / 1000) return emptyList()
        val limit = minOf(maxFadeMs, 6000L, (end - 1500) / 2, end - tail.startUs / 1000)
        if (limit < 1200) return emptyList()
        val first = head.db.indices.firstOrNull { head.db[it].isFinite() && head.db[it] >= -40f }
            ?: return emptyList()
        val onset = head.blockStartUs(first) / 1000
        val cue = minOf((onset - 200).coerceAtLeast(0), raw.inStartMs.coerceAtLeast(0))
        val lead = onset - cue
        if (lead !in 0..(limit - 900)) return emptyList()

        val grid = tail.beats?.takeIf {
            it.confidence in TransitionPlanner.MIN_BEAT_CONFIDENCE..1.0 && it.periodUs in 250000.0..950000.0
        }
        val pulse = grid?.periodUs?.roundToLong()
        val beat = (pulse ?: 450000) / 1000
        val from = end - limit + lead + 750
        val peak = tail.db.indices.filter { tail.blockStartUs(it) / 1000 in (end - limit)..end }
            .map { tail.db[it] }.filter { it.isFinite() }.maxOrNull() ?: return emptyList()
        val release = tail.db.indices.lastOrNull {
            tail.db[it] >= maxOf(-38f, peak - 9) && tail.blockStartUs(it) / 1000 in from..end
        }?.let { minOf(end, tail.blockStartUs(it + 1) / 1000) } ?: end
        val anchors = linkedSetOf(release, release - beat, end - 2 * beat, end - 120)
        if (grid != null) {
            val beats = grid.grid.beatTimesUs.map { ((it + grid.originUs) / 1000.0).roundToLong() }
                .filter { it in from..(end - 50) && it * 1000 in grid.validFromUs..grid.validToUs }
            beats.minByOrNull { abs(it - release) }?.let { anchors.add(it) }
            beats.minByOrNull { abs(it - (end - 4 * beat)) }?.let { anchors.add(it) }
        }

        val result = ArrayList<TransitionPlanner.Plan>()
        for (mark in anchors) {
            if (mark !in from..(end - 30)) continue
            val overlap = end - mark + lead
            if (cue + overlap > head.endUs / 1000) continue
            val pre = minOf(limit - overlap, maxOf(750L, 2 * beat))
            val span = overlap + pre
            val fade = minOf(span, end - mark + beat)
            val clock = TransitionProgram.Clock(end - span, pre, span - fade, fade, cue, 1.0)
            val hit = (pre + lead) * 1000
            val window = minOf(beat * 1000, hit / 2)
            val tailEnd = minOf(span * 1000, hit + window / 2)
            for (program in sends(hit - window * 2, hit - window / 2, tailEnd, pulse)) {
                result += TransitionProgram(clock, maxOf(TransitionPlanner.MICRO_FADE_MS, lead), null, program)
                    .compile(end, raw.naturalFadeMs ?: 0L)
            }
        }
        return result
    }
}
