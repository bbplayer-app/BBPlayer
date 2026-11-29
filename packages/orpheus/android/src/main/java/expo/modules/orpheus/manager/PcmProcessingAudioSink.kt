package expo.modules.orpheus.manager

import androidx.media3.common.C
import androidx.media3.common.Format
import androidx.media3.common.MimeTypes
import androidx.media3.common.audio.AudioProcessor
import androidx.media3.common.audio.BaseAudioProcessor
import androidx.media3.common.util.UnstableApi
import androidx.media3.common.util.Util
import androidx.media3.exoplayer.audio.AudioSink
import androidx.media3.exoplayer.audio.ForwardingAudioSink
import expo.modules.bbplayernative.telemetry.NativeLog
import expo.modules.orpheus.telemetry.LogTags
import expo.modules.orpheus.util.GeneralStorage
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.abs
import kotlin.math.exp
import kotlin.math.max
import kotlin.math.roundToInt

/**
 * 在 DefaultAudioSink 之前用浮点做响度均衡和均衡器，最后过一级峰值限制器再转成 16 位。
 *
 * DefaultAudioSink 会先把浮点 PCM 截成 16 位，再交给 setAudioProcessors 里的处理器，解码出来超过满刻度的
 * 采样（AAC 很常见）在那一步就被硬截断了，均衡器提升出来的峰值也只能逐个采样削掉。所以这一层对渲染器
 * 声明可以直接接收浮点，解码器就会输出浮点；这里依次做响度增益、均衡器、限制器并转成 16 位，再交给
 * 里面的 DefaultAudioSink。倍速、去头尾静音照旧在里面做。
 *
 * 三个处理器都是输入一帧输出一帧，这一层不攒数据：处理结果全部交给里面的 sink 之后才告诉渲染器这个
 * buffer 收下了。所以 seek、切歌、播到结尾时这里都不会有剩下的数据。
 * 直通的压缩格式和处理器不支持的 PCM 编码（8 位、大端）不经过这里，原样转发。
 */
@UnstableApi
class PcmProcessingAudioSink(
    sink: AudioSink,
    private val loudness: LoudnessGainProcessor,
    equalizer: EqualizerAudioProcessor,
) : ForwardingAudioSink(sink) {
    private val limiter = PcmOutputLimiter()
    private val processors = arrayOf<AudioProcessor>(loudness, equalizer, limiter)

    // 以下字段只在播放线程访问
    private var processing = false
    private var processorsNeedFlush = false
    private var pendingOutput: ByteBuffer? = null
    private var configuredSinceLastBuffer = false

    override fun configure(inputFormat: Format, specifiedBufferSize: Int, outputChannels: IntArray?) {
        pendingOutput = null
        // 里面的 sink 只播放映射保留的声道、并裁掉编码器延迟，限制器算峰值时也只看这些
        limiter.setPeakChannels(outputChannels)
        limiter.ignorePeaksForFrames(inputFormat.encoderDelay)
        processing = inputFormat.sampleMimeType == MimeTypes.AUDIO_RAW && configureProcessors(inputFormat)
        NativeLog.debug(
            LogTags.LOUDNESS,
            "audio.pcm_processing.sink_configured",
            mapOf(
                "audio.mime" to inputFormat.sampleMimeType,
                "audio.pcm_encoding" to inputFormat.pcmEncoding,
                "audio.processing" to processing,
            ),
        )
        if (!processing) {
            super.configure(inputFormat, specifiedBufferSize, outputChannels)
            return
        }
        // BaseAudioProcessor 要 flush 之后新格式才生效，和 DefaultAudioSink 一样放到下一个 buffer 之前做
        processorsNeedFlush = true
        configuredSinceLastBuffer = true
        val bytesPerSample = Util.getByteDepth(inputFormat.pcmEncoding)
        val outputFormat = inputFormat.buildUpon().setPcmEncoding(C.ENCODING_PCM_16BIT).build()
        val outputBufferSize = if (specifiedBufferSize > 0) specifiedBufferSize / bytesPerSample * 2 else 0
        super.configure(outputFormat, outputBufferSize, outputChannels)
    }

    private fun configureProcessors(inputFormat: Format): Boolean {
        var format = AudioProcessor.AudioFormat(inputFormat)
        for (processor in processors) {
            format = processor.configure(format)
            if (format == AudioProcessor.AudioFormat.NOT_SET) return false
        }
        return format.encoding == C.ENCODING_PCM_16BIT
    }

    override fun handleBuffer(buffer: ByteBuffer, presentationTimeUs: Long, encodedAccessUnitCount: Int): Boolean {
        if (!processing) return super.handleBuffer(buffer, presentationTimeUs, encodedAccessUnitCount)
        // 返回 false 时渲染器会用同一个 buffer 再调用，这时 buffer 已经处理过了，接着交上次的结果
        val output = pendingOutput ?: process(buffer).also { pendingOutput = it }
        if (!super.handleBuffer(output, presentationTimeUs, encodedAccessUnitCount)) return false
        pendingOutput = null
        return true
    }

    private fun process(buffer: ByteBuffer): ByteBuffer {
        configuredSinceLastBuffer = false
        if (processorsNeedFlush) {
            processorsNeedFlush = false
            for (processor in processors) processor.flush(AudioProcessor.StreamMetadata.DEFAULT)
        }
        var data = buffer
        for (processor in processors) {
            processor.queueInput(data)
            data = processor.getOutput()
        }
        return data
    }

    override fun setOutputStreamOffsetUs(outputStreamOffsetUs: Long) {
        super.setOutputStreamOffsetUs(outputStreamOffsetUs)
        // 渲染器只在旧流的 buffer 全部交完之后才切换，所以从下一个 buffer 起就是新流
        loudness.onStreamStarted(outputStreamOffsetUs)
        processorsNeedFlush = true
    }

    override fun flush() {
        super.flush()
        pendingOutput = null
        // configure 之后还没送过数据时里面的 sink 仍会裁编码器延迟；否则是 seek，之后不再裁
        if (!configuredSinceLastBuffer) limiter.ignorePeaksForFrames(0)
        processorsNeedFlush = true
    }

    override fun reset() {
        super.reset()
        pendingOutput = null
        processing = false
        for (processor in processors) processor.reset()
    }

    // 解码器只有在 sink 能直接接收浮点时才输出浮点
    override fun getFormatSupport(format: Format): Int = when {
        rejectsPassthrough(format) -> AudioSink.SINK_FORMAT_UNSUPPORTED
        isFloatPcm(format) -> AudioSink.SINK_FORMAT_SUPPORTED_DIRECTLY
        else -> super.getFormatSupport(format)
    }

    override fun supportsFormat(format: Format): Boolean =
        isFloatPcm(format) || (!rejectsPassthrough(format) && super.supportsFormat(format))

    private fun isFloatPcm(format: Format) =
        format.sampleMimeType == MimeTypes.AUDIO_RAW && format.pcmEncoding == C.ENCODING_PCM_FLOAT

    // 响度归一化或均衡器任一开启时拒绝直通：sink 若接受压缩格式，
    // MediaCodecAudioRenderer 会把压缩数据原样交给 sink，不经过处理器链，响度增益与均衡器都不会生效。
    // 拒绝后渲染器改解码成 PCM；系统无对应解码器时由 FfmpegAudioRenderer 解码。
    //
    // 杜比格式例外：直通是保留全景声最可靠的路，为了响度均衡或均衡器放弃它得不偿失，所以杜比音轨不拒绝直通。
    // 设备能直通时保留全景声、既不做响度均衡也不做均衡器；设备不能直通时（手机扬声器、普通蓝牙耳机多属此类）
    // 由系统解码器解成 PCM，响度均衡与均衡器照常生效。
    //
    // 注意渲染器能力是在选轨时确定的：若当前曲目正以直通方式播放（选轨时响度归一化与均衡器都关闭，
    // 且不是杜比格式），播放中打开均衡器或响度归一化都不会立刻生效，需要换曲后才走 PCM 处理链。
    // 已在 PCM 处理链上的曲目（包括响度归一化已开启时的压缩格式曲目）切换开关立即生效。
    private fun rejectsPassthrough(format: Format) =
        format.sampleMimeType != MimeTypes.AUDIO_RAW &&
            !DolbySupport.isDolbyMimeType(format.sampleMimeType) &&
            (GeneralStorage.isLoudnessNormalizationEnabled() || EqualizerConfigHolder.get().enabled)
}

/**
 * 处理链最后一步：浮点转 16 位，转换前过一级峰值限制器。
 *
 * 某一帧任一声道超过满刻度时，立刻把增益压到刚好不超（不做前瞻，攻击是瞬时的），之后按
 * [LIMITER_RELEASE_MS] 的时间常数慢慢放回 1。和逐个采样削波相比，这样只是短时间整体变小声，波形形状不变。
 *
 * 均衡器开启且关掉了它的“限幅器”开关时不做限制，超过满刻度的采样直接截断。
 * 峰值只看声道映射后实际播放的声道，编码器延迟帧（之后会被里面的 sink 裁掉）不参与。
 * 转 16 位时加 TPDF dither。
 */
@UnstableApi
class PcmOutputLimiter : BaseAudioProcessor() {
    // 以下字段只在播放线程访问
    private var limiterGain = 1f
    private var releaseCoefficient = 0f
    private var frame = FloatArray(0)
    private var ditherState = DITHER_SEED
    private var peakChannels: IntArray? = null
    private var peakChannelsForFormat = IntArray(0)
    private var framesToIgnore = 0

    /** 只用声道映射保留的声道算峰值，null 表示全部声道。在 configure 之前调用 */
    fun setPeakChannels(channels: IntArray?) {
        peakChannels = channels
    }

    /** 接下来这么多帧不参与峰值计算（编码器延迟，之后会被裁掉不播放），flush 不清零 */
    fun ignorePeaksForFrames(frames: Int) {
        framesToIgnore = max(frames, 0)
    }

    override fun onConfigure(inputAudioFormat: AudioProcessor.AudioFormat): AudioProcessor.AudioFormat {
        if (inputAudioFormat.encoding != C.ENCODING_PCM_FLOAT) return AudioProcessor.AudioFormat.NOT_SET
        val releaseFrames = inputAudioFormat.sampleRate * LIMITER_RELEASE_MS / 1000f
        releaseCoefficient = exp(-1f / max(releaseFrames, 1f))
        frame = FloatArray(inputAudioFormat.channelCount)
        val channelCount = inputAudioFormat.channelCount
        peakChannelsForFormat = peakChannels?.filter { it in 0 until channelCount }?.toIntArray()
            ?.takeIf { it.isNotEmpty() }
            ?: IntArray(channelCount) { it }
        return AudioProcessor.AudioFormat(
            inputAudioFormat.sampleRate,
            inputAudioFormat.channelCount,
            C.ENCODING_PCM_16BIT,
        )
    }

    override fun queueInput(inputBuffer: ByteBuffer) {
        val size = inputBuffer.remaining()
        if (size == 0) return
        val output = replaceOutputBuffer(size / 2)
        output.order(ByteOrder.nativeOrder())
        inputBuffer.order(ByteOrder.nativeOrder())
        val limiting = isLimiterEnabled()
        if (!limiting) limiterGain = 1f
        val channels = frame.size
        val frameSize = channels * 4
        while (inputBuffer.remaining() >= frameSize) {
            for (i in 0 until channels) {
                frame[i] = inputBuffer.getFloat().let { if (it.isFinite()) it else 0f }
            }
            // 延迟帧不管限制器开没开都要消耗掉，否则播放中途打开限制器时会跳过可听帧
            val ignorePeak = framesToIgnore > 0
            if (ignorePeak) framesToIgnore--
            val gain = when {
                !limiting -> 1f
                ignorePeak -> limiterGain
                else -> {
                    var peak = 0f
                    for (i in peakChannelsForFormat) peak = max(peak, abs(frame[i]))
                    nextGain(peak)
                }
            }
            for (i in 0 until channels) {
                val scaled = (frame[i] * gain * SHORT_SCALE + tpdfDither()).roundToInt()
                output.putShort(scaled.coerceIn(Short.MIN_VALUE.toInt(), Short.MAX_VALUE.toInt()).toShort())
            }
        }
        // 不足一帧的尾巴（正常不会出现）丢掉
        inputBuffer.position(inputBuffer.limit())
        output.flip()
    }

    /**
     * TPDF dither：两个 [0, 1) 均匀随机数相加再减 1，得到 (-1, 1) LSB 的三角分布噪声。
     * 让重新量化的误差和信号无关，变成很轻的白噪声，而不是跟着信号走的谐波失真。
     */
    private fun tpdfDither(): Float = nextUniform() + nextUniform() - 1f

    // xorshift32，只在播放线程用，不需要 java.util.Random 的同步
    private fun nextUniform(): Float {
        var x = ditherState
        x = x xor (x shl 13)
        x = x xor (x ushr 17)
        x = x xor (x shl 5)
        ditherState = x
        return (x ushr 8) * UNIFORM_SCALE
    }

    private fun nextGain(peak: Float): Float {
        val needed = if (peak > LIMITER_CEILING) LIMITER_CEILING / peak else 1f
        limiterGain = if (needed < limiterGain) {
            needed
        } else {
            val released = 1f - (1f - limiterGain) * releaseCoefficient
            minOf(if (released >= LIMITER_DONE) 1f else released, needed)
        }
        return limiterGain
    }

    private fun isLimiterEnabled(): Boolean {
        val state = EqualizerConfigHolder.get()
        return !state.enabled || state.limiterEnabled
    }

    override fun onFlush(streamMetadata: AudioProcessor.StreamMetadata) {
        limiterGain = 1f
    }

    override fun onReset() {
        limiterGain = 1f
        frame = FloatArray(0)
        peakChannelsForFormat = IntArray(0)
        framesToIgnore = 0
    }

    private companion object {
        const val SHORT_SCALE = 32768f
        const val LIMITER_CEILING = 32767f / 32768f
        const val LIMITER_RELEASE_MS = 100f
        const val LIMITER_DONE = 0.9999f
        const val DITHER_SEED = 0x2545F491
        const val UNIFORM_SCALE = 1f / (1 shl 24)
    }
}
