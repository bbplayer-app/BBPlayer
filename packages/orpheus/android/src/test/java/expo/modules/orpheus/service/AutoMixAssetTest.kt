package expo.modules.orpheus.service

import androidx.media3.common.util.UnstableApi
import expo.modules.orpheus.mixer.MixLane
import expo.modules.orpheus.mixer.MixPoint
import expo.modules.orpheus.mixer.MixProgram
import expo.modules.orpheus.mixer.MixSide
import expo.modules.orpheus.mixer.MixTarget
import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

@UnstableApi
class AutoMixAssetTest {
    @Test fun bundledRankerPassesSelfTests() {
        val model = File("src/main/assets/automix_model.json").readText()
        val scorer = requireNotNull(AutoMixScorer.fromJson(model))
        assertEquals(134, scorer.generation)
        assertTrue(scorer.selfTestCases > 0)
        assertTrue(scorer.selfTestMaxDiff < 1e-6)
    }

    @Test fun bundledRankerMatchesFrozenGen134Replay() {
        val scorer = requireNotNull(AutoMixScorer.fromJson(File("src/main/assets/automix_model.json").readText()))
        val tail = Envelope(0, 100_000, FloatArray(600) { if (it >= 580) -36f else -14f }, 60_000_000, null)
        val head = Envelope(0, 100_000, FloatArray(600) { if (it < 5) -80f else -12f }, 60_000_000, null)
        fun rank(incoming: Envelope?): List<AutoMixScorer.ScoredPlan> {
            val raw = requireNotNull(TransitionPlanner.plan(tail, 60_000, 6000, TransitionPlanner.head(incoming)))
            return scorer.select(
                raw, TransitionFeatureResolver.SideProfile(tail, -12.0),
                TransitionFeatureResolver.SideProfile(incoming, -10.0), 6000,
            ).second
        }

        // Reference values from the frozen offline engine. The two stages choose different cuts.
        val ranked = rank(head)
        assertEquals(104, ranked.size)
        assertTrue(ranked.all { it.features.size == 99 && it.score.isFinite() })
        assertEquals(78, ranked.count { it.features[ProgramPool.names.indexOf("extra")] == 1.0 })
        val prior = ranked.single { it.features[ProgramPool.names.indexOf("prior_winner")] == 1.0 }
        assertEquals(57_750L, prior.plan.cutMs)
        assertEquals(0.4334203562915986, prior.features[ProgramPool.names.indexOf("prior_score")], 1e-9)
        val best = ranked.first()
        assertEquals(0.46128769864222957, best.score, 1e-9)
        assertEquals(54_000L, best.plan.cutMs)
        assertEquals(450L, best.plan.inStartMs)
        assertEquals(5990L, best.plan.outHoldMs)
        assertEquals(10L, best.plan.outFadeMs)
        assertEquals(10L, best.plan.inFadeMs)
        assertSame(requireNotNull(best.plan.automation), scorer.program(best.plan, tail, head))
        assertEquals(-0.5941973279564409, rank(null).first().score, 1e-9)
    }

    @Test fun beatMixCanCarryDelayWithoutLegacyEcho() {
        val lane = MixLane(MixSide.OUT, MixTarget.DELAY_SEND, listOf(MixPoint(250_500, .25f)))
        val plan = TransitionPlanner.Plan(
            cutMs = 10000, outHoldMs = 0, outFadeMs = 3000, inOffsetMs = 0, inFadeMs = 3000,
            mode = TransitionPlanner.Mode.BEAT_MIX, source = "analyzed",
            automation = MixProgram(listOf(lane), delayUs = 420_000, tailUs = 900_000),
        )
        val report = TransitionReport.plan(plan)
        val program = report["program"] as Map<*, *>
        assertEquals(null, report["echoDelayMs"])
        assertEquals(420.0, program["delayMs"])
        assertEquals(900.0, program["tailMs"])
        val action = (program["lanes"] as List<*>).single() as Map<*, *>
        assertEquals("delay_send", action["target"])
        assertEquals(listOf(mapOf("ms" to 250.5, "value" to .25)), action["points"])
    }
}
