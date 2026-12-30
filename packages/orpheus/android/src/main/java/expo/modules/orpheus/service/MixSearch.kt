package expo.modules.orpheus.service

import androidx.media3.common.util.UnstableApi
import expo.modules.orpheus.service.TransitionFeatureResolver.SideProfile
import java.util.Random

/** Hold the structural plan fixed while searching independent DSP controls. */
@UnstableApi
internal object MixSearch {
    data class Option(
        val plan: TransitionPlanner.Plan,
        val controls: DoubleArray?,
        val features: DoubleArray,
        val cost: ContinuityCost?,
    )

    fun options(base: TransitionPlanner.Plan, tail: SideProfile, head: SideProfile): List<Option> {
        val continuity = tail.envelope?.let { TransitionContinuity.create(it, head.envelope) }
        fun evaluate(plan: TransitionPlanner.Plan, controls: DoubleArray?): Option {
            val cost = continuity?.measure(plan)
            return Option(plan, controls, ProgramFeatures.resolve(plan, tail, head, cost), cost)
        }
        val anchor = evaluate(base, null)
        val shape = base.transitionShape(1_000_000)
        val end = shape.holdFrames + shape.fadeFrames
        if (end - shape.inOffsetFrames < 1_500_000 || end > 120_000_000) return listOf(anchor)
        val rng = Random(base.cutMs * 31L + base.inStartMs)
        return buildList {
            add(anchor)
            repeat(32) { index ->
                // Vary the number of active controls. Keep zero as a genuine bypass.
                val density = .25 + .15 * (index % 5)
                val x = DoubleArray(ContinuousMix.names.size) {
                    if (rng.nextDouble() < density) rng.nextDouble() else 0.0
                }
                if (x[1] > 0) x[2] = .1 + .8 * rng.nextDouble() else x[2] = 0.0
                if (x[6] > 0) x[7] = rng.nextDouble() else x[7] = 0.0
                if (x.all { it == 0.0 }) x[3] = rng.nextDouble()
                add(evaluate(ContinuousMix.apply(base, x), x))
            }
        }
    }
}
