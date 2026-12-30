package expo.modules.orpheus.mixer

import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.exp
import kotlin.math.sin
import kotlin.math.sqrt

/*
 * 混音的纯 DSP 部分：过渡曲线、低音交换滤波、压中频、功率归一和限幅、环形缓冲。
 * 不依赖 Android / Media3，[OrpheusMixer] 实时用，桌面评测台（automix-lab/bench，仓库外）离线用同一份代码。
 */
/** 线性变速斜坡。单位可用帧或时间，但输入和斜坡必须一致。 */
internal object TempoRamp {
    const val DURATION_MS = 2500L

    fun outputToInput(output: Double, target: Double, ramp: Double): Double {
        if (target == 1.0) return output
        val elapsed = minOf(output, ramp)
        return elapsed + (target - 1) * elapsed * elapsed / (2 * ramp) + (output - elapsed) * target
    }

    fun inputToOutput(input: Double, target: Double, ramp: Double, initial: Double = 1.0): Double {
        if (input <= 0 || initial == target) return input / initial
        val rampInput = ramp * (initial + target) / 2
        if (input >= rampInput) return ramp + (input - rampInput) / target
        // 用有理化的二次方程根，避免变速幅度很小时两数相减丢精度。
        val step = (target - initial) / ramp
        return 2 * input / (initial + sqrt(initial * initial + 2 * step * input))
    }
}

/** 下一首第 [k] 帧的淡入增益：等功率曲线 sin */
internal fun fadeInGain(k: Long, frames: Long): Float =
    if (k >= frames) 1f else sin(PI / 2 * k / frames).toFloat()

/**
 * 一次过渡在“接上后第 k 帧”（输出组采样率）的各条曲线：上一首的保持 + 等功率淡出、
 * 下一首从高频长出来的扫频、换低音那拍前后的低音交叉。
 *
 * 帧号都相对上一首接到辅助 deck 的那一刻；[holdFrames]、[inOffsetFrames]、[bassSwapFrames] 在实时混音里会按
 * 媒体时间微调（[OrpheusMixer] 里的 reschedule），所以是 var。
 */
internal open class TransitionShape(
    var holdFrames: Long,
    val fadeFrames: Long,
    var inOffsetFrames: Long,
    val inFadeFrames: Long,
    /** 接上后第几帧换低音，-1 表示不换 */
    var bassSwapFrames: Long,
    val bassRampFrames: Long,
    /** 回声收尾（ECHO_OUT）的回声间隔，0 表示不用回声 */
    val echoDelayFrames: Long = 0,
    /**
     * 滤波冲刷：下一首进来前 [washBeforeFrames] 帧起，上一首先收低音、再收中频（越来越薄、越来越远），
     * 进来后 [washAfterFrames] 帧收完。两个都是 0 表示不冲刷
     */
    val washBeforeFrames: Long = 0,
    val washAfterFrames: Long = 0,
    /** Beatmix 重叠时对上一首中频做的 vocal duck 增益，1 表示不压 */
    val vocalDuckGain: Float = 1f,
) {
    private val washing get() = washBeforeFrames > 0 || washAfterFrames > 0
    private val washStart get() = (inOffsetFrames - washBeforeFrames).coerceAtLeast(0)
    private val washEnd get() = inOffsetFrames + washAfterFrames

    /**
     * 上一首原声在接上后第 [k] 帧的增益：先保持，再按等功率曲线 cos 淡出。
     * 回声收尾时原声在保持结束后 [ECHO_DRY_FADE_FRAMES_DIVISOR] 分之一秒内很快收掉，后面只剩回声。
     */
    open fun outgoingGain(k: Long): Float {
        val wash = if (washing) (1f - (k - washEnd).toFloat() / WASH_CLOSE_FRAMES).coerceIn(0f, 1f) else 1f
        if (k < holdFrames) return wash
        val f = k - holdFrames
        val len = if (echoDelayFrames > 0) dryFadeFrames else fadeFrames
        if (f >= len) return 0f
        return cos(PI / 2 * f / len).toFloat() * wash
    }

    /** 回声收尾时原声收掉的时长：和回声间隔成比例，大约 20 ms */
    private val dryFadeFrames get() = (echoDelayFrames / ECHO_DRY_FADE_FRAMES_DIVISOR).coerceAtLeast(1)

    /** 上一首整段（原声和回声）都放完了 */
    open fun outgoingEnded(k: Long): Boolean =
        k >= holdFrames + fadeFrames || (washing && k >= washEnd + WASH_CLOSE_FRAMES)

    /** 送进回声的量：原声收掉前的最后一个回声间隔（通常是最后一拍）才送，送的就是那一拍 */
    fun echoSend(k: Long): Float =
        if (echoDelayFrames <= 0 || k < holdFrames - echoDelayFrames) 0f else outgoingGain(k)

    /**
     * 回声返回的增益：保持结束后在 [fadeFrames] 内按 cos 收到 0，保证到点一定结束。
     * 下一首是猛起（几乎不淡入）时，它一进来就在一个回声间隔内把回声压掉：
     * 回声尾巴叠在满音量的第一拍上会顶到限幅，听着也糊
     */
    open fun echoWet(k: Long): Float {
        if (echoDelayFrames <= 0) return 0f
        val duck = if (inFadeFrames * ECHO_DUCK_FADE_DIVISOR <= echoDelayFrames && k > inOffsetFrames) {
            (1f - (k - inOffsetFrames).toFloat() / echoDelayFrames).coerceAtLeast(0f)
        } else {
            1f
        }
        if (k < holdFrames) return duck
        val f = k - holdFrames
        if (f >= fadeFrames) return 0f
        return cos(PI / 2 * f / fadeFrames).toFloat() * duck
    }

    /** 下一首（从 [inOffsetFrames] 起放）第 [k] 帧的淡入增益 */
    fun incomingGain(k: Long): Float = if (k < inOffsetFrames) 0f else fadeInGain(k - inOffsetFrames, inFadeFrames)

    /**
     * 下一首在第 [k] 帧的滤波截止频率：进来时只留 [SWEEP_TOP_HZ] 以上，到换低音前对数地扫到
     * [BASS_SWAP_CUTOFF_HZ]，换低音那拍再把低音放出来。下一首像是从上一首的高频里慢慢长出来。
     */
    fun incomingCutoffHz(k: Long): Double {
        val swapStart = bassSwapFrames - bassRampFrames / 2
        return sweepHz(k, inOffsetFrames, swapStart, SWEEP_TOP_HZ, BASS_SWAP_CUTOFF_HZ)
    }

    /** 上一首在第 [k] 帧的滤波截止频率：换完低音后对数地往上扫到 [SWEEP_TOP_HZ]，淡出时只剩高频 */
    fun outgoingCutoffHz(k: Long): Double {
        val swapEnd = bassSwapFrames + bassRampFrames / 2
        return sweepHz(k, swapEnd, holdFrames + fadeFrames, BASS_SWAP_CUTOFF_HZ, SWEEP_TOP_HZ)
    }

    private fun sweepHz(k: Long, from: Long, to: Long, fromHz: Double, toHz: Double): Double {
        if (to <= from) return if (k < from) fromHz else toHz
        val p = ((k - from).toDouble() / (to - from)).coerceIn(0.0, 1.0)
        return fromHz * Math.pow(toHz / fromHz, p)
    }

    /**
     * 三段隔离（[BandIsolator]）下，下一首第 [k] 帧各段的增益：高频一进来就在，
     * 中频从进来到换低音那拍平滑推满，低音在换低音那拍才放出来。整体淡入另外乘 [incomingGain]
     */
    fun incomingBands(k: Long, dst: FloatArray) {
        if (bassSwapFrames < 0) {
            dst.fill(1f)
            return
        }
        val swapStart = bassSwapFrames - bassRampFrames / 2
        dst[BandIsolator.LOW] = 1f - outgoingLow(k)
        dst[BandIsolator.MID] = smoothRamp(k, inOffsetFrames, swapStart)
        dst[BandIsolator.HIGH] = 1f
    }

    /**
     * 三段隔离下，上一首第 [k] 帧各段的增益：低音在换低音那拍交出去，
     * 中频从换低音起在淡出的前 [OUT_MID_SHARE] 里先收掉，高频跟着整体淡出走到最后
     */
    fun outgoingBands(k: Long, dst: FloatArray) {
        val swapEnd = if (bassSwapFrames >= 0) bassSwapFrames + bassRampFrames / 2 else holdFrames
        val end = holdFrames + fadeFrames
        dst[BandIsolator.LOW] = outgoingLow(k)
        dst[BandIsolator.MID] = 1f - smoothRamp(k, swapEnd, swapEnd + ((end - swapEnd) * OUT_MID_SHARE).toLong())
        dst[BandIsolator.HIGH] = 1f
        dst[BandIsolator.MID] *= vocalDuck(k)
        if (washing) {
            // 像高通从低往高扫：低音先在前 WASH_LOW_SHARE 里收掉，中频从 WASH_MID_FROM 起收到冲刷结束，只剩高频
            val len = washEnd - washStart
            dst[BandIsolator.LOW] *= 1f - smoothRamp(k, washStart, washStart + (len * WASH_LOW_SHARE).toLong())
            dst[BandIsolator.MID] *= 1f - smoothRamp(k, washStart + (len * WASH_MID_FROM).toLong(), washEnd)
        }
    }

    /**
     * Beatmix 重叠窗口内压上一首的中频（人声主体）。窗口从下一首进来开始，到它淡入结束，
     * 两端各留淡入时长的 1/8 做平滑，避免推子跳变。
     */
    private fun vocalDuck(k: Long): Float {
        if (vocalDuckGain >= 0.999f) return 1f
        val start = inOffsetFrames
        val end = inOffsetFrames + inFadeFrames
        if (k <= start || k >= end) return 1f
        val ramp = (inFadeFrames / 8).coerceAtLeast(1)
        val attack = ((k - start).toFloat() / ramp).coerceIn(0f, 1f)
        val release = ((end - k).toFloat() / ramp).coerceIn(0f, 1f)
        val weight = minOf(attack, release)
        return 1f - (1f - vocalDuckGain) * weight
    }

    /** [from] 到 [to] 之间从 0 到 1 的等功率（sin）推子 */
    private fun smoothRamp(k: Long, from: Long, to: Long): Float {
        if (k <= from) return 0f
        if (k >= to) return 1f
        return sin(PI / 2 * (k - from) / (to - from)).toFloat()
    }

    /** 上一首在第 [k] 帧的低音增益：换低音那拍前后 [bassRampFrames] 内从 1 降到 0 */
    fun outgoingLow(k: Long): Float {
        if (bassSwapFrames < 0) return 1f
        val start = bassSwapFrames - bassRampFrames / 2
        return (1f - (k - start).toFloat() / bassRampFrames).coerceIn(0f, 1f)
    }

    companion object {
        /** 低音交换的分频点 */
        const val BASS_SWAP_CUTOFF_HZ = 200.0

        /** 下一首进来时高通的起点、上一首淡出时高通的终点 */
        const val SWEEP_TOP_HZ = 1000.0

        /** 换低音的交叉时长 */
        const val BASS_SWAP_RAMP_US = 60_000L

        /** 三段隔离下，上一首的中频在换低音之后、剩下淡出时间的这个比例内收掉 */
        const val OUT_MID_SHARE = 0.6

        /** 回声收尾时原声收掉的时长 = 回声间隔 / 这个数 */
        const val ECHO_DRY_FADE_FRAMES_DIVISOR = 25L

        /** 下一首淡入短于回声间隔的这么多分之一（猛起、几乎不淡入）时，它一进来就压掉回声 */
        const val ECHO_DUCK_FADE_DIVISOR = 4L

        /** 滤波冲刷：低音在冲刷前这个比例里收掉 */
        const val WASH_LOW_SHARE = 0.4

        /** 滤波冲刷：中频从冲刷的这个位置开始收 */
        const val WASH_MID_FROM = 0.2

        /** 冲刷结束后上一首剩下的高频收掉的帧数（约 30 ms，按 44.1k 算，48k 下略短，听不出差别） */
        const val WASH_CLOSE_FRAMES = 1323L
    }
}

/**
 * 回声收尾用的反馈延迟：每过 [delayFrames] 帧重复一次，每次衰减 [FEEDBACK] 并且越来越暗、越来越薄
 * （进延迟线前过一阶低通 [LP_HZ]，再去掉 [LOW_HZ]～[MID_TOP_HZ] 的中频），像 DJ 在最后一拍上拉一下 echo 再把推子拉下来。
 */
internal class EchoOut(private val channels: Int, rate: Int, private val delayFrames: Int) {
    private val line = FloatArray(delayFrames.coerceAtLeast(1) * channels)
    private var pos = 0
    private val lpA = exp(-2 * PI * LP_HZ / rate).toFloat()
    private val lowA = exp(-2 * PI * LOW_HZ / rate).toFloat()
    private val midA = exp(-2 * PI * MID_TOP_HZ / rate).toFloat()
    private val lp = FloatArray(channels)
    private val low1 = FloatArray(channels)
    private val low2 = FloatArray(channels)
    private val mid1 = FloatArray(channels)
    private val mid2 = FloatArray(channels)

    /**
     * 把 [src]（为空表示没有输入，只放尾巴）按 [send0]→[send1] 送进延迟线，
     * 延迟线的输出按 [wet0]→[wet1] 加到 [mix]。
     */
    fun process(src: FloatArray?, frames: Int, send0: Float, send1: Float, wet0: Float, wet1: Float, mix: FloatArray) {
        if (frames <= 0) return
        val sendStep = (send1 - send0) / frames
        val wetStep = (wet1 - wet0) / frames
        val size = line.size / channels
        for (f in 0 until frames) {
            val send = send0 + sendStep * f
            val wet = (wet0 + wetStep * f) * WET
            val base = pos * channels
            for (c in 0 until channels) {
                val y = line[base + c]
                mix[f * channels + c] += y * wet
                val x = (if (src != null) src[f * channels + c] * send else 0f) + y * FEEDBACK
                lp[c] = (1f - lpA) * x + lpA * lp[c]
                // 只回响低频和高频：人声主要在中频，检测漏判时回声里也基本听不到人声
                low1[c] = (1f - lowA) * lp[c] + lowA * low1[c]
                low2[c] = (1f - lowA) * low1[c] + lowA * low2[c]
                mid1[c] = (1f - midA) * lp[c] + midA * mid1[c]
                mid2[c] = (1f - midA) * mid1[c] + midA * mid2[c]
                line[base + c] = low2[c] + (lp[c] - mid2[c])
            }
            pos = if (pos + 1 == size) 0 else pos + 1
        }
    }

    companion object {
        const val FEEDBACK = 0.55f
        const val WET = 0.8f
        const val LP_HZ = 6000.0
        /** 低频段上限 */
        const val LOW_HZ = 250.0

        /** 高频段下限（中频 [LOW_HZ]～这里不进回声） */
        const val MID_TOP_HZ = 3000.0
    }
}

/**
 * 一路输出的总线处理：两首叠在一起时压一点中频（[MidDip]）、按增益平方和归一功率、再限幅。
 * 每混一块调一次 [process]，状态（限幅增益、滤波器）跨块保留。
 */
internal class MixBus(private val channels: Int, private val rate: Int) {
    private val midDip = MidDip(channels, rate)

    /** 当前限幅增益，1 表示没在压 */
    var limiterGain = 1f
        private set
    private var need = FloatArray(0)

    /** 最近一块：限幅前峰值、压了多少帧、兜底硬限了多少个采样、压中频多少 dB */
    var lastPeak = 0f
        private set
    var lastLimitedFrames = 0
        private set
    var lastClippedSamples = 0
        private set
    var lastDipDb = 0f
        private set

    /**
     * @param outGain 上一首这一块结尾的增益，没有上一首时为 0
     * @param inGain 下一首这一块结尾的增益，没有下一首时为 0
     * @param pow0 各 deck 块首增益平方和；[pow1] 是块尾
     * @param mixedDecks 这一块混进了几路
     * @param stretched 上一首在变速：时间伸缩会让峰值比原曲高出几 dB，只有一路时也要限幅
     */
    fun process(
        mix: FloatArray,
        frames: Int,
        outGain: Float,
        inGain: Float,
        pow0: Float,
        pow1: Float,
        mixedDecks: Int,
        stretched: Boolean = false,
        applyMidDip: Boolean = true,
    ) {
        val dipDb = if (!applyMidDip) 0f else MID_DIP_DB * minOf(1f, minOf(outGain, inGain) / EQUAL_POWER_GAIN)
        midDip.process(mix, frames, dipDb)
        lastDipDb = dipDb
        lastPeak = 0f
        lastLimitedFrames = 0
        lastClippedSamples = 0
        if (mixedDecks > 1 || stretched || limiterGain < 1f) {
            if (mixedDecks > 1) {
                val n0 = 1f / sqrt(maxOf(1f, pow0))
                val n1 = 1f / sqrt(maxOf(1f, pow1))
                if (n0 < 1f || n1 < 1f) applyRamp(mix, frames, n0, n1)
            }
            limit(mix, frames)
        }
    }

    fun reset() {
        limiterGain = 1f
    }

    private fun applyRamp(mix: FloatArray, frames: Int, g0: Float, g1: Float) {
        val step = (g1 - g0) / frames
        var i = 0
        for (f in 0 until frames) {
            val g = g0 + step * f
            for (c in 0 until channels) mix[i++] *= g
        }
    }

    /**
     * 两首叠在一起时的限幅：浮点输出超过 ±1 会在系统混音里被硬削，听起来就是一串毛刺。
     * 先按每帧需要的增益（[LIMIT_CEILING] / 峰值）算出下限，往回推一段起压斜坡（块内前瞻），
     * 往后按 [LIMIT_RELEASE_SEC] 慢慢松开，最后再硬限一次兜底。没超的时候增益是 1，不改变声音。
     */
    private fun limit(mix: FloatArray, frames: Int) {
        if (need.size < frames) need = FloatArray(frames)
        val need = need
        var peak = 0f
        for (f in 0 until frames) {
            var m = 0f
            val base = f * channels
            for (c in 0 until channels) m = maxOf(m, abs(mix[base + c]))
            peak = maxOf(peak, m)
            need[f] = if (m > LIMIT_CEILING) LIMIT_CEILING / m else 1f
        }
        val attack = 1f / (rate * LIMIT_ATTACK_SEC).toFloat()
        val release = 1f / (rate * LIMIT_RELEASE_SEC).toFloat()
        // 往回推：峰值前 attack 时间内就开始压
        for (f in frames - 2 downTo 0) need[f] = minOf(need[f], need[f + 1] + attack)
        var g = limiterGain
        var clipped = 0
        var limited = 0
        var i = 0
        for (f in 0 until frames) {
            // 起压直接跟到 need：块内的斜坡已经由上面往回推做好了；峰值落在块开头时没法提前，
            // 宁可增益跳一下也不让它冲过门限
            g = if (need[f] < g) need[f] else minOf(need[f], g + release, 1f)
            if (g < 1f) limited++
            for (c in 0 until channels) {
                var v = mix[i] * g
                if (v > 1f) { v = 1f; clipped++ } else if (v < -1f) { v = -1f; clipped++ }
                mix[i++] = v
            }
        }
        limiterGain = g
        lastPeak = peak
        lastLimitedFrames = limited
        lastClippedSamples = clipped
    }

    companion object {
        /** 限幅的门限（约 -0.3 dBFS）、起压和松开时间 */
        const val LIMIT_CEILING = 0.966f
        const val LIMIT_ATTACK_SEC = 0.002
        const val LIMIT_RELEASE_SEC = 0.25

        /** 两首都在等功率中点附近时，中频最多压多少 dB */
        const val MID_DIP_DB = 3f

        /** 等功率交叉中点的增益（√½） */
        const val EQUAL_POWER_GAIN = 0.70710677f
    }
}

/** 单声道波形的环形记录，保留最近 [capacity] 帧 */
internal class MonoHistory(private val capacity: Int) {
    private val data = FloatArray(capacity)
    private var next = 0

    var count = 0
        private set

    fun add(value: Float) {
        data[next] = value
        next = (next + 1) % capacity
        if (count < capacity) count++
    }

    /** 按从旧到新的顺序拷出最近 dst.size 帧 */
    fun copyTo(dst: FloatArray) {
        val n = minOf(dst.size, count)
        var src = (next - n + capacity) % capacity
        for (i in 0 until n) {
            dst[i] = data[src]
            src = (src + 1) % capacity
        }
    }
}

/** 交错浮点 PCM 的环形缓冲，按帧计数 */
internal class FloatRing(private val capacityFrames: Int, private val channels: Int) {
    private val data = FloatArray(capacityFrames * channels)
    private var readFrame = 0

    /** 缓冲里的帧数 */
    var size = 0
        private set

    val isFull: Boolean get() = size >= capacityFrames

    /** 还能写进多少帧 */
    val space: Int get() = capacityFrames - size

    fun clear() {
        readFrame = 0
        size = 0
    }

    /** 从 [buffer]（本机字节序的交错浮点）收下尽可能多的整帧，并推进它的 position */
    fun write(buffer: ByteBuffer) {
        val frameBytes = channels * 4
        val frames = minOf(buffer.remaining() / frameBytes, capacityFrames - size)
        if (frames <= 0) return
        val src = buffer.duplicate().order(ByteOrder.nativeOrder()).asFloatBuffer()
        var writeFrame = (readFrame + size) % capacityFrames
        var remaining = frames
        while (remaining > 0) {
            val run = minOf(remaining, capacityFrames - writeFrame)
            src.get(data, writeFrame * channels, run * channels)
            writeFrame = (writeFrame + run) % capacityFrames
            remaining -= run
        }
        size += frames
        buffer.position(buffer.position() + frames * frameBytes)
    }

    /** 收下 [src] 开头 [frames] 帧（交错），调用方保证放得下 */
    fun writeFrames(src: FloatArray, frames: Int) {
        var writeFrame = (readFrame + size) % capacityFrames
        var done = 0
        while (done < frames) {
            val run = minOf(frames - done, capacityFrames - writeFrame)
            System.arraycopy(src, done * channels, data, writeFrame * channels, run * channels)
            writeFrame = (writeFrame + run) % capacityFrames
            done += run
        }
        size += frames
    }

    /** 读指针之后第 [offset] 帧第 [channel] 声道的值 */
    fun at(offset: Int, channel: Int): Float = data[((readFrame + offset) % capacityFrames) * channels + channel]

    /** 读指针之后第 [offset] 帧的各声道平均值 */
    fun monoAt(offset: Int): Float {
        val base = ((readFrame + offset) % capacityFrames) * channels
        var sum = 0f
        for (c in 0 until channels) sum += data[base + c]
        return sum / channels
    }

    /** 把读指针之后 [frames] 帧（交错）复制到 [dst] 开头，不取走 */
    fun peek(dst: FloatArray, frames: Int) {
        val n = minOf(frames, size)
        val first = minOf(n, capacityFrames - readFrame)
        System.arraycopy(data, readFrame * channels, dst, 0, first * channels)
        if (n > first) System.arraycopy(data, 0, dst, first * channels, (n - first) * channels)
    }

    fun skip(frames: Int) {
        val n = minOf(frames, size)
        readFrame = (readFrame + n) % capacityFrames
        size -= n
    }

    /**
     * 取出 [frames] 帧加到 [dst] 开头，增益从 [gainStart] 线性变到 [gainEnd]。
     * [history] 不为空时同时记下取出的原始单声道波形。
     */
    fun readAdd(
        dst: FloatArray,
        frames: Int,
        gainStart: Float,
        gainEnd: Float,
        history: MonoHistory?,
        bass: BassFilter? = null,
        lowStart: Float = 1f,
        lowEnd: Float = 1f,
    ) {
        var dstIndex = 0
        var remaining = frames
        var frameIndex = 0
        val constant = gainStart == gainEnd
        val step = if (frames > 0) (gainEnd - gainStart) / frames else 0f
        val lowStep = if (frames > 0) (lowEnd - lowStart) / frames else 0f
        while (remaining > 0) {
            val run = minOf(remaining, capacityFrames - readFrame)
            var srcIndex = readFrame * channels
            if (bass != null) {
                // 原信号减去被衰减的低频部分：低音增益为 1 时和原信号完全一样
                for (f in 0 until run) {
                    val i = frameIndex + f
                    val gain = gainStart + step * i
                    val cutLow = 1f - (lowStart + lowStep * i)
                    bass.tick()
                    var sum = 0f
                    for (c in 0 until channels) {
                        val v = data[srcIndex++]
                        sum += v
                        val y = v - bass.lowpass(c, v) * cutLow
                        dst[dstIndex++] += y * gain
                    }
                    history?.add(sum / channels)
                }
            } else if (history == null && constant && gainStart == 1f) {
                val end = srcIndex + run * channels
                while (srcIndex < end) dst[dstIndex++] += data[srcIndex++]
            } else {
                for (f in 0 until run) {
                    val gain = if (constant) gainStart else gainStart + step * (frameIndex + f)
                    var sum = 0f
                    for (c in 0 until channels) {
                        val v = data[srcIndex++]
                        sum += v
                        dst[dstIndex++] += v * gain
                    }
                    history?.add(sum / channels)
                }
            }
            frameIndex += run
            readFrame = (readFrame + run) % capacityFrames
            remaining -= run
        }
        size -= frames
    }
}

/**
 * 把 [src] 开头 [frames] 帧（交错）加到 [dst]，增益和低音处理同 [FloatRing.readAdd]。
 */
internal fun addFrames(
    dst: FloatArray,
    src: FloatArray,
    frames: Int,
    channels: Int,
    gainStart: Float,
    gainEnd: Float,
    bass: BassFilter?,
    lowStart: Float,
    lowEnd: Float,
) {
    val step = if (frames > 0) (gainEnd - gainStart) / frames else 0f
    val lowStep = if (frames > 0) (lowEnd - lowStart) / frames else 0f
    var i = 0
    for (f in 0 until frames) {
        val gain = gainStart + step * f
        if (bass != null) {
            val cutLow = 1f - (lowStart + lowStep * f)
            bass.tick()
            for (c in 0 until channels) {
                val v = src[i]
                dst[i] += (v - bass.lowpass(c, v) * cutLow) * gain
                i++
            }
        } else {
            for (c in 0 until channels) {
                dst[i] += src[i] * gain
                i++
            }
        }
    }
}

/**
 * 换低音和扫频用的二阶低通（Butterworth，Q = 0.7071，每声道一份状态），默认截止 [CUTOFF_HZ]。
 * 用法是 x − lowpass(x) * (1 − 低音增益)，增益为 1 时输出就是原信号；增益为 0 时相当于截止频率处的高通。
 *
 * 用的是梯形积分的状态变量滤波器（Simper SVF）而不是直接型 biquad：扫频时系数一直在变，
 * 直接型按块跳系数会在状态里留下不连续，听起来是一串细碎的毛刺；SVF 的状态就是积分器里的电压/电流，
 * 换系数不会突变。截止频率也不按块跳，而是逐采样平滑地追到 [setCutoff] 设的目标。
 */
/**
 * 混好的一块上的中频峰值 EQ（RBJ peaking，[CENTER_HZ]，Q [Q]），压的深度每块更新一次。
 * 深度为 0 时直接跳过；从 0 开始压时清掉状态，避免带进上次的残留。
 */
internal class MidDip(private val channels: Int, private val sampleRate: Int) {
    private val z1 = DoubleArray(channels)
    private val z2 = DoubleArray(channels)
    private var active = false
    private var b0 = 1.0
    private var b1 = 0.0
    private var b2 = 0.0
    private var a1 = 0.0
    private var a2 = 0.0

    /** 把 [buf] 开头 [frames] 帧（交错）按 [depthDb] dB 的凹陷滤一遍 */
    fun process(buf: FloatArray, frames: Int, depthDb: Float) {
        if (depthDb <= 0f) {
            if (!active) return
            // 深度回到 0 的这一块还要滤：峰值 EQ 增益为 0 时传递函数是 1，状态自然衰减掉，不会有台阶
            active = false
        } else if (!active) {
            active = true
            z1.fill(0.0)
            z2.fill(0.0)
        }
        coefficients(maxOf(0f, depthDb).toDouble())
        var i = 0
        for (f in 0 until frames) {
            for (c in 0 until channels) {
                val x = buf[i].toDouble()
                val y = b0 * x + z1[c]
                z1[c] = b1 * x - a1 * y + z2[c]
                z2[c] = b2 * x - a2 * y
                buf[i++] = y.toFloat()
            }
        }
    }

    private fun coefficients(depthDb: Double) {
        val a = Math.pow(10.0, -depthDb / 40)
        val w0 = 2 * PI * CENTER_HZ / sampleRate
        val alpha = sin(w0) / (2 * Q)
        val cosW = cos(w0)
        val a0 = 1 + alpha / a
        b0 = (1 + alpha * a) / a0
        b1 = -2 * cosW / a0
        b2 = (1 - alpha * a) / a0
        a1 = b1
        a2 = (1 - alpha / a) / a0
    }

    private companion object {
        const val CENTER_HZ = 1200.0
        const val Q = 0.6
    }
}

/**
 * DJ 台式三段隔离：Linkwitz–Riley 四阶分频（[LOW_HZ]、[HIGH_HZ]）把信号分成低、中、高三段，各乘自己的增益再加回去。
 * 三段增益都为 1 时输出是原信号过一个全通（幅度不变，只有相位），低段补了一个高分频点的二阶全通，三段相位一致，
 * 推掉一段时不会在分频点附近留下凸起或凹坑。
 *
 * 分频点固定，系数不变，用直接型二阶节就行；增益逐块线性插值。
 */
internal class BandIsolator(private val channels: Int, val rate: Int) {
    private val lowLp = arrayOf(Biquad.lowpass(LOW_HZ, rate), Biquad.lowpass(LOW_HZ, rate))
    private val lowHp = arrayOf(Biquad.highpass(LOW_HZ, rate), Biquad.highpass(LOW_HZ, rate))
    private val midLp = arrayOf(Biquad.lowpass(HIGH_HZ, rate), Biquad.lowpass(HIGH_HZ, rate))
    private val highHp = arrayOf(Biquad.highpass(HIGH_HZ, rate), Biquad.highpass(HIGH_HZ, rate))
    private val lowAp = Biquad.allpass(HIGH_HZ, rate)
    private val filters = listOf(*lowLp, *lowHp, *midLp, *highHp, lowAp)
    private val state = Array(filters.size) { DoubleArray(channels * 2) }
    private val last = floatArrayOf(1f, 1f, 1f)

    /**
     * 把 [buf] 开头 [frames] 帧（交错）原地分段乘增益：每段从上一块结束时的增益线性变到 [gains]
     * （下标 [LOW]、[MID]、[HIGH]）
     */
    fun process(buf: FloatArray, frames: Int, gains: FloatArray) {
        if (frames <= 0) return
        val lo0 = last[LOW]; val mi0 = last[MID]; val hi0 = last[HIGH]
        val dLo = (gains[LOW] - lo0) / frames
        val dMi = (gains[MID] - mi0) / frames
        val dHi = (gains[HIGH] - hi0) / frames
        var i = 0
        for (f in 0 until frames) {
            val gl = lo0 + dLo * f
            val gm = mi0 + dMi * f
            val gh = hi0 + dHi * f
            for (c in 0 until channels) {
                val x = buf[i].toDouble()
                val low = run(lowAp, 8, c, run(lowLp[1], 1, c, run(lowLp[0], 0, c, x)))
                val rest = run(lowHp[1], 3, c, run(lowHp[0], 2, c, x))
                val mid = run(midLp[1], 5, c, run(midLp[0], 4, c, rest))
                val high = run(highHp[1], 7, c, run(highHp[0], 6, c, rest))
                buf[i++] = (low * gl + mid * gm + high * gh).toFloat()
            }
        }
        last[LOW] = gains[LOW]; last[MID] = gains[MID]; last[HIGH] = gains[HIGH]
    }

    /** 接过 [other] 的滤波器状态和当前增益（同一段声音换到另一个 deck 上接着放） */
    fun copyStateFrom(other: BandIsolator) {
        if (other.channels != channels || other.rate != rate) return
        for (i in state.indices) other.state[i].copyInto(state[i])
        other.last.copyInto(last)
    }

    private fun run(q: Biquad, index: Int, c: Int, x: Double): Double {
        val z = state[index]
        val y = q.b0 * x + z[c * 2]
        z[c * 2] = q.b1 * x - q.a1 * y + z[c * 2 + 1]
        z[c * 2 + 1] = q.b2 * x - q.a2 * y
        return y
    }

    /** RBJ 二阶节的归一化系数 */
    private class Biquad(val b0: Double, val b1: Double, val b2: Double, val a1: Double, val a2: Double) {
        companion object {
            private fun make(hz: Double, rate: Int, kind: Int): Biquad {
                val w0 = 2 * PI * hz / rate
                val alpha = sin(w0) / (2 * Q)
                val cw = cos(w0)
                val a0 = 1 + alpha
                return when (kind) {
                    0 -> Biquad((1 - cw) / 2 / a0, (1 - cw) / a0, (1 - cw) / 2 / a0, -2 * cw / a0, (1 - alpha) / a0)
                    1 -> Biquad((1 + cw) / 2 / a0, -(1 + cw) / a0, (1 + cw) / 2 / a0, -2 * cw / a0, (1 - alpha) / a0)
                    else -> Biquad((1 - alpha) / a0, -2 * cw / a0, (1 + alpha) / a0, -2 * cw / a0, (1 - alpha) / a0)
                }
            }

            fun lowpass(hz: Double, rate: Int) = make(hz, rate, 0)
            fun highpass(hz: Double, rate: Int) = make(hz, rate, 1)
            fun allpass(hz: Double, rate: Int) = make(hz, rate, 2)
        }
    }

    companion object {
        const val LOW = 0
        const val MID = 1
        const val HIGH = 2

        /** 低/中、中/高的分频点 */
        const val LOW_HZ = 200.0
        const val HIGH_HZ = 2500.0

        /** Butterworth 二阶节的 Q，两节串起来就是 Linkwitz–Riley 四阶 */
        private const val Q = 0.7071067811865476
    }
}

internal class BassFilter(channels: Int, private val sampleRate: Int) {
    private val ic1 = FloatArray(channels)
    private val ic2 = FloatArray(channels)
    private var g = 0.0
    private var targetG = 0.0
    private var a1 = 0f
    private var a2 = 0f
    private var a3 = 0f

    /** 截止频率每个采样往目标走的比例，约 5ms 的时间常数 */
    private val glide = 1.0 - Math.exp(-1.0 / (sampleRate * GLIDE_SEC))

    init {
        targetG = gain(CUTOFF_HZ)
        g = targetG
        updateCoefficients()
    }

    /** 设截止频率的目标，之后逐采样平滑地追过去，状态保留 */
    fun setCutoff(hz: Double) {
        targetG = gain(hz)
    }

    /** 每帧调一次（所有声道之前），推进截止频率的平滑 */
    fun tick() {
        if (g == targetG) return
        g += (targetG - g) * glide
        if (abs(targetG - g) < 1e-9 * targetG) g = targetG
        updateCoefficients()
    }

    fun lowpass(c: Int, x: Float): Float {
        val v3 = x - ic2[c]
        val v1 = a1 * ic1[c] + a2 * v3
        val v2 = ic2[c] + a2 * ic1[c] + a3 * v3
        ic1[c] = 2 * v1 - ic1[c]
        ic2[c] = 2 * v2 - ic2[c]
        return v2
    }

    private fun gain(hz: Double): Double = Math.tan(PI * hz.coerceAtMost(sampleRate * 0.45) / sampleRate)

    private fun updateCoefficients() {
        val k = 1.0 / Q
        val d = 1.0 / (1.0 + g * (g + k))
        a1 = d.toFloat()
        a2 = (g * d).toFloat()
        a3 = (g * g * d).toFloat()
    }

    private companion object {
        const val CUTOFF_HZ = 200.0
        const val Q = 0.7071
        const val GLIDE_SEC = 0.005
    }
}
