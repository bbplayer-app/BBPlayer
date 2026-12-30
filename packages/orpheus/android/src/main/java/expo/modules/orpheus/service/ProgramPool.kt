package expo.modules.orpheus.service

import androidx.media3.common.util.UnstableApi
import expo.modules.orpheus.service.AutoMixScorer.ScoredPlan
import expo.modules.orpheus.service.TransitionFeatureResolver.SideProfile
import expo.modules.orpheus.service.TransitionPlanner.Plan

/** Gen 13.4 reranks Gen 13 finalists alongside additional entry and exit timings. */
internal object ProgramPool {
    val names = FeatureSchema.names(FeatureSchema.PROGRAM_VERSION) + SeamFeatures.names +
        listOf("prior_score", "prior_winner", "extra") + OnsetFeatures.names + HandoffFeatures.names

    @UnstableApi
    fun rank(
        model: AutoMixScorer,
        prior: AutoMixScorer,
        raw: Plan,
        tail: SideProfile,
        head: SideProfile,
        maxFadeMs: Long,
        biases: Map<String, Double>,
        normalize: Boolean,
    ): Pair<List<Plan>, List<ScoredPlan>> {
        // The prior score and winner are training features. Apply user bias only to the final ranking.
        val previous = prior.select(raw, tail, head, maxFadeMs)
        val outgoing = tail.envelope ?: return previous
        val incoming = head.envelope
        val winner = previous.second.firstOrNull()?.plan ?: return previous
        val continuity = TransitionContinuity.create(outgoing, incoming)
        val onset = OnsetFeatures(incoming)
        val handoff = HandoffFeatures(tail.lufs, head.lufs, normalize)
        val candidates = ArrayList<ScoredPlan>()

        fun accept(candidate: ScoredPlan, extra: Boolean) {
            val plan = candidate.plan
            val (seam, levels) = SeamFeatures.resolve(plan, outgoing, incoming, handoff)
            val features = candidate.features.copyOf(names.size)
            var offset = candidate.features.size
            seam.copyInto(features, offset)
            offset += seam.size
            features[offset++] = candidate.score
            features[offset++] = if (plan === winner) 1.0 else 0.0
            features[offset++] = if (extra) 1.0 else 0.0
            onset.resolve(plan).copyInto(features, offset)
            offset += OnsetFeatures.names.size
            levels.copyInto(features, offset)
            candidates.add(candidate.copy(
                features = features,
                score = requireNotNull(model.score(features)),
                bias = biases[plan.mode.name] ?: 0.0,
            ))
        }

        // Keep the top 16 and up to 32 additional distinct timings, in prior rank order.
        val clocks = HashSet<List<Long>>()
        var additional = 0
        for ((index, entry) in previous.second.withIndex()) {
            val p = entry.plan
            val fresh = clocks.add(listOf(p.cutMs, p.inOffsetMs, p.outHoldMs, p.outFadeMs, p.inFadeMs, p.inStartMs))
            if (index >= 16) {
                if (!fresh) continue
                if (additional == 32) break
                additional++
            }
            accept(entry, false)
        }

        val known = previous.first.toHashSet()
        val expanded = ExpandedTransitions.plans(raw, outgoing, incoming, maxFadeMs)
        val releases = ReleaseTransitions.plans(raw, outgoing, incoming, maxFadeMs)
        for (plan in expanded + releases) {
            if (!known.add(plan)) continue
            val cost = continuity?.measure(plan)
            val features = ProgramFeatures.resolve(plan, tail, head, cost)
            val score = requireNotNull(prior.score(features))
            accept(ScoredPlan(plan, features, score, 0.0, score, cost), true)
        }
        return candidates.map { it.plan } to candidates.sortedByDescending { it.biasedScore }
    }
}
