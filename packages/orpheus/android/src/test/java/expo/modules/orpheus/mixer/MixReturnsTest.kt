package expo.modules.orpheus.mixer

import kotlin.math.abs
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class MixReturnsTest {
    @Test
    fun accumulatesBothDecksAndAddsOnlyWetAtOffset() {
        val returns = MixReturns(2, 48000, 2)
        returns.add(0, 1f, 0.5f, 0f)
        returns.add(0, -0.25f, 1f, 0f)
        returns.add(1, -1f, 1f, 0f)
        val mix = FloatArray(4) { 1f }
        repeat(2) { returns.renderFrame(mix, 1, 1f) }
        assertArrayEquals(FloatArray(4) { 1f }, mix, 0f)
        returns.renderFrame(mix, 1, 0.5f)
        assertArrayEquals(floatArrayOf(1f, 1.0625f, 0.75f, 1f), mix, 0f)
    }

    @Test
    fun mutedFramesAdvanceFeedbackAndClearPendingSends() {
        val returns = MixReturns(1, 44100, 3)
        val mix = FloatArray(1)
        returns.add(0, 1f, 1f, 0f)
        repeat(4) { returns.renderFrame(mix, 0, 0f) }
        assertEquals(0f, mix[0], 0f)
        repeat(2) { returns.renderFrame(mix, 0, 1f) }
        assertEquals(0f, mix[0], 0f)
        returns.renderFrame(mix, 0, 1f)
        assertEquals(0.21f, mix[0], 1e-6f)
    }

    @Test
    fun independentSendsProduceSparseEchoAndDiffuseDecayingRoom() {
        val rate = 48000
        val returns = MixReturns(2, rate, 1000)
        returns.add(0, 1f, 1f, 0f)
        returns.add(1, 1f, 0f, 1f)
        val mix = FloatArray(2)
        var reflections = 0
        var earlyEnergy = 0f
        var lateEnergy = 0f
        repeat(rate * 2) { frame ->
            mix.fill(0f)
            returns.renderFrame(mix, 0, 1f)
            if (frame % 1000 != 0) assertEquals(0f, mix[0], 0f)
            if (frame <= 1000) assertEquals(0f, mix[1], 0f)
            if (abs(mix[1]) > 1e-5f) reflections++
            val energy = mix[1] * mix[1]
            if (frame < rate) earlyEnergy += energy else lateEnergy += energy
        }
        assertTrue(reflections > 1000)
        assertTrue(earlyEnergy in 0.001f..1f)
        assertTrue(lateEnergy < earlyEnergy * 0.001f)
    }
}
