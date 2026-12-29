package expo.modules.orpheus.mixer

import java.math.BigDecimal
import java.math.BigInteger
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class MixProgramCodecTest {
    private fun sample() = JSONObject(
        """{"version":1,"lanes":[{"side":"OUT","target":"GAIN","points":[[0,1.0],[500000,0.0]]}]}""",
    )

    private fun JSONObject.lane() = getJSONArray("lanes").getJSONObject(0)

    private fun reject(json: JSONObject) {
        assertThrows(IllegalArgumentException::class.java) { MixProgramCodec.decode(json) }
    }

    @Test
    fun decodesV1WithDefaults() {
        val program = MixProgramCodec.decode(sample())
        assertEquals(375000L, program.delayUs)
        assertEquals(0L, program.tailUs)
        val lane = program.lanes.single()
        assertEquals(MixSide.OUT, lane.side)
        assertEquals(MixTarget.GAIN, lane.target)
        assertEquals(listOf(MixPoint(0L, 1f), MixPoint(500000L, 0f)), lane.points)
    }

    @Test
    fun roundTripsThroughJsonText() {
        val points = listOf(MixPoint(0L, 0.12345678f), MixPoint(500000L, 0.75f))
        val program = MixProgram(listOf(MixLane(MixSide.IN, MixTarget.DELAY_SEND, points)), 250000L, 750000L)
        val json = JSONObject(MixProgramCodec.encode(program).toString())
        assertEquals(1, json.getInt("version"))
        assertEquals(250000L, json.getLong("delay_us"))
        assertEquals(750000L, json.getLong("tail_us"))
        assertEquals("IN", json.lane().getString("side"))
        assertEquals("DELAY_SEND", json.lane().getString("target"))
        val decoded = MixProgramCodec.decode(json)
        assertEquals(program.delayUs, decoded.delayUs)
        assertEquals(program.tailUs, decoded.tailUs)
        assertEquals(points, decoded.lanes.single().points)
    }

    @Test
    fun rejectsUnknownFieldsMissingFieldsAndInvalidEnums() {
        reject(sample().put("version", 2))
        reject(sample().put("extra", true))
        reject(sample().apply { lane().put("extra", true) })
        for (key in listOf("version", "lanes")) reject(sample().apply { remove(key) })
        for (key in listOf("side", "target", "points")) reject(sample().apply { lane().remove(key) })
        reject(sample().apply { lane().put("side", "out") })
        reject(sample().apply { lane().put("target", "VOLUME") })
        reject(sample().put("lanes", JSONArray("[false]")))
        reject(sample().apply { lane().put("points", JSONObject()) })
    }

    @Test
    fun rejectsCoercionFractionalTimesAndOverflow() {
        val invalid = listOf(
            "1", true, JSONObject.NULL, 1.5, BigDecimal("1.00000000000000001"),
            BigInteger("9223372036854775808"), Long.MAX_VALUE.toDouble(), -1e30,
        )
        for (value in invalid) {
            for (key in listOf("version", "delay_us", "tail_us")) {
                reject(sample().put(key, value))
            }
            reject(sample().apply { lane().getJSONArray("points").getJSONArray(1).put(0, value) })
        }
    }

    @Test
    fun rejectsMalformedPairsAndNonFiniteFloatValues() {
        for (pair in listOf("null", "{}", "[0]", "[0,1,2]", "[0,true]", "[0,null]", """[0,"1"]""", "[0,1e100]")) {
            reject(sample().apply { lane().getJSONArray("points").put(0, JSONArray("[$pair]").get(0)) })
        }
    }

    @Test
    fun rejectsDuplicateLanesAndPointTimes() {
        reject(sample().apply { getJSONArray("lanes").put(lane()) })
        reject(sample().apply { lane().getJSONArray("points").getJSONArray(1).put(0, 0) })
    }
}
