package expo.modules.orpheus.service

import androidx.media3.common.util.UnstableApi
import expo.modules.orpheus.mixer.MixSide
import expo.modules.orpheus.mixer.MixTarget
import kotlin.math.ln
import kotlin.math.log10

@UnstableApi
internal object ActorTarget {
    fun project(plan: TransitionPlanner.Plan): DoubleArray {
        val controls = DoubleArray(ContinuousMix.names.size)
        val shape = plan.transitionShape(1_000_000)
        val start = shape.inOffsetFrames
        val end = shape.holdFrames + shape.fadeFrames
        val length = end - start
        if (length < 3 || end > 120_000_000L) return controls

        fun fraction(us: Long) = (us - start).toDouble() / length

        if (shape.bassSwapFrames >= 0) {
            // Zero bypasses the swap. Keep early swaps enabled at the 10% boundary.
            controls[0] = ((fraction(shape.bassSwapFrames) - .1) / .8).coerceIn(1e-6, 1.0)
        }

        val program = plan.automation ?: return controls
        fun points(target: MixTarget, side: MixSide = MixSide.OUT) =
            program.lanes.firstOrNull { it.side == side && it.target == target }?.points.orEmpty()
        fun peak(target: MixTarget) = points(target).maxOfOrNull { it.value.toDouble() } ?: 0.0

        // As in ProgramFeatures, keep the last knee before the terminal mute.
        val gain = points(MixTarget.GAIN)
        if (gain.size >= 3) {
            val knee = gain[gain.lastIndex - 1]
            controls[1] = 1.0 - knee.value
            if (controls[1] > 0) controls[2] = fraction(knee.us).coerceIn(.05, .95)
        }

        // ContinuousMix fixes the timing of EQ and send curves. Preserve their extrema.
        val mid = points(MixTarget.MID).minOfOrNull { it.value.toDouble() } ?: 1.0
        if (mid < 1) controls[3] = (-20 * log10(mid) / 18).coerceAtMost(1.0)
        val highPass = peak(MixTarget.HIGH_PASS_HZ)
        if (highPass > 80) controls[4] = (ln(highPass / 80) / ln(50.0)).coerceAtMost(1.0)
        val lowPass = points(MixTarget.LOW_PASS_HZ, MixSide.IN).firstOrNull()?.value ?: 0f
        if (lowPass > 0) controls[5] = (ln(20_000.0 / lowPass) / ln(25.0)).coerceIn(0.0, 1.0)

        controls[6] = (peak(MixTarget.DELAY_SEND) / .8).coerceAtMost(1.0)
        if (controls[6] > 0) controls[7] = ((program.delayUs - 125_000) / 625_000.0).coerceIn(0.0, 1.0)
        controls[8] = (peak(MixTarget.REVERB_SEND) / .7).coerceAtMost(1.0)
        return controls
    }
}
