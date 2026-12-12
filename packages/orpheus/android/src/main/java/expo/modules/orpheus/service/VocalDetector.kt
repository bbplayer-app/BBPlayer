package expo.modules.orpheus.service

import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.exp
import kotlin.math.ln
import kotlin.math.log10
import kotlin.math.max
import kotlin.math.min

/**
 * 人声模型的一次推理：[VocalDetector.PATCH_FRAMES] 帧 × [VocalDetector.MEL_BANDS] 维的对数梅尔谱进，“有人声”的概率出。
 * 手机上是 LiteRT（[VocalModel]），电脑上的评测台用同一个模型文件的 Python 版。
 */
interface VocalNetwork {
    fun infer(mel: FloatArray): Float

    /** 上一次 [infer] 那块的 EffNet embedding（[VocalDetector.EMBEDDING_DIM] 维）；模型不带这个输出时为 null。紧接着读，别存引用 */
    val lastEmbedding: FloatArray? get() = null

    /** 上一次 [infer] 那块的 Discogs 风格分数（[VocalDetector.STYLE_COUNT] 个，各自 0–1）；同上 */
    val lastStyles: FloatArray? get() = null
}

/**
 * 一段里每隔 [hopUs] 判一次的人声概率。第 i 个值看的是以 [centerUs] (i) 为中心、约 2 秒长的一块。
 */
class VocalCurve(
    val firstCenterUs: Long,
    val hopUs: Long,
    val probs: FloatArray,
    /** 这一段各块 embedding 的平均（模型带这个输出时才有；不进 [AnalysisCodec]，只写进库的 embedding 表） */
    val embedding: FloatArray? = null,
    /** 这一段各块风格分数的平均，同上 */
    val styles: FloatArray? = null,
) {
    fun centerUs(i: Int): Long = firstCenterUs + i * hopUs

    /** 离 [us] 最近那块的概率；[us] 不在这段里（差出半个间隔以上）时返回 null */
    fun at(us: Long): Float? {
        if (probs.isEmpty()) return null
        val i = Math.round((us - firstCenterUs).toDouble() / hopUs).toInt()
        return if (i in probs.indices) probs[i] else null
    }

    /** 中心落在 [fromUs, toUs] 里的几块里最大的概率；一块都没有时返回 null */
    fun maxIn(fromUs: Long, toUs: Long): Float? {
        var best: Float? = null
        for (i in probs.indices) {
            val c = centerUs(i)
            if (c < fromUs || c > toUs) continue
            best = max(best ?: 0f, probs[i])
        }
        return best
    }
}

/**
 * 人声检测：Essentia 的 Discogs-EffNet 加 voice/instrumental 分类头（MTG/UPF，CC BY-NC-SA 4.0），
 * 合成一个模型转成 LiteRT，权重量化成 int8（[VocalModel]）。
 *
 * 前端和 Essentia 的 TensorflowInputMusiCNN 一致：16kHz、512 点对称 Hann 窗（不归一）、256 点步长、
 * 从第 0 个采样开始分帧（不居中）、功率谱、96 段 Slaney 梅尔（0–8kHz，每个三角按 2/(上沿−下沿) 缩放），最后 log10(1 + 10000·x)。
 * 采样从 [AudioFrontend] 已经重采样好的 22050Hz 再转一次 16kHz，不再重新解码。
 *
 * 评测歌曲结尾上（Demucs 分出的人声当答案）AUC 约 0.92，判有人声的门槛 0.75 时能挡住约 97% 的人声窗口。
 */
object VocalDetector {
    const val SAMPLE_RATE = 16000
    const val MEL_BANDS = 96
    const val PATCH_FRAMES = 128
    const val N_FFT = 512
    const val HOP = 256

    /** EffNet embedding 的维数、Discogs 风格的类数（模型的另外两个输出，见 [VocalModel]） */
    const val EMBEDDING_DIM = 1280
    const val STYLE_COUNT = 400
    private const val BINS = N_FFT / 2 + 1

    /** 相邻两次推理隔多少帧（约 0.5 秒） */
    private const val PATCH_HOP = 32

    private val WINDOW = DoubleArray(N_FFT) { 0.5 - 0.5 * cos(2 * PI * it / (N_FFT - 1)) }
    private val MEL = melFilters()
    private val FFT = AudioFrontend.Fft(N_FFT)

    /**
     * 算 [spectra] 里 [fromUs, toUs)（相对第一个采样）这一段的人声概率曲线。段太短（不到一块）时返回 null。
     *
     * @param originUs 第一个采样的媒体时间，结果换成媒体时间
     */
    fun curve(spectra: AudioFrontend.Spectra, originUs: Long, fromUs: Long, toUs: Long, net: VocalNetwork): VocalCurve? {
        val rate = AudioFrontend.SAMPLE_RATE
        val from = (fromUs * rate / 1_000_000L).toInt().coerceIn(0, spectra.sampleCount)
        val to = (toUs * rate / 1_000_000L).toInt().coerceIn(from, spectra.sampleCount)
        var pcm = FloatArray(((to - from).toLong() * SAMPLE_RATE / rate).toInt() + 64)
        var n = 0
        val add = { v: Float ->
            if (n == pcm.size) pcm = pcm.copyOf(pcm.size * 2)
            pcm[n++] = v
        }
        val resampler = AudioFrontend.Resampler(rate, SAMPLE_RATE)
        resampler.process(spectra.samples, from, to - from, add)
        resampler.flush(add)
        val frames = if (n < N_FFT) 0 else 1 + (n - N_FFT) / HOP
        if (frames < PATCH_FRAMES) return null
        val mel = FloatArray(frames * MEL_BANDS)
        val frontend = MelFrontend()
        for (f in 0 until frames) frontend.frame(pcm, f * HOP, mel, f * MEL_BANDS)
        val patches = 1 + (frames - PATCH_FRAMES) / PATCH_HOP
        val probs = FloatArray(patches)
        val patch = FloatArray(PATCH_FRAMES * MEL_BANDS)
        var embSum: DoubleArray? = null
        var styleSum: DoubleArray? = null
        for (p in 0 until patches) {
            System.arraycopy(mel, p * PATCH_HOP * MEL_BANDS, patch, 0, patch.size)
            probs[p] = net.infer(patch)
            net.lastEmbedding?.let { e -> accumulate(embSum ?: DoubleArray(e.size).also { embSum = it }, e) }
            net.lastStyles?.let { e -> accumulate(styleSum ?: DoubleArray(e.size).also { styleSum = it }, e) }
        }
        // 第 p 块的中心：第 p*PATCH_HOP 帧开头 + 一块总长的一半
        val frameUs = HOP * 1_000_000.0 / SAMPLE_RATE
        val patchUs = ((PATCH_FRAMES - 1) * HOP + N_FFT) * 1_000_000.0 / SAMPLE_RATE
        val first = originUs + fromUs + (patchUs / 2).toLong()
        return VocalCurve(
            first,
            (PATCH_HOP * frameUs).toLong(),
            probs,
            embedding = embSum?.let { mean(it, patches) },
            styles = styleSum?.let { mean(it, patches) },
        )
    }

    private fun accumulate(sum: DoubleArray, v: FloatArray) {
        for (i in sum.indices) sum[i] += v[i]
    }

    private fun mean(sum: DoubleArray, n: Int) = FloatArray(sum.size) { (sum[it] / n).toFloat() }

    /**
     * 一帧梅尔谱：16kHz 的 [pcm] 从 [start] 起 [N_FFT] 个采样，96 个值写进 [out] 的 [outOff] 起。
     * 自带临时数组，一个线程一个实例（全曲分析流式地一帧帧算）。
     */
    class MelFrontend {
        private val re = DoubleArray(N_FFT)
        private val im = DoubleArray(N_FFT)
        private val power = DoubleArray(BINS)

        fun frame(pcm: FloatArray, start: Int, out: FloatArray, outOff: Int) {
            for (i in 0 until N_FFT) {
                re[i] = pcm[start + i] * WINDOW[i]
                im[i] = 0.0
            }
            FFT.transform(re, im)
            for (k in 0 until BINS) power[k] = re[k] * re[k] + im[k] * im[k]
            for (b in 0 until MEL_BANDS) {
                val w = MEL[b]
                var sum = 0.0
                for (k in w.indices) sum += w[k] * power[k]
                out[outOff + b] = log10(1 + LOG_MULTIPLIER * sum).toFloat()
            }
        }
    }

    private const val LOG_MULTIPLIER = 10000.0
    private const val MEL_MAX_HZ = 8000.0

    /** 每段梅尔滤波器在 0..BINS 上的权重（只用到的前几个 bin 之后都是 0，直接存整行，96×257 很小） */
    private fun melFilters(): Array<DoubleArray> {
        val lo = hzToMel(0.0)
        val hi = hzToMel(MEL_MAX_HZ)
        val edges = DoubleArray(MEL_BANDS + 2) { melToHz(lo + (hi - lo) * it / (MEL_BANDS + 1)) }
        return Array(MEL_BANDS) { b ->
            val l = edges[b]
            val c = edges[b + 1]
            val h = edges[b + 2]
            val scale = 2 / (h - l)
            var last = 0
            val w = DoubleArray(BINS) { k ->
                val hz = k * SAMPLE_RATE.toDouble() / N_FFT
                val v = max(0.0, min((hz - l) / (c - l), (h - hz) / (h - c))) * scale
                if (v > 0) last = k
                v
            }
            w.copyOf(last + 1)
        }
    }

    // Slaney 梅尔刻度：1kHz 以下线性，以上对数
    private const val LIN_STEP = 200.0 / 3
    private const val LOG_STEP = 0.06875177742094912 // ln(6.4) / 27
    private const val BREAK_MEL = 1000.0 / LIN_STEP

    private fun hzToMel(hz: Double) = if (hz < 1000) hz / LIN_STEP else BREAK_MEL + ln(hz / 1000) / LOG_STEP

    private fun melToHz(mel: Double) = if (mel < BREAK_MEL) mel * LIN_STEP else 1000 * exp((mel - BREAK_MEL) * LOG_STEP)
}
