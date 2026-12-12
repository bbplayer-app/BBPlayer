package expo.modules.orpheus.service

import kotlin.math.abs
import kotlin.math.sqrt

/**
 * 调性检测：把 [AudioFrontend.Spectra.chroma] 在整段上累加成一个 12 维音级分布，
 * 和 24 个大小调的音级模板（Krumhansl–Kessler）逐个算相关，取最像的那个调。
 *
 * 只用于判断两首歌叠在一起会不会刺耳，所以关系大小调（C 大调 / A 小调）分不清没关系，
 * 它们在 Camelot 轮上是同一格，本来就兼容。
 */
object KeyDetector {
    /**
     * @param tonic 主音，0 = C，1 = C#，…，11 = B
     * @param confidence 0..1，最像的调比最像的“不兼容的调”高出多少
     */
    data class Key(val tonic: Int, val minor: Boolean, val confidence: Double) {
        /** Camelot 轮上的号（1..12），相邻号、同号（大小调互换）兼容 */
        val camelotNumber: Int
            get() {
                // 大调：C=8B，G=9B …每升五度加一；小调：A=8A
                val major = if (minor) (tonic + 3) % 12 else tonic
                return ((major * 7) % 12 + 7) % 12 + 1
            }

        val camelot get() = "$camelotNumber${if (minor) "A" else "B"}"
        val name get() = NAMES[tonic] + if (minor) "m" else ""
    }

    fun detect(spectra: AudioFrontend.Spectra): Key? {
        val sum = DoubleArray(12)
        val c = spectra.chroma
        for (f in 0 until spectra.frames) {
            // 每帧先归一再开方，避免几个特别响的帧（鼓、副歌）压过全段
            var total = 0.0
            for (p in 0 until 12) total += c[f * 12 + p]
            if (total <= 1e-9) continue
            for (p in 0 until 12) sum[p] += sqrt(c[f * 12 + p] / total)
        }
        return fromSum(sum)
    }

    /** 已经按 [detect] 的方式累加好的 12 维音级和（全曲分析把各块的和再加起来） */
    fun fromSum(sum: DoubleArray): Key? {
        if (sum.all { it <= 0.0 }) return null
        val scores = DoubleArray(24) { k ->
            val minor = k >= 12
            correlation(sum, if (minor) MINOR else MAJOR, k % 12)
        }
        val best = scores.indices.maxBy { scores[it] }
        val key = Key(best % 12, best >= 12, 0.0)
        // 置信度只和“不兼容”的调比：关系调、五度调本来就容易混，混了也不影响能不能叠
        val rival = scores.indices
            .filter { !compatible(key, Key(it % 12, it >= 12, 0.0)) }
            .maxOf { scores[it] }
        val confidence = ((scores[best] - rival) / MARGIN_FULL).coerceIn(0.0, 1.0)
        return key.copy(confidence = confidence)
    }

    /** Camelot 规则：同一格、相邻格（差一个五度）、同号大小调互换，都算和谐 */
    fun compatible(a: Key, b: Key): Boolean {
        val d = abs(a.camelotNumber - b.camelotNumber)
        val step = minOf(d, 12 - d)
        return if (a.minor == b.minor) step <= 1 else step == 0
    }

    /** 皮尔逊相关，模板按 [shift] 平移到主音 */
    private fun correlation(x: DoubleArray, profile: DoubleArray, shift: Int): Double {
        val mx = x.average()
        val mp = profile.average()
        var num = 0.0
        var dx = 0.0
        var dp = 0.0
        for (i in 0 until 12) {
            val a = x[i] - mx
            val b = profile[(i - shift + 12) % 12] - mp
            num += a * b
            dx += a * a
            dp += b * b
        }
        return if (dx <= 0 || dp <= 0) 0.0 else num / sqrt(dx * dp)
    }

    private val NAMES = arrayOf("C", "C#", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B")

    /** Krumhansl–Kessler 音级模板，下标 0 是主音 */
    private val MAJOR = doubleArrayOf(6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88)
    private val MINOR = doubleArrayOf(6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17)

    /** 最像的调和最像的不兼容调的相关系数差到这么多算满置信度 */
    private const val MARGIN_FULL = 0.3
}
