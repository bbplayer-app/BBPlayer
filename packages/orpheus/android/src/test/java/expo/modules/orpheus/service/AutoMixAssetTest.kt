package expo.modules.orpheus.service

import expo.modules.orpheus.mixer.MixLane
import expo.modules.orpheus.mixer.MixPoint
import expo.modules.orpheus.mixer.MixProgram
import expo.modules.orpheus.mixer.MixSide
import expo.modules.orpheus.mixer.MixTarget
import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class AutoMixAssetTest {
    @Test fun bundledRankerPassesSelfTests() {
        val model = File("src/main/assets/automix_model.json").readText()
        val scorer = requireNotNull(AutoMixScorer.fromJson(model))
        assertEquals(84, scorer.generation)
        assertTrue(scorer.selfTestCases > 0)
        assertTrue(scorer.selfTestMaxDiff < 1e-6)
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
