package expo.modules.orpheus.service

import androidx.media3.common.util.UnstableApi
import expo.modules.orpheus.mixer.MixTarget
import org.junit.Test

@UnstableApi
class TransitionProgramTest {
    private val raw = TransitionPlanner.fixed(120_000, 6000).copy(
        source = "analyzed", audioEndMs = 120_000, naturalFadeMs = 2000,
    )

    private fun envelope(bpm: Double): Envelope {
        val grid = BeatTracker.Grid(bpm, 60e6 / bpm, 0.0, 240, .95, .9, 2.0, 1.0, 0.0, percussion = .1)
        return Envelope(
            0, 100_000, FloatArray(1200) { -14f }, 120_000_000, Beats.of(grid, 0),
            vocal = VocalCurve(0, 100_000, FloatArray(1200) { .7f }),
        )
    }

    private fun rank(plan: TransitionPlanner.Plan) =
        TransitionProgram.rank(plan, envelope(120.0), envelope(124.0), 6000, .10, emptyMap())

    @Test fun legacyLabelDoesNotSeedTheSearch() {
        val first = rank(raw.copy(mode = TransitionPlanner.Mode.HARD_CUT))
        val second = rank(raw.copy(mode = TransitionPlanner.Mode.BEAT_MIX))
        check(first.map { it.score } == second.map { it.score })
        // BeatMatch and MixProgram use referential equality. Compare their values across runs.
        for ((left, right) in first.zip(second)) {
            val a = left.plan
            val b = right.plan
            check(a.copy(automation = null, beats = null) == b.copy(automation = null, beats = null))
            check(a.beats?.tailBeatMs == b.beats?.tailBeatMs && a.beats?.headBeatMs == b.beats?.headBeatMs)
            check(a.automation?.lanes?.map { Triple(it.side, it.target, it.points) } ==
                b.automation?.lanes?.map { Triple(it.side, it.target, it.points) })
        }
        check(first.any { it.plan.auxSpeed != 1.0 && it.plan.beats == null && it.plan.scheduleByMedia })
        check(first.any { it.plan.beats != null && it.plan.bassSwapMs == null })
    }

    @Test fun independentLanesAtTheSameTiming() {
        val plans = rank(raw).map { it.plan }
        val clock = plans.first { it.beats != null }.copy(automation = null)
        val targets = plans.filter { it.copy(automation = null) == clock }
            .map { requireNotNull(it.automation).lanes.map { lane -> lane.target }.toSet() }
        check(emptySet<MixTarget>() in targets)
        check(setOf(MixTarget.MID) in targets)
        check(setOf(MixTarget.GAIN) in targets)
        check(setOf(MixTarget.GAIN, MixTarget.MID) in targets)
    }

    @Test fun missingAnalysisDoesNotInventAGridOrVoice() {
        val tail = Envelope(0, 100_000, FloatArray(1200) { -14f }, 120_000_000, null)
        val ranked = TransitionProgram.rank(raw, tail, null, 6000, .10, emptyMap())
        check(ranked.isNotEmpty())
        check(ranked.all { it.plan.beats == null && it.plan.automation?.lanes?.isEmpty() == true })
        check(ranked.any { it.plan.inOffsetMs == it.plan.outTotalMs })
    }
}
