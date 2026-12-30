package expo.modules.orpheus.mixer

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Test

class MixRoutingTest {
    private val neutral = floatArrayOf(1f, 1f, 1f)

    @Test
    fun splitAtShortSendsAndKeepWetAudioAfterBothDecksStop() {
        val send = MixLane(MixSide.OUT, MixTarget.DELAY_SEND, listOf(
            MixPoint(0, 0f), MixPoint(1_000, 1f), MixPoint(2_000, 0f),
        ))
        val routing = MixRouting(MixProgram(listOf(send), 10_000, 100_000), 1, 8_000, 128)
        assertEquals(8, routing.blockLength(0, 128))
        assertEquals(8, routing.blockLength(8, 128))
        assertEquals(128, routing.blockLength(16, 128))
        val impulse = FloatArray(8).apply { this[0] = 1f }
        routing.process(MixSide.OUT, 8, impulse, 8, BandIsolator(1, 8_000), neutral, 1f, 1f)
        val wet = FloatArray(128)
        routing.render(wet, 8, 808)
        check(wet.all { it == 0f })
        routing.render(wet, 128, 800)
        assertEquals(impulse[0] * 0.5f, wet[72], 1e-6f)
        check(wet[72] != 0f)
        wet.fill(0f)
        routing.render(wet, 128, 0)
        check(wet.all { it == 0f })
    }

    @Test
    fun tailOnlyOutputRespectsBufferAndStopsAtLastFrame() {
        assertEquals(0, tailOnlyFrames(800, 300, 128))
        assertEquals(6, tailOnlyFrames(800, 250, 128))
        assertEquals(128, tailOnlyFrames(800, 0, 128))
        assertEquals(17, tailOnlyFrames(17, 0, 128))
        assertEquals(0, tailOnlyFrames(0, 0, 128))
    }

    @Test
    fun cancellationFreezesTrimAndReleasesDelayOverShortFade() {
        val trim = MixLane(MixSide.OUT, MixTarget.GAIN, listOf(
            MixPoint(0, 0f), MixPoint(4_000, 1f),
        ))
        val send = MixLane(MixSide.OUT, MixTarget.DELAY_SEND, listOf(MixPoint(0, 1f)))
        val routing = MixRouting(MixProgram(listOf(trim, send), 10_000, 100_000), 1, 8_000, 128)
        routing.cancel(8, 100)
        val input = FloatArray(128).apply { this[0] = 1f }
        val expected = input.copyOf()
        BandIsolator(1, 8_000).process(expected, 128, neutral)
        routing.process(MixSide.OUT, 8, input, 128, BandIsolator(1, 8_000), neutral, 1f, 0f)
        for (i in input.indices) assertEquals(expected[i] * .25f, input[i], 1e-6f)
        val wet = FloatArray(128)
        routing.render(wet, 128, 100)
        assertEquals(input[0] * .5f * .2f, wet[80], 1e-6f)
        check(wet[80] != 0f && wet.drop(100).all { it == 0f })
    }

    @Test
    fun outgoingTrimsDoNotAffectIncomingOrSharedBandArray() {
        val lanes = listOf(MixTarget.GAIN, MixTarget.MID).map {
            MixLane(MixSide.OUT, it, listOf(MixPoint(0, 0f)))
        }
        val routing = MixRouting(MixProgram(lanes), 2, 48_000, 128)
        val input = FloatArray(256) { if (it == 0) 1f else 0f }
        val output = input.copyOf()
        routing.process(MixSide.OUT, 0, output, 128, BandIsolator(2, 48_000), neutral, 1f, 1f)
        check(output.all { it == 0f })
        val expected = input.copyOf()
        BandIsolator(2, 48_000).process(expected, 128, floatArrayOf(1f, 1f, 1f))
        routing.process(MixSide.IN, 0, input, 128, BandIsolator(2, 48_000), neutral, 1f, 1f)
        assertArrayEquals(expected, input, 0f)
    }
}
