package expo.modules.orpheus.service

import kotlin.math.exp
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class MixActorTest {
    private fun vector(size: Int, value: Double) = JSONArray(List(size) { value })

    private fun layer(inputs: Int, units: Int): JSONObject {
        val rows = JSONArray()
        repeat(units) { rows.put(vector(inputs, 0.0)) }
        return JSONObject().put("weights", rows).put("bias", vector(units, 0.0))
    }

    private fun model(): JSONObject {
        val layers = JSONArray()
            .put(layer(36, 64))
            .put(layer(64, 64))
            .put(layer(64, 32))
            .put(layer(32, 16))
        val test = JSONObject()
            .put("x", vector(36, 2.0).put(0, JSONObject.NULL))
            .put("controls", vector(9, 0.5))
        val actor = JSONObject()
            .put("feature_names", JSONArray(ActorContext.names.toList()))
            .put("control_names", JSONArray(ContinuousMix.names.toList()))
            .put("mean", vector(36, 2.0))
            .put("scale", vector(36, 2.0))
            .put("layers", layers)
            .put("self_test", test)
        return JSONObject().put("generation", 100).put("actor", actor)
    }

    @Test
    fun normalizesClipsAndRunsThreeSiluLayersInRowOrder() {
        val root = model()
        val layers = root.getJSONObject("actor").getJSONArray("layers")
        layers.getJSONObject(0).getJSONArray("weights").getJSONArray(63).put(0, 0.5).put(35, -0.25)
        layers.getJSONObject(1).getJSONArray("weights").getJSONArray(3).put(63, -2.0)
        layers.getJSONObject(2).getJSONArray("weights").getJSONArray(31).put(3, 3.0)
        layers.getJSONObject(3).getJSONArray("weights").getJSONArray(8).put(31, 4.0)
        val actor = MixActor.fromJson(root)
        fun silu(x: Double) = x / (1.0 + exp(-x))
        fun checkPrediction(first: Double, last: Double, sum: Double) {
            val x = DoubleArray(36) { Double.NaN }
            x[0] = first
            x[35] = last
            val expected = DoubleArray(9) { 0.5 }
            expected[8] = 1.0 / (1.0 + exp(-4.0 * silu(3.0 * silu(-2.0 * silu(sum)))))
            repeat(2) { assertArrayEquals(expected, actor.predict(x), 1e-12) }
        }
        checkPrediction(Double.NaN, 6.0, -0.5)
        checkPrediction(4.0, 0.0, 0.75)
        checkPrediction(100.0, -100.0, 3.75)
    }

    @Test
    fun eachGateDisablesOnlyItsControlsAndTiesStayEnabled() {
        val disabled = listOf(listOf(0), listOf(1, 2), listOf(3), listOf(4), listOf(5), listOf(6, 7), listOf(8))
        for ((gate, indices) in disabled.withIndex()) {
            val root = model()
            val actor = root.getJSONObject("actor")
            actor.getJSONArray("layers").getJSONObject(3).getJSONArray("bias").put(9 + gate, -0.01)
            val expected = DoubleArray(9) { 0.5 }
            for (i in indices) expected[i] = 0.0
            actor.getJSONObject("self_test").put("controls", JSONArray(expected.toList()))
            assertArrayEquals(expected, MixActor.fromJson(root).predict(DoubleArray(36)), 0.0)
        }
    }

    @Test(expected = IllegalArgumentException::class)
    fun rejectsWrongInputWidth() {
        MixActor.fromJson(model()).predict(DoubleArray(35))
    }

    private fun rejects(change: JSONObject.() -> Unit) {
        val root = model()
        root.getJSONObject("actor").apply(change)
        assertTrue(runCatching { MixActor.fromJson(root) }.isFailure)
    }

    @Test
    fun acceptsPreferenceTunedActor() {
        for (generation in 101..103) {
            val actor = MixActor.fromJson(model().put("generation", generation))
            assertArrayEquals(DoubleArray(9) { 0.5 }, actor.predict(DoubleArray(36)), 0.0)
        }
    }

    @Test(expected = IllegalArgumentException::class)
    fun rejectsFractionalGeneration() {
        MixActor.fromJson(model().put("generation", 100.5))
    }

    @Test
    fun rejectsSchemaDimensionAndParameterErrors() {
        rejects { getJSONArray("feature_names").put(0, ActorContext.names[1]) }
        rejects { getJSONArray("control_names").put(8, ContinuousMix.names[0]) }
        rejects { getJSONArray("mean").put(0.0) }
        rejects { getJSONArray("mean").put(35, JSONObject.NULL) }
        rejects { getJSONArray("scale").put(35, 0.0) }
        rejects { getJSONArray("scale").put(35, -1.0) }
        rejects { getJSONArray("layers").put(layer(16, 16)) }
        rejects { getJSONArray("layers").getJSONObject(0).getJSONArray("weights").put(JSONArray()) }
        rejects { getJSONArray("layers").getJSONObject(1).getJSONArray("weights").getJSONArray(63).put(0.0) }
        rejects { getJSONArray("layers").getJSONObject(2).getJSONArray("weights").getJSONArray(31).put(63, "0") }
        rejects { getJSONArray("layers").getJSONObject(3).getJSONArray("bias").put(0.0) }
        rejects { getJSONArray("layers").getJSONObject(3).getJSONArray("bias").put(15, JSONObject.NULL) }
    }

    @Test
    fun requiresValidSelfTestAndChecksEveryControl() {
        rejects { remove("self_test") }
        rejects { getJSONObject("self_test").getJSONArray("x").put(0.0) }
        rejects { getJSONObject("self_test").getJSONArray("x").put(1, "2") }
        rejects { getJSONObject("self_test").getJSONArray("controls").put(0.0) }
        rejects { getJSONObject("self_test").getJSONArray("controls").put(0, JSONObject.NULL) }
        rejects { getJSONObject("self_test").getJSONArray("controls").put(8, 0.51) }
    }
}
