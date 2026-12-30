package expo.modules.orpheus.service

import androidx.media3.common.util.UnstableApi
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

@UnstableApi
class BeatMixScorerTest {
    private val empty = TransitionFeatureResolver.SideProfile()
    private val crossfade = TransitionPlanner.fixed(60_000, 6_000)
    private val beat = crossfade.copy(mode = TransitionPlanner.Mode.BEAT_MIX, inFadeMs = 2_000)

    private fun model(): JSONObject {
        val base = JSONObject(
            """
            {
              "generation":61, "feature_version":3, "feature_count":37,
              "trees":[{
                "split_feature":[-1], "threshold":[0], "default_left":[false],
                "left_child":[-1], "right_child":[-1], "leaf_value":[0.5]
              }],
              "beat_mix_adjustment":{
                "feature_version":4, "intercept":0, "limit":0.25,
                "terms":[
                  {"name":"overlap_sec","center":5,"scale":2,"weight":0.25},
                  {"name":"routed_vocal_overlap_mean","center":0.5,"scale":1,"weight":-1}
                ]
              }
            }
            """.trimIndent(),
        )
        base.put("feature_names", JSONArray(FeatureSchema.LEGACY_NAMES.toList()))
        val check = JSONObject().put("features", JSONArray(List(37) { 0.0 })).put("score", 0.5)
        base.put("self_test", JSONArray().put(check))
        base.getJSONObject("beat_mix_adjustment").put("feature_names", JSONArray(FeatureSchema.NAMES.toList()))
        return base
    }

    @Test
    fun adaptiveExitKeepsRecedingVoiceButFallsBackForMissingOrCompetingVocals() {
        val root = model().put("generation", 72)
        assertNull(AutoMixScorer.fromJson(root.toString()))
        assertNull(AutoMixScorer.fromJson(root.put("exit_threshold", 1.1).toString()))
        val scorer = requireNotNull(AutoMixScorer.fromJson(root.put("exit_threshold", 0.45).toString()))
        val plan = beat.copy(
            cutMs = 0, inStartMs = 0, outHoldMs = 3_000, bassSwapMs = 3_000, inOffsetMs = 1_000,
            outFadeMs = 2_000, mixBeats = 8, tailGrid = "bar", headGrid = "phrase", vocalClash = 0.1,
            tailDensityDb = -4.0, headDensityDb = -6.0,
            beats = TransitionPlanner.BeatMatch(0, 0.0, 57_000, 2_000),
        )
        fun envelope(voice: Float, rise: Float = 0f, ending: Boolean = false) = Envelope(
            0, 100_000, FloatArray(60) { if (it > 20) -24f + rise else -24f }, 6_000_000, null,
            vocal = VocalCurve(0, 100_000, FloatArray(60) { if (ending && it >= 30) 0f else voice }),
        )
        val active = envelope(1f, ending = true)
        val base = requireNotNull(MixPlanner.compose(plan))
        val dry = MixPlanner.options(plan, base).single { it.features.take(4) == listOf(1.0, 0.0, 0.0, 0.0) }
        val early = dry.program.lanes.map { it.points }
        fun points(head: Envelope?) = requireNotNull(scorer.program(plan, active, head)).lanes.map { it.points }
        assertEquals(early, points(null))
        assertEquals(early, points(envelope(1f)))
        assertEquals(early, points(envelope(0.5f, 18f)))
        check(points(envelope(0f)) != early)
    }

    @Test
    fun preferenceOnlyChangesAutomationAndRequiresMatchingSchema() {
        val root = model().put("generation", 71)
        assertNull(AutoMixScorer.fromJson(root.toString()))
        val names = JSONArray(MixPlanner.featureNames.toList())
        val weights = JSONArray(List(names.length()) { 0.0 })
        root.put("mix_preference", JSONObject().put("feature_names", names).put("weights", weights))
        val plan = beat.copy(
            outHoldMs = 3_000, bassSwapMs = 3_000, inOffsetMs = 1_000, outFadeMs = 2_000,
            mixBeats = 8, tailGrid = "bar", headGrid = "phrase", vocalClash = 0.25,
            tailDensityDb = -4.0, headDensityDb = -6.0,
            beats = TransitionPlanner.BeatMatch(0, 0.0, 57_000, 2_000),
        )
        val base = requireNotNull(MixPlanner.compose(plan))
        val options = MixPlanner.options(plan, base)
        assertEquals(27, options.map { it.features.toList() }.distinct().size)
        assertEquals(1, MixPlanner.options(plan.copy(headGrid = "beat"), base).size)
        val neutral = requireNotNull(AutoMixScorer.fromJson(root.toString()))
        assertEquals(base.lanes.map { it.points }, neutral.program(plan)?.lanes?.map { it.points })
        weights.put(0, 1.0)
        val learned = requireNotNull(AutoMixScorer.fromJson(root.toString()))
        assertEquals(neutral.scorePlan(plan, empty, empty), learned.scorePlan(plan, empty, empty))
        check(learned.program(plan)?.lanes?.map { it.points } != base.lanes.map { it.points })
        names.put(0, "wrong")
        assertNull(AutoMixScorer.fromJson(root.toString()))
    }

    @Test
    fun onlyBeatMixUsesFullOverlapAndMissingVocalsAreNeutral() {
        val scorer = requireNotNull(AutoMixScorer.fromJson(model().toString()))
        assertEquals(0.5, scorer.scorePlan(crossfade, empty, empty))
        // v4 统计完整六秒重叠，v3 只到淡入结束的两秒。
        assertEquals(0.625, scorer.scorePlan(beat, empty, empty))
        assertEquals(0.75, scorer.scorePlan(beat.copy(outFadeMs = 9_000), empty, empty))
        assertEquals(0.25, scorer.scorePlan(beat.copy(outFadeMs = 1_000), empty, empty))
    }

    @Test
    fun reranksOnlyBeatSlotsAfterBiasAndStableTies() {
        val scorer = requireNotNull(AutoMixScorer.fromJson(model().put("generation", 62).toString()))
        val short = beat.copy(outFadeMs = 1_000)
        val plans = listOf(short, crossfade, beat)
        val ranked = scorer.rank(plans, empty, empty)
        assertEquals(listOf(beat, crossfade, short), ranked.map { it.plan })
        assertEquals(listOf(0.625, 0.5, 0.25), ranked.map { it.score })
        val biased = scorer.rank(plans, empty, empty, mapOf(crossfade.mode.name to 0.01))
        assertEquals(listOf(crossfade, short, beat), biased.map { it.plan })
        assertEquals(listOf(crossfade, beat), scorer.rank(listOf(crossfade, beat), empty, empty).map { it.plan })
        assertEquals(short, scorer.rank(listOf(short, crossfade), empty, empty).first().plan)
    }

    @Test
    fun rejectsMissingAdjustmentWrongSchemaAndZeroScale() {
        val missing = model()
        missing.remove("beat_mix_adjustment")
        assertNull(AutoMixScorer.fromJson(missing.toString()))
        val wrong = model()
        wrong.getJSONObject("beat_mix_adjustment").getJSONArray("feature_names").put(0, "wrong")
        assertNull(AutoMixScorer.fromJson(wrong.toString()))
        val zero = model()
        zero.getJSONObject("beat_mix_adjustment").getJSONArray("terms").getJSONObject(0).put("scale", 0)
        assertNull(AutoMixScorer.fromJson(zero.toString()))
    }
}
