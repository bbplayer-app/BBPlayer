package expo.modules.orpheus.mixer

import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.PI
import kotlin.math.floor
import kotlin.math.min
import kotlin.math.pow
import kotlin.math.sin
import kotlin.math.sqrt

/**
 * Kaiser 窗 sinc 插值核，按小数相位预先算成表（[PHASES] 档，相邻两档线性插值），每档权重和归一为 1。
 * 第 j 个权重对应输入采样 floor(t) - [HALF_TAPS] + 1 + j。
 *
 * @param cutoff 截止频率，相对输入奈奎斯特频率（降采样时要按输出采样率收窄）
 */
internal class SincKernel(cutoff: Double) {
    private val table = Array(PHASES + 1) { p ->
        val frac = p.toDouble() / PHASES
        val w = DoubleArray(TAPS) { j ->
            val x = frac + HALF_TAPS - 1 - j
            cutoff * sinc(cutoff * x) * kaiser(x / HALF_TAPS)
        }
        val sum = w.sum()
        FloatArray(TAPS) { (w[it] / sum).toFloat() }
    }

    /** 把小数相位 [frac]（0 ≤ frac < 1）的权重写进 [dst] */
    fun weights(frac: Double, dst: FloatArray) {
        val ph = frac * PHASES
        val p = ph.toInt().coerceIn(0, PHASES - 1)
        val a = (ph - p).toFloat()
        val k0 = table[p]
        val k1 = table[p + 1]
        for (j in 0 until TAPS) dst[j] = k0[j] + (k1[j] - k0[j]) * a
    }

    companion object {
        const val HALF_TAPS = 32
        const val TAPS = 2 * HALF_TAPS
        private const val PHASES = 256
        private const val KAISER_BETA = 8.0
        private val BESSEL_BETA = bessel0(KAISER_BETA)

        /** 带抗混叠的截止频率：升采样按输入，降采样按输出采样率 */
        fun cutoffFor(from: Int, to: Int, margin: Double): Double = min(1.0, to.toDouble() / from) * margin

        private fun sinc(x: Double) = if (x == 0.0) 1.0 else sin(PI * x) / (PI * x)

        private fun kaiser(x: Double): Double {
            if (x <= -1 || x >= 1) return 0.0
            return bessel0(KAISER_BETA * sqrt(1 - x * x)) / BESSEL_BETA
        }

        private fun bessel0(x: Double): Double {
            var sum = 1.0
            var term = 1.0
            for (k in 1..30) {
                term *= (x / (2 * k)).pow(2)
                sum += term
            }
            return sum
        }
    }
}

/**
 * 交错多声道浮点 PCM 的流式重采样，用在采样率和输出组不同的 deck 入口。
 *
 * 输出第 j 帧取输入位置 [phase] + j × [step]（输入帧号从 [reset] 起算）。[phase] 可以按媒体时间设定，
 * 让同一首歌从不同位置开始的两路输出落在同一组采样点上，过渡对齐时逐帧比较仍然成立。
 */
internal class StreamResampler(private val channels: Int, val inputRate: Int, val outputRate: Int) {
    private val step = inputRate.toDouble() / outputRate
    private val kernel = SincKernel(SincKernel.cutoffFor(inputRate, outputRate, CUTOFF))
    private val weights = FloatArray(SincKernel.TAPS)

    /** 输入缓冲，buf 第 0 帧对应输入帧号 [bufStart] */
    private val buf = FloatArray((INPUT_FRAMES + SincKernel.TAPS) * channels)
    private var bufStart = 0L
    private var bufFrames = 0

    /** 已收下的输入帧数 */
    var inputFrames = 0L
        private set

    /** 已经产出的输出帧数 */
    private var outputFrames = 0L
    private var phase = 0.0
    private var phaseSet = false
    private var ended = false

    private val scratch = FloatArray(OUTPUT_CHUNK * channels)

    fun reset() {
        bufStart = 0
        bufFrames = 0
        inputFrames = 0
        outputFrames = 0
        phase = 0.0
        phaseSet = false
        ended = false
    }

    /**
     * 第一帧输入的媒体时间是 [mediaUs]：让输出采样点落在「媒体时间 0 起每 1/outputRate 一个」的网格上。
     * 只在还没收输入时有效。
     */
    fun alignToMedia(mediaUs: Long) {
        if (phaseSet || inputFrames > 0) return
        phaseSet = true
        // 媒体时间只精确到微秒，先吸附到最近的输入采样点，再用整数算它在输出网格上的位置
        val startIn = (mediaUs * inputRate + 500_000) / 1_000_000
        val num = startIn * outputRate
        val rem = Math.floorMod(-num, inputRate.toLong())
        phase = rem.toDouble() / outputRate
    }

    /** 输入第 [inputFrame] 帧对应的输出帧号（可以是小数） */
    fun outputFrameOf(inputFrame: Long): Double = (inputFrame - phase) / step

    /** 输入已经结束（sink stop）：剩下的输入不再等后面的数据，补零算完 */
    fun end() {
        ended = true
    }

    fun restart() {
        ended = false
    }

    /** 还有输入没变成输出 */
    val hasPending: Boolean get() = nextInputPos() < limitPos()

    /** 从 [buffer] 收下尽可能多的整帧输入，推进它的 position */
    fun write(buffer: ByteBuffer) {
        compact()
        val frameBytes = channels * 4
        val room = buf.size / channels - bufFrames
        val frames = minOf(buffer.remaining() / frameBytes, room)
        if (frames <= 0) return
        phaseSet = true
        val src = buffer.duplicate().order(ByteOrder.nativeOrder()).asFloatBuffer()
        src.get(buf, bufFrames * channels, frames * channels)
        buffer.position(buffer.position() + frames * frameBytes)
        bufFrames += frames
        inputFrames += frames
    }

    /** 把能算的输出写进 [ring]，直到它写满或者要等更多输入 */
    fun render(ring: FloatRing) {
        while (true) {
            val space = ring.space
            if (space <= 0) return
            val limit = limitPos()
            var n = 0
            val max = minOf(space, OUTPUT_CHUNK)
            while (n < max) {
                val t = nextInputPos()
                if (t >= limit) break
                val center = floor(t).toLong()
                kernel.weights(t - center, weights)
                val base = center - SincKernel.HALF_TAPS + 1 - bufStart
                val o = n * channels
                for (c in 0 until channels) scratch[o + c] = 0f
                for (j in 0 until SincKernel.TAPS) {
                    val idx = base + j
                    // 开头之前和结尾之后都当作静音
                    if (idx < 0 || idx >= bufFrames) continue
                    val w = weights[j]
                    val s = idx.toInt() * channels
                    for (c in 0 until channels) scratch[o + c] += w * buf[s + c]
                }
                n++
                outputFrames++
            }
            if (n == 0) return
            ring.writeFrames(scratch, n)
        }
    }

    private fun nextInputPos(): Double = phase + outputFrames * step

    /** 输出能算到的输入位置：后面还要留半个核长的输入，结束后可以算到最后一帧 */
    private fun limitPos(): Double =
        if (ended) inputFrames.toDouble() else (inputFrames - SincKernel.HALF_TAPS).toDouble()

    /** 丢掉已经用不到的输入 */
    private fun compact() {
        val needFrom = floor(nextInputPos()).toLong() - SincKernel.HALF_TAPS
        val drop = (needFrom - bufStart).coerceIn(0L, bufFrames.toLong()).toInt()
        if (drop == 0) return
        System.arraycopy(buf, drop * channels, buf, 0, (bufFrames - drop) * channels)
        bufStart += drop
        bufFrames -= drop
    }

    companion object {
        /** 输入缓冲大小，越小 stop 时剩下没算的越少 */
        private const val INPUT_FRAMES = 1024
        private const val OUTPUT_CHUNK = 256
        private const val CUTOFF = 0.98
    }
}
