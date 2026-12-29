package expo.modules.orpheus.service

import androidx.media3.common.util.UnstableApi
import expo.modules.orpheus.mixer.MixProgram
import expo.modules.orpheus.service.TransitionFeatureResolver.SideProfile

/** Inputs available before applying any automation. Never pass teacher DSP to the resolver. */
@UnstableApi
internal object ActorContext {
    private val indices = ProgramFeatures.names.indices.filterNot { it in 7..26 }
    val names = indices.map { ProgramFeatures.names[it] }.toTypedArray()

    fun supports(plan: TransitionPlanner.Plan): Boolean {
        if (plan.automation == null) return false
        val shape = plan.transitionShape(1_000_000)
        val end = shape.holdFrames + shape.fadeFrames
        return end - shape.inOffsetFrames >= 1_500_000 && end <= 120_000_000
    }

    private fun mode(plan: TransitionPlanner.Plan, delay: Boolean) = when {
        plan.beats != null -> TransitionPlanner.Mode.BEAT_MIX
        delay -> TransitionPlanner.Mode.ECHO_OUT
        plan.outFadeMs < plan.inFadeMs -> TransitionPlanner.Mode.FADE_IN
        else -> TransitionPlanner.Mode.CROSSFADE
    }

    fun apply(plan: TransitionPlanner.Plan, controls: DoubleArray): TransitionPlanner.Plan =
        ContinuousMix.apply(plan, controls).copy(mode = mode(plan, controls[6] > 0))

    fun resolve(plan: TransitionPlanner.Plan, tail: SideProfile, head: SideProfile): DoubleArray {
        val neutral = plan.copy(
            automation = MixProgram(emptyList()), bassSwapMs = null,
            mode = mode(plan, delay = false),
        )
        val cost = tail.envelope?.let { TransitionContinuity.create(it, head.envelope)?.measure(neutral) }
        val features = ProgramFeatures.resolve(neutral, tail, head, cost)
        return DoubleArray(indices.size) { features[indices[it]] }
    }
}
