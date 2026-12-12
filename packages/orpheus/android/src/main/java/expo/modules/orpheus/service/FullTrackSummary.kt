package expo.modules.orpheus.service

import kotlin.math.log10
import kotlin.math.pow

/**
 * 全曲分析第 3 步：[PartialAnalysis] 听够了以后，算出整首的摘要（晋升为 FULL）。
 *
 * - 速度、拍号：把逐帧拍点概率交给 [BeatTracker.analyzeActivations]，整首一条网格（没有结构、打击乐比例）；
 * - 调性：各色度块的和加起来交给 [KeyDetector.fromSum]，和头尾分析同一套算法；
 * - 积分响度：BS.1770 的 400ms 窗（100ms 一步），-70 LUFS 绝对门限、-10 LU 相对门限；
 * - 开头起音、结尾渐弱：拿 100ms 响度块切出开头 30 秒、结尾 45 秒，用 [TransitionPlanner] 同样的判断。
 */
object FullTrackSummary {
    class Summary(
        /** 整首：[Envelope.db] 是 100ms 块（没听到的是 NaN），[Envelope.vocal] 是 2 秒一块的人声概率 */
        val envelope: Envelope,
        val integratedLufs: Double?,
        val headShape: String?,
        val tailFadeMs: Long?,
    )

    /** 响度块听到九成以上、节拍块听到八成以上（没有节拍块时不看）；不要求开头结尾都听到 */
    fun eligible(p: PartialAnalysis): Boolean {
        if (p.coverage < MIN_COVERAGE) return false
        return p.beatTileCount == 0 || p.beatCoverage >= MIN_BEAT_COVERAGE
    }

    /** [from, to) 这些响度块听到的够不够 */
    private fun filled(p: PartialAnalysis, from: Int, to: Int) =
        to > from && (from until to).count { !p.db[it].isNaN() } >= (to - from) * MIN_EDGE_FILL

    fun summarize(p: PartialAnalysis): Summary {
        val frameUs = PartialAnalysis.FRAME_US.toDouble()
        val grid = if (p.filledBeatTiles > 0) {
            BeatTracker().analyzeActivations(p.beatActivations(), p.frameCount) { it * frameUs }
        } else {
            null
        }

        val chromaSum = DoubleArray(12)
        for (b in 0 until p.chromaBlocks) {
            if (p.chroma[b * 12].isNaN()) continue
            for (k in 0 until 12) chromaSum[k] += p.chroma[b * 12 + k]
        }
        val key = KeyDetector.fromSum(chromaSum)

        val vocal = p.vocal.takeIf { v -> v.any { !it.isNaN() } }?.let {
            VocalCurve(PartialAnalysis.TILE_US / 2, PartialAnalysis.TILE_US, it.copyOf(), p.meanEmbedding(), p.meanStyles())
        }
        val endUs = p.durationMs * 1000
        val envelope = Envelope(0L, PartialAnalysis.BLOCK_US, p.db.copyOf(), endUs, grid?.let { Beats.of(it, 0L) }, key, vocal)

        val headBlocks = (HEAD_US / PartialAnalysis.BLOCK_US).toInt().coerceAtMost(p.blocks)
        val headEnv = Envelope(0L, PartialAnalysis.BLOCK_US, p.db.copyOfRange(0, headBlocks), headBlocks * PartialAnalysis.BLOCK_US, null, null, null)
        val edge = (EDGE_US / PartialAnalysis.BLOCK_US).toInt()
        // 开头、结尾没听到（比如转场从中间进、提前切走）就不算，存的时候用头尾分析的
        val headShape = if (filled(p, 0, minOf(edge, headBlocks))) {
            runCatching { TransitionPlanner.head(headEnv)?.shape?.name }.getOrNull()
        } else {
            null
        }

        val nominal = (endUs / PartialAnalysis.BLOCK_US).toInt().coerceAtMost(p.blocks)
        val tailFrom = (nominal - (TAIL_US / PartialAnalysis.BLOCK_US).toInt()).coerceAtLeast(0)
        val tailEnv = Envelope(
            tailFrom * PartialAnalysis.BLOCK_US,
            PartialAnalysis.BLOCK_US,
            p.db.copyOfRange(tailFrom, nominal),
            endUs,
            null,
            null,
            null,
        )
        val tailFadeMs = if (filled(p, (nominal - edge).coerceAtLeast(0), nominal)) {
            runCatching {
                TransitionPlanner.tailShape(tailEnv, p.durationMs)?.let { ((it.audioEndUs - it.fadeStartUs) / 1000).coerceAtLeast(0) }
            }.getOrNull()
        } else {
            null
        }

        return Summary(envelope, integratedLufs(p), headShape, tailFadeMs)
    }

    /** BS.1770-4 门限积分响度；[PartialAnalysis.kEnergy] 是每 100ms 块各声道 K 加权均方的和 */
    fun integratedLufs(p: PartialAnalysis): Double? {
        val windows = ArrayList<Double>()
        for (i in 0..p.blocks - WINDOW_BLOCKS) {
            var sum = 0.0
            var ok = true
            for (j in i until i + WINDOW_BLOCKS) {
                val e = p.kEnergy[j]
                if (e.isNaN()) {
                    ok = false
                    break
                }
                sum += e
            }
            if (ok) windows += sum / WINDOW_BLOCKS
        }
        val absGate = 10.0.pow((ABS_GATE_LUFS + 0.691) / 10)
        val gated = windows.filter { it > absGate }
        if (gated.isEmpty()) return null
        val relGate = gated.average() * 10.0.pow(REL_GATE_LU / 10)
        val final = gated.filter { it > relGate }
        if (final.isEmpty()) return null
        return -0.691 + 10 * log10(final.average())
    }

    private const val MIN_COVERAGE = 0.9

    /** 节拍块少一两块（断点、转场切走的尾巴）不影响整首网格 */
    private const val MIN_BEAT_COVERAGE = 0.8

    /** 开头起音、结尾渐弱要求开头结尾各这么长至少听到 [MIN_EDGE_FILL] */
    private const val EDGE_US = 5_000_000L
    private const val MIN_EDGE_FILL = 0.8

    private const val HEAD_US = 30_000_000L
    private const val TAIL_US = 45_000_000L

    private const val WINDOW_BLOCKS = 4
    private const val ABS_GATE_LUFS = -70.0
    private const val REL_GATE_LU = -10.0
}
