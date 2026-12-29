package expo.modules.orpheus.mixer

import kotlin.math.PI
import kotlin.math.tan

/** 每个 deck 独立持有，先高通再低通。截止频率的终点对应下一块的第一帧。 */
internal class MixFilter(private val channels: Int, rate: Int) {
    init {
        require(channels > 0 && rate > 0)
    }

    private val radiansPerHz = PI / rate
    private val maxHz = rate * 0.499
    private val highState = DoubleArray(channels)
    private val lowState = DoubleArray(channels)

    fun process(
        samples: FloatArray,
        frames: Int,
        highPassStart: Float,
        highPassEnd: Float,
        lowPassStart: Float,
        lowPassEnd: Float,
    ) {
        if (frames <= 0) return
        processStage(samples, frames, highPassStart, highPassEnd, highState, highPass = true)
        processStage(samples, frames, lowPassStart, lowPassEnd, lowState, highPass = false)
    }

    private fun cutoff(hz: Float): Double =
        if (hz.isFinite() && hz > 0f) minOf(hz.toDouble(), maxHz) else 0.0

    private fun coefficient(hz: Double): Double {
        val g = tan(hz * radiansPerHz)
        return g / (1.0 + g)
    }

    private fun processStage(
        samples: FloatArray,
        frames: Int,
        start: Float,
        end: Float,
        state: DoubleArray,
        highPass: Boolean,
    ) {
        val from = cutoff(start)
        val to = cutoff(end)
        if (from == 0.0 && to == 0.0) {
            state.fill(0.0)
            return
        }

        // 0 表示旁路。进出旁路时固定有效端的频率，交叉淡化干湿声，避免低通扫到静音。
        val hz = if (from == 0.0) to else from
        val hzStep = if (to == 0.0) 0.0 else (to - hz) / frames
        val wetStart = if (from == 0.0) 0.0 else 1.0
        val wetEnd = if (to == 0.0) 0.0 else 1.0
        val wetStep = (wetEnd - wetStart) / frames
        val initial = coefficient(hz)
        var index = 0
        for (frame in 0 until frames) {
            val a = if (hzStep == 0.0) initial else coefficient(hz + frame * hzStep)
            val wet = wetStart + frame * wetStep
            for (channel in 0 until channels) {
                val input = samples[index].toDouble()
                // 一阶梯形积分器，变频时沿用积分状态，极点 1 - 2a 始终在单位圆内。
                val previous = state[channel]
                val delta = a * (input - previous)
                val low = previous + delta
                state[channel] = low + delta
                val filtered = if (highPass) input - low else low
                if (wet > 0.0) samples[index] = (input + wet * (filtered - input)).toFloat()
                index++
            }
        }
        if (to == 0.0) state.fill(0.0)
    }
}
