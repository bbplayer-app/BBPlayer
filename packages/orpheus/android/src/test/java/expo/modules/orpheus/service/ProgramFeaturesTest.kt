package expo.modules.orpheus.service

import androidx.media3.common.util.UnstableApi
import expo.modules.orpheus.mixer.MixLane
import expo.modules.orpheus.mixer.MixPoint
import expo.modules.orpheus.mixer.MixProgram
import expo.modules.orpheus.mixer.MixSide
import expo.modules.orpheus.mixer.MixTarget
import expo.modules.orpheus.service.TransitionFeatureResolver.SideProfile
import org.junit.Assert.assertArrayEquals
import org.junit.Test

@UnstableApi
class ProgramFeaturesTest {
    private val plan = TransitionPlanner.fixed(60_000, 6000).copy(
        source = "analyzed", audioEndMs = 60_000, naturalFadeMs = 6000,
        automation = MixProgram(emptyList()),
    )

    private fun envelope(blockUs: Long) = Envelope(
        0, blockUs, FloatArray((60_000_000L / blockUs).toInt()) { -14f }, 60_000_000, null,
    )

    private val tail = SideProfile(envelope(75_000))
    private val head = SideProfile(envelope(125_000))

    private fun resolve(
        candidate: TransitionPlanner.Plan = plan,
        outgoing: SideProfile = tail,
        incoming: SideProfile = head,
        cost: ContinuityCost? = null,
    ): DoubleArray {
        val features = ProgramFeatures.resolve(candidate, outgoing, incoming, cost)
        check(features.size == ProgramFeatures.names.size)
        check(features.any { it.isFinite() } && features.none { it.isInfinite() })
        return features
    }

    @Test fun disabledNormalizationUsesUnscaledHandoffPowers() {
        val powers = DoubleArray(100) { .1 }
        val voice = DoubleArray(100) { 1.0 }
        fun measure(features: HandoffFeatures) = features.measure(powers, powers, voice, 30, 60, 30)
        val dry = measure(HandoffFeatures(null, null))
        assertArrayEquals(dry, measure(HandoffFeatures(-6.0, -14.0, normalize = false)), 0.0)
        check(!dry.contentEquals(measure(HandoffFeatures(-6.0, -14.0))))
    }

    @Test fun uniqueNamesAndNoLegacyModeFlags() {
        val names = ProgramFeatures.names
        check(names.toSet().size == names.size)
        check(names.none { it.startsWith("effnet_") || it.startsWith("tag_") || it.startsWith("genre_") })
        val baseline = resolve()
        for (mode in TransitionPlanner.Mode.values()) {
            check("is_${mode.name.lowercase()}" !in names)
            assertArrayEquals(baseline, resolve(plan.copy(mode = mode)), 0.0)
        }
    }

    @Test fun ignoresEmbeddingsAndTagsOnEitherOrBothSides() {
        val baseline = resolve()
        fun compare(a: SideProfile, b: SideProfile) {
            assertArrayEquals(baseline, resolve(outgoing = a), 0.0)
            assertArrayEquals(baseline, resolve(incoming = b), 0.0)
            assertArrayEquals(baseline, resolve(outgoing = a, incoming = b), 0.0)
        }
        val a = floatArrayOf(1f, 0f)
        val b = floatArrayOf(.6f, .8f)
        val tagsA = mapOf("rock" to .8)
        val tagsB = mapOf("rock" to .4)
        compare(SideProfile(tail.envelope, effnet = a), SideProfile(head.envelope, effnet = b))
        compare(SideProfile(tail.envelope, tags = tagsA), SideProfile(head.envelope, tags = tagsB))
        compare(
            SideProfile(tail.envelope, effnet = a, tags = tagsA),
            SideProfile(head.envelope, effnet = b, tags = tagsB),
        )
    }

    @Test fun measuresOneSecondAcrossDifferentBlockDurations() {
        fun feature(name: String, values: DoubleArray) = values[ProgramFeatures.names.indexOf(name)]
        for (blockUs in listOf(75_000L, 125_000L)) {
            val env = envelope(blockUs)
            // 375 ms of loud intro followed by 625 ms at -10 dB in the first second.
            env.db.fill(-10f)
            env.db.fill(0f, 0, (375_000 / blockUs).toInt())
            val features = resolve(incoming = SideProfile(env))
            val expected = 10 * kotlin.math.log10(.375 + .625 * .1)
            org.junit.Assert.assertEquals(expected, feature("head_first_db", features), 1e-6)
            for (name in listOf("win_vocal_a_mean", "routed_vocal_overlap_mean", "bpm_mean", "camelot_dist")) {
                check(feature(name, features).isNaN()) { name }
            }
        }
    }

    @Test fun distinguishesActionsAtTheSameCut() {
        val cost = ContinuityCost(.1, .2, .3)
        fun action(target: MixTarget): DoubleArray {
            val lane = MixLane(MixSide.OUT, target, listOf(MixPoint(0, .3f)))
            return resolve(plan.copy(automation = MixProgram(listOf(lane))), cost = cost)
        }
        val dry = resolve(cost = cost)
        val gain = action(MixTarget.GAIN)
        val mid = action(MixTarget.MID)
        check(!dry.contentEquals(gain))
        check(!dry.contentEquals(mid))
        check(!gain.contentEquals(mid))
    }
}
