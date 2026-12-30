package expo.modules.orpheus.service

import androidx.media3.common.util.UnstableApi
import expo.modules.orpheus.mixer.BandIsolator
import expo.modules.orpheus.mixer.MixSide
import expo.modules.orpheus.mixer.MixTarget
import kotlin.math.log10
import kotlin.math.pow

/** Source-clock protection. Leading silence has no weight and skipped content counts as lost. */
internal class OnsetFeatures(head: Envelope?) {
    companion object {
        val names = listOf(
            "onset_loss_500_db", "onset_loss_150_db", "onset_skip_ratio",
            "onset_rise_db", "onset_level_db", "onset_concentration",
        )
    }

    private class Sample(val timeUs: Long, val power: Double, val attack: Boolean)
    private val samples = ArrayList<Sample>()
    private var total = 0.0
    private var attackTotal = 0.0
    private var rise = 0.0
    private var level = 0.0

    init {
        if (head != null && head.blockUs > 0 && head.startUs == 0L) {
            val count = minOf(head.db.size.toLong(), 8_000_000L / head.blockUs).toInt()
            var peak = -90.0
            for (i in 0 until count) {
                val db = head.db[i].toDouble()
                if (db.isFinite()) peak = maxOf(peak, db)
            }
            val gate = maxOf(-45.0, peak - 20)
            val first = head.db.indexOfFirst { it.isFinite() && it >= gate }
            if (first >= 0) {
                val origin = head.blockStartUs(first)
                var maxAttackDb = -90.0
                for (i in first until head.db.size) {
                    val time = head.blockStartUs(i)
                    if (time - origin >= 500_000) break
                    val db = head.db[i].toDouble()
                    if (!db.isFinite() || db < gate) continue
                    val power = 10.0.pow(db / 10)
                    for (part in 0..4) {
                        val t = time + (2 * part + 1) * head.blockUs / 10
                        val attack = t - origin < 150_000
                        if (attack) {
                            maxAttackDb = maxOf(maxAttackDb, db)
                            attackTotal += power
                        }
                        total += power
                        samples.add(Sample(t, power, attack))
                    }
                }
                val previous = head.db.getOrNull(first - 1)?.takeIf { it.isFinite() } ?: -75f
                rise = (maxAttackDb - previous).coerceIn(0.0, 36.0)
                level = maxAttackDb
            }
        }
    }

    @UnstableApi
    fun resolve(plan: TransitionPlanner.Plan): DoubleArray {
        if (total <= 0.0) return DoubleArray(names.size)
        val shape = plan.transitionShape(48000)
        val program = plan.automation?.compile(48000)
        val bands = FloatArray(3)
        var kept = 0.0
        var attackKept = 0.0
        var skipped = 0.0
        for (sample in samples) {
            val offset = sample.timeUs - plan.inStartMs * 1000
            if (offset < 0) {
                skipped += sample.power
                continue
            }
            val frame = shape.inOffsetFrames + offset * 48 / 1000
            var gain = shape.incomingGain(frame).toDouble()
            if (shape.bassSwapFrames >= 0 && !shape.outgoingEnded(frame)) {
                shape.incomingBands(frame, bands)
                gain *= bands[BandIsolator.MID]
            }
            gain *= program?.value(MixSide.IN, MixTarget.GAIN, frame) ?: 1f
            gain *= program?.value(MixSide.IN, MixTarget.MID, frame) ?: 1f
            val energy = sample.power * gain * gain
            kept += energy
            if (sample.attack) attackKept += energy
        }
        fun loss(sum: Double, original: Double): Double =
            if (original <= 0.0) 0.0 else -10 * log10((sum / original).coerceIn(1e-6, 1.0))
        return doubleArrayOf(loss(kept, total), loss(attackKept, attackTotal), skipped / total,
            rise, level, attackTotal / total)
    }
}
