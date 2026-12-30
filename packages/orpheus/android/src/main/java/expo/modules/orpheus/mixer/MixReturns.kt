package expo.modules.orpheus.mixer

import kotlin.math.PI
import kotlin.math.exp
import kotlin.math.roundToInt

/** 两个 deck 逐声道累加发送量，每个输出帧只推进一次效果器。 */
internal class MixReturns(channels: Int, rate: Int, delayFrames: Int) {
    private val delayInput = FloatArray(channels)
    private val reverbInput = FloatArray(channels)
    private val delay = Array(channels) { FloatArray(delayFrames.coerceAtLeast(1)) }
    private var position = 0
    private val rooms = Array(channels) { Room(rate, it) }

    fun add(channel: Int, sample: Float, delaySend: Float, reverbSend: Float) {
        delayInput[channel] += sample * delaySend
        reverbInput[channel] += sample * reverbSend
    }

    fun renderFrame(mix: FloatArray, offset: Int, wet: Float) {
        for (channel in delay.indices) {
            val line = delay[channel]
            val echo = line[position]
            line[position] = delayInput[channel] + echo * 0.42f
            val room = rooms[channel].process(reverbInput[channel])
            mix[offset + channel] += wet * (0.5f * echo + room)
            delayInput[channel] = 0f
            reverbInput[channel] = 0f
        }
        if (++position == delay[0].size) position = 0
    }

    // 并联阻尼梳状滤波器，再串联两级全通扩散。左右声道错开反射时间。
    private class Room(rate: Int, channel: Int) {
        private val damping = exp(-2 * PI * 4500 / rate).toFloat()
        private val combs = doubleArrayOf(25.3, 29.7, 34.1, 39.3).let { times ->
            Array(times.size) { Comb(frames(rate, times[it], channel)) }
        }
        private val first = AllPass(frames(rate, 5.1, channel))
        private val second = AllPass(frames(rate, 1.7, channel))

        private fun frames(rate: Int, ms: Double, channel: Int): Int =
            ((ms + 0.53 * (channel % 2)) * rate / 1000).roundToInt().coerceAtLeast(1)

        fun process(input: Float): Float {
            var sum = 0f
            for (comb in combs) sum += comb.process(input, damping)
            return second.process(first.process(sum * 0.125f))
        }
    }

    private class Comb(frames: Int) {
        private val line = FloatArray(frames)
        private var index = 0
        private var filtered = 0f

        fun process(input: Float, damping: Float): Float {
            val output = line[index]
            filtered = output + damping * (filtered - output)
            line[index] = input + 0.72f * filtered
            if (++index == line.size) index = 0
            return output
        }
    }

    private class AllPass(frames: Int) {
        private val line = FloatArray(frames)
        private var index = 0

        fun process(input: Float): Float {
            val output = line[index] - 0.5f * input
            line[index] = input + 0.5f * output
            if (++index == line.size) index = 0
            return output
        }
    }
}
