package expo.modules.orpheus.service

import androidx.media3.common.util.UnstableApi
import expo.modules.orpheus.mixer.MixLane
import expo.modules.orpheus.mixer.MixPoint
import expo.modules.orpheus.mixer.MixProgram
import expo.modules.orpheus.mixer.MixSide
import expo.modules.orpheus.mixer.MixTarget
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.roundToLong

@UnstableApi
internal object ExpandedTransitions {
    private const val MICRO = TransitionPlanner.MICRO_FADE_MS

    // Use measured transients near the fitted grid. A single aligned attack does
    // not imply tempo lock, so these clocks keep both decks at native speed.
    private fun beat(
        beats: Beats?, from: Long, to: Long, phrase: Boolean = false, first: Boolean = false,
    ): Long? {
        if (beats == null || beats.confidence !in TransitionPlanner.MIN_BEAT_CONFIDENCE..1.0 ||
            beats.periodUs !in 150_000.0..2_000_000.0) return null
        val low = maxOf(from, beats.validFromUs / 1000)
        val high = minOf(to, beats.validToUs / 1000)
        if (low > high) return null
        val last = floor((high * 1000.0 - beats.firstBeatUs) / beats.periodUs).toLong()
        val index = if (first) {
            ceil((low * 1000.0 - beats.firstBeatUs) / beats.periodUs).toLong()
        } else if (phrase) {
            val structure = beats.grid.structure ?: return null
            if (structure.barBeats !in 2..12) return null
            TransitionPlanner.gridUnit(structure, structure.phraseBeats, last, true)?.snapped ?: return null
        } else last
        val predicted = beats.firstBeatUs + index * beats.periodUs
        val local = beats.grid.beatTimesUs.minByOrNull { abs(beats.originUs + it - predicted) }
        val measured = local?.let { beats.originUs + it }?.takeIf {
            abs(it - predicted) <= beats.periodUs * .25 && it / 1000 in low.toDouble()..high.toDouble()
        }
        return ((measured ?: predicted) / 1000).roundToLong().takeIf { it in low..high }
    }

    private fun effect(clock: TransitionProgram.Clock, crowded: Boolean): MixProgram {
        val begin = clock.entryMs * 1000
        val duration = clock.overlapMs * 1000
        val pivot = begin + duration / 2
        val end = begin + duration
        val lane = if (crowded) {
            MixLane(MixSide.OUT, MixTarget.HIGH_PASS_HZ, listOf(
                MixPoint(begin, 0f), MixPoint(pivot, 125f), MixPoint(end, 820f),
            ))
        } else {
            MixLane(MixSide.OUT, MixTarget.REVERB_SEND, listOf(
                MixPoint(begin, 0f), MixPoint(pivot, .22f), MixPoint(end, 0f),
            ))
        }
        return MixProgram(listOf(lane), 375_000L, if (crowded) 0L else minOf(duration / 3, 750_000L))
    }

    fun plans(
        raw: TransitionPlanner.Plan, tail: Envelope, head: Envelope?, maxFadeMs: Long,
    ): List<TransitionPlanner.Plan> {
        val end = raw.audioEndMs ?: return emptyList()
        if (end > tail.endUs / 1000 || tail.blockUs <= 0 || end < 2500) return emptyList()
        val limit = minOf(maxFadeMs, 30_000L, (end - 1500) / 2, end - tail.startUs / 1000)
        if (limit < MICRO) return emptyList()
        val natural = (raw.naturalFadeMs ?: 0L).coerceIn(0L, end)
        val attack = TransitionPlanner.head(head)
        val trim = minOf(raw.inStartMs, attack?.startMs ?: 0L).coerceAtLeast(0)
        val starts = linkedSetOf(0L, (trim - 320).coerceAtLeast(0), trim)
        val headBeat = beat(head?.beats, trim, trim + 900, first = true)
        val voice = tail.vocal
        val lastVoice = voice?.probs?.indices?.lastOrNull {
            voice.probs[it] >= .45f && voice.centerUs(it) / 1000 in (end - limit)..end
        }?.let { (voice.centerUs(it) + voice.hopUs / 2) / 1000 }?.coerceAtMost(end)
        val peak = tail.db.maxOfOrNull { if (it.isFinite()) it else -100f } ?: -100f
        val release = tail.db.indices.lastOrNull {
            tail.db[it] >= peak - 10f && tail.blockStartUs(it) / 1000 in (end - limit)..end
        }?.let { tail.blockStartUs(it + 1) / 1000 }?.coerceAtMost(end)
        val shortBeat = beat(tail.beats, end - limit, end - 80)
        val boundary = beat(tail.beats, end - limit, end - 450, phrase = true)
        val dry = MixProgram(emptyList())
        val result = ArrayList<TransitionPlanner.Plan>(78)
        for (start in starts) {
            val lead = trim - start
            val available = minOf(limit, head?.let { it.endUs / 1000 - start } ?: limit)
            if (available < MICRO) continue
            // Overlap includes preserved silence. Move playback earlier by the
            // same amount so the audible entrance stays at the chosen landmark.
            val overlaps = linkedSetOf<Long>()
            fun entrance(position: Long, cue: Long = trim) {
                overlaps += (end - position + cue - start).coerceIn(MICRO, available)
            }
            shortBeat?.let { entrance(it, headBeat ?: trim) }
            boundary?.let { entrance(it, headBeat ?: trim) }
            lastVoice?.let { entrance(it - 100) }
            release?.let { entrance(it - 240) }
            entrance(end - natural)
            entrance(end - 260)
            entrance(end - limit / 2)
            entrance(end - limit)
            var effects = 0
            for (overlap in overlaps.take(6)) {
                val span = maxOf(500L, overlap)
                val entry = end - overlap
                val incomingVoice = head?.vocal?.maxIn(start * 1000, (start + overlap) * 1000) ?: 0f
                val crowded = lastVoice != null && lastVoice > entry + lead && incomingVoice >= .35f
                val protectedUntil = maxOf(lastVoice ?: entry, release ?: entry)
                val remaining = (end - protectedUntil).coerceIn(MICRO, overlap)
                val rise = (overlap - lead).coerceAtLeast(0)
                val attackMs = attack?.attackMs?.coerceIn(0L, rise) ?: 0L
                val medium = lead + rise / 3 + attackMs / 4
                val slow = lead + rise * 3 / 4
                val timings = linkedSetOf(
                    MICRO to MICRO,
                    remaining to (lead + 90).coerceIn(MICRO, overlap),
                    maxOf(remaining, overlap / 2) to medium.coerceIn(MICRO, overlap),
                    overlap to slow.coerceIn(MICRO, overlap),
                )
                for ((fadeOut, fadeIn) in timings) {
                    val clock = TransitionProgram.Clock(
                        cutMs = end - span, entryMs = span - overlap, holdMs = span - fadeOut,
                        fadeMs = fadeOut, startMs = start, rate = 1.0,
                    )
                    result += TransitionProgram(clock, fadeIn, null, dry).compile(end, natural)
                    if (effects < 2 && rise >= 900 && fadeOut == overlap && fadeIn > MICRO) {
                        result += TransitionProgram(clock, fadeIn, null, effect(clock, crowded)).compile(end, natural)
                        effects++
                    }
                }
            }
        }
        return result
    }
}
