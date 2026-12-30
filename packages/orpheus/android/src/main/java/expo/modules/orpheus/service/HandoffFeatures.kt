package expo.modules.orpheus.service

import expo.modules.orpheus.util.calculateLoudnessGainDb
import kotlin.math.log10
import kotlin.math.pow

/** Approximate masking and support from 50 ms dry powers after loudness matching.
 * True peak isn't available to the selector. As in playback, skip boosts in that case.
 */
internal class HandoffFeatures(tailLufs: Double?, headLufs: Double?, normalize: Boolean = true) {
    companion object {
        val names = listOf(
            "handoff_voice_mask_sec", "handoff_attack_mask_sec", "handoff_buried_sec",
            "handoff_tail_support", "handoff_intro_support", "handoff_fall_db",
            "handoff_jump_db", "handoff_valley_db", "handoff_crest_db", "handoff_anchor_db",
        )
        private fun factor(lufs: Double?) = 10.0.pow(calculateLoudnessGainDb(lufs ?: 0.0, null) / 10)
        private fun db(power: Double) = 10 * log10(power.coerceAtLeast(1e-6))
    }

    private val gainA = if (normalize) factor(tailLufs) else 1.0
    private val gainB = if (normalize) factor(headLufs) else 1.0

    fun measure(
        a: DoubleArray, b: DoubleArray, voice: DoubleArray, entry: Int, end: Int, onset: Int,
    ): DoubleArray {
        if (onset < 0) return DoubleArray(names.size)
        var covered = 0.0
        var coveredHits = 0.0
        var buried = 0.0
        var balance = 0.0
        var best = 0.0
        var cross = entry
        val prefix = DoubleArray(a.size + 1)
        for (i in a.indices) {
            val left = gainA * a[i]
            val right = gainB * b[i]
            prefix[i + 1] = prefix[i] + left + right
            if (i < entry || i >= end) continue
            balance += left - right
            if (balance > best) {
                best = balance
                cross = i + 1
            }
            val share = right / (left + right + 1e-6)
            if (left >= 1e-4 && right >= 1e-4) {
                covered += voice[i] * share
                if (left > 3 * gainA * a[i - 1]) coveredHits += share
            }
            if (i in onset until onset + 15 && right >= 1e-5) buried += 1 - share
        }

        fun power(i: Int, n: Int) = (prefix[i + n] - prefix[i]) / n
        var low = Double.MAX_VALUE
        var high = 0.0
        var rise = 0.0
        var fall = 0.0
        var lead = 0.0
        var support = 0.0
        for (i in cross - 15 until cross + 15) {
            val previous = power(i - 5, 5)
            val next = power(i, 5)
            // Suppress spurious "jumps" between two nearly silent windows.
            val change = db(next + 1e-4) - db(previous + 1e-4)
            rise = maxOf(rise, change)
            fall = maxOf(fall, -change)
            high = maxOf(high, next)
            low = minOf(low, next)
            if (i < cross) lead += gainB * b[i] else support += gainA * a[i]
        }
        val mean = power(cross - 15, 30)
        val before = power(cross - 20, 15)
        val after = power(cross + 5, 15)
        return doubleArrayOf(
            covered * .05, coveredHits * .05, buried * .05,
            support / (15 * power(cross, 15) + 1e-5), lead / (15 * power(cross - 15, 15) + 1e-5),
            fall, rise, db(mean) - db(low), db(high) - db(mean), db(after) - db(before),
        )
    }
}
