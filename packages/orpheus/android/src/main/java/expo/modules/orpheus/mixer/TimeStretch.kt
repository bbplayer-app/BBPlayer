package expo.modules.orpheus.mixer

import kotlin.math.floor

/**
 * 上一首的变速不变调：Signalsmith Stretch（频域，C++，通过 JNI），直接从 deck 的缓冲里取数据。
 *
 * 之前试过 Sonic 和自己写的 WSOLA（时域拼接）：每隔零点几秒丢一小段，听起来一下一下地卡；
 * 后来改用重采样，不卡但音高跟着变，只能把变速限制在 2.5% 以内。Signalsmith 在频谱上逐帧处理，没有拼接，
 * 8% 以内听不出毛病，所以规划器可以放宽变速。
 *
 * 它有固定延迟：喂进去的输入要过 [inputLatency] 帧（输入）加 [outputLatency] 帧（输出）才放出来。
 * [prime] 时用开头一段输入预先算好这段延迟，之后放出的第一帧正好是接上那一帧；之后每次按倍率多喂这段延迟，
 * 让“下一个输出帧对应哪个输入帧”（[cursor]）始终准确，对拍的换算不会因为延迟错开。
 *
 * 倍率可以逐帧连续地从 1 变到目标（[setTarget]）。必须在混音器的锁里用，用完调 [release]。
 */
internal class TimeStretch(private val channels: Int, sampleRate: Int) {
    private var handle = nativeCreate(channels, sampleRate, MAX_INPUT_FRAMES)
    private val inputLatency = nativeInputLatency(handle)
    private val outputLatency = nativeOutputLatency(handle)

    /** 当前倍率（>1 加速）和目标 */
    var rate = 1.0
        private set
    var targetRate = 1.0
        private set

    /** 每个输出帧倍率变多少 */
    var stepPerFrame = 0.0
        private set

    /** 已经放出的输出对应到哪个输入帧（相对 [prime] 时的读指针） */
    private var inputPos = 0.0

    /** 一共喂进去了多少输入帧（含上一首放完后补的静音） */
    private var fed = 0L

    /** 上一首放完之后还要补多少帧静音，才能把延迟里的声音全放出来 */
    private var padLeft = -1

    var primed = false
        private set

    /** 从缓冲里取走（skip）了还没记账的输入帧数，见 [takeConsumed] */
    private var consumed = 0

    /** 取出上次调用以来从缓冲里取走的输入帧数并清零 */
    fun takeConsumed(): Int = consumed.also { consumed = 0 }

    private var scratch = FloatArray(MAX_INPUT_FRAMES * channels)

    /** 倍率在 [rampFrames] 个输出帧内从当前值连续地变到 [rate] */
    fun setTarget(rate: Double, rampFrames: Long) {
        targetRate = rate
        stepPerFrame = (rate - this.rate) / rampFrames.coerceAtLeast(1)
    }

    /** 下一个输出帧对应输入的哪一帧（相对缓冲读指针，延迟里的输入已经取走，所以是负的） */
    fun cursor(): Double = inputPos - fed

    /** 当前倍率下要压在里面的输入帧数 */
    private fun backlog(r: Double): Double = inputLatency + r * outputLatency

    /** [prime] 要从缓冲里取走多少帧 */
    private fun primeFrames(): Int = Math.ceil(backlog(rate)).toInt()

    /**
     * 用缓冲开头一段输入预先算好延迟，之后放出的第一帧对应缓冲读指针那一帧。缓冲不够时返回 false，下次再试；
     * 上一首已经放完（[stopped]）就不够也补静音开始。
     */
    fun prime(ring: FloatRing, stopped: Boolean): Boolean {
        if (primed) return true
        val n = primeFrames()
        if (ring.size < n && !stopped) return false
        val real = minOf(n, ring.size)
        ensureScratch(n)
        ring.peek(scratch, real)
        scratch.fill(0f, real * channels, n * channels)
        nativeOutputSeek(handle, scratch, n)
        ring.skip(real)
        consumed += real
        fed = n.toLong()
        primed = true
        return true
    }

    /** 缓冲 [ring] 里的数据最多还能出多少帧（宁可少估）；还没 [prime] 就先试着 prime */
    fun available(ring: FloatRing, stopped: Boolean, limit: Int): Int {
        if (!prime(ring, stopped)) return 0
        val input = ring.size + if (stopped) padRemaining() else 0
        val r = maxOf(rate, targetRate)
        // 倍率在这一块里变一点，延迟里压着的输入也跟着变一点，留些余量
        val room = input - SAFETY_FRAMES - Math.abs(stepPerFrame) * limit * outputLatency
        if (room <= 0) return 0
        return minOf(limit, floor(room / r).toInt(), MAX_INPUT_FRAMES / 2)
    }

    /** 上一首放完、补的静音也喂完了，延迟里的声音都已放出 */
    fun drained(ringSize: Int, stopped: Boolean): Boolean = stopped && ringSize == 0 && padLeft == 0

    private fun padRemaining(): Int {
        if (padLeft < 0) padLeft = Math.ceil(backlog(maxOf(rate, targetRate))).toInt() + SAFETY_FRAMES
        return padLeft
    }

    /** 最多出 [maxFrames] 帧（交错）到 [dst]，返回实际出了多少；取走的输入用 [takeConsumed] 取 */
    fun read(ring: FloatRing, stopped: Boolean, dst: FloatArray, maxFrames: Int): Int {
        val n = minOf(maxFrames, available(ring, stopped, maxFrames))
        if (n <= 0) return 0
        // 这一块里倍率逐帧变化，算出放完之后对应到哪个输入帧
        for (i in 0 until n) {
            inputPos += rate
            if (rate != targetRate) {
                rate += stepPerFrame
                if ((stepPerFrame > 0 && rate > targetRate) || (stepPerFrame < 0 && rate < targetRate)) rate = targetRate
            }
        }
        val wantFed = floor(inputPos + backlog(rate)).toLong()
        val pad = if (stopped) padRemaining() else 0
        val inN = (wantFed - fed).toInt().coerceIn(0, minOf(ring.size + pad, MAX_INPUT_FRAMES))
        val real = minOf(inN, ring.size)
        ensureScratch(inN)
        ring.peek(scratch, real)
        if (inN > real) {
            scratch.fill(0f, real * channels, inN * channels)
            padLeft = (padLeft - (inN - real)).coerceAtLeast(0)
        }
        nativeProcess(handle, scratch, inN, dst, n)
        ring.skip(real)
        consumed += real
        fed += inN
        return n
    }

    private fun ensureScratch(frames: Int) {
        if (scratch.size < frames * channels) scratch = FloatArray(frames * channels)
    }

    fun release() {
        if (handle != 0L) {
            nativeRelease(handle)
            handle = 0L
        }
    }

    companion object {
        /** 一次最多喂多少输入帧（混音块 1024 帧，倍率最多约 1.1） */
        private const val MAX_INPUT_FRAMES = 4096
        private const val SAFETY_FRAMES = 8

        init {
            System.loadLibrary("orpheus_stretch")
        }

        @JvmStatic private external fun nativeCreate(channels: Int, sampleRate: Int, maxFrames: Int): Long

        @JvmStatic private external fun nativeRelease(handle: Long)

        @JvmStatic private external fun nativeInputLatency(handle: Long): Int

        @JvmStatic private external fun nativeOutputLatency(handle: Long): Int

        @JvmStatic private external fun nativeOutputSeek(handle: Long, input: FloatArray, frames: Int)

        @JvmStatic private external fun nativeProcess(handle: Long, input: FloatArray, inFrames: Int, output: FloatArray, outFrames: Int)
    }
}
