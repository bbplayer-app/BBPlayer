package expo.modules.orpheus.service

import androidx.media3.common.util.UnstableApi
import expo.modules.orpheus.mixer.MixLane
import expo.modules.orpheus.mixer.MixPoint
import expo.modules.orpheus.mixer.MixProgram
import expo.modules.orpheus.mixer.MixSide
import expo.modules.orpheus.mixer.MixTarget
import expo.modules.orpheus.mixer.TempoRamp
import kotlin.math.pow
import kotlin.math.roundToLong

@UnstableApi
internal object ContinuousMix {
    val names: Array<String> = arrayOf(
        "bass_swap_fraction", "gain_knee_depth", "gain_knee_fraction", "mid_depth",
        "high_pass_end", "low_pass_start", "delay_send", "delay_time", "reverb_send",
    )

    fun apply(base: TransitionPlanner.Plan, controls: DoubleArray): TransitionPlanner.Plan {
        require(controls.size == names.size && controls.all { it in 0.0..1.0 })
        val delayUs = 125_000L + (625_000 * controls[7]).roundToLong()
        val shape = base.transitionShape(1_000_000)
        val start = shape.inOffsetFrames
        val end = shape.holdFrames + shape.fadeFrames
        val length = end - start
        if (length < 3 || end > 120_000_000L) {
            return base.copy(bassSwapMs = null, automation = MixProgram(emptyList(), delayUs))
        }

        fun at(fraction: Double) = start + (length * fraction).roundToLong().coerceIn(1L, length - 1)

        // Only the swap is stored on deck A's media clock. Lane points include the output hold.
        val swapMs = if (controls[0] == 0.0) null else {
            val swapUs = at(.1 + .8 * controls[0])
            (TempoRamp.outputToInput(swapUs.toDouble(), base.auxSpeed, TempoRamp.DURATION_MS * 1000.0)
                / 1000.0).roundToLong()
        }
        val lanes = mutableListOf<MixLane>()
        if (controls[1] > 0) {
            // Leave room for both ramps even at the extremes of the knee control.
            val knee = at(controls[2].coerceIn(.05, .95))
            lanes += MixLane(MixSide.OUT, MixTarget.GAIN, listOf(
                MixPoint(start, 1f), MixPoint(knee, (1 - controls[1]).toFloat()), MixPoint(end, 0f),
            ))
        }
        if (controls[3] > 0) {
            val mid = 10.0.pow(-18 * controls[3] / 20).toFloat()
            lanes += MixLane(MixSide.OUT, MixTarget.MID, listOf(
                MixPoint(start, 1f), MixPoint(at(.55), mid),
            ))
        }
        // Sweep in octaves so the low end of each filter has usable travel.
        if (controls[4] > 0) {
            val highPass = (80 * 50.0.pow(controls[4])).toFloat()
            lanes += MixLane(MixSide.OUT, MixTarget.HIGH_PASS_HZ, listOf(
                MixPoint(start, 0f), MixPoint(at(.5), highPass * .25f), MixPoint(end, highPass),
            ))
        }
        if (controls[5] > 0) {
            val lowPass = (20_000 * 25.0.pow(-controls[5])).toFloat()
            lanes += MixLane(MixSide.IN, MixTarget.LOW_PASS_HZ, listOf(
                MixPoint(start, lowPass), MixPoint(at(.5), lowPass * .8f + 4000f), MixPoint(end, 0f),
            ))
        }

        // Sends are post-fader. Feed the returns while A still has level.
        fun send(target: MixTarget, peak: Double) {
            if (peak == 0.0) return
            lanes += MixLane(MixSide.OUT, target, listOf(
                MixPoint(start, 0f), MixPoint(at(.35), peak.toFloat()), MixPoint(end, 0f),
            ))
        }
        send(MixTarget.DELAY_SEND, .8 * controls[6])
        send(MixTarget.REVERB_SEND, .7 * controls[8])
        val tailUs = if (controls[6] > 0 || controls[8] > 0) 3 * delayUs else 0L
        return base.copy(bassSwapMs = swapMs, automation = MixProgram(lanes, delayUs, tailUs))
    }
}
