package expo.modules.orpheus.mixer

import java.math.BigDecimal
import java.math.BigInteger
import org.json.JSONArray
import org.json.JSONObject

public object MixProgramCodec {
    private val programFields = setOf("version", "delay_us", "tail_us", "lanes")
    private val laneFields = setOf("side", "target", "points")

    fun decode(json: JSONObject): MixProgram {
        json.checkFields(programFields)
        require(exactLong(json.opt("version")) == 1L) { "Unsupported mix program version" }
        val delayUs = if (json.has("delay_us")) exactLong(json.opt("delay_us")) else 375000L
        val tailUs = if (json.has("tail_us")) exactLong(json.opt("tail_us")) else 0L
        val lanes = requireNotNull(json.optJSONArray("lanes")) { "Expected lanes array" }
        return MixProgram(
            List(lanes.length()) { index ->
                decodeLane(requireNotNull(lanes.optJSONObject(index)) { "Expected lane object" })
            },
            delayUs,
            tailUs,
        )
    }

    private fun decodeLane(json: JSONObject): MixLane {
        json.checkFields(laneFields)
        val side = MixSide.valueOf(requireNotNull(json.opt("side") as? String))
        val target = MixTarget.valueOf(requireNotNull(json.opt("target") as? String))
        val points = requireNotNull(json.optJSONArray("points")) { "Expected points array" }
        val decoded = List(points.length()) { index ->
            val pair = points.optJSONArray(index)
            require(pair != null && pair.length() == 2) { "Expected [us, value] at point $index" }
            val value = pair.opt(1)
            require(value is Number) { "Expected numeric point value" }
            val floatValue = value.toFloat()
            require(floatValue.isFinite()) { "Point value must fit a finite Float" }
            MixPoint(exactLong(pair.opt(0)), floatValue)
        }
        return MixLane(side, target, decoded)
    }

    fun encode(program: MixProgram): JSONObject {
        val lanes = JSONArray()
        for (lane in program.lanes) {
            val points = JSONArray()
            for (point in lane.points) {
                points.put(JSONArray().put(point.us).put(point.value))
            }
            lanes.put(
                JSONObject()
                    .put("side", lane.side.name)
                    .put("target", lane.target.name)
                    .put("points", points),
            )
        }
        return JSONObject()
            .put("version", 1)
            .put("delay_us", program.delayUs)
            .put("tail_us", program.tailUs)
            .put("lanes", lanes)
    }

    private fun JSONObject.checkFields(allowed: Set<String>) {
        for (key in keys()) require(key in allowed) { "Unknown mix program field: $key" }
    }

    // org.json's numeric getters coerce strings and truncate fractional values.
    private fun exactLong(value: Any?): Long {
        require(value is Number) { "Expected a numeric integer" }
        val decimal = when (value) {
            is Long, is Int, is Short, is Byte -> return value.toLong()
            is BigDecimal -> value
            is BigInteger -> BigDecimal(value)
            is Double, is Float -> {
                val number = value.toDouble()
                require(number.isFinite()) { "Expected a finite integer" }
                // Preserve the exact binary value near the Long boundaries.
                BigDecimal(number)
            }
            else -> throw IllegalArgumentException("Expected a numeric integer")
        }
        return try {
            decimal.longValueExact()
        } catch (error: ArithmeticException) {
            throw IllegalArgumentException("Expected an integer in Long range", error)
        }
    }
}
