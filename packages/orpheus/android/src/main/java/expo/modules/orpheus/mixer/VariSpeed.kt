package expo.modules.orpheus.mixer

import kotlin.math.floor

/**
 * 上一首的变速：重采样（像唱机调速，速度和音高一起变），直接从 deck 的缓冲里取数据。
 *
 * 试过 Sonic 和自己写的 WSOLA（变速不变调）：时域拼接每隔零点几秒丢一小段，整首歌听起来一下一下地卡；
 * 重采样不拼接，不卡，代价是音高跟着变。所以规划器把变速限制在 2.5% 以内（约 43 音分），叠着另一首时不明显。
 *
 * 倍率可以逐帧连续地从 1 变到目标（[setTarget]），用 Catmull-Rom 三次插值。
 */
internal class VariSpeed(private val channels: Int) {
    /** 当前倍率（>1 加速）和目标 */
    var rate = 1.0
        private set
    var targetRate = 1.0
        private set

    /** 每个输出帧倍率变多少 */
    var stepPerFrame = 0.0
        private set

    /** 下一个输出帧在输入里的位置（相对缓冲读指针；读指针始终停在它前一帧，给插值用） */
    private var pos = 0.0

    /** 最近一次 [read] 从缓冲里取走（skip）的输入帧数 */
    var consumed = 0
        private set

    /** 倍率在 [rampFrames] 个输出帧内从当前值连续地变到 [rate] */
    fun setTarget(rate: Double, rampFrames: Long) {
        targetRate = rate
        stepPerFrame = (rate - this.rate) / rampFrames.coerceAtLeast(1)
    }

    /** 下一个输出帧对应输入的哪一帧（相对缓冲读指针） */
    fun cursor(): Double = pos

    /** 缓冲里有 [ringSize] 帧时最多还能出多少帧（不会多估，插值要往后多看两帧） */
    fun available(ringSize: Int, limit: Int): Int {
        val r = maxOf(rate, targetRate)
        val room = ringSize - 3 - pos
        if (room < 0) return 0
        return minOf(limit, floor(room / r).toInt() + 1)
    }

    /** 最多出 [maxFrames] 帧（交错）到 [dst]，返回实际出了多少；取走的输入在 [consumed] */
    fun read(ring: FloatRing, dst: FloatArray, maxFrames: Int): Int {
        consumed = 0
        var produced = 0
        val size = ring.size
        while (produced < maxFrames) {
            val i = floor(pos).toInt()
            if (i + 2 >= size) break
            val f = (pos - i).toFloat()
            val i0 = if (i > 0) i - 1 else 0
            for (c in 0 until channels) {
                val p0 = ring.at(i0, c)
                val p1 = ring.at(i, c)
                val p2 = ring.at(i + 1, c)
                val p3 = ring.at(i + 2, c)
                dst[produced * channels + c] = p1 + 0.5f * f * (p2 - p0 + f * (2f * p0 - 5f * p1 + 4f * p2 - p3 + f * (3f * (p1 - p2) + p3 - p0)))
            }
            produced++
            pos += rate
            if (rate != targetRate) {
                rate += stepPerFrame
                if ((stepPerFrame > 0 && rate > targetRate) || (stepPerFrame < 0 && rate < targetRate)) rate = targetRate
            }
        }
        // 读指针留在下一个输出帧的前一帧
        val skip = (floor(pos).toInt() - 1).coerceIn(0, ring.size)
        if (skip > 0) {
            ring.skip(skip)
            consumed = skip
            pos -= skip
        }
        return produced
    }
}
