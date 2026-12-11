package expo.modules.orpheus.service

import kotlin.math.abs
import kotlin.math.exp
import kotlin.math.floor
import kotlin.math.ln
import kotlin.math.log2
import kotlin.math.max
import kotlin.math.min
import kotlin.math.pow
import kotlin.math.roundToInt
import kotlin.math.sqrt

/**
 * 节拍分析：把一段音频（[AudioFrontend] 算好的频谱）变成起音强度曲线，再估出速度和一条匀速的节拍网格。
 *
 * 有节拍模型（beat_this）的输出时：
 * 1. 在逐帧拍点概率上找峰（过阈值的局部最大，抛物线插值到帧以下），得到一串拍点时间
 * 2. 拍间隔取中位数当一拍；按这个间隔把相邻拍点连起来（允许中间漏一拍），最长的一段连续拍当作“有效区”，
 *    前奏、自由速度、渐弱这些拍子乱的部分不参与拟合
 * 3. 在有效区里用回归拟合匀速网格；置信度看命中率、有效区覆盖多少、前后两半速度是否一致
 * 4. 拍号：模型“小节第一拍”的峰之间隔几拍，取最常见的（2..8，拿不准时按 4）；再取小节第一拍概率最高的相位
 *
 * 模型拍点太少时退回谱通量：公共频谱（46ms 窗、20ms 步长）→ 对数频带 → 半波整流的谱通量 →
 * 自相关加以 120 BPM 为中心的先验估速度 → 细扫周期相位 → 回归修正；小节按 4/4、取底鼓和和声变化最集中的那一拍。
 *
 * 5. 乐句（[Structure]）：每 4 小节一句。以小节为单位算音色、音级、响度的自相似矩阵，
 *    用棋盘核找变化最大的小节边界，再定乐句从哪一小节开始
 * 6. 编曲密度：每拍中频（约 250Hz–4kHz，人声和主要乐器）相对这段里响的部分低多少 dB
 * 7. 打击乐：高频（>5kHz，镲、军鼓）起音的占比。没有鼓的慢歌常把钢琴八分音符当成拍子（67 BPM 报成 135），
 *    这个占比很低，调用方据此不做长对拍
 *
 * 只假设窗口内速度恒定（流行、电子、摇滚大多如此）；现场、自由速度的曲子会得到低置信度，由调用方退回普通过渡。
 * 纯 Kotlin，不依赖 Android，方便在电脑上拿真实歌曲调参。不是线程安全的，每次分析新建一个。
 */
class BeatTracker {
    data class Grid(
        val bpm: Double,
        val periodUs: Double,
        /** 窗口里第一拍的时间，相对于第一个送进来的采样 */
        val firstBeatUs: Double,
        val beatCount: Int,
        val confidence: Double,
        /** 预测拍里有多少落在真实起音峰上（0..1） */
        val hitRatio: Double,
        /** 网格得分和所有相位平均得分之比，越大说明拍子越清楚 */
        val contrast: Double,
        /** 命中拍相对网格的偏差，毫秒 */
        val jitterMs: Double,
        /** 前后两半分别拟合出来的速度差，百分比 */
        val driftPercent: Double,
        val structure: Structure? = null,
        /** 分段估速度时和全段一致的比例（0..1）；过门、切分把某一段带偏时会低 */
        val tempoAgreement: Double = 1.0,
        /** 高频（>5kHz，镲、军鼓）起音占全部起音的比例；纯钢琴、弦乐很低 */
        val percussion: Double = 0.0,
        /** 拍子和小节第一拍来自节拍模型（否则来自谱通量） */
        val model: Boolean = false,
        /** 拍子可信的一段（相对第一个采样）；网格只在这段里拟合，外面是外推的 */
        val validFromUs: Double = 0.0,
        val validToUs: Double = Double.MAX_VALUE,
        /** 模型找到的拍点（相对第一个采样），谱通量路径为空 */
        val beatTimesUs: DoubleArray = DoubleArray(0),
    ) {
        fun beatUs(index: Int) = firstBeatUs + index * periodUs

        /**
         * 按一半速度重新看这张网格：怀疑把八分音符当成了拍子时用。
         * 从小节第一拍那一侧取拍，结构信息只保留密度（两拍并一拍），小节和乐句置信度清零。
         */
        fun halved(): Grid {
            val parity = (structure?.downbeat ?: 0) % 2
            val density = structure?.density
            val halfDensity = density?.let { d ->
                FloatArray((d.size - parity + 1) / 2) { i ->
                    val a = parity + 2 * i
                    if (a + 1 < d.size) (d[a] + d[a + 1]) / 2 else d[a]
                }
            }
            return copy(
                bpm = bpm / 2,
                periodUs = periodUs * 2,
                firstBeatUs = firstBeatUs + parity * periodUs,
                beatCount = (beatCount - parity + 1) / 2,
                structure = halfDensity?.let { Structure(0, 0.0, 0, 0.0, it) },
            )
        }
    }

    /**
     * 拍子以上的结构。下标都是网格里的拍序号（第 0 拍是 [Grid.firstBeatUs]）。
     *
     * @param downbeat 第一个小节第一拍的序号（0 until [barBeats]），之后每 [barBeats] 拍一个
     * @param downbeatConfidence 0..1，最好的相位比第二好的突出多少
     * @param phraseStart 第一个乐句开头的序号（0 until [phraseBeats]），之后每 [phraseBeats] 拍一个
     * @param phraseConfidence 0..1，不会高于 [downbeatConfidence]
     * @param density 每拍的中频响度，相对这段里响的部分（90% 分位）的 dB，越接近 0 越满
     */
    class Structure(
        val downbeat: Int,
        val downbeatConfidence: Double,
        val phraseStart: Int,
        val phraseConfidence: Double,
        val density: FloatArray,
        /** 一小节几拍（拍号）；谱通量路径和拿不准时是 4 */
        val barBeats: Int = BAR,
    ) {
        val phraseBeats get() = barBeats * PHRASE_BARS

        /** [from] 起 [count] 拍的平均密度（只算有数据的拍），一拍都没有返回 null */
        fun meanDensity(from: Int, count: Int): Double? {
            val a = maxOf(0, from)
            val b = minOf(density.size, from + count)
            if (b - a < count / 2 || b <= a) return null
            var sum = 0.0
            for (i in a until b) sum += density[i]
            return sum / (b - a)
        }
    }

    /**
     * 节拍模型（beat_this）逐帧输出的概率（0..1），帧和 [AudioFrontend.Spectra] 一一对应。
     * 有它时用 [beat] 代替谱通量做起音曲线，用 [downbeat] 定小节第一拍；没有时全部退回谱通量。
     */
    class Activations(val beat: FloatArray, val downbeat: FloatArray)

    private val hop = AudioFrontend.HOP
    private val frameRate = AudioFrontend.FRAME_RATE
    private var env = FloatArray(0)
    private var frames = 0

    /** 每帧：低频（底鼓）的谱通量、高频的谱通量、中频平均、[GROUPS] 个频段组的平均（看和声/音色变化） */
    private var lowEnv = FloatArray(0)
    private var highEnv = FloatArray(0)
    private var midEnv = FloatArray(0)
    private var groupEnv = FloatArray(0)

    /** 每帧全部频带的平均（整体响度） */
    private var levelEnv = FloatArray(0)
    private var chroma = FloatArray(0)

    /** 网格来自模型时为 true（模型的拍点不用补起音延迟） */
    private var fromModel = false
    private var beatAct: FloatArray? = null
    private var downbeatAct: FloatArray? = null

    /** 用公共频谱算出各条包络；有模型输出时起音曲线换成模型的拍点概率 */
    private fun load(spectra: AudioFrontend.Spectra, activations: Activations?) {
        val n = spectra.frames
        frames = n
        env = FloatArray(n)
        lowEnv = FloatArray(n)
        highEnv = FloatArray(n)
        midEnv = FloatArray(n)
        groupEnv = FloatArray(n * GROUPS)
        levelEnv = FloatArray(n)
        chroma = spectra.chroma
        val bands = bandStart.size
        var prev = DoubleArray(bands)
        var cur = DoubleArray(bands)
        val mag = spectra.magnitude
        for (f in 0 until n) {
            val m0 = f * AudioFrontend.BINS
            var flux = 0.0
            var lowFlux = 0.0
            var highFlux = 0.0
            var mid = 0.0
            var midCount = 0
            var level = 0.0
            val g0 = f * GROUPS
            for (b in 0 until bands) {
                var sum = 0.0
                for (k in bandStart[b] until bandEnd[b]) sum += mag[m0 + k]
                val v = ln(1 + LOG_GAIN * MAG_SCALE * sum / (bandEnd[b] - bandStart[b]))
                cur[b] = v
                level += v
                if (f > 0) {
                    val d = max(0.0, v - prev[b])
                    flux += d
                    if (lowBand[b]) lowFlux += d
                    if (highBand[b]) highFlux += d
                }
                if (midBand[b]) {
                    mid += v
                    midCount++
                }
                groupEnv[g0 + bandGroup[b]] += (v / groupSize[bandGroup[b]]).toFloat()
            }
            val t = prev
            prev = cur
            cur = t
            lowEnv[f] = lowFlux.toFloat()
            highEnv[f] = highFlux.toFloat()
            midEnv[f] = if (midCount > 0) (mid / midCount).toFloat() else 0f
            levelEnv[f] = (level / bands).toFloat()
            env[f] = flux.toFloat()
        }
        frameUs = { spectra.frameToUs(it) }
        spectral = true
        fromModel = false
        if (activations != null && activations.beat.size >= n && activations.downbeat.size >= n) {
            beatAct = activations.beat
            downbeatAct = activations.downbeat
        } else {
            beatAct = null
            downbeatAct = null
        }
    }

    private var frameUs: (Double) -> Double = { 0.0 }

    /** 有频谱（[load] 过）；只有模型输出时（[analyzeActivations]）不算结构和打击乐比例 */
    private var spectral = true

    /**
     * 只用模型输出算网格（全曲分析：整首的频谱不存，只存了逐帧的拍点概率）。
     * 结构只有拍号（[Structure.barBeats]，其余置信度为 0），[Grid.percussion] 为 NaN。
     *
     * @param frameUs 第 i 帧（可以是小数）的媒体时间
     */
    fun analyzeActivations(activations: Activations, n: Int, frameUs: (Double) -> Double): Grid? {
        if (n < MIN_SEC * frameRate || activations.beat.size < n || activations.downbeat.size < n) return null
        frames = n
        env = FloatArray(0)
        lowEnv = FloatArray(0)
        highEnv = FloatArray(0)
        midEnv = FloatArray(0)
        groupEnv = FloatArray(0)
        levelEnv = FloatArray(0)
        chroma = FloatArray(0)
        this.frameUs = frameUs
        beatAct = activations.beat
        downbeatAct = activations.downbeat
        spectral = false
        return modelGrid(n)
    }

    /**
     * 第 i 帧（可以是小数）对应的起音时间，相对第一个采样。
     * 谱通量在起音进入窗中心之前就开始上升，峰值比真实起音早约 8ms（用合成的鼓点量过），这里补回来；
     * 模型是按真实拍点训练的，不用补。
     */
    private fun frameToUs(i: Double) = frameUs(i) + if (fromModel) 0.0 else ONSET_LATENCY_US

    /**
     * 算节拍网格。
     *
     * @param activations 节拍模型的输出，null 时只用谱通量
     * @param endUs 只用这个时间（相对第一个采样）之前的部分，比如结尾分析时去掉已经在渐弱的尾巴：
     *   那段鼓点越来越弱，会把命中率拉低
     */
    fun analyze(spectra: AudioFrontend.Spectra, activations: Activations?, endUs: Double = Double.MAX_VALUE): Grid? {
        load(spectra, activations)
        val n = if (endUs == Double.MAX_VALUE) {
            frames
        } else {
            floor(endUs * frameRate / 1_000_000.0).toInt().coerceIn(0, frames)
        }
        if (n < MIN_SEC * frameRate) return null
        modelGrid(n)?.let { return it }
        downbeatAct = null
        return fluxGrid(n)
    }

    /** 谱通量路径：自相关估速度，细扫网格，回归修正 */
    private fun fluxGrid(n: Int): Grid? {
        val o = normalizedOnsets(n) ?: return null
        val smooth = gaussianSmooth(o, SMOOTH_FRAMES)

        val fullLag = estimateLag(o) ?: return null
        // 分段投票：全段的结果可能被一段过门、三连音带到 2/3 或 3/2 去，
        // 用三段（各一半长、错开四分之一）各估一次，多数段一致而全段不一致时用多数段的
        val votes = subWindowLags(o)
        val lag = majorityLag(fullLag, votes)
        val agreement = if (votes.isEmpty()) 1.0 else votes.count { sameTempo(it, lag) }.toDouble() / votes.size
        val coarse = combSearch(smooth, lag * (1 - FINE_RANGE), lag * (1 + FINE_RANGE), lag * FINE_STEP) ?: return null
        val fit = refine(o, coarse.period, coarse.phase, 0, n) ?: return null

        // 前后两半各自拟合，看速度是否一致
        val half = n / 2
        val first = refine(o, fit.period, fit.phase, 0, half)
        val second = refine(o, fit.period, fit.phase, half, n)
        val drift = if (first != null && second != null) {
            abs(first.period - second.period) / fit.period * 100
        } else {
            100.0
        }

        val contrast = coarse.score / max(1e-9, coarse.meanScore)
        val period = fit.period
        var phase = fit.phase % period
        if (phase < 0) phase += period
        val beats = floor((n - 1 - phase) / period).toInt() + 1
        val confidence = fit.hitRatio *
            ((contrast - 1) / CONTRAST_FULL).coerceIn(0.0, 1.0) *
            (1 - (drift / DRIFT_ZERO)).coerceIn(0.0, 1.0) *
            agreement
        val periodUs = period * 1_000_000.0 / frameRate
        return Grid(
            bpm = 60_000_000.0 / periodUs,
            periodUs = periodUs,
            firstBeatUs = frameToUs(phase),
            beatCount = beats,
            confidence = confidence,
            hitRatio = fit.hitRatio,
            contrast = contrast,
            jitterMs = fit.jitterFrames * 1000.0 / frameRate,
            driftPercent = drift,
            structure = runCatching { structure(period, phase, beats, n, BAR) }.getOrNull(),
            tempoAgreement = agreement,
            percussion = percussion(n),
            model = false,
        )
    }

    /**
     * 模型路径：在拍点概率上找峰，最长的一段连续拍当有效区，在里面回归出匀速网格。
     * 拍点不够（模型没听出拍子）返回 null，调用方退回谱通量。
     */
    private fun modelGrid(n: Int): Grid? {
        val act = beatAct ?: return null
        val peaks = pickPeaks(act, n, BEAT_THRESHOLD)
        if (peaks.size < MIN_BEATS) return null
        val ibi = median(DoubleArray(peaks.size - 1) { peaks[it + 1] - peaks[it] })
        if (ibi < 60.0 * frameRate / MAX_BPM || ibi > 60.0 * frameRate / MIN_BPM) return null

        // 把相邻拍点连成一段：间隔接近 1 拍（或漏了一拍时接近 2 拍）就接上，否则断开另起一段
        val index = IntArray(peaks.size)
        var bestStart = 0
        var bestEnd = 0
        var runStart = 0
        for (i in 1..peaks.size) {
            val steps = if (i < peaks.size) (peaks[i] - peaks[i - 1]) / ibi else Double.NaN
            val r = if (steps.isNaN()) 0 else steps.roundToInt()
            val joined = r in 1..2 && abs(steps - r) <= RUN_TOLERANCE
            if (joined) {
                index[i] = index[i - 1] + r
            } else {
                // 一段结束：按跨了多少拍比较
                if (index[i - 1] - index[runStart] > index[bestEnd] - index[bestStart]) {
                    bestStart = runStart
                    bestEnd = i - 1
                }
                if (i < peaks.size) {
                    runStart = i
                    index[i] = 0
                }
            }
        }
        val span = index[bestEnd] - index[bestStart]
        if (span + 1 < MIN_BEATS) return null
        val ks = IntArray(bestEnd - bestStart + 1) { index[bestStart + it] - index[bestStart] }
        val ts = DoubleArray(ks.size) { peaks[bestStart + it] }
        val fit = fitLine(ks, ts, ks.indices.toList(), ibi) ?: return null

        val half = span / 2
        val first = fitLine(ks, ts, ks.indices.filter { ks[it] <= half }, fit.period)
        val second = fitLine(ks, ts, ks.indices.filter { ks[it] >= half }, fit.period)
        val drift = if (first != null && second != null) {
            abs(first.period - second.period) / fit.period * 100
        } else {
            100.0
        }

        val period = fit.period
        val fromFrame = ts.first()
        val toFrame = ts.last()
        var phase = fit.phase % period
        if (phase < 0) phase += period
        val beats = floor((n - 1 - phase) / period).toInt() + 1
        val hitRatio = fit.hits.toDouble() / (span + 1)
        val coverage = ((toFrame - fromFrame + period) / n).coerceIn(0.0, 1.0)
        // 网格上的平均概率和有效区里平均概率之比，看网格是不是踩在峰上
        var onGrid = 0.0
        var onGridCount = 0
        var all = 0.0
        val a = fromFrame.toInt()
        val b = min(n - 1, toFrame.toInt())
        for (f in a..b) all += act[f]
        var t = fromFrame
        while (t <= toFrame + 0.5) {
            val c = t.roundToInt().coerceIn(0, n - 1)
            var m = 0f
            for (f in max(0, c - 1)..min(n - 1, c + 1)) m = max(m, act[f])
            onGrid += m
            onGridCount++
            t += period
        }
        val contrast = (onGrid / max(1, onGridCount)) / max(1e-9, all / max(1, b - a + 1))
        val confidence = hitRatio *
            (coverage / COVERAGE_FULL).coerceIn(0.0, 1.0) *
            (1 - (drift / DRIFT_ZERO)).coerceIn(0.0, 1.0)
        fromModel = true
        val periodUs = period * 1_000_000.0 / frameRate
        return Grid(
            bpm = 60_000_000.0 / periodUs,
            periodUs = periodUs,
            firstBeatUs = frameToUs(phase),
            beatCount = beats,
            confidence = confidence,
            hitRatio = hitRatio,
            contrast = contrast,
            jitterMs = fit.rmsFrames * 1000.0 / frameRate,
            driftPercent = drift,
            structure = if (spectral) {
                runCatching { structure(period, phase, beats, n, meter(period, phase, n)) }.getOrNull()
            } else {
                // 只有模型输出：只知道拍号，小节第一拍、乐句都不知道（置信度 0）
                Structure(0, 0.0, 0, 0.0, FloatArray(0), meter(period, phase, n))
            },
            tempoAgreement = coverage,
            percussion = if (spectral) percussion(n) else Double.NaN,
            model = true,
            validFromUs = frameToUs(fromFrame),
            validToUs = frameToUs(toFrame),
            beatTimesUs = DoubleArray(peaks.size) { frameToUs(peaks[it]) },
        )
    }

    private class Line(val period: Double, val phase: Double, val hits: Int, val rmsFrames: Double)

    /** 最小二乘拟合 t = phase + k * period，迭代去掉偏得太远的点 */
    private fun fitLine(ks: IntArray, ts: DoubleArray, use: List<Int>, period0: Double): Line? {
        var inliers = use
        var p = period0
        var ph = 0.0
        repeat(3) { iter ->
            if (inliers.size < MIN_BEATS / 2) return null
            var sk = 0.0
            var st = 0.0
            var skk = 0.0
            var skt = 0.0
            for (i in inliers) {
                sk += ks[i]
                st += ts[i]
                skk += ks[i].toDouble() * ks[i]
                skt += ks[i] * ts[i]
            }
            val m = inliers.size
            val den = m * skk - sk * sk
            if (den <= 0) return null
            p = (m * skt - sk * st) / den
            ph = (st - p * sk) / m
            if (iter < 2) {
                val tol = p * HIT_FRACTION
                inliers = use.filter { abs(ts[it] - (ph + ks[it] * p)) <= tol }
            }
        }
        var sq = 0.0
        for (i in inliers) sq += (ts[i] - (ph + ks[i] * p)).pow(2)
        // 换回以第 0 帧为原点：ks 是从有效区第一拍数起的，ph 已经是那一拍的帧位置
        return Line(p, ph, inliers.size, sqrt(sq / max(1, inliers.size)))
    }

    /** 过阈值的局部最大（前后各 [PEAK_RADIUS] 帧），抛物线插值；两个峰挨得太近只留高的 */
    private fun pickPeaks(x: FloatArray, n: Int, threshold: Float): DoubleArray {
        val out = ArrayList<Double>()
        var lastFrame = -1
        var lastValue = 0f
        for (i in 0 until n) {
            val v = x[i]
            if (v < threshold) continue
            var isMax = true
            for (j in max(0, i - PEAK_RADIUS)..min(n - 1, i + PEAK_RADIUS)) {
                if (x[j] > v || (x[j] == v && j < i)) {
                    isMax = false
                    break
                }
            }
            if (!isMax) continue
            val pos = if (i in 1 until n - 1) {
                val a = x[i - 1].toDouble()
                val c = x[i + 1].toDouble()
                val d = a - 2 * v + c
                if (d < 0) i + (0.5 * (a - c) / d).coerceIn(-0.5, 0.5) else i.toDouble()
            } else {
                i.toDouble()
            }
            if (lastFrame >= 0 && i - lastFrame <= PEAK_RADIUS) {
                if (v > lastValue) out[out.size - 1] = pos
                continue
            }
            out.add(pos)
            lastFrame = i
            lastValue = v
        }
        return out.toDoubleArray()
    }

    private fun median(x: DoubleArray): Double {
        val s = x.sortedArray()
        return if (s.size % 2 == 1) s[s.size / 2] else (s[s.size / 2 - 1] + s[s.size / 2]) / 2
    }

    /**
     * 拍号：模型“小节第一拍”的峰落在第几拍，相邻两个隔几拍。2..8 里最常见的占到一定比例就用它，否则按 4。
     */
    private fun meter(period: Double, phase: Double, n: Int): Int {
        val act = downbeatAct ?: return BAR
        val peaks = pickPeaks(act, n, BEAT_THRESHOLD)
        val beatIndex = ArrayList<Int>()
        for (t in peaks) {
            val k = ((t - phase) / period).roundToInt()
            if (abs(t - (phase + k * period)) <= period * METER_SNAP) beatIndex.add(k)
        }
        val counts = IntArray(MAX_METER + 1)
        var total = 0
        for (i in 1 until beatIndex.size) {
            val d = beatIndex[i] - beatIndex[i - 1]
            if (d in MIN_METER..MAX_METER) {
                counts[d]++
                total++
            } else if (d > MAX_METER) {
                // 漏了一个小节第一拍：按 4 或 3 的整数倍算进去
                for (m in intArrayOf(4, 3)) if (d % m == 0 && d / m <= 3) {
                    counts[m]++
                    total++
                    break
                }
            }
        }
        if (total < MIN_METER_VOTES) return BAR
        // 模型常把 4/4 的重拍隔一拍或隔一小节标（电子乐尤其多见），2、4、8 拍一组都算 4/4；
        // 3 和 6 同理归成一类，取票多的那个
        val duple = counts[2] + counts[4] + counts[8]
        val triple = counts[3] + counts[6]
        val other = (MIN_METER..MAX_METER).filter { it % 2 != 0 && it != 3 }.maxByOrNull { counts[it] }
        val tripleBest = if (counts[6] > counts[3]) 6 else 3
        val best = listOf(BAR to duple, tripleBest to triple, (other ?: BAR) to (other?.let { counts[it] } ?: 0))
            .maxBy { it.second }
        return if (best.second >= total * METER_MIN_SHARE) best.first else BAR
    }

    private fun subWindowLags(o: DoubleArray): List<Double> {
        val n = o.size
        val len = n / 2
        if (len < MIN_SEC * frameRate) return emptyList()
        return (0 until SUB_WINDOWS).mapNotNull { i ->
            val start = (n - len) * i / (SUB_WINDOWS - 1)
            estimateLag(o.copyOfRange(start, start + len))
        }
    }

    /** 两个周期是同一速度（差 4% 以内） */
    private fun sameTempo(a: Double, b: Double) = abs(a / b - 1) < TEMPO_TOLERANCE

    private fun majorityLag(full: Double, votes: List<Double>): Double {
        if (votes.size < 2 || votes.count { sameTempo(it, full) } * 2 >= votes.size) return full
        // 全段只有少数段支持：找得票最多的那一段的周期，过半就用它
        val best = votes.maxBy { v -> votes.count { sameTempo(it, v) } }
        val support = votes.filter { sameTempo(it, best) }
        return if (support.size * 2 > votes.size) support.average() else full
    }

    private fun percussion(n: Int): Double {
        var hi = 0.0
        var all = 0.0
        for (f in 0 until n) {
            hi += highEnv[f]
            all += env[f]
        }
        return if (all <= 1e-9) 0.0 else hi / all
    }

    /** 小节、乐句和编曲密度，见 [Structure]。拍子太少返回 null */
    private fun structure(period: Double, phase: Double, beats: Int, n: Int, bar: Int): Structure? {
        if (beats < 2 * bar) return null
        val low = DoubleArray(beats)
        val mid = DoubleArray(beats)
        val level = DoubleArray(beats)
        val vec = Array(beats) { DoubleArray(GROUPS) }
        val pitch = Array(beats) { DoubleArray(12) }
        for (i in 0 until beats) {
            val center = phase + i * period
            // 底鼓：拍点附近低频的谱通量
            val c = center.roundToInt()
            for (f in max(0, c - 2)..min(n - 1, c + 3)) low[i] += lowEnv[f]
            // 这一拍（拍点到下一拍）的平均音色、音级和响度
            val a = center.roundToInt().coerceIn(0, n - 1)
            val b = (center + period).roundToInt().coerceIn(a + 1, n)
            for (f in a until b) {
                mid[i] += midEnv[f]
                level[i] += levelEnv[f]
                for (g in 0 until GROUPS) vec[i][g] += groupEnv[f * GROUPS + g]
                if (chroma.size >= (f + 1) * 12) for (k in 0 until 12) pitch[i][k] += chroma[f * 12 + k]
            }
            mid[i] /= (b - a)
            level[i] /= (b - a)
            for (g in 0 until GROUPS) vec[i][g] /= (b - a)
            // 音级只看分布，不看总量
            val sum = pitch[i].sum()
            if (sum > 1e-9) for (k in 0 until 12) pitch[i][k] /= sum
        }

        // 小节第一拍：有模型时取模型概率最高的相位，否则取底鼓 + 和声变化（这一拍和上一拍的音色差）
        val act = downbeatAct
        val (downbeat, downbeatConfidence) = if (act != null) {
            // 每拍取拍点前后各 2 帧里的最大值
            val p = DoubleArray(beats) { i ->
                val c = (phase + i * period).roundToInt()
                var m = 0.0
                for (f in max(0, c - 2)..min(n - 1, c + 2)) m = max(m, act[f].toDouble())
                m
            }
            bestPhase(p, bar, MODEL_DOWNBEAT_MARGIN_FULL)
        } else {
            val change = DoubleArray(beats) { i -> if (i == 0) Double.NaN else distance(vec[i], vec[i - 1]) }
            val zLow = zScore(low)
            val zChange = zScore(change)
            val beatScore = DoubleArray(beats) { i -> if (zChange[i].isNaN()) Double.NaN else zLow[i] + zChange[i] }
            bestPhase(beatScore, bar, DOWNBEAT_MARGIN_FULL)
        }

        // 乐句：每小节一个特征（音色 + 音级 + 响度），算小节之间的距离矩阵，
        // 在每个小节边界上用棋盘核比较“前后之间”和“各自内部”的差别，再看每 4 小节里哪个相位的边界最明显
        val bars = (beats - downbeat) / bar
        var phraseStart = downbeat
        var phraseConfidence = 0.0
        if (bars >= MIN_PHRASE_BARS) {
            val dims = GROUPS + 12 + 1
            val barVec = Array(bars) { b ->
                DoubleArray(dims) { g ->
                    var sum = 0.0
                    for (k in 0 until bar) {
                        val i = downbeat + b * bar + k
                        sum += when {
                            g < GROUPS -> vec[i][g]
                            g < GROUPS + 12 -> pitch[i][g - GROUPS]
                            else -> level[i]
                        }
                    }
                    sum / bar
                }
            }
            // 每一维按小节间的标准差归一，再给响度加权
            for (g in 0 until dims) {
                val col = DoubleArray(bars) { barVec[it][g] }
                val z = zScore(col)
                val w = if (g == dims - 1) LEVEL_WEIGHT else 1.0
                for (b in 0 until bars) barVec[b][g] = if (z[b].isNaN()) 0.0 else z[b] * w
            }
            val dist = Array(bars) { i -> DoubleArray(bars) { j -> distance(barVec[i], barVec[j]) } }
            val novelty = DoubleArray(bars) { b -> checkerboard(dist, b, bars) }
            val (p, conf) = bestPhase(zScore(novelty), PHRASE_BARS, PHRASE_MARGIN_FULL)
            phraseStart = downbeat + p * bar
            phraseConfidence = minOf(conf, downbeatConfidence)
        }

        val sorted = mid.sortedArray()
        val ref = sorted[((sorted.size - 1) * DENSITY_PERCENTILE).toInt()]
        val density = FloatArray(beats) { ((mid[it] - ref) * NEPER_TO_DB).toFloat() }
        return Structure(downbeat, downbeatConfidence, phraseStart % (bar * PHRASE_BARS), phraseConfidence, density, bar)
    }

    /**
     * 小节 [b] 之前和之后的差别（Foote 棋盘核）：两边之间的平均距离减去两边各自内部的平均距离。
     * 核两边各 [NOVELTY_BARS] 小节，靠近开头结尾时缩短，短于 2 小节返回 NaN
     */
    private fun checkerboard(dist: Array<DoubleArray>, b: Int, bars: Int): Double {
        val w = minOf(NOVELTY_BARS, b, bars - b)
        if (w < 2) return Double.NaN
        var cross = 0.0
        var within = 0.0
        for (i in b - w until b) {
            for (j in b until b + w) cross += dist[i][j]
            for (j in b - w until b) within += dist[i][j]
        }
        for (i in b until b + w) for (j in b until b + w) within += dist[i][j]
        return cross / (w * w) - within / (2.0 * w * w)
    }

    /** 每 [period] 个取一个相位，平均分最高的相位和置信度（比第二名高出 [full] 个标准差记满分） */
    private fun bestPhase(score: DoubleArray, period: Int, full: Double): Pair<Int, Double> {
        val means = DoubleArray(period) { ph ->
            var sum = 0.0
            var count = 0
            var i = ph
            while (i < score.size) {
                if (!score[i].isNaN()) {
                    sum += score[i]
                    count++
                }
                i += period
            }
            if (count == 0) Double.NEGATIVE_INFINITY else sum / count
        }
        val order = means.indices.sortedByDescending { means[it] }
        val margin = means[order[0]] - means[order[1]]
        val conf = if (margin.isFinite()) (margin / full).coerceIn(0.0, 1.0) else 0.0
        return order[0] to conf
    }

    private fun zScore(x: DoubleArray): DoubleArray {
        var sum = 0.0
        var count = 0
        for (v in x) if (!v.isNaN()) {
            sum += v
            count++
        }
        if (count < 2) return DoubleArray(x.size) { Double.NaN }
        val mean = sum / count
        var sq = 0.0
        for (v in x) if (!v.isNaN()) sq += (v - mean) * (v - mean)
        val std = sqrt(sq / count).coerceAtLeast(1e-9)
        return DoubleArray(x.size) { if (x[it].isNaN()) Double.NaN else (x[it] - mean) / std }
    }

    private fun distance(a: DoubleArray, b: DoubleArray): Double {
        var sq = 0.0
        for (i in a.indices) sq += (a[i] - b[i]) * (a[i] - b[i])
        return sqrt(sq)
    }

    /** 减去约半秒的滑动平均去掉响度起伏，负值截掉，再按标准差归一 */
    private fun normalizedOnsets(n: Int): DoubleArray? {
        val w = (LOCAL_MEAN_SEC * frameRate).roundToInt()
        val prefix = DoubleArray(n + 1)
        for (i in 0 until n) prefix[i + 1] = prefix[i] + env[i]
        val o = DoubleArray(n)
        for (i in 0 until n) {
            val a = max(0, i - w)
            val b = min(n, i + w + 1)
            o[i] = max(0.0, env[i] - (prefix[b] - prefix[a]) / (b - a))
        }
        var sq = 0.0
        for (v in o) sq += v * v
        val std = sqrt(sq / n)
        if (std < 1e-9) return null
        for (i in 0 until n) o[i] /= std
        return o
    }

    private fun estimateLag(o: DoubleArray): Double? {
        val n = o.size
        val minLag = floor(60 * frameRate / MAX_BPM).toInt()
        val maxLag = (60 * frameRate / MIN_BPM).toInt() + 1
        val acLen = min(n / 2, maxLag * COMB_HARMONICS + 2)
        if (acLen <= maxLag) return null
        val ac = DoubleArray(acLen)
        for (lag in 1 until acLen) {
            var s = 0.0
            for (i in 0 until n - lag) s += o[i] * o[i + lag]
            ac[lag] = s / (n - lag)
        }
        // 一拍的整数倍处通常也有峰（小节、两拍），用倍数梳加强；再用先验偏向常见的速度层级
        var bestLag = -1
        var best = Double.NEGATIVE_INFINITY
        val score = DoubleArray(maxLag + 2)
        for (lag in minLag..maxLag) {
            var s = 0.0
            var weight = 0.0
            for (h in 1..COMB_HARMONICS) {
                val l = lag * h
                if (l + 1 >= acLen) break
                s += max(ac[l - 1], max(ac[l], ac[l + 1]))
                weight += 1.0
            }
            val bpm = 60 * frameRate / lag
            val prior = exp(-0.5 * (log2(bpm / PRIOR_BPM) / PRIOR_OCTAVES).pow(2))
            score[lag] = s / weight * prior
            if (score[lag] > best) {
                best = score[lag]
                bestLag = lag
            }
        }
        if (bestLag < 0 || best <= 0) return null
        if (bestLag <= minLag || bestLag >= maxLag) return bestLag.toDouble()
        val a = score[bestLag - 1]
        val b = score[bestLag]
        val c = score[bestLag + 1]
        val d = a - 2 * b + c
        return if (d < 0) bestLag + 0.5 * (a - c) / d else bestLag.toDouble()
    }

    private class Comb(val period: Double, val phase: Double, val score: Double, val meanScore: Double)

    /** 在给定周期范围内细扫周期和相位，找到和起音曲线最吻合的匀速网格 */
    private fun combSearch(s: DoubleArray, minPeriod: Double, maxPeriod: Double, step: Double): Comb? {
        var best: Comb? = null
        var p = minPeriod
        while (p <= maxPeriod) {
            var bestPhase = 0.0
            var bestScore = Double.NEGATIVE_INFINITY
            var sum = 0.0
            var count = 0
            var phase = 0.0
            while (phase < p) {
                val v = gridScore(s, p, phase)
                sum += v
                count++
                if (v > bestScore) {
                    bestScore = v
                    bestPhase = phase
                }
                phase += PHASE_STEP
            }
            if (best == null || bestScore > best.score) best = Comb(p, bestPhase, bestScore, sum / count)
            p += step
        }
        return best
    }

    private fun gridScore(s: DoubleArray, period: Double, phase: Double): Double {
        var sum = 0.0
        var count = 0
        var t = phase
        while (t < s.size - 1) {
            val i = t.toInt()
            val f = t - i
            sum += s[i] * (1 - f) + s[i + 1] * f
            count++
            t += period
        }
        return if (count == 0) 0.0 else sum / count
    }

    private class Fit(val period: Double, val phase: Double, val hitRatio: Double, val jitterFrames: Double)

    /** 在每个预测拍附近找真实起音峰，用命中的峰做回归修正周期和相位；只看 [from, to) 这段 */
    private fun refine(o: DoubleArray, period: Double, phase: Double, from: Int, to: Int): Fit? {
        val search = period * SEARCH_FRACTION
        val ks = ArrayList<Int>()
        val ts = ArrayList<Double>()
        var total = 0
        val kStart = kotlin.math.ceil((from + search - phase) / period).toInt()
        var k = kStart
        while (true) {
            val center = phase + k * period
            if (center + search >= to - 1) break
            total++
            val lo = max(from + 1, (center - search).toInt())
            val hi = min(to - 2, (center + search).toInt() + 1)
            var peak = -1
            for (i in lo..hi) {
                if (o[i] >= o[i - 1] && o[i] >= o[i + 1] && (peak < 0 || o[i] > o[peak])) peak = i
            }
            if (peak >= 0 && o[peak] >= PEAK_MIN) {
                val a = o[peak - 1]
                val b = o[peak]
                val c = o[peak + 1]
                val d = a - 2 * b + c
                ks.add(k)
                ts.add(if (d < 0) peak + 0.5 * (a - c) / d else peak.toDouble())
            }
            k++
        }
        if (total < MIN_BEATS) return null
        var p = period
        var ph = phase
        var inliers: List<Int> = ks.indices.toList()
        repeat(3) {
            val tol = period * HIT_FRACTION
            inliers = ks.indices.filter { abs(ts[it] - (ph + ks[it] * p)) <= tol }
            if (inliers.size < MIN_BEATS / 2) return Fit(p, ph, inliers.size.toDouble() / total, Double.NaN)
            // 最小二乘拟合 t = ph + k * p
            var sk = 0.0
            var st = 0.0
            var skk = 0.0
            var skt = 0.0
            for (i in inliers) {
                sk += ks[i]
                st += ts[i]
                skk += ks[i].toDouble() * ks[i]
                skt += ks[i] * ts[i]
            }
            val m = inliers.size
            val den = m * skk - sk * sk
            if (den <= 0) return null
            p = (m * skt - sk * st) / den
            ph = (st - p * sk) / m
        }
        var sq = 0.0
        for (i in inliers) sq += (ts[i] - (ph + ks[i] * p)).pow(2)
        return Fit(p, ph, inliers.size.toDouble() / total, sqrt(sq / max(1, inliers.size)))
    }

    private fun gaussianSmooth(o: DoubleArray, sigma: Double): DoubleArray {
        val r = (sigma * 3).toInt()
        val kernel = DoubleArray(2 * r + 1) { exp(-0.5 * ((it - r) / sigma).pow(2)) }
        val out = DoubleArray(o.size)
        for (i in o.indices) {
            var s = 0.0
            var w = 0.0
            for (j in -r..r) {
                val idx = i + j
                if (idx < 0 || idx >= o.size) continue
                s += o[idx] * kernel[j + r]
                w += kernel[j + r]
            }
            out[i] = s / w
        }
        return out
    }

    companion object {
        private const val ONSET_LATENCY_US = 8_000.0
        private const val BANDS = 36
        private const val MIN_HZ = 30.0
        private const val MAX_HZ = 11_000.0
        private const val LOG_GAIN = 1000.0

        /** 公共频谱的幅度已除以 sqrt(N)，再乘这个回到原来按 4/N 归一的量级，调好的阈值不用动 */
        private val MAG_SCALE = 4.0 / sqrt(AudioFrontend.N_FFT.toDouble())
        private const val LOCAL_MEAN_SEC = 0.25
        private const val SMOOTH_FRAMES = 0.5
        private const val MIN_SEC = 8.0
        private const val MIN_BPM = 50.0
        private const val MAX_BPM = 240.0
        private const val PRIOR_BPM = 120.0
        private const val PRIOR_OCTAVES = 0.9
        private const val COMB_HARMONICS = 4
        private const val FINE_RANGE = 0.02
        private const val FINE_STEP = 0.0002
        private const val PHASE_STEP = 0.0625
        private const val SEARCH_FRACTION = 0.15
        private const val HIT_FRACTION = 0.07
        private const val PEAK_MIN = 1.0
        private const val MIN_BEATS = 8
        private const val CONTRAST_FULL = 1.0
        private const val DRIFT_ZERO = 1.5

        private const val SUB_WINDOWS = 3
        private const val TEMPO_TOLERANCE = 0.04

        private const val GROUPS = 12
        private const val LOW_MAX_HZ = 150.0
        private const val HIGH_MIN_HZ = 5000.0
        private const val MID_MIN_HZ = 250.0
        private const val MID_MAX_HZ = 4000.0
        /** 拿不准拍号时的默认值 */
        const val BAR = 4
        const val PHRASE_BARS = 4
        private const val MIN_PHRASE_BARS = 8

        /** 乐句边界棋盘核两边各几小节 */
        private const val NOVELTY_BARS = 4

        /** 模型输出的概率过这个才算一个峰（beat_this 自己的后处理也是 0.5） */
        private const val BEAT_THRESHOLD = 0.5f

        /** 峰前后各几帧里是最大才算（beat_this 用 7 帧的最大池化） */
        private const val PEAK_RADIUS = 3

        /** 相邻拍点间隔和整数拍差多少还算连着（单位：拍） */
        private const val RUN_TOLERANCE = 0.15

        /** 有效区占分析窗多少算满分 */
        private const val COVERAGE_FULL = 0.5

        /** 小节第一拍的峰离网格拍点多远还算落在拍上（单位：拍） */
        private const val METER_SNAP = 0.25
        private const val MIN_METER = 2
        private const val MAX_METER = 8
        private const val MIN_METER_VOTES = 3
        private const val METER_MIN_SHARE = 0.6

        /** 各相位平均 z 分数的差，到这么多算满置信度 */
        private const val DOWNBEAT_MARGIN_FULL = 1.0
        private const val PHRASE_MARGIN_FULL = 0.8

        /** 模型给的小节第一拍概率：最好的相位比第二好的平均高这么多算满置信度 */
        private const val MODEL_DOWNBEAT_MARGIN_FULL = 0.3

        /** 乐句变化里响度相对音色的权重 */
        private const val LEVEL_WEIGHT = 2.0
        private const val DENSITY_PERCENTILE = 0.9

        // 30Hz 到 11kHz 之间按对数分频带，低频的 FFT bin 太稀，合并掉重复的
        private val bandStart: IntArray
        private val bandEnd: IntArray
        private val lowBand: BooleanArray
        private val highBand: BooleanArray
        private val midBand: BooleanArray
        private val bandGroup: IntArray
        private val groupSize: IntArray

        init {
            val binHz = AudioFrontend.BIN_HZ
            val half = AudioFrontend.N_FFT / 2
            val top = min(MAX_HZ, AudioFrontend.SAMPLE_RATE / 2.0 - binHz)
            val starts = ArrayList<Int>()
            val ends = ArrayList<Int>()
            var last = -1
            for (b in 0 until BANDS) {
                val lo = MIN_HZ * (top / MIN_HZ).pow(b.toDouble() / BANDS)
                val hi = MIN_HZ * (top / MIN_HZ).pow((b + 1.0) / BANDS)
                val s = max(last + 1, (lo / binHz).roundToInt())
                val e = max(s + 1, (hi / binHz).roundToInt())
                if (e > half) break
                starts.add(s)
                ends.add(e)
                last = e - 1
            }
            bandStart = starts.toIntArray()
            bandEnd = ends.toIntArray()
            val n = bandStart.size
            lowBand = BooleanArray(n) { bandEnd[it] * binHz <= LOW_MAX_HZ }
            highBand = BooleanArray(n) { bandStart[it] * binHz >= HIGH_MIN_HZ }
            midBand = BooleanArray(n) {
                val center = (bandStart[it] + bandEnd[it]) / 2.0 * binHz
                center in MID_MIN_HZ..MID_MAX_HZ
            }
            bandGroup = IntArray(n) { it * GROUPS / n }
            groupSize = IntArray(GROUPS).also { g -> for (b in 0 until n) g[bandGroup[b]]++ }
        }

        /** 频带值是 ln(1 + k·幅度)，响的时候约等于 ln 幅度，差 1 约 8.7dB */
        private const val NEPER_TO_DB = 8.686
    }
}
