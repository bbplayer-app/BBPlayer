package expo.modules.orpheus.mixer

import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class MixAutomationTest {
    @Test
    fun missingLanesUseNeutralValuesOnBothSides() {
        val program = MixProgram(emptyList())
        assertEquals(375_000L, program.delayUs)
        assertEquals(0L, program.tailUs)
        val automation = program.compile(48_000)
        for (side in MixSide.entries) {
            for (target in MixTarget.entries) {
                val expected = when (target) {
                    MixTarget.GAIN, MixTarget.LOW, MixTarget.MID, MixTarget.HIGH -> 1f
                    else -> 0f
                }
                assertEquals(expected, automation.value(side, target, 0L), 0f)
            }
        }
    }

    @Test
    fun arbitraryOutputFramesInterpolateAndHoldEndpoints() {
        val lane = MixLane(
            MixSide.OUT, MixTarget.GAIN,
            listOf(MixPoint(100_000, 1f), MixPoint(200_000, 0f), MixPoint(400_000, 0.5f)),
        )
        val automation = MixProgram(listOf(lane)).compile(44_100)
        fun gain(frame: Long) = automation.value(MixSide.OUT, MixTarget.GAIN, frame)

        assertEquals(0.5f, gain(Long.MAX_VALUE), 0f)
        assertEquals(0.25f, gain(13_230), 0f)
        assertEquals(1f, gain(0), 0f)
        assertEquals(0f, gain(8_820), 0f)
        assertEquals(0.5f, gain(6_615), 0f)
        assertEquals(1f, gain(Long.MIN_VALUE), 0f)
        assertEquals(1f, automation.value(MixSide.IN, MixTarget.GAIN, 8_820), 0f)
    }

    @Test
    fun subFrameKeysRemainDistinctAtLowRates() {
        val lane = MixLane(
            MixSide.IN, MixTarget.HIGH_PASS_HZ,
            listOf(MixPoint(0, 0f), MixPoint(100, 22_000f), MixPoint(200, 0f)),
        )
        val automation = MixProgram(listOf(lane)).compile(8_000)
        assertEquals(16_500f, automation.value(lane.side, lane.target, 1), 0f)
    }

    @Test
    fun openingLowPassApproachesNyquistBeforeBypass() {
        val lane = MixLane(MixSide.IN, MixTarget.LOW_PASS_HZ, listOf(MixPoint(0, 4000f), MixPoint(100_000, 0f)))
        val automation = MixProgram(listOf(lane)).compile(48_000)
        assertEquals(14000f, automation.value(lane.side, lane.target, 2400), 0f)
        assertEquals(0f, automation.value(lane.side, lane.target, 4800), 0f)
    }

    @Test
    fun snapshotsProtectSinglePointLanesAndProgramMembership() {
        val points = mutableListOf(MixPoint(120_000_000, 0.25f))
        val lane = MixLane(MixSide.IN, MixTarget.REVERB_SEND, points)
        val lanes = mutableListOf(lane)
        val program = MixProgram(lanes)
        points.clear()
        lanes.clear()
        assertThrows(UnsupportedOperationException::class.java) {
            (lane.points as MutableList<MixPoint>).clear()
        }
        assertThrows(UnsupportedOperationException::class.java) {
            (program.lanes as MutableList<MixLane>).clear()
        }
        val automation = program.compile(192_000)
        assertEquals(0.25f, automation.value(lane.side, lane.target, 0), 0f)
        assertEquals(0.25f, automation.value(lane.side, lane.target, 23_040_001), 0f)
    }

    @Test
    fun validatesKeyTimesAndTargetRanges() {
        fun lane(vararg times: Long) =
            MixLane(MixSide.OUT, MixTarget.MID, times.map { MixPoint(it, 1f) })

        invalid { lane() }
        invalid { lane(-1) }
        invalid { lane(120_000_001) }
        invalid { lane(1, 1) }
        invalid { lane(2, 1) }
        for (target in MixTarget.entries) {
            val max = when (target) {
                MixTarget.HIGH_PASS_HZ, MixTarget.LOW_PASS_HZ -> 22_000f
                else -> 1f
            }
            fun constant(value: Float) = MixLane(MixSide.IN, target, listOf(MixPoint(0, value)))
            constant(0f)
            constant(max)
            invalid { constant(-0.01f) }
            invalid { constant(max + 0.01f) }
            invalid { constant(Float.NaN) }
            invalid { constant(Float.POSITIVE_INFINITY) }
        }
    }

    @Test
    fun validatesProgramBoundsAndLaneIdentity() {
        fun send(side: MixSide) = MixLane(side, MixTarget.DELAY_SEND, listOf(MixPoint(0, 1f)))
        invalid { MixProgram(listOf(send(MixSide.IN), send(MixSide.IN))) }
        val lanes = listOf(send(MixSide.OUT), send(MixSide.IN))
        MixProgram(lanes, 10_000, 0).compile(8_000)
        MixProgram(lanes, 2_000_000, 5_000_000).compile(192_000)
        invalid { MixProgram(lanes, delayUs = 9_999) }
        invalid { MixProgram(lanes, delayUs = 2_000_001) }
        invalid { MixProgram(lanes, tailUs = -1) }
        invalid { MixProgram(lanes, tailUs = 5_000_001) }
        invalid { MixProgram(lanes).compile(7_999) }
        invalid { MixProgram(lanes).compile(192_001) }
    }

    private fun invalid(block: () -> Unit) {
        assertThrows(IllegalArgumentException::class.java) { block() }
    }
}
