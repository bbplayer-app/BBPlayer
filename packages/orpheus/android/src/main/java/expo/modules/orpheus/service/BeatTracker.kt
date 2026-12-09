package expo.modules.orpheus.service

import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.exp
import kotlin.math.floor
import kotlin.math.ln
import kotlin.math.log2
import kotlin.math.max
import kotlin.math.min
import kotlin.math.pow
import kotlin.math.roundToInt
import kotlin.math.sin
import kotlin.math.sqrt

/**
 * 节拍分析：把一段单声道 PCM 变成起音强度曲线，再估出速度和一条匀速的节拍网格。
 *
 * 1. 起音强度：短时 FFT（约 46ms 窗、5ms 步长）→ 对数间隔的频带 → 对数压缩 → 半波整流的谱通量
 * 2. 速度：起音曲线的自相关，加上倍数梳和以 120 BPM 为中心的先验，选出最像“一拍”的周期
 * 3. 网格：在这个周期附近细扫周期和相位，找到和起音曲线最吻合的匀速网格；
 *    再在每个预测拍附近找真实起音峰，用回归修正周期和相位
 * 4. 置信度：预测拍里有多少真的落在起音峰上、网格比随机相位突出多少、前后两半的速度是否一致
 * 5. 小节和乐句（[Structure]）：按 4/4 拍假设，底鼓和和声变化最集中的那一拍是小节第一拍；
 *    每 4 小节（16 拍）一句，以小节为单位看音色和响度变化最大的地方，定乐句从哪一小节开始
 * 6. 编曲密度：每拍中频（约 250Hz–4kHz，人声和主要乐器）相对这段里响的部分低多少 dB
 * 7. 打击乐：高频（>5kHz，镲、军鼓）起音的占比。没有鼓的慢歌常把钢琴八分音符当成拍子（67 BPM 报成 135），
 *    这个占比很低，调用方据此不做长对拍
 *
 * 只假设窗口内速度恒定（流行、电子、摇滚大多如此）；现场、自由速度的曲子会得到低置信度，由调用方退回普通过渡。
 * 纯 Kotlin，不依赖 Android，方便在电脑上拿真实歌曲调参。不是线程安全的。
 */
class BeatTracker(private val sampleRate: Int) {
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
    ) {
        fun beatUs(index: Int) = firstBeatUs + index * periodUs
    }

    /**
     * 拍子以上的结构。拍号按 4/4 假设，下标都是网格里的拍序号（第 0 拍是 [Grid.firstBeatUs]）。
     *
     * @param downbeat 第一个小节第一拍的序号（0..3），之后每 4 拍一个
     * @param downbeatConfidence 0..1，最好的相位比第二好的突出多少
     * @param phraseStart 第一个乐句开头的序号（0..15），之后每 16 拍一个
     * @param phraseConfidence 0..1，不会高于 [downbeatConfidence]
     * @param density 每拍的中频响度，相对这段里响的部分（90% 分位）的 dB，越接近 0 越满
     */
    class Structure(
        val downbeat: Int,
        val downbeatConfidence: Double,
        val phraseStart: Int,
        val phraseConfidence: Double,
        val density: FloatArray,
    ) {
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

    private val hop = max(1, (sampleRate / ENV_RATE).roundToInt())
    private val frameRate = sampleRate.toDouble() / hop
    private val win = run {
        // 取不超过约 60ms 的最大 2 的幂：44.1k/48k 都是 2048（约 43–46ms）
        var n = 256
        while (n * 2 <= sampleRate * MAX_WINDOW_SEC) n *= 2
        n
    }
    private val window = DoubleArray(win) { 0.5 - 0.5 * cos(2 * PI * it / win) }
    private val ring = FloatArray(win)
    private var ringPos = 0
    private var filled = 0L
    private var sinceFrame = 0

    private val fft = Fft(win)
    private val re = DoubleArray(win)
    private val im = DoubleArray(win)
    private val bandStart: IntArray
    private val bandEnd: IntArray
    private var history = Array(FLUX_LAG) { DoubleArray(0) }
    private var historyPos = 0
    private var env = FloatArray(4096)
    private var frames = 0

    /** 每帧：低频（底鼓）的谱通量、中频平均、[GROUPS] 个频段组的平均（看和声/音色变化） */
    private var lowEnv = FloatArray(4096)
    private var highEnv = FloatArray(4096)
    private var midEnv = FloatArray(4096)
    private var groupEnv = FloatArray(4096 * GROUPS)
    private val lowBand: BooleanArray
    private val highBand: BooleanArray
    private val midBand: BooleanArray
    private val bandGroup: IntArray
    private val groupSize: IntArray

    init {
        // 30Hz 到 11kHz 之间按对数分频带，低频的 FFT bin 太稀，合并掉重复的
        val binHz = sampleRate.toDouble() / win
        val top = min(MAX_HZ, sampleRate / 2.0 - binHz)
        val starts = ArrayList<Int>()
        val ends = ArrayList<Int>()
        var last = -1
        for (b in 0 until BANDS) {
            val lo = MIN_HZ * (top / MIN_HZ).pow(b.toDouble() / BANDS)
            val hi = MIN_HZ * (top / MIN_HZ).pow((b + 1.0) / BANDS)
            val s = max(last + 1, (lo / binHz).roundToInt())
            val e = max(s + 1, (hi / binHz).roundToInt())
            if (e > win / 2) break
            starts.add(s)
            ends.add(e)
            last = e - 1
        }
        bandStart = starts.toIntArray()
        bandEnd = ends.toIntArray()
        history = Array(FLUX_LAG) { DoubleArray(bandStart.size) }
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

    fun push(samples: FloatArray, offset: Int, count: Int) {
        for (i in offset until offset + count) {
            ring[ringPos] = samples[i]
            ringPos = if (ringPos + 1 == win) 0 else ringPos + 1
            filled++
            sinceFrame++
            if (filled >= win && sinceFrame >= hop) {
                sinceFrame = 0
                computeFrame()
            }
        }
    }

    private fun computeFrame() {
        for (i in 0 until win) {
            re[i] = ring[(ringPos + i) % win] * window[i]
            im[i] = 0.0
        }
        fft.transform(re, im)
        val norm = 4.0 / win
        val prev = history[historyPos]
        val cur = DoubleArray(bandStart.size)
        var flux = 0.0
        var lowFlux = 0.0
        var highFlux = 0.0
        var mid = 0.0
        var midCount = 0
        if (frames == env.size) {
            env = env.copyOf(env.size * 2)
            lowEnv = lowEnv.copyOf(env.size)
            highEnv = highEnv.copyOf(env.size)
            midEnv = midEnv.copyOf(env.size)
            groupEnv = groupEnv.copyOf(env.size * GROUPS)
        }
        val g0 = frames * GROUPS
        for (g in 0 until GROUPS) groupEnv[g0 + g] = 0f
        for (b in bandStart.indices) {
            var sum = 0.0
            for (k in bandStart[b] until bandEnd[b]) sum += sqrt(re[k] * re[k] + im[k] * im[k])
            val v = ln(1 + LOG_GAIN * norm * sum / (bandEnd[b] - bandStart[b]))
            cur[b] = v
            // 和两帧（10ms）前比，比相邻帧更不容易被窗内的小起伏干扰
            if (frames >= FLUX_LAG) {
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
        history[historyPos] = cur
        historyPos = (historyPos + 1) % FLUX_LAG
        lowEnv[frames] = lowFlux.toFloat()
        highEnv[frames] = highFlux.toFloat()
        midEnv[frames] = if (midCount > 0) (mid / midCount).toFloat() else 0f
        env[frames++] = flux.toFloat()
    }

    /**
     * 第 i 帧（可以是小数）对应的起音时间，相对第一个采样。
     * 谱通量在起音进入窗中心之前就开始上升，峰值比真实起音早约 8ms（用合成的鼓点在 44.1k/48k/96k 下量过），这里补回来。
     */
    private fun frameToUs(i: Double) = (win / 2.0 + i * hop) * 1_000_000.0 / sampleRate + ONSET_LATENCY_US

    /**
     * 算节拍网格。
     *
     * @param endUs 只用这个时间（相对第一个采样）之前的部分，比如结尾分析时去掉已经在渐弱的尾巴：
     *   那段鼓点越来越弱，会把命中率拉低
     */
    fun finish(endUs: Double = Double.MAX_VALUE): Grid? {
        val n = if (endUs == Double.MAX_VALUE) {
            frames
        } else {
            val last = ((endUs - ONSET_LATENCY_US) * sampleRate / 1_000_000.0 - win / 2.0) / hop
            floor(last).toInt().coerceIn(0, frames)
        }
        if (n < MIN_SEC * frameRate) return null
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
        val periodUs = period * hop * 1_000_000.0 / sampleRate
        return Grid(
            bpm = 60_000_000.0 / periodUs,
            periodUs = periodUs,
            firstBeatUs = frameToUs(phase),
            beatCount = beats,
            confidence = confidence,
            hitRatio = fit.hitRatio,
            contrast = contrast,
            jitterMs = fit.jitterFrames * hop * 1000.0 / sampleRate,
            driftPercent = drift,
            structure = runCatching { structure(period, phase, beats, n) }.getOrNull(),
            tempoAgreement = agreement,
            percussion = percussion(n),
        )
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
    private fun structure(period: Double, phase: Double, beats: Int, n: Int): Structure? {
        if (beats < 2 * BAR) return null
        val low = DoubleArray(beats)
        val mid = DoubleArray(beats)
        val vec = Array(beats) { DoubleArray(GROUPS) }
        for (i in 0 until beats) {
            val center = phase + i * period
            // 底鼓：拍点附近低频的谱通量
            val c = center.roundToInt()
            for (f in max(0, c - 2)..min(n - 1, c + 3)) low[i] += lowEnv[f]
            // 这一拍（拍点到下一拍）的平均音色和中频响度
            val a = center.roundToInt().coerceIn(0, n - 1)
            val b = (center + period).roundToInt().coerceIn(a + 1, n)
            for (f in a until b) {
                mid[i] += midEnv[f]
                for (g in 0 until GROUPS) vec[i][g] += groupEnv[f * GROUPS + g]
            }
            mid[i] /= (b - a)
            for (g in 0 until GROUPS) vec[i][g] /= (b - a)
        }

        // 小节第一拍：底鼓 + 和声变化（这一拍和上一拍的音色差）
        val change = DoubleArray(beats) { i -> if (i == 0) Double.NaN else distance(vec[i], vec[i - 1]) }
        val zLow = zScore(low)
        val zChange = zScore(change)
        val beatScore = DoubleArray(beats) { i -> if (zChange[i].isNaN()) Double.NaN else zLow[i] + zChange[i] }
        val (downbeat, downbeatConfidence) = bestPhase(beatScore, BAR, DOWNBEAT_MARGIN_FULL)

        // 乐句：以小节为单位，前两小节和后两小节的音色/响度差，看每 4 小节里哪个相位最大
        val bars = (beats - downbeat) / BAR
        var phraseStart = downbeat
        var phraseConfidence = 0.0
        if (bars >= MIN_PHRASE_BARS) {
            val barVec = Array(bars) { b ->
                DoubleArray(GROUPS + 1) { g ->
                    var sum = 0.0
                    for (k in 0 until BAR) {
                        val i = downbeat + b * BAR + k
                        sum += if (g < GROUPS) vec[i][g] else mid[i] * LEVEL_WEIGHT
                    }
                    sum / BAR
                }
            }
            val novelty = DoubleArray(bars) { b ->
                if (b < 2 || b + 1 >= bars) {
                    Double.NaN
                } else {
                    val before = DoubleArray(GROUPS + 1) { (barVec[b - 2][it] + barVec[b - 1][it]) / 2 }
                    val after = DoubleArray(GROUPS + 1) { (barVec[b][it] + barVec[b + 1][it]) / 2 }
                    distance(after, before)
                }
            }
            val (p, conf) = bestPhase(zScore(novelty), PHRASE_BARS, PHRASE_MARGIN_FULL)
            phraseStart = downbeat + p * BAR
            phraseConfidence = minOf(conf, downbeatConfidence)
        }

        val sorted = mid.sortedArray()
        val ref = sorted[((sorted.size - 1) * DENSITY_PERCENTILE).toInt()]
        val density = FloatArray(beats) { ((mid[it] - ref) * NEPER_TO_DB).toFloat() }
        return Structure(downbeat, downbeatConfidence, phraseStart % (BAR * PHRASE_BARS), phraseConfidence, density)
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
        private const val ONSET_LATENCY_US = 8_000.0
        private const val ENV_RATE = 200.0
        private const val MAX_WINDOW_SEC = 0.06
        private const val BANDS = 36
        private const val MIN_HZ = 30.0
        private const val MAX_HZ = 11_000.0
        private const val LOG_GAIN = 1000.0
        private const val FLUX_LAG = 2
        private const val LOCAL_MEAN_SEC = 0.25
        private const val SMOOTH_FRAMES = 2.0
        private const val MIN_SEC = 8.0
        private const val MIN_BPM = 50.0
        private const val MAX_BPM = 240.0
        private const val PRIOR_BPM = 120.0
        private const val PRIOR_OCTAVES = 0.9
        private const val COMB_HARMONICS = 4
        private const val FINE_RANGE = 0.02
        private const val FINE_STEP = 0.0002
        private const val PHASE_STEP = 0.25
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
        private const val BAR = 4
        private const val PHRASE_BARS = 4
        private const val MIN_PHRASE_BARS = 8

        /** 各相位平均 z 分数的差，到这么多算满置信度 */
        private const val DOWNBEAT_MARGIN_FULL = 1.0
        private const val PHRASE_MARGIN_FULL = 0.8

        /** 乐句变化里响度相对音色的权重 */
        private const val LEVEL_WEIGHT = 2.0
        private const val DENSITY_PERCENTILE = 0.9

        /** 频带值是 ln(1 + k·幅度)，响的时候约等于 ln 幅度，差 1 约 8.7dB */
        private const val NEPER_TO_DB = 8.686
    }
}
