package expo.modules.orpheus.service

import kotlin.math.abs
import kotlin.math.exp
import org.json.JSONArray
import org.json.JSONObject

/** Gen 10.0 actor. The enclosing scorer loads the Gen 8.4 structure separately. */
internal class MixActor private constructor(
    private val mean: DoubleArray,
    private val scale: DoubleArray,
    private val layers: Array<Layer>,
) {
    var selfTestMaxDiff = 0.0
        private set

    private class Layer(val weights: Array<DoubleArray>, val bias: DoubleArray) {
        fun forward(input: DoubleArray, hidden: Boolean): DoubleArray {
            return DoubleArray(bias.size) { unit ->
                val row = weights[unit]
                var sum = bias[unit]
                for (i in input.indices) sum += row[i] * input[i]
                require(sum.isFinite()) { "Non-finite actor activation" }
                val probability = 1.0 / (1.0 + exp(-sum))
                if (hidden) sum * probability else probability
            }
        }
    }

    fun predict(x: DoubleArray): DoubleArray {
        require(x.size == mean.size)
        var values = DoubleArray(x.size) { i ->
            val value = if (x[i].isNaN()) mean[i] else x[i]
            require(value.isFinite())
            ((value - mean[i]) / scale[i]).coerceIn(-5.0, 5.0)
        }
        for (i in layers.indices) {
            values = layers[i].forward(values, hidden = i != layers.lastIndex)
        }

        val controls = values.copyOf(ContinuousMix.names.size)
        for (i in gatedControls.indices) {
            if (values[controls.size + i] < 0.5) controls[gatedControls[i]] = 0.0
        }
        if (controls[1] == 0.0) controls[2] = 0.0 // Gain knee fraction
        if (controls[6] == 0.0) controls[7] = 0.0 // Delay time
        return controls
    }

    companion object {
        private val widths = intArrayOf(36, 64, 64, 32, 16)
        private val gatedControls = intArrayOf(0, 1, 3, 4, 5, 6, 8)

        fun fromJson(root: JSONObject): MixActor {
            val generation = finiteNumber(root.get("generation"))
            require(generation in 100.0..103.0 && generation % 1.0 == 0.0)
            val actor = root.getJSONObject("actor")
            val inputs = widths.first()
            val outputs = ContinuousMix.names.size
            require(ActorContext.names.size == inputs && outputs + gatedControls.size == widths.last())
            actor.getJSONArray("feature_names").checkNames(ActorContext.names)
            actor.getJSONArray("control_names").checkNames(ContinuousMix.names)
            val mean = actor.getJSONArray("mean").vector(inputs)
            val scale = actor.getJSONArray("scale").vector(inputs)
            require(scale.all { it > 0.0 })

            val layers = actor.getJSONArray("layers")
            require(layers.length() == widths.lastIndex)
            val model = MixActor(mean, scale, Array(layers.length()) { i ->
                val layer = layers.getJSONObject(i)
                val rows = layer.getJSONArray("weights")
                val units = widths[i + 1]
                require(rows.length() == units)
                Layer(
                    Array(units) { rows.getJSONArray(it).vector(widths[i]) },
                    layer.getJSONArray("bias").vector(units),
                )
            })

            val test = actor.getJSONObject("self_test")
            val actual = model.predict(test.getJSONArray("x").vector(inputs, allowNull = true))
            val expected = test.getJSONArray("controls").vector(outputs)
            for (i in expected.indices) {
                val diff = abs(actual[i] - expected[i])
                model.selfTestMaxDiff = maxOf(model.selfTestMaxDiff, diff)
                require(expected[i] in 0.0..1.0 && diff <= 1e-5) {
                    "Actor self-test failed for ${ContinuousMix.names[i]}"
                }
            }
            return model
        }

        private fun JSONArray.checkNames(names: Array<String>) {
            require(length() == names.size && names.indices.all { get(it) == names[it] })
        }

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
