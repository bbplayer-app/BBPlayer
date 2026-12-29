package expo.modules.orpheus.service

import androidx.media3.common.util.UnstableApi
import expo.modules.orpheus.mixer.MixSide
import expo.modules.orpheus.mixer.MixTarget
import org.junit.Test

@UnstableApi
class MixPlannerTest {
    private val crossfade = TransitionPlanner.fixed(60_000, 6_000).copy(
        source = "analyzed",
        tailDensityDb = -4.0,
        headDensityDb = -6.0,
        vocalClash = 0.05,
    )
    private val mix = crossfade.copy(
        mode = TransitionPlanner.Mode.BEAT_MIX,
        outHoldMs = 3_000,
        outFadeMs = 2_000,
        inOffsetMs = 1_000,
        inFadeMs = 2_000,
        bassSwapMs = 3_000,
        beats = TransitionPlanner.BeatMatch(0, 0.0, 57_000, 2_000),
        mixBeats = 8,
        tailGrid = "bar",
        headGrid = "phrase",
    )

    @Test
    fun usesActualOverlapAndRejectsUnsafePlans() {
        check(MixPlanner.compose(crossfade.copy(inOffsetMs = 4_500)) != null)
        check(MixPlanner.compose(crossfade.copy(inOffsetMs = 4_501)) == null)
        check(MixPlanner.compose(TransitionPlanner.fixed(60_000, 6_000)) == null)
        check(MixPlanner.compose(mix.copy(mode = TransitionPlanner.Mode.HARD_CUT)) == null)
        check(MixPlanner.compose(mix.copy(mode = TransitionPlanner.Mode.ECHO_OUT)) == null)
        check(MixPlanner.compose(mix.copy(echoDelayMs = 500)) == null)
        check(MixPlanner.compose(mix.copy(wash = true)) == null)
        check(MixPlanner.compose(mix.copy(auxSpeed = Double.NaN)) == null)
        check(MixPlanner.compose(mix.copy(vocalClash = Double.NaN)) == null)
        check(MixPlanner.compose(mix.copy(outHoldMs = Long.MAX_VALUE)) == null)
    }

    @Test
    fun mapsHoldOnceAndLeavesTimeForRecovery() {
        val plan = mix.copy(auxSpeed = 1.05, outHoldMs = 4_000, bassSwapMs = 4_000)
        val shape = plan.transitionShape(1_000_000)
        val program = checkNotNull(MixPlanner.compose(plan))
        check(program.delayUs == 500_000L)
        val delay = program.lanes.single { it.target == MixTarget.DELAY_SEND }
        check(delay.points.maxBy { it.value }.us == shape.holdFrames)
        val automation = program.compile(48_000)
        val end = shape.holdFrames + shape.fadeFrames
        val beforeEnd = (end - 100_000) * 48 / 1000
        check(automation.value(MixSide.IN, MixTarget.HIGH, 0) == 1f)
        check(automation.value(MixSide.IN, MixTarget.HIGH, 48_000 * 2L) < 1f)
        for (target in MixTarget.entries) {
            check(automation.value(MixSide.IN, target, beforeEnd) == target.defaultValue)
        }
    }

    @Test
    fun sendsRequireTimeStructureAndLowMeasuredClash() {
        for (plan in listOf(
            mix.copy(inOffsetMs = 1_001),
            mix.copy(beats = null),
            mix.copy(headGrid = "beat"),
            mix.copy(mixBeats = 4),
            mix.copy(tailDensityDb = null),
            mix.copy(vocalClash = null),
            mix.copy(vocalClash = 0.15),
            mix.copy(headDensityDb = -2.0, tailDensityDb = -2.0),
        )) {
            val program = checkNotNull(MixPlanner.compose(plan))
            check(program.lanes.none { it.target == MixTarget.DELAY_SEND || it.target == MixTarget.REVERB_SEND })
        }
    }

    @Test
    fun densityAndVocalsAdjustDifferentBands() {
        fun minimum(plan: TransitionPlanner.Plan, target: MixTarget) =
            checkNotNull(MixPlanner.compose(plan)).lanes.single { it.target == target }.points.minOf { it.value }

        val vocals = crossfade.copy(vocalClash = 0.7)
        val dense = crossfade.copy(headDensityDb = -1.0)
        check(minimum(vocals, MixTarget.MID) < minimum(crossfade, MixTarget.MID))
        check(minimum(vocals, MixTarget.LOW) == minimum(crossfade, MixTarget.LOW))
        check(minimum(dense, MixTarget.LOW) < minimum(crossfade, MixTarget.LOW))
    }
}
