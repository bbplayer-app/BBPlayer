package expo.modules.orpheus.service

import androidx.media3.common.util.UnstableApi
import expo.modules.orpheus.mixer.BandIsolator
import expo.modules.orpheus.mixer.MixSide
import expo.modules.orpheus.mixer.MixTarget
import expo.modules.orpheus.mixer.TempoRamp
import kotlin.math.pow
import kotlin.math.roundToLong

data class ContinuityCost(val gap: Double, val tailLoss: Double, val collision: Double) {
    val total get() = gap + tailLoss + collision
}

/** Dry-route proxy. Analysis stores broadband power and voice probability, not stems or wet returns. */
@UnstableApi
internal class TransitionContinuity private constructor(private val tail: Side, private val head: Side) {
    private class Side(val env: Envelope, referenceDb: Double) {
        private val power = DoubleArray(env.db.size) { i ->
            val db = env.db[i]
            if (db.isFinite()) 10.0.pow((db - referenceDb) / 10) else Double.NaN
        }

        fun at(us: Long): Double {
            if (us < env.startUs || us >= env.endUs) return Double.NaN
            val index = ((us - env.startUs) / env.blockUs).toInt()
            return power.getOrNull(index) ?: Double.NaN
        }
    }

    fun measure(plan: TransitionPlanner.Plan): ContinuityCost {
        val shape = plan.transitionShape(RATE)
        val automation = requireNotNull(plan.automation).compile(RATE)
        val entry = shape.inOffsetFrames
        val end = shape.holdFrames + shape.fadeFrames
        val bands = FloatArray(3)
        var quiet = 0.0
        var longest = 0.0
        var loss = 0.0
        var conflict = 0.0
        // Include the lead-in even when there is zero overlap. Negative frames precede the cut.
        var frame = entry - 2 * RATE + STEP / 2
        while (frame < end) {
            val media = if (frame < 0) frame.toDouble() else TempoRamp.outputToInput(
                frame.toDouble(), plan.auxSpeed, TempoRamp.DURATION_MS * RATE / 1000.0,
            )
            val aUs = plan.cutMs * 1000 + (media * 1e6 / RATE).roundToLong()
            val bUs = plan.inStartMs * 1000 + (frame - entry) * 1_000_000 / RATE
            val powerA = tail.at(aUs)
            val powerB = if (frame < entry) 0.0 else head.at(bUs)
            val dryA = shape.outgoingGain(frame).toDouble()
            val gainA = dryA * automation.value(MixSide.OUT, MixTarget.GAIN, frame)
            val gainB = shape.incomingGain(frame).toDouble()
            val power = powerA * gainA * gainA + powerB * gainB * gainB
            // Accumulate consecutive low-energy time below -15 dB relative to each side's p90.
            if (power < .032) {
                quiet += STEP_SEC * (1 - power / .032)
                longest = maxOf(longest, quiet)
            } else {
                quiet = 0.0
            }
            if (frame >= entry && powerA.isFinite() && powerB.isFinite()) {
                val a = tail.env.vocal?.at(aUs)
                val b = head.env.vocal?.at(bUs)
                if (a != null && b != null && a.isFinite() && b.isFinite()) {
                    shape.outgoingBands(frame, bands)
                    val original = dryA * bands[BandIsolator.MID]
                    val routed = gainA * bands[BandIsolator.MID] * automation.value(MixSide.OUT, MixTarget.MID, frame)
                    shape.incomingBands(frame, bands)
                    val incoming = gainB * bands[BandIsolator.MID] * b
                    val voice = a * (powerA / .1).coerceAtMost(1.0)
                    loss += STEP_SEC * voice * (original - routed) * (1 - incoming)
                    conflict += STEP_SEC * voice * routed * incoming * (powerB / .1).coerceAtMost(1.0)
                }
            }
            frame += STEP
        }
        return ContinuityCost(
            (longest - .25).coerceIn(0.0, 1.75) * .85,
            loss.coerceAtMost(1.5) * .22,
            conflict.coerceAtMost(2.0) * .24,
        )
    }

    companion object {
        private const val RATE = 48_000
        private const val STEP = 4800L
        private const val STEP_SEC = STEP * 1.0 / RATE

        fun create(tail: Envelope, head: Envelope?): TransitionContinuity? {
            if (head == null || tail.blockUs <= 0 || head.blockUs <= 0) return null
            val a = TransitionFeatureResolver.loudP90(tail) ?: return null
            val b = TransitionFeatureResolver.loudP90(head) ?: return null
            return TransitionContinuity(Side(tail, a), Side(head, b))
        }
    }
}
