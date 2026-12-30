package expo.modules.orpheus.service

import androidx.media3.common.util.UnstableApi
import expo.modules.orpheus.mixer.MixLane
import expo.modules.orpheus.mixer.MixPoint
import expo.modules.orpheus.mixer.MixProgram
import expo.modules.orpheus.mixer.MixSide
import expo.modules.orpheus.mixer.MixTarget
import org.junit.Test

@UnstableApi
class TransitionContinuityTest {
    private val plan = TransitionPlanner.fixed(60_000, 6000).copy(
        source = "analyzed", audioEndMs = 60_000, naturalFadeMs = 6000,
        inOffsetMs = 6000, inFadeMs = 10, automation = MixProgram(emptyList()),
    )

    private fun envelope(voice: Float, ending: Float = -14f) = Envelope(
        0, 100_000, FloatArray(600) { if (it >= 580) ending else -14f }, 60_000_000, null,
        vocal = VocalCurve(0, 100_000, FloatArray(600) { voice }),
    )

    @Test fun measuresSilenceBeforeEntryAndSkipsMissingBlocks() {
        val head = envelope(0f)
        val route = requireNotNull(TransitionContinuity.create(envelope(0f, -55f), head))
        check(route.measure(plan).gap > route.measure(plan.copy(inOffsetMs = 3000)).gap)
        val unknown = requireNotNull(TransitionContinuity.create(envelope(0f, Float.NaN), head))
        check(unknown.measure(plan).gap == 0.0)
        check(TransitionContinuity.create(head, null) == null)
    }

    @Test fun attenuationTradesSoloVoiceLossAgainstCollision() {
        val overlap = plan.copy(inOffsetMs = 0)
        val reduced = overlap.copy(automation = MixProgram(listOf(
            MixLane(MixSide.OUT, MixTarget.MID, listOf(MixPoint(0, .3f))),
        )))
        val solo = requireNotNull(TransitionContinuity.create(envelope(1f), envelope(0f)))
        val duet = requireNotNull(TransitionContinuity.create(envelope(1f), envelope(1f)))
        check(solo.measure(reduced).tailLoss > solo.measure(overlap).tailLoss)
        check(duet.measure(reduced).collision < duet.measure(overlap).collision)
    }

    @Test fun generation81UsesTheSameCandidatesAndFallsBackWhenHeadIsMissing() {
        val side = TransitionFeatureResolver.SideProfile(envelope(0f, -55f))
        fun rank(generation: Int, head: TransitionFeatureResolver.SideProfile) = requireNotNull(
            AutoMixScorer.fromJson(
                "{\"generation\":$generation,\"program_version\":1,\"exit_threshold\":0.1}",
            ),
        ).select(plan, side, head, 6000).second
        val old = rank(80, side)
        val current = rank(81, side)
        check(old.map { it.score }.sorted() == current.map { it.baseScore }.sorted())
        check(current.any { it.score < it.baseScore })
        val missing = TransitionFeatureResolver.SideProfile()
        check(rank(80, missing).map { it.score } == rank(81, missing).map { it.score })
    }
}
