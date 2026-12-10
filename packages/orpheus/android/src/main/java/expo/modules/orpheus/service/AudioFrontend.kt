package expo.modules.orpheus.service

import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.floor
import kotlin.math.ln
import kotlin.math.log10
import kotlin.math.max
import kotlin.math.min
import kotlin.math.pow
import kotlin.math.sin
import kotlin.math.sqrt

/**
 * 分析用的公共频谱：把任意采样率的单声道 PCM 重采样到 22050Hz，只做一次短时 FFT，
 * 结果同时给三个地方用：
 *
 * - [mel]：128 个梅尔频带的对数幅度，和 beat_this 训练时的前端（torchaudio MelSpectrogram）逐项一致，
 *   送进节拍模型 [BeatModel]
 * - [frames] 的幅度谱：给 [BeatTracker] 算谱通量（模型不可用时的备用节拍检测，也用来量打击乐占比）
 * - [chroma]：用稀疏矩阵把幅度谱折到 12 个音级，给 [KeyDetector] 判断调性
 *
 * 参数和 beat_this 一致：1024 点周期 Hann 窗、441 点步长（每秒 50 帧）、窗中心对齐（两头反射补 512 点），
 * 幅度按帧长归一（除以 sqrt(N_FFT)，即 torchaudio 的 normalized="frame_length"），梅尔 30Hz–11kHz、Slaney 刻度、不做面积归一，最后 ln(1 + 1000·x)。
 *
 * 纯 Kotlin，不依赖 Android，方便在电脑上和 Python 逐项对比。不是线程安全的。
 */
class AudioFrontend(private val inputRate: Int) {
    private val resampler = Resampler(inputRate, SAMPLE_RATE)
    private var samples = FloatArray(SAMPLE_RATE * 8)
    private var count = 0

    /** 已经收到的时长（22050Hz 下的采样数） */
    val sampleCount get() = count

    fun push(input: FloatArray, offset: Int, length: Int) {
        resampler.process(input, offset, length) { v ->
            if (count == samples.size) samples = samples.copyOf(samples.size * 2)
            samples[count++] = v
        }
    }

    /** 分析结果。帧 i 的中心在第 i * [HOP] 个采样（相对第一个送进来的采样） */
    class Spectra(
        /** 帧数 */
        val frames: Int,
        /** 每帧 [BINS] 个幅度（已按帧长归一），按帧连续存放 */
        val magnitude: FloatArray,
        /** 每帧 [MEL_BANDS] 个 ln(1 + 1000·梅尔幅度)，按帧连续存放 */
        val mel: FloatArray,
        /** 每帧 12 个音级（C 起）的能量，按帧连续存放 */
        val chroma: FloatArray,
    ) {
        fun frameToUs(frame: Double) = frame * HOP * 1_000_000.0 / SAMPLE_RATE
    }

    /** 把收到的全部采样算成频谱。不到一帧返回 null */
    fun finish(): Spectra? {
        resampler.flush { v ->
            if (count == samples.size) samples = samples.copyOf(samples.size + SAMPLE_RATE)
            samples[count++] = v
        }
        val n = count
        if (n <= N_FFT / 2) return null
        val frames = 1 + n / HOP
        val magnitude = FloatArray(frames * BINS)
        val mel = FloatArray(frames * MEL_BANDS)
        val chroma = FloatArray(frames * 12)
        val re = DoubleArray(N_FFT)
        val im = DoubleArray(N_FFT)
        val mag = FloatArray(BINS)
        for (f in 0 until frames) {
            val center = f * HOP
            for (i in 0 until N_FFT) {
                re[i] = sampleAt(center - N_FFT / 2 + i, n) * WINDOW[i]
                im[i] = 0.0
            }
            FFT.transform(re, im)
            for (k in 0 until BINS) {
                val v = (sqrt(re[k] * re[k] + im[k] * im[k]) * WINDOW_NORM).toFloat()
                mag[k] = v
                magnitude[f * BINS + k] = v
            }
            MEL.apply(mag, mel, f * MEL_BANDS) { ln(1 + LOG_MULTIPLIER * it) }
            addChroma(mag, chroma, f * 12)
        }
        return Spectra(frames, magnitude, mel, chroma)
    }

    /** 两头按 torch.stft(center=True, pad_mode="reflect") 反射补齐 */
    private fun sampleAt(i: Int, n: Int): Double {
        var j = i
        if (j < 0) j = -j
        if (j >= n) j = 2 * (n - 1) - j
        return if (j in 0 until n) samples[j].toDouble() else 0.0
    }

    /** 稀疏矩阵：每一行（输出频带）只存非零的那一段 bin 和权重 */
    class SparseRows(private val start: IntArray, private val weights: Array<FloatArray>) {
        val rows get() = start.size

        inline fun apply(src: FloatArray, dst: FloatArray, offset: Int, post: (Double) -> Double) {
            for (r in 0 until rows) {
                var sum = 0.0
                val w = weightsOf(r)
                val s = startOf(r)
                for (j in w.indices) sum += w[j] * src[s + j]
                dst[offset + r] = post(sum).toFloat()
            }
        }

        fun startOf(r: Int) = start[r]
        fun weightsOf(r: Int) = weights[r]

        companion object {
            fun fromDense(m: Array<DoubleArray>): SparseRows {
                val starts = IntArray(m.size)
                val ws = Array(m.size) { r ->
                    val row = m[r]
                    val a = row.indexOfFirst { it != 0.0 }
                    if (a < 0) {
                        FloatArray(0)
                    } else {
                        val b = row.indexOfLast { it != 0.0 }
                        starts[r] = a
                        FloatArray(b - a + 1) { row[a + it].toFloat() }
                    }
                }
                return SparseRows(starts, ws)
            }
        }
    }

    /**
     * 带抗混叠的分数倍重采样（Kaiser 窗 sinc，每边 [Resampler.HALF_TAPS] 个输入采样）。
     * 同采样率时直接透传。
     */
    private class Resampler(private val from: Int, private val to: Int) {
        private val step = from.toDouble() / to
        private val cutoff = min(1.0, to.toDouble() / from) * CUTOFF
        private var buf = FloatArray(1 shl 14)

        /** buf[0] 对应的输入采样序号 */
        private var bufStart = 0L
        private var bufLen = 0

        /** 下一个输出采样对应的输入位置 */
        private var pos = 0.0
        private var total = 0L

        fun process(input: FloatArray, offset: Int, length: Int, out: (Float) -> Unit) {
            if (from == to) {
                for (i in offset until offset + length) out(input[i])
                return
            }
            if (bufLen + length > buf.size) compact(length)
            System.arraycopy(input, offset, buf, bufLen, length)
            bufLen += length
            total += length
            drain(total - HALF_TAPS, out)
        }

        fun flush(out: (Float) -> Unit) {
            if (from == to) return
            drain(total, out)
        }

        private fun drain(limit: Long, out: (Float) -> Unit) {
            while (pos < limit) {
                out(sampleAt(pos))
                pos += step
            }
        }

        private fun compact(extra: Int) {
            val keep = max(0L, floor(pos).toLong() - HALF_TAPS - 1 - bufStart).toInt().coerceAtMost(bufLen)
            val remain = bufLen - keep
            if (remain + extra > buf.size) {
                val n = FloatArray(max(buf.size * 2, remain + extra))
                System.arraycopy(buf, keep, n, 0, remain)
                buf = n
            } else {
                System.arraycopy(buf, keep, buf, 0, remain)
            }
            bufStart += keep
            bufLen = remain
        }

        /**
         * 卷积核按小数相位预先算成表（[PHASES] 档，相邻两档线性插值），每档权重和归一为 1。
         * kernel[p][j] 是相位 p/PHASES 时第 j 个输入采样（从 floor(t) - HALF_TAPS + 1 起）的权重
         */
        private val kernel = Array(PHASES + 1) { p ->
            val frac = p.toDouble() / PHASES
            val w = DoubleArray(2 * HALF_TAPS) { j ->
                val x = frac + HALF_TAPS - 1 - j
                cutoff * sinc(cutoff * x) * kaiser(x / HALF_TAPS)
            }
            val sum = w.sum()
            FloatArray(w.size) { (w[it] / sum).toFloat() }
        }

        private fun sampleAt(t: Double): Float {
            val center = floor(t).toLong()
            val ph = (t - center) * PHASES
            val p = ph.toInt().coerceAtMost(PHASES - 1)
            val a = (ph - p).toFloat()
            val k0 = kernel[p]
            val k1 = kernel[p + 1]
            val base = center - HALF_TAPS + 1 - bufStart
            var sum = 0f
            for (j in 0 until 2 * HALF_TAPS) {
                val idx = base + j
                if (idx < 0 || idx >= bufLen) continue
                sum += (k0[j] + (k1[j] - k0[j]) * a) * buf[idx.toInt()]
            }
            return sum
        }

        private fun sinc(x: Double) = if (x == 0.0) 1.0 else sin(PI * x) / (PI * x)

        private fun kaiser(x: Double): Double {
            if (x <= -1 || x >= 1) return 0.0
            return bessel0(KAISER_BETA * sqrt(1 - x * x)) / BESSEL_BETA
        }

        companion object {
            const val HALF_TAPS = 32
            private const val PHASES = 256
            private const val CUTOFF = 0.98
            private const val KAISER_BETA = 8.0
            private val BESSEL_BETA = bessel0(KAISER_BETA)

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

    /** 原地基 2 FFT */
    private class Fft(private val n: Int) {
        private val cosTable = DoubleArray(n / 2) { cos(2 * PI * it / n) }
        private val sinTable = DoubleArray(n / 2) { sin(2 * PI * it / n) }
        private val rev = IntArray(n).also { r ->
            val bits = Integer.numberOfTrailingZeros(n)
            for (i in 0 until n) r[i] = Integer.reverse(i) ushr (32 - bits)
        }

        fun transform(re: DoubleArray, im: DoubleArray) {
            for (i in 0 until n) {
                val j = rev[i]
                if (j > i) {
                    var t = re[i]
                    re[i] = re[j]
                    re[j] = t
                    t = im[i]
                    im[i] = im[j]
                    im[j] = t
                }
            }
            var size = 2
            while (size <= n) {
                val half = size / 2
                val step = n / size
                var i = 0
                while (i < n) {
                    var k = 0
                    for (j in i until i + half) {
                        val c = cosTable[k]
                        val s = sinTable[k]
                        val tr = re[j + half] * c + im[j + half] * s
                        val ti = -re[j + half] * s + im[j + half] * c
                        re[j + half] = re[j] - tr
                        im[j + half] = im[j] - ti
                        re[j] += tr
                        im[j] += ti
                        k += step
                    }
                    i += size
                }
                size *= 2
            }
        }
    }

    companion object {
        const val SAMPLE_RATE = 22050
        const val N_FFT = 1024
        const val HOP = 441
        const val BINS = N_FFT / 2 + 1
        const val MEL_BANDS = 128
        const val FRAME_RATE = SAMPLE_RATE.toDouble() / HOP
        const val BIN_HZ = SAMPLE_RATE.toDouble() / N_FFT

        private const val MEL_MIN_HZ = 30.0
        private const val MEL_MAX_HZ = 11_000.0
        private const val LOG_MULTIPLIER = 1000.0

        /** 音级只看这一段：再低 bin 太稀分不清半音，再高主要是泛音和噪声 */
        private const val CHROMA_MIN_HZ = 100.0
        private const val CHROMA_MAX_HZ = 5000.0

        /** 谱峰离最近半音超过这么多（半音）就不算 */
        private const val CHROMA_SIGMA = 0.5

        private val WINDOW = DoubleArray(N_FFT) { 0.5 - 0.5 * cos(2 * PI * it / N_FFT) }
        private val WINDOW_NORM = 1.0 / sqrt(N_FFT.toDouble())
        private val FFT = Fft(N_FFT)

        private fun hzToMelSlaney(hz: Double): Double {
            val fSp = 200.0 / 3
            val minLogHz = 1000.0
            val minLogMel = minLogHz / fSp
            val logStep = ln(6.4) / 27.0
            return if (hz >= minLogHz) minLogMel + ln(hz / minLogHz) / logStep else hz / fSp
        }

        private fun melToHzSlaney(mel: Double): Double {
            val fSp = 200.0 / 3
            val minLogHz = 1000.0
            val minLogMel = minLogHz / fSp
            val logStep = ln(6.4) / 27.0
            return if (mel >= minLogMel) minLogHz * kotlin.math.exp(logStep * (mel - minLogMel)) else fSp * mel
        }

        /** torchaudio.functional.melscale_fbanks(norm=None, mel_scale="slaney") 的转置 */
        val MEL: SparseRows = run {
            val mMin = hzToMelSlaney(MEL_MIN_HZ)
            val mMax = hzToMelSlaney(MEL_MAX_HZ)
            val pts = DoubleArray(MEL_BANDS + 2) { melToHzSlaney(mMin + (mMax - mMin) * it / (MEL_BANDS + 1)) }
            val allFreqs = DoubleArray(BINS) { it * (SAMPLE_RATE / 2.0) / (BINS - 1) }
            val dense = Array(MEL_BANDS) { m ->
                DoubleArray(BINS) { k ->
                    val f = allFreqs[k]
                    val down = (f - pts[m]) / (pts[m + 1] - pts[m])
                    val up = (pts[m + 2] - f) / (pts[m + 2] - pts[m + 1])
                    max(0.0, min(down, up))
                }
            }
            SparseRows.fromDense(dense)
        }

        private val CHROMA_MIN_BIN = kotlin.math.ceil(CHROMA_MIN_HZ / BIN_HZ).toInt()
        private val CHROMA_MAX_BIN = floor(CHROMA_MAX_HZ / BIN_HZ).toInt()

        /**
         * 音级（HPCP 式）：只取这一帧的局部谱峰，用抛物线插值求出峰的准确频率，
         * 再按离最近半音的远近（cos² 窗，半宽 [CHROMA_SIGMA] 个半音）加到那个音级上。
         * 直接按 bin 折叠不行：21.5Hz 的 bin 间隔在低频比半音还宽，固定几个音级会系统性地多拿能量。
         * 权重随频率略降，压低高次泛音。
         */
        private fun addChroma(mag: FloatArray, dst: FloatArray, offset: Int) {
            for (k in CHROMA_MIN_BIN..CHROMA_MAX_BIN) {
                val m = mag[k]
                if (m <= mag[k - 1] || m < mag[k + 1] || m <= 0f) continue
                val a = ln(mag[k - 1] + 1e-9)
                val b = ln(m + 1e-9)
                val c = ln(mag[k + 1] + 1e-9)
                val den = a - 2 * b + c
                val delta = if (den < 0) (0.5 * (a - c) / den).coerceIn(-0.5, 0.5) else 0.0
                val hz = (k + delta) * BIN_HZ
                val midi = 69 + 12 * kotlin.math.log2(hz / 440.0)
                val nearest = Math.round(midi)
                val d = abs(midi - nearest)
                if (d >= CHROMA_SIGMA) continue
                val w = cos(PI / 2 * d / CHROMA_SIGMA).pow(2) / (1 + log10(hz / CHROMA_MIN_HZ))
                dst[offset + (nearest % 12).toInt()] += (w * m).toFloat()
            }
        }
    }
}
