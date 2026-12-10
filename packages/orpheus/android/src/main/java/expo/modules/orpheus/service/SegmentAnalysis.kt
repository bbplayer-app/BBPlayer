package expo.modules.orpheus.service

import kotlin.math.exp
import kotlin.math.log10
import kotlin.math.min

/**
 * 一段（结尾或开头）的分析结果：响度包络、节拍网格、调性。
 *
 * @param startUs 第一块的媒体时间
 * @param blockUs 一块多长
 * @param db 每块的均方响度（dBFS），这一块没有数据时是 NaN
 * @param endUs 实际解码到的最后的媒体时间（结尾分析时就是这首真正的长度）
 * @param beats 节拍网格（拍子不清楚、太短时是 null），时间换成了媒体时间
 * @param key 这一段的调性，算不出来时是 null
 * @param vocal 人声概率：结尾是渐弱前一段（回声收尾躲人声、对拍算双人声碰撞），开头是整段（对拍算双人声碰撞）
 */
class Envelope(
    val startUs: Long,
    val blockUs: Long,
    val db: FloatArray,
    val endUs: Long,
    val beats: Beats?,
    val key: KeyDetector.Key? = null,
    /** 结尾分析时渐弱前一段的人声概率（媒体时间），没算时是 null */
    val vocal: VocalCurve? = null,
) {
    fun blockStartUs(i: Int): Long = startUs + i * blockUs
}

/**
 * 节拍网格（媒体时间）。第 n 拍在 [firstBeatUs] + n * [periodUs]。
 *
 * [BeatTracker] 只认一个层级，可能是真实速度的一半或两倍；比较两首时要把 2 倍关系也算作一致。
 *
 * @param originUs [grid] 里时间的原点（分析时第一个采样的媒体时间）
 */
class Beats(
    val bpm: Double,
    val periodUs: Double,
    val firstBeatUs: Long,
    val count: Int,
    val confidence: Double,
    val grid: BeatTracker.Grid,
    val originUs: Long = firstBeatUs - grid.firstBeatUs.toLong(),
) {
    /** 拍子可信的一段（媒体时间） */
    val validFromUs: Long get() = originUs + grid.validFromUs.toLong()
    val validToUs: Long get() = if (grid.validToUs == Double.MAX_VALUE) Long.MAX_VALUE else originUs + grid.validToUs.toLong()

    /** 按一半速度看，见 [BeatTracker.Grid.halved] */
    fun halved(): Beats = of(grid.halved(), originUs)

    companion object {
        fun of(grid: BeatTracker.Grid, originUs: Long) = Beats(
            bpm = grid.bpm,
            periodUs = grid.periodUs,
            firstBeatUs = originUs + grid.firstBeatUs.toLong(),
            count = grid.beatCount,
            confidence = grid.confidence,
            grid = grid,
            originUs = originUs,
        )
    }
}

/**
 * 节拍模型的一次推理：固定 [frames] 帧的梅尔谱进，逐帧概率出。
 * 手机上是 LiteRT（[BeatModel]），电脑上的评测台用同一个模型文件的 Python 版。
 */
interface BeatNetwork {
    val frames: Int

    /**
     * @param mel [frames] × [AudioFrontend.MEL_BANDS]，不够长的已补 0
     * @param valid 前多少帧是真实数据
     * @param beat 输出拍点概率（0..1），至少写前 [valid] 帧
     * @param downbeat 输出小节第一拍概率
     */
    fun infer(mel: FloatArray, valid: Int, beat: FloatArray, downbeat: FloatArray)
}

/** 模型输入长度是固定的：比它长时切成几块（相邻块重叠），每帧取离块边缘最远的那一块的结果 */
object BeatChunks {
    /** 相邻块至少重叠这么多帧（5 秒），块边缘的拍子不准 */
    private const val OVERLAP = 250

    fun run(spectra: AudioFrontend.Spectra, net: BeatNetwork): BeatTracker.Activations {
        val n = spectra.frames
        val size = net.frames
        val mel = FloatArray(size * AudioFrontend.MEL_BANDS)
        val beatChunk = FloatArray(size)
        val downChunk = FloatArray(size)
        val beat = FloatArray(n)
        val down = FloatArray(n)
        val starts = chunkStarts(n, size)
        val score = FloatArray(n) { -1f }
        for (start in starts) {
            val valid = min(size, n - start)
            mel.fill(0f)
            System.arraycopy(spectra.mel, start * AudioFrontend.MEL_BANDS, mel, 0, valid * AudioFrontend.MEL_BANDS)
            beatChunk.fill(0f)
            downChunk.fill(0f)
            net.infer(mel, valid, beatChunk, downChunk)
            for (i in 0 until valid) {
                val f = start + i
                // 到块的“内侧”边缘的距离；整段的开头结尾不算边缘
                val left = if (start == 0) Int.MAX_VALUE else i
                val right = if (start + valid >= n) Int.MAX_VALUE else valid - 1 - i
                val s = min(left, right).toFloat()
                if (s > score[f]) {
                    score[f] = s
                    beat[f] = beatChunk[i]
                    down[f] = downChunk[i]
                }
            }
        }
        return BeatTracker.Activations(beat, down)
    }

    fun chunkStarts(n: Int, size: Int): IntArray {
        if (n <= size) return intArrayOf(0)
        val step = size - OVERLAP
        val count = (n - size + step - 1) / step + 1
        // 均匀摊开，最后一块正好顶到结尾
        return IntArray(count) { (it.toLong() * (n - size) / (count - 1)).toInt() }
    }

    fun sigmoid(x: Float) = (1 / (1 + exp(-x.toDouble()))).toFloat()
}

/**
 * 收一段 PCM，算响度包络、频谱、节拍、调性。和 Android 无关，播放器的分析线程和电脑上的评测台都用它。
 * 不是线程安全的，调用方自己加锁。
 *
 * @param windowStartUs 从这个媒体时间开始收
 * @param windowEndUs 收到这里就够了（[reachedEnd] 变成 true）
 * @param envelopeEndUs 响度包络只要到这里；再往后只喂给节拍检测
 * @param tail 结尾分析：节拍只用渐弱开始之前的部分
 */
class SegmentAnalysis(
    val windowStartUs: Long,
    val windowEndUs: Long,
    private val envelopeEndUs: Long,
    val blockUs: Long,
    val tail: Boolean,
) {
    private val sumSq: DoubleArray
    private val counts: IntArray

    init {
        // 多留一点余量，实际时长可能比标称的长
        val blocks = ((minOf(windowEndUs, envelopeEndUs) - windowStartUs + SLACK_US) / blockUs).toInt()
        sumSq = DoubleArray(blocks)
        counts = IntArray(blocks)
    }

    private var frontend: AudioFrontend? = null
    private var rate = 0
    private var originUs = UNSET
    private var trackerFailed = false
    private var mono = FloatArray(0)
    private var lastEndUs = UNSET
    private var maxEndUs = UNSET
    private var grid: BeatTracker.Grid? = null
    private var key: KeyDetector.Key? = null
    private var vocal: VocalCurve? = null
    private var done = false

    /** 节拍部分花了多久（频谱 + 模型 + 网格 + 调性） */
    var beatNanos = 0L
        private set

    /** 其中人声检测花了多久 */
    var vocalNanos = 0L
        private set

    val decodedToUs: Long get() = maxEndUs

    val reachedEnd: Boolean get() = maxEndUs != UNSET && maxEndUs >= windowEndUs

    /** 节拍、调性已经算过（或放弃了） */
    val beatsDone: Boolean get() = done

    /**
     * 送一块交错的 PCM。
     *
     * @param mediaTimeUs 第一帧的媒体时间；[UNSET] 表示紧接上一块
     */
    fun push(mediaTimeUs: Long, sampleRate: Int, channels: Int, pcm: FloatArray, frames: Int) {
        val startUs = if (mediaTimeUs != UNSET) mediaTimeUs else lastEndUs
        if (startUs == UNSET) return
        val feedBeats = !done && !trackerFailed
        if (feedBeats && mono.size < frames) mono = FloatArray(frames)
        var monoStart = -1
        var monoCount = 0
        for (f in 0 until frames) {
            val t = startUs + f * 1_000_000L / sampleRate
            if (t < windowStartUs) continue
            var sum = 0.0
            var power = 0.0
            val off = f * channels
            for (c in 0 until channels) {
                val v = pcm[off + c].toDouble()
                sum += v
                power += v * v
            }
            // 窗口以外的不喂节拍：到窗口结尾后要等一会儿才轮到推理，这期间解出来的不算进去
            if (feedBeats && t < windowEndUs) {
                if (monoStart < 0) monoStart = f
                mono[monoCount++] = (sum / channels).toFloat()
            }
            if (t >= envelopeEndUs) continue
            val block = ((t - windowStartUs) / blockUs).toInt()
            if (block >= sumSq.size) continue
            sumSq[block] += power / channels
            counts[block]++
        }
        if (feedBeats && monoCount > 0) {
            val beatStart = System.nanoTime()
            if (frontend == null) {
                frontend = AudioFrontend(sampleRate)
                rate = sampleRate
                originUs = startUs + monoStart * 1_000_000L / sampleRate
            }
            if (sampleRate != rate) {
                trackerFailed = true
            } else {
                frontend?.push(mono, 0, monoCount)
            }
            beatNanos += System.nanoTime() - beatStart
        }
        val endUs = startUs + frames * 1_000_000L / sampleRate
        lastEndUs = endUs
        if (maxEndUs == UNSET || endUs > maxEndUs) maxEndUs = endUs
    }

    /** 跳转过：接不上了，节拍网格不可信 */
    fun discontinuity() {
        lastEndUs = UNSET
        if (frontend != null) trackerFailed = true
    }

    /**
     * 算频谱、跑模型、找拍子、判调性（只做一次）。等于 [takeBeatInput] + [BeatInput.compute] + [applyBeats]
     *
     * @param net 节拍模型，null 或失败时退回谱通量
     * @param onModelError 模型出错时回调（记日志用），之后仍按谱通量继续
     * @param vocalNet 人声模型：结尾算渐弱前一段、开头算整段的人声概率；null 或失败时不算（回声收尾就不做，对拍不算双人声）
     */
    fun finishBeats(
        net: BeatNetwork?,
        onModelError: (Throwable) -> Unit = {},
        vocalNet: VocalNetwork? = null,
        onVocalError: (Throwable) -> Unit = {},
    ) {
        val input = takeBeatInput() ?: return
        applyBeats(input.compute(net, onModelError, vocalNet, onVocalError))
    }

    /**
     * 把节拍要用的数据取走，之后 [push] 不再喂节拍（包络照收）。返回的 [BeatInput] 不再引用这个对象，
     * 可以放开锁在别的线程上算。已经取过、放弃过或没数据时返回 null
     */
    fun takeBeatInput(): BeatInput? {
        if (done) return null
        done = true
        val fe = frontend ?: return null
        frontend = null
        if (trackerFailed) return null
        val shapeFadeUs = if (tail) buildEnvelope(null)?.let { TransitionPlanner.tailShape(it) }?.fadeStartUs else null
        return BeatInput(fe, originUs, tail, shapeFadeUs)
    }

    /** 收下 [BeatInput.compute] 的结果 */
    fun applyBeats(r: BeatResult) {
        grid = r.grid
        key = r.key
        vocal = r.vocal
        beatNanos += r.beatNanos
        vocalNanos = r.vocalNanos
    }

    class BeatResult(
        val grid: BeatTracker.Grid?,
        val key: KeyDetector.Key?,
        val vocal: VocalCurve?,
        val beatNanos: Long,
        val vocalNanos: Long,
    )

    /** 取走的频谱前端和算节拍要的上下文；[compute] 是重活（模型推理几百毫秒到几秒） */
    class BeatInput internal constructor(
        private val fe: AudioFrontend,
        private val originUs: Long,
        private val tail: Boolean,
        /** 结尾包络判出来的渐弱开始（媒体时间），开头分析时是 null */
        private val shapeFadeUs: Long?,
    ) {
        fun compute(
            net: BeatNetwork?,
            onModelError: (Throwable) -> Unit = {},
            vocalNet: VocalNetwork? = null,
            onVocalError: (Throwable) -> Unit = {},
        ): BeatResult {
            val start = System.nanoTime()
            var grid: BeatTracker.Grid? = null
            var key: KeyDetector.Key? = null
            var vocal: VocalCurve? = null
            var vocalNanos = 0L
            val spectra = fe.finish()
            if (spectra != null) {
                val activations = net?.let { m ->
                    runCatching { BeatChunks.run(spectra, m) }.onFailure(onModelError).getOrNull()
                }
                // 结尾只用渐弱开始之前的部分：渐弱里的拍子越来越弱，会把置信度拉低。
                // 剩下的太短说明“渐弱”是误判（比如稀疏的点击声、安静的段落），整段都用
                val fadeStartUs = shapeFadeUs?.takeIf { it - originUs >= MIN_BEAT_SPAN_US }
                grid = BeatTracker().analyze(
                    spectra,
                    activations,
                    fadeStartUs?.let { (it - originUs).toDouble() } ?: Double.MAX_VALUE,
                )
                key = KeyDetector.detect(spectra)
                if (tail && vocalNet != null) {
                    // 回声点在渐弱前最后一个小节、最多往前挪十几秒，只算这一段
                    val endUs = (spectra.sampleCount * 1_000_000L / AudioFrontend.SAMPLE_RATE)
                    val refUs = shapeFadeUs?.let { (it - originUs).coerceIn(0, endUs) } ?: endUs
                    val vocalStart = System.nanoTime()
                    vocal = runCatching {
                        VocalDetector.curve(spectra, originUs, refUs - VOCAL_BEFORE_US, refUs + VOCAL_AFTER_US, vocalNet)
                    }.onFailure(onVocalError).getOrNull()
                    vocalNanos = System.nanoTime() - vocalStart
                } else if (vocalNet != null) {
                    val endUs = (spectra.sampleCount * 1_000_000L / AudioFrontend.SAMPLE_RATE)
                    val vocalStart = System.nanoTime()
                    vocal = runCatching { VocalDetector.curve(spectra, originUs, 0, endUs, vocalNet) }.onFailure(onVocalError).getOrNull()
                    vocalNanos = System.nanoTime() - vocalStart
                }
            }
            return BeatResult(grid, key, vocal, System.nanoTime() - start, vocalNanos)
        }
    }

    /** 放弃没算的节拍（比如超时收尾时不想在当前线程上跑重活） */
    fun abandonBeats() {
        done = true
        frontend = null
    }

    /** 最终结果；一块数据都没有时返回 null */
    fun result(): Envelope? {
        val g = grid
        val beats = if (g == null || originUs == UNSET) null else Beats.of(g, originUs)
        return buildEnvelope(beats)?.let { Envelope(it.startUs, it.blockUs, it.db, it.endUs, it.beats, key, vocal) }
    }

    private fun buildEnvelope(beats: Beats?): Envelope? {
        var last = -1
        for (i in counts.indices) if (counts[i] > 0) last = i
        if (last < 0 || maxEndUs == UNSET) return null
        val db = FloatArray(last + 1) { i ->
            if (counts[i] == 0) Float.NaN else (10 * log10(sumSq[i] / counts[i] + 1e-12)).toFloat()
        }
        return Envelope(windowStartUs, blockUs, db, maxEndUs, beats)
    }

    companion object {
        /** 和 androidx.media3.common.C.TIME_UNSET 相同 */
        const val UNSET = Long.MIN_VALUE + 1
        private const val SLACK_US = 5_000_000L

        /** 结尾分析去掉渐弱后至少还要剩这么长，不然整段都用 */
        private const val MIN_BEAT_SPAN_US = 20_000_000L

        /** 人声概率算渐弱开始前多久到之后多久 */
        private const val VOCAL_BEFORE_US = 16_000_000L
        private const val VOCAL_AFTER_US = 2_000_000L
    }
}
