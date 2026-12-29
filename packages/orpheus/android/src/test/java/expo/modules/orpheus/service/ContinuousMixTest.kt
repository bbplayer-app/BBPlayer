package expo.modules.orpheus.service

import androidx.media3.common.util.UnstableApi
import expo.modules.orpheus.mixer.MixSide
import expo.modules.orpheus.mixer.MixTarget
import org.junit.Assert.assertEquals
import org.junit.Test
import kotlin.math.abs

@UnstableApi
class ContinuousMixTest {
    private val base = TransitionPlanner.fixed(120_000, 6000)

    @Test fun dryControlsReplacePreviousMix() {
        val wet = ContinuousMix.apply(base, DoubleArray(9) { 1.0 })
        val dry = ContinuousMix.apply(wet, DoubleArray(9))
        val program = requireNotNull(dry.automation)
        check(program.lanes.isEmpty() && program.tailUs == 0L && program.delayUs == 125_000L)
        check(dry.copy(automation = null) == base)
        check(requireNotNull(wet.automation).lanes.size == 6)
    }

    @Test fun swapFollowsOutputOverlapAcrossTempoRamp() {
        val plan = base.copy(outHoldMs = 2400, inOffsetMs = 800, auxSpeed = 1.08, inStartMs = 9500)
        val shape = plan.transitionShape(1_000_000)
        val start = shape.inOffsetFrames
        val end = shape.holdFrames + 6_000_000L
        val mixed = ContinuousMix.apply(plan, DoubleArray(9) { .25 })
        check(mixed.copy(bassSwapMs = null, automation = null) == plan)
        val swap = mixed.transitionShape(1_000_000).bassSwapFrames
        check(abs(swap - (start + .3 * (end - start))) < 600)
        val gain = requireNotNull(mixed.automation).lanes.single { it.target == MixTarget.GAIN }
        check(gain.points.first().us == start && gain.points.last().us == end)
        check(gain.points[1].value == .75f)
        check(abs(gain.points[1].us - (start + .25 * (end - start))) <= 1)
    }

    @Test fun shortAndLongFadesHaveAudibleRampsAndWetReturns() {
        for (duration in listOf(80L, 24_000L)) {
            val plan = TransitionPlanner.fixed(120_000, duration)
            val mixed = ContinuousMix.apply(plan, DoubleArray(9) { 1.0 })
            check(mixed.bassSwapMs == duration * 9 / 10)
            val program = requireNotNull(mixed.automation)
            check(program.delayUs == 750_000L && program.tailUs == 2_250_000L)
            val mix = program.compile(48_000)
            val end = duration * 48
            fun out(target: MixTarget, frame: Long) = mix.value(MixSide.OUT, target, frame)
            check(out(MixTarget.GAIN, end / 2) in 0.4f..0.6f)
            assertEquals(.125893f, out(MixTarget.MID, end * 55 / 100), .00001f)
            check(out(MixTarget.HIGH_PASS_HZ, end) == 4000f)
            check(mix.value(MixSide.IN, MixTarget.LOW_PASS_HZ, 0) == 800f)
            check(mix.value(MixSide.IN, MixTarget.LOW_PASS_HZ, end / 2) in 801f..10_000f)
            check(mix.value(MixSide.IN, MixTarget.LOW_PASS_HZ, end) == 0f)
            check(out(MixTarget.DELAY_SEND, end * 35 / 100) == .8f)
            check(out(MixTarget.REVERB_SEND, end * 35 / 100) == .7f)
            for (target in listOf(MixTarget.DELAY_SEND, MixTarget.REVERB_SEND)) {
                check(out(target, 0) == 0f && out(target, end) == 0f)
            }
        }
    }

    @Test fun onlyActiveControlsProduceLanes() {
        val controls = DoubleArray(9)
        controls[2] = .4
        controls[7] = .2
        controls[8] = .5
        val program = requireNotNull(ContinuousMix.apply(base, controls).automation)
        check(program.lanes.single().target == MixTarget.REVERB_SEND)
        check(program.delayUs == 250_000L && program.tailUs == 750_000L)
        val cut = base.copy(inOffsetMs = base.outFadeMs)
        val result = ContinuousMix.apply(cut, DoubleArray(9) { 1.0 })
        check(result.bassSwapMs == null && requireNotNull(result.automation).lanes.isEmpty())
    }

    @Test fun requiresNineNormalizedControls() {
        check(ContinuousMix.names.toSet().size == 9)
        val invalidInputs = listOf(
            DoubleArray(8), DoubleArray(10), DoubleArray(9) { Double.NaN },
            DoubleArray(9) { -.01 }, DoubleArray(9) { 1.01 },
        )
        for (invalid in invalidInputs) {
            check(runCatching { ContinuousMix.apply(base, invalid) }.exceptionOrNull() is IllegalArgumentException)
        }
    }
}
