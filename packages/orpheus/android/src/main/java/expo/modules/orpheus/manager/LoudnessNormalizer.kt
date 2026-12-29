package expo.modules.orpheus.manager

import androidx.media3.common.C
import androidx.media3.common.Format
import androidx.media3.common.Timeline
import androidx.media3.common.audio.AudioProcessor
import androidx.media3.common.audio.BaseAudioProcessor
import androidx.media3.common.util.UnstableApi
import androidx.media3.common.util.Util
import androidx.media3.exoplayer.ForwardingRenderer
import androidx.media3.exoplayer.Renderer
import androidx.media3.exoplayer.RendererConfiguration
import androidx.media3.exoplayer.source.MediaSource
import androidx.media3.exoplayer.source.SampleStream
import expo.modules.bbplayernative.telemetry.NativeLog
import expo.modules.orpheus.telemetry.LogTags
import expo.modules.orpheus.util.GeneralStorage
import expo.modules.orpheus.util.isSegment
import expo.modules.orpheus.util.LoudnessStorage
import expo.modules.orpheus.util.calculateLoudnessGainDb
import expo.modules.orpheus.util.dbToLinear
import java.nio.ByteBuffer

/*
 * 响度均衡直接作用在 PCM 上，不再改 player.volume。
 *
 * 难点是让增益正好在两首歌的分界处切换。无缝切歌时 sink 不会重新 configure，但渲染器开始输出
 * 新流之前一定会先调用 AudioSink.setOutputStreamOffsetUs（MediaCodecAudioRenderer 在处理完旧流最后
 * 一个 buffer 之后，DecoderAudioRenderer 在新流第一个 buffer 之前），接着 handleDiscontinuity。
 * PcmProcessingAudioSink 收到 setOutputStreamOffsetUs 时记下新流，在下一个 buffer 之前 flush 处理器，
 * 处理器在 flush 时切换增益，旧流的每个采样就都用旧增益，新流的每个采样都用新增益。
 *
 * offsetUs 对应哪首歌，要从渲染器的 enable / replaceStream 拿到 MediaPeriodId，再到 Timeline 里查。
 * FfmpegAudioRenderer 是 final 的，所以用 ForwardingRenderer 包一层。
 */

/** 记录每个渲染器流（按 offsetUs 区分）属于哪个 period、是不是杜比音轨，所有调用都在播放线程 */
@UnstableApi
class LoudnessStreamTracker {
    private class StreamInfo(val periodUid: Any, val isDolby: Boolean)

    private val lock = Any()
    private val streams = object : LinkedHashMap<Long, StreamInfo>() {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<Long, StreamInfo>?) = size > MAX_STREAMS
    }

    @Volatile
    private var timeline: Timeline = Timeline.EMPTY

    fun onStream(offsetUs: Long, mediaPeriodId: MediaSource.MediaPeriodId, formats: Array<out Format>) =
        synchronized(lock) {
            val isDolby = formats.any { DolbySupport.isDolbyMimeType(it.sampleMimeType) }
            streams[offsetUs] = StreamInfo(mediaPeriodId.periodUid, isDolby)
        }

    fun onTimeline(timeline: Timeline) {
        this.timeline = timeline
    }

    /** 该流对应的媒体 URI，也就是 LoudnessStorage 的键 */
    fun loudnessKeyFor(offsetUs: Long): String? {
        val periodUid = synchronized(lock) { streams[offsetUs] }?.periodUid ?: return null
        val timeline = timeline
        val periodIndex = timeline.getIndexOfPeriod(periodUid)
        if (periodIndex == C.INDEX_UNSET) return null
        val windowIndex = timeline.getPeriod(periodIndex, Timeline.Period()).windowIndex
        return timeline.getWindow(windowIndex, Timeline.Window()).mediaItem.localConfiguration?.uri?.toString()
    }

    /** 该流对应的歌曲（mediaId）和时长（毫秒，未知时是 [C.TIME_UNSET]），全曲分析用 */
    fun trackFor(offsetUs: Long): Pair<String, Long>? {
        val periodUid = synchronized(lock) { streams[offsetUs] }?.periodUid ?: return null
        val timeline = timeline
        val periodIndex = timeline.getIndexOfPeriod(periodUid)
        if (periodIndex == C.INDEX_UNSET) return null
        val windowIndex = timeline.getPeriod(periodIndex, Timeline.Period()).windowIndex
        val window = timeline.getWindow(windowIndex, Timeline.Window())
        // 片段的时间轴不能写进整曲分析缓存。
        if (window.mediaItem.isSegment) return null
        val mediaId = window.mediaItem.mediaId.takeIf { it.isNotEmpty() } ?: return null
        return mediaId to window.durationMs
    }

    /**
     * 该流是不是杜比音轨。B 站只给一份响度数据，是按 AAC 测的；杜比音轨是另外混的，
     * 实测和这份数据差 -12 到 +3 LU，套用上去会太小声，或者提升后削波，所以杜比音轨不做响度均衡。
     */
    fun isDolby(offsetUs: Long): Boolean = synchronized(lock) { streams[offsetUs]?.isDolby == true }

    private companion object {
        const val MAX_STREAMS = 16
    }
}

/** 把流的起止告诉 [LoudnessStreamTracker]，其余全部原样转发 */
@UnstableApi
class LoudnessTrackingRenderer(
    renderer: Renderer,
    private val tracker: LoudnessStreamTracker,
) : ForwardingRenderer(renderer) {
    // 必须先登记：enable / replaceStream 内部可能立即调用 sink.setOutputStreamOffsetUs
    override fun enable(
        configuration: RendererConfiguration,
        formats: Array<out Format>,
        stream: SampleStream,
        positionUs: Long,
        joining: Boolean,
        mayRenderStartOfStream: Boolean,
        startPositionUs: Long,
        offsetUs: Long,
        mediaPeriodId: MediaSource.MediaPeriodId,
    ) {
        tracker.onStream(offsetUs, mediaPeriodId, formats)
        super.enable(
            configuration,
            formats,
            stream,
            positionUs,
            joining,
            mayRenderStartOfStream,
            startPositionUs,
            offsetUs,
            mediaPeriodId,
        )
    }

    override fun replaceStream(
        formats: Array<out Format>,
        stream: SampleStream,
        startPositionUs: Long,
        offsetUs: Long,
        mediaPeriodId: MediaSource.MediaPeriodId,
    ) {
        tracker.onStream(offsetUs, mediaPeriodId, formats)
        super.replaceStream(formats, stream, startPositionUs, offsetUs, mediaPeriodId)
    }

    override fun setTimeline(timeline: Timeline) {
        tracker.onTimeline(timeline)
        super.setTimeline(timeline)
    }
}

/**
 * 按当前流的响度数据给 PCM 乘增益，输出一律是浮点，不截断。由 [PcmProcessingAudioSink] 在 DefaultAudioSink 之前调用，
 * 超过满刻度的部分交给链尾的 [PcmOutputLimiter]。
 */
@UnstableApi
class LoudnessGainProcessor(
    private val tracker: LoudnessStreamTracker,
    /** false 时只转成浮点，不乘增益 */
    private val applyGain: Boolean = true,
) : BaseAudioProcessor() {
    // 以下字段只在播放线程访问
    private var pendingStreamOffsetUs = C.TIME_UNSET
    private var streamGain = 1f
    private var currentGain = 1f
    private var rampTarget = 1f
    private var rampStep = 0f
    private var rampFramesLeft = 0

    fun onStreamStarted(offsetUs: Long) {
        pendingStreamOffsetUs = offsetUs
    }

    override fun queueInput(inputBuffer: ByteBuffer) {
        val size = inputBuffer.remaining()
        if (size == 0) return
        val encoding = inputAudioFormat.encoding
        val isFloat = encoding == C.ENCODING_PCM_FLOAT
        val sampleSize = Util.getByteDepth(encoding)
        val output = replaceOutputBuffer(size / sampleSize * 4)

        val target = targetGain()
        if (target != rampTarget) startRamp(target)
        if (isFloat && currentGain == 1f && rampFramesLeft == 0) {
            output.put(inputBuffer)
            output.flip()
            return
        }

        val channels = inputAudioFormat.channelCount
        val frameSize = sampleSize * channels
        while (inputBuffer.remaining() >= frameSize) {
            val gain = nextFrameGain()
            for (i in 0 until channels) {
                val sample = readSample(inputBuffer, encoding)
                output.putFloat(sample * gain)
            }
        }
        // 不足一帧的尾巴（正常不会出现）丢掉
        inputBuffer.position(inputBuffer.limit())
        output.flip()
    }

    private fun readSample(buffer: ByteBuffer, encoding: Int): Float = when (encoding) {
        C.ENCODING_PCM_FLOAT -> buffer.getFloat()
        C.ENCODING_PCM_16BIT -> buffer.getShort() / SHORT_SCALE
        // 小端 3 字节，最高字节带符号
        C.ENCODING_PCM_24BIT -> {
            val low = buffer.get().toInt() and 0xFF
            val mid = buffer.get().toInt() and 0xFF
            val high = buffer.get().toInt()
            ((high shl 16) or (mid shl 8) or low) / INT24_SCALE
        }
        else -> buffer.getInt() / INT32_SCALE // ENCODING_PCM_32BIT
    }

    // 整数 PCM 统一转成浮点交给后面的处理器
    override fun onConfigure(inputAudioFormat: AudioProcessor.AudioFormat): AudioProcessor.AudioFormat {
        return when (inputAudioFormat.encoding) {
            C.ENCODING_PCM_16BIT, C.ENCODING_PCM_24BIT, C.ENCODING_PCM_32BIT, C.ENCODING_PCM_FLOAT ->
                AudioProcessor.AudioFormat(
                    inputAudioFormat.sampleRate,
                    inputAudioFormat.channelCount,
                    C.ENCODING_PCM_FLOAT,
                )
            else -> AudioProcessor.AudioFormat.NOT_SET // 其他编码不处理，交给 DefaultAudioSink 自己转换
        }
    }

    override fun onFlush(streamMetadata: AudioProcessor.StreamMetadata) {
        val offsetUs = pendingStreamOffsetUs
        if (offsetUs != C.TIME_UNSET) {
            pendingStreamOffsetUs = C.TIME_UNSET
            streamGain = resolveStreamGain(offsetUs)
        }
        // flush 是不连续点，直接跳到目标值，不需要过渡
        val target = targetGain()
        currentGain = target
        rampTarget = target
        rampFramesLeft = 0
    }

    override fun onReset() {
        // 处理器 reset（停止播放、清空队列）后不再有当前流，调试面板不该再显示上一首的状态
        activeSkippedDolby = false
        activeGainDb = 0.0
        streamGain = 1f
        currentGain = 1f
        rampTarget = 1f
        rampFramesLeft = 0
    }

    private fun targetGain() = if (applyGain && GeneralStorage.isLoudnessNormalizationEnabled()) streamGain else 1f

    /** 播放中途开关均衡时平滑过渡，避免爆音 */
    private fun startRamp(target: Float) {
        val frames = (inputAudioFormat.sampleRate * RAMP_MS / 1000).coerceAtLeast(1)
        rampTarget = target
        rampStep = (target - currentGain) / frames
        rampFramesLeft = frames
    }

    private fun nextFrameGain(): Float {
        if (rampFramesLeft > 0) {
            rampFramesLeft--
            currentGain = if (rampFramesLeft == 0) rampTarget else currentGain + rampStep
        }
        return currentGain
    }

    private fun resolveStreamGain(offsetUs: Long): Float {
        val key = tracker.loudnessKeyFor(offsetUs)
        if (tracker.isDolby(offsetUs)) {
            activeGainDb = 0.0
            activeSkippedDolby = true
            NativeLog.debug(LogTags.LOUDNESS, "audio.loudness.dolby_skipped", mapOf("track.id" to key))
            return 1f
        }
        activeSkippedDolby = false
        val gainDb = key?.let {
            calculateLoudnessGainDb(LoudnessStorage.getLoudnessData(it), LoudnessStorage.getTruePeak(it))
        } ?: 0.0
        activeGainDb = gainDb
        NativeLog.debug(
            LogTags.LOUDNESS,
            "audio.loudness.stream_gain_applied",
            mapOf("track.id" to key, "audio.gain_db" to gainDb),
        )
        return dbToLinear(gainDb)
    }

    companion object {
        private const val RAMP_MS = 50
        private const val SHORT_SCALE = 32768f
        private const val INT24_SCALE = 8388608f
        private const val INT32_SCALE = 2147483648f

        /** 当前流是杜比音轨，没有做响度均衡，给调试面板看 */
        @Volatile
        var activeSkippedDolby = false
            private set

        /** 最近一次切换到的流增益（dB），给调试面板看 */
        @Volatile
        var activeGainDb = 0.0
            private set
    }
}
