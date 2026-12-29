package expo.modules.orpheus.mixer

import kotlin.math.abs
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class MixFilterTest {
    @Test
    fun bypassIsBitExactEvenAfterFiltering() {
        val filter = MixFilter(2, 48000)
        filter.process(FloatArray(32) { 1f }, 16, 200f, 200f, 800f, 800f)
        val samples = floatArrayOf(-0f, 0f, -0.75f, 0.125f)
        val original = samples.copyOf()
        filter.process(samples, 2, 0f, 0f, 0f, 0f)
        assertTrue(original.contentEquals(samples))
    }

    @Test
    fun stagesRejectOppositeEndsOfTheSpectrum() {
        val high = FloatArray(512) { if (it % 2 == 0) 1f else 0f }
        val low = high.copyOf()
        MixFilter(1, 48000).process(high, 512, 1000f, 1000f, 0f, 0f)
        MixFilter(1, 48000).process(low, 512, 0f, 0f, 1000f, 1000f)
        assertEquals(0.5f, high[510], 1e-5f)
        assertEquals(-0.5f, high[511], 1e-5f)
        assertEquals(0.5f, low[510], 1e-5f)
        assertEquals(0.5f, low[511], 1e-5f)
    }

    @Test
    fun independentSweepsMatchSplitBlocksAndRespectChannelAndFrameBounds() {
        val samples = FloatArray(258)
        samples[0] = 1f
        samples[256] = 0.75f
        samples[257] = -1f
        val first = samples.copyOfRange(0, 128)
        val second = samples.copyOfRange(128, 256)
        MixFilter(2, 44100).process(samples, 128, 100f, 900f, 18000f, 2000f)
        val split = MixFilter(2, 44100)
        split.process(first, 64, 100f, 500f, 18000f, 10000f)
        split.process(second, 64, 500f, 900f, 10000f, 2000f)
        assertArrayEquals(first + second, samples.copyOf(256), 1e-6f)
        for (frame in 0 until 128) assertEquals(0f, samples[2 * frame + 1], 0f)
        assertEquals(0.75f, samples[256], 0f)
        assertEquals(-1f, samples[257], 0f)
    }

    @Test
    fun lowPassFadesToDryAcrossTheBlock() {
        val filter = MixFilter(1, 48000)
        val alternating = FloatArray(256) { if (it % 2 == 0) 1f else -1f }
        filter.process(alternating.copyOf(), 256, 0f, 0f, 1500f, 1500f)
        filter.process(alternating, 256, 0f, 0f, 1500f, 0f)
        for (frame in alternating.indices) {
            assertEquals(frame / 256f, abs(alternating[frame]), 1e-5f)
        }
    }

    @Test
    fun rapidSweepsStayBoundedAboveNyquist() {
        val filter = MixFilter(1, 32000)
        repeat(64) { block ->
            val samples = FloatArray(127) { if (it % 3 == 0) 1f else -1f }
            val start = if (block % 2 == 0) 20f else 24000f
            val end = if (block % 2 == 0) 24000f else 20f
            filter.process(samples, samples.size, start, end, end, start)
            assertTrue(samples.all { abs(it) < 4f })
        }
    }
}
