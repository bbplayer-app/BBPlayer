package expo.modules.orpheus.service

import androidx.media3.common.util.UnstableApi
import expo.modules.orpheus.mixer.MixLane
import expo.modules.orpheus.mixer.MixPoint
import expo.modules.orpheus.mixer.MixProgram
import expo.modules.orpheus.mixer.MixSide
import expo.modules.orpheus.mixer.MixTarget
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Test

@UnstableApi
class ActorTargetTest {
    private val base = TransitionPlanner.fixed(120_000, 6000)

    @Test fun actorInputExcludesTeacherAutomationAndDisplayMode() {
        val dry = ActorContext.apply(base, DoubleArray(9))
        val wet = ActorContext.apply(base, DoubleArray(9) { .55 })
        val side = TransitionFeatureResolver.SideProfile()
        assertEquals(TransitionPlanner.Mode.ECHO_OUT, wet.mode)
        assertEquals(TransitionPlanner.Mode.CROSSFADE, dry.mode)
        assertArrayEquals(ActorContext.resolve(dry, side, side), ActorContext.resolve(wet, side, side), 0.0)
        assertEquals(true, ActorContext.supports(dry.copy(inOffsetMs = 4500)))
        assertEquals(false, ActorContext.supports(dry.copy(inOffsetMs = 4501)))
        assertEquals(false, ActorContext.supports(base))
    }

    @Test fun roundTripsControlsOnTheOutputClock() {
        val plan = base.copy(outHoldMs = 2400, inOffsetMs = 800, auxSpeed = 1.08)
        val controls = doubleArrayOf(.28, .53, .61, .45, .87, .39, .37, .63, .82)
        val projected = ActorTarget.project(ContinuousMix.apply(plan, controls))
        // The media-clock swap is rounded to milliseconds.
        assertEquals(controls[0], projected[0], .0001)
        assertArrayEquals(controls.copyOfRange(1, 9), projected.copyOfRange(1, 9), 1e-6)
    }

    @Test fun gen84SustainedExitKeepsLastKneeAndBypassesDelayForRoomOnly() {
        val gain = MixLane(MixSide.OUT, MixTarget.GAIN, listOf(
            MixPoint(0, 1f), MixPoint(3_538_495, .95f), MixPoint(4_461_505, .25f), MixPoint(6_000_000, 0f),
        ))
        val room = MixLane(MixSide.OUT, MixTarget.REVERB_SEND, listOf(
            MixPoint(3_538_495, 0f), MixPoint(4_000_000, .24f), MixPoint(4_461_505, 0f),
        ))
        val plan = base.copy(automation = MixProgram(listOf(gain, room), 375_000, 1_384_515))
        val expected = doubleArrayOf(0.0, .75, 4_461_505 / 6e6, 0.0, 0.0, 0.0, 0.0, 0.0, .24 / .7)
        assertArrayEquals(expected, ActorTarget.project(plan), 1e-7)
    }

    @Test fun bypassesInactiveControlsAndUnusableOverlaps() {
        assertArrayEquals(DoubleArray(9), ActorTarget.project(base), 0.0)
        val inactive = doubleArrayOf(0.0, 0.0, .56, 0.0, 0.0, 0.0, 0.0, .9, 0.0)
        assertArrayEquals(DoubleArray(9), ActorTarget.project(ContinuousMix.apply(base, inactive)), 0.0)
        val wet = ContinuousMix.apply(base, DoubleArray(9) { 1.0 })
        assertArrayEquals(DoubleArray(9), ActorTarget.project(wet.copy(inOffsetMs = 6000)), 0.0)
    }

    @Test fun clipsOutOfRangeSwapAndDelayWithoutDisablingThem() {
        val early = ActorTarget.project(base.copy(bassSwapMs = 250))
        assertEquals(600L, requireNotNull(ContinuousMix.apply(base, early).bassSwapMs))
        val delay = MixLane(MixSide.OUT, MixTarget.DELAY_SEND, listOf(
            MixPoint(0, 0f), MixPoint(500_000, .32f), MixPoint(1_000_000, 0f),
        ))
        val plan = base.copy(bassSwapMs = 5800, automation = MixProgram(listOf(delay), 900_000))
        val expected = doubleArrayOf(1.0, 0.0, 0.0, 0.0, 0.0, 0.0, .4, 1.0, 0.0)
        assertArrayEquals(expected, ActorTarget.project(plan), 1e-7)
    }
}
