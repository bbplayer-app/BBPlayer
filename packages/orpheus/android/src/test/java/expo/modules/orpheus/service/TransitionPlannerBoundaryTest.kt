package expo.modules.orpheus.service

import androidx.media3.common.util.UnstableApi
import expo.modules.orpheus.mixer.TempoRamp
import org.junit.Test
import kotlin.math.abs

@UnstableApi
class TransitionPlannerBoundaryTest {
    private val plan = TransitionPlanner.fixed(60_000, 6_000).copy(
        source = "analyzed",
        audioEndMs = 60_000,
        naturalFadeMs = 0,
    )

    @Test
    fun meterBoundaries() {
        checkMeter(3, mapOf(12 to "phrase", 6 to "half_phrase"))
        checkMeter(4, mapOf(16 to "phrase", 8 to "half_phrase"))
        checkMeter(6, mapOf(18 to "bar", 6 to "bar"))
    }

    @Test
    fun tempoRampRoundTrip() {
        for (speed in listOf(0.94, 1.0, 1.00000001, 1.06)) {
            for (time in listOf(0.0, 100.0, 2499.0, 2500.0, 5000.0)) {
                val input = TempoRamp.outputToInput(time, speed, 2500.0)
                check(abs(TempoRamp.inputToOutput(input, speed, 2500.0) - time) < 1e-7)
            }
        }
    }

    @Test
    fun featureVersionsAndMissingCoverage() {
        val empty = TransitionFeatureResolver.SideProfile()
        val legacy = TransitionFeatureResolver.resolve(plan, empty, empty, 3)
        val current = TransitionFeatureResolver.resolve(plan, empty, empty, 4)
        check(legacy.size == 37 && current.size == 38)
        check(current[FeatureSchema.OVERLAP_SEC] == 6.0)
        check(current[FeatureSchema.ROUTED_VOCAL_OVERLAP_SEC].isNaN())
        check(current[FeatureSchema.FADED_ENERGY_BUMP_DB].isNaN())
    }

    @Test
    fun routedVocalConflictFollowsDuck() {
        val envelope = Envelope(
            0, 100_000, FloatArray(600) { -20f }, 60_000_000, null,
            vocal = VocalCurve(0, 100_000, FloatArray(601) { 1f }),
        )
        val side = TransitionFeatureResolver.SideProfile(envelope)
        val mix = plan.copy(mode = TransitionPlanner.Mode.BEAT_MIX)
        val normal = TransitionFeatureResolver.resolve(mix, side, side)
        val ducked = TransitionFeatureResolver.resolve(mix.copy(vocalClash = 1.0), side, side)
        val overlap = FeatureSchema.ROUTED_VOCAL_OVERLAP_SEC
        check(ducked[overlap] > 0 && ducked[overlap] < normal[overlap])
        check(abs(normal[FeatureSchema.FADED_ENERGY_BUMP_DB]) < 1e-5)
    }

    @Test
    fun fastFadeBoundary() {
        // 180 BPM 的四拍为 1333.333… ms，输出取整到 1333 ms 仍应通过。
        val beats = beats(4, 180.0)
        val mix = TransitionPlanner.alignBeats(plan, beats, beats)
        check(mix.mode == TransitionPlanner.Mode.BEAT_MIX && mix.mixBeats == 8)
        check(mix.inFadeMs == 1333L)

        // 起点晚 1 ms 仍在同一拍的容差内，但实际淡入已不足四拍。
        val short = TransitionPlanner.alignBeats(plan.copy(inStartMs = 1), beats, beats)
        check(short.mode != TransitionPlanner.Mode.BEAT_MIX)
    }

    private fun checkMeter(bar: Int, expected: Map<Int, String>) {
        // 120 BPM，72 秒恰好 144 拍，三种拍号都落在整句边界。
        val aligned = plan.copy(cutMs = 66_000, audioEndMs = 72_000)
        val beats = beats(bar, 120.0)
        val best = TransitionPlanner.alignBeats(aligned, beats, beats)
        check(best.mixBeats == expected.keys.max())
        val mixes = TransitionPlanner.candidates(aligned, beats, beats, limit = 100)
            .filter { it.mode == TransitionPlanner.Mode.BEAT_MIX }
        check(mixes.map { it.mixBeats }.toSet() == expected.keys)
        for ((length, label) in expected) {
            val mix = mixes.filter { it.mixBeats == length }.maxBy { it.cutMs }
            check(mix.tailGrid == label && mix.headGrid == label)
            check(mix.inFadeMs == length * 250L && mix.outFadeMs == length * 250L)
            check(mix.cutMs + mix.inOffsetMs == 72_000L - length * 500L)
        }
    }

    private fun beats(bar: Int, bpm: Double): Beats {
        val grid = BeatTracker.Grid(
            bpm = bpm,
            periodUs = 60_000_000.0 / bpm,
            firstBeatUs = 0.0,
            beatCount = 200,
            confidence = 1.0,
            hitRatio = 1.0,
            contrast = 2.0,
            jitterMs = 0.0,
            driftPercent = 0.0,
            percussion = 1.0,
            structure = BeatTracker.Structure(0, 1.0, 0, 1.0, FloatArray(200) { -30f }, bar),
        )
        return Beats.of(grid, 0L)
    }
}
