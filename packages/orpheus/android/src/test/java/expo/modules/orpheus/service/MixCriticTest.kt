package expo.modules.orpheus.service

import kotlin.math.tanh
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class MixCriticTest {
    private val size = ProgramFeatures.names.size

    private fun vector(value: Double) = JSONArray(List(size) { value })

    private fun model(): JSONObject {
        val features = vector(2.0).put(0, JSONObject.NULL).put(1, 6.0)
        val sample = JSONObject().put("features", features).put("score", 2 * tanh(0.5) - tanh(1.0))
        return JSONObject()
            .put("generation", 90)
            .put("feature_names", JSONArray(ProgramFeatures.names.toList()))
            .put("mean", vector(2.0))
            .put("scale", vector(2.0))
            .put("w1", JSONArray().put(vector(0.0).put(0, 0.2)).put(vector(0.0).put(1, 0.5)))
            .put("b1", JSONArray(listOf(0.5, 0.0)))
            .put("w2", JSONArray(listOf(2.0, -1.0)))
            .put("self_test", JSONArray().put(sample))
    }

    @Test
    fun normalizesImputesAndClipsBeforeApplyingBothLayers() {
        val critic = requireNotNull(MixCritic.fromJson(model().toString()))
        val features = DoubleArray(size) { Double.NaN }
        assertEquals(2 * tanh(0.5), critic.score(features), 1e-12)
        features[0] = -20.0
        features[1] = 30.0
        assertEquals(2 * tanh(-0.5) - tanh(2.5), critic.score(features), 1e-12)
        features[0] = 4.0
        features[1] = 0.0
        assertEquals(2 * tanh(0.7) - tanh(-0.5), critic.score(features), 1e-12)
    }

    @Test(expected = IllegalArgumentException::class)
    fun rejectsWrongInputWidth() {
        requireNotNull(MixCritic.fromJson(model().toString())).score(DoubleArray(size - 1))
    }

    private fun rejects(change: JSONObject.() -> Unit) {
        assertNull(MixCritic.fromJson(model().apply(change).toString()))
    }

    @Test
    fun validatesSchemaAndEveryDimension() {
        rejects { put("generation", 90.5) }
        rejects { getJSONArray("feature_names").put(0, ProgramFeatures.names[1]) }
        rejects { getJSONArray("mean").put(0.0) }
        rejects { put("scale", JSONArray()) }
        rejects { getJSONArray("w1").put(1, JSONArray()) }
        rejects { put("w1", JSONArray()).put("b1", JSONArray()).put("w2", JSONArray()) }
        rejects { getJSONArray("b1").put(0.0) }
        rejects { getJSONArray("w2").put(0.0) }
    }

    @Test
    fun rejectsInvalidParametersEvenOnUnusedColumns() {
        rejects { getJSONArray("scale").put(2, 0.0) }
        rejects { getJSONArray("scale").put(2, -1.0) }
        rejects { getJSONArray("mean").put(2, JSONObject.NULL) }
        rejects { getJSONArray("w1").getJSONArray(0).put(2, "0") }
        rejects { getJSONArray("b1").put(0, "NaN") }
        rejects { getJSONArray("w2").put(1, JSONObject.NULL) }
        val overflow = model().toString().replace("0.2", "1e999")
        assertNull(MixCritic.fromJson(overflow))
    }

    @Test
    fun requiresEverySelfTestToBeValidAndPass() {
        rejects { remove("self_test") }
        rejects { put("self_test", JSONArray()) }
        rejects { getJSONArray("self_test").getJSONObject(0).getJSONArray("features").put(0.0) }
        rejects { getJSONArray("self_test").getJSONObject(0).getJSONArray("features").put(2, "2") }
        rejects { getJSONArray("self_test").getJSONObject(0).put("score", JSONObject.NULL) }
        rejects {
            val wrong = JSONObject().put("features", vector(2.0)).put("score", 0.0)
            getJSONArray("self_test").put(wrong)
        }
    }
}
