package expo.modules.orpheus.service

import kotlin.math.abs
import kotlin.math.tanh
import org.json.JSONArray
import org.json.JSONObject

/** Gen 9.0 program critic shared by playback and offline evaluation. */
internal class MixCritic private constructor(
    private val mean: DoubleArray,
    private val scale: DoubleArray,
    private val w1: Array<DoubleArray>,
    private val b1: DoubleArray,
    private val w2: DoubleArray,
) {
    fun score(features: DoubleArray): Double {
        require(features.size == mean.size)
        val z = DoubleArray(mean.size) { i ->
            val value = features[i]
            if (value.isNaN()) 0.0 else ((value - mean[i]) / scale[i]).coerceIn(-5.0, 5.0)
        }
        var result = 0.0
        for (unit in w1.indices) {
            val weights = w1[unit]
            var sum = b1[unit]
            for (i in z.indices) sum += weights[i] * z[i]
            result += w2[unit] * tanh(sum)
        }
        return result
    }

    companion object {
        fun fromJson(text: String): MixCritic? = runCatching {
            val root = JSONObject(text)
            require(finiteNumber(root.get("generation")) == 90.0)
            val names = ProgramFeatures.names
            val declared = root.getJSONArray("feature_names")
            require(declared.length() == names.size && names.indices.all { declared.get(it) == names[it] })

            val rows = root.getJSONArray("w1")
            val hidden = rows.length()
            require(hidden > 0)
            val critic = MixCritic(
                mean = root.getJSONArray("mean").vector(names.size),
                scale = root.getJSONArray("scale").vector(names.size).also { values ->
                    require(values.all { it > 0.0 })
                },
                w1 = Array(hidden) { rows.getJSONArray(it).vector(names.size) },
                b1 = root.getJSONArray("b1").vector(hidden),
                w2 = root.getJSONArray("w2").vector(hidden),
            )

            val cases = root.getJSONArray("self_test")
            require(cases.length() > 0)
            for (i in 0 until cases.length()) {
                val case = cases.getJSONObject(i)
                val features = case.getJSONArray("features").vector(names.size, allowNull = true)
                val expected = finiteNumber(case.get("score"))
                require(abs(critic.score(features) - expected) <= 1e-5)
            }
            critic
        }.getOrNull()

        private fun JSONArray.vector(size: Int, allowNull: Boolean = false): DoubleArray {
            require(length() == size)
            return DoubleArray(size) { i ->
                if (allowNull && isNull(i)) Double.NaN else finiteNumber(get(i))
            }
        }

        private fun finiteNumber(value: Any): Double {
            require(value is Number)
            return value.toDouble().also { require(it.isFinite()) }
        }
    }
}
