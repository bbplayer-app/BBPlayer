package expo.modules.orpheus.mixer

import java.util.Collections

enum class MixTarget {
    GAIN, LOW, MID, HIGH, HIGH_PASS_HZ, LOW_PASS_HZ, DELAY_SEND, REVERB_SEND;

    internal val defaultValue: Float
        get() = when (this) {
            GAIN, LOW, MID, HIGH -> 1f
            HIGH_PASS_HZ, LOW_PASS_HZ, DELAY_SEND, REVERB_SEND -> 0f
        }
}

enum class MixSide { OUT, IN }

data class MixPoint(val us: Long, val value: Float)

class MixLane(val side: MixSide, val target: MixTarget, points: List<MixPoint>) {
    val points: List<MixPoint> = Collections.unmodifiableList(ArrayList(points))

    init {
        require(this.points.isNotEmpty()) { "Empty lane: $side/$target" }
        val maximum = when (target) {
            MixTarget.HIGH_PASS_HZ, MixTarget.LOW_PASS_HZ -> 22_000f
            else -> 1f
        }
        var previousUs = -1L
        for (point in this.points) {
            require(point.us in 0L..120_000_000L && point.us > previousUs) {
                "Expected strictly increasing times in 0..120s for $side/$target"
            }
            require(point.value in 0f..maximum) { "Invalid $target value: ${point.value}" }
            previousUs = point.us
        }
    }
}

private val targetCount = MixTarget.entries.size

private fun laneIndex(side: MixSide, target: MixTarget) = side.ordinal * targetCount + target.ordinal

class MixProgram(
    lanes: List<MixLane>,
    val delayUs: Long = 375_000L,
    val tailUs: Long = 0L,
) {
    val lanes: List<MixLane> = Collections.unmodifiableList(ArrayList(lanes))

    init {
        require(delayUs in 10_000L..2_000_000L) { "Invalid delayUs: $delayUs" }
        require(tailUs in 0L..5_000_000L) { "Invalid tailUs: $tailUs" }
        val seen = BooleanArray(MixSide.entries.size * targetCount)
        for (lane in this.lanes) {
            val index = laneIndex(lane.side, lane.target)
            require(!seen[index]) { "Duplicate lane: ${lane.side}/${lane.target}" }
            seen[index] = true
        }
    }

    fun compile(rate: Int): MixAutomation = MixAutomation(this, rate)
}

class MixAutomation internal constructor(program: MixProgram, rate: Int) {
    private val curves = arrayOfNulls<Curve>(MixSide.entries.size * targetCount)

    init {
        require(rate in 8_000..192_000) { "Invalid sample rate: $rate" }
        for (lane in program.lanes) {
            curves[laneIndex(lane.side, lane.target)] = Curve(lane, rate)
        }
    }

    /** 输出过渡起点为第 0 帧，包含 hold，不随输入变速重映射。 */
    fun value(side: MixSide, target: MixTarget, frame: Long): Float {
        val curve = curves[laneIndex(side, target)] ?: return target.defaultValue
        return curve.value(frame)
    }

    private class Curve(lane: MixLane, rate: Int) {
        private val points = lane.points
        // A low-pass opens toward Nyquist on its way to bypass, never toward DC.
        private val bypass = if (lane.target == MixTarget.LOW_PASS_HZ) rate / 2f else 0f
        // 以百万分之一帧为单位，保留落在同一帧内的不同关键点。
        private val times = DoubleArray(points.size) { (points[it].us * rate).toDouble() }
        private val values = FloatArray(points.size) { points[it].value }

        fun value(frame: Long): Float {
            val time = frame * 1_000_000.0
            if (time <= times[0]) return values[0]
            if (time >= times.last()) return values.last()

            val index = times.binarySearch(time)
            if (index >= 0) return values[index]
            val right = -index - 1
            val left = right - 1
            val fraction = (time - times[left]) / (times[right] - times[left])
            val a = values[left]
            val b = values[right]
            if (a == b) return a
            val from = if (a == 0f) bypass else a
            val to = if (b == 0f) bypass else b
            return (from * (1.0 - fraction) + to * fraction).toFloat()
        }
    }
}
