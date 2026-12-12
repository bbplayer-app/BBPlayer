package expo.modules.orpheus.mixer

import android.content.Context
import android.media.AudioDeviceInfo
import androidx.media3.common.C
import androidx.media3.common.PlaybackParameters
import androidx.media3.common.util.Clock
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.audio.AudioOutput
import androidx.media3.exoplayer.audio.AudioOutputProvider
import androidx.media3.exoplayer.audio.AudioTrackAudioOutputProvider
import java.nio.ByteBuffer

/** 分析播放器解码出来的 PCM 的去处。在分析播放器的播放线程上调用 */
interface PcmConsumer {
    /**
     * 一段 PCM。
     *
     * @param mediaTimeUs 第一帧的媒体时间，sink 没给时为 [C.TIME_UNSET]
     * @param buffer 只读，调用方不会再用它
     */
    fun onPcm(mediaTimeUs: Long, sampleRate: Int, channels: Int, encoding: Int, buffer: ByteBuffer)

    /** 分析播放器 seek 或换歌，之前收到的数据和接下来的不连续 */
    fun onFlush()
}

/**
 * 给只分析不出声的播放器用的 provider：格式查询照常交给一个 AudioTrack 的 provider，
 * 但输出是 [AnalysisAudioOutput]，数据收下就算播完，播放器会以解码的速度往前跑。
 */
@UnstableApi
class AnalysisOutputProvider(context: Context, private val consumer: PcmConsumer) : AudioOutputProvider {
    private val delegate = AudioTrackAudioOutputProvider.Builder(context.applicationContext).build()

    override fun getFormatSupport(formatConfig: AudioOutputProvider.FormatConfig): AudioOutputProvider.FormatSupport =
        delegate.getFormatSupport(formatConfig)

    override fun getOutputConfig(formatConfig: AudioOutputProvider.FormatConfig): AudioOutputProvider.OutputConfig =
        delegate.getOutputConfig(formatConfig)

    override fun getAudioOutput(config: AudioOutputProvider.OutputConfig): AudioOutput =
        AnalysisAudioOutput(config, consumer)

    override fun addListener(listener: AudioOutputProvider.Listener) = delegate.addListener(listener)

    override fun removeListener(listener: AudioOutputProvider.Listener) = delegate.removeListener(listener)

    override fun setClock(clock: Clock) = delegate.setClock(clock)

    override fun release() = delegate.release()
}

/** 收下数据交给 [PcmConsumer]，播放位置就是已经写进来的长度 */
@UnstableApi
private class AnalysisAudioOutput(
    private val config: AudioOutputProvider.OutputConfig,
    private val consumer: PcmConsumer,
) : AudioOutput, MediaTimedOutput {
    private val rate = config.sampleRate
    private val channels = Integer.bitCount(config.channelMask).coerceAtLeast(1)
    private val frameBytes = channels * bytesPerSample(config.encoding)
    private var writtenFrames = 0L
    private var nextMediaTimeUs = C.TIME_UNSET

    override fun onWriteMediaTime(mediaTimeUs: Long, speed: Float) {
        nextMediaTimeUs = mediaTimeUs
    }

    override fun write(buffer: ByteBuffer, encodedAccessUnitCount: Int, presentationTimeUs: Long): Boolean {
        val bytes = buffer.remaining()
        consumer.onPcm(nextMediaTimeUs, rate, channels, config.encoding, buffer.slice().asReadOnlyBuffer())
        nextMediaTimeUs = C.TIME_UNSET
        writtenFrames += bytes / frameBytes
        buffer.position(buffer.limit())
        return true
    }

    override fun getPositionUs(): Long = (writtenFrames * C.MICROS_PER_SECOND + rate - 1) / rate

    override fun flush() {
        writtenFrames = 0
        nextMediaTimeUs = C.TIME_UNSET
        consumer.onFlush()
    }

    override fun play() = Unit
    override fun pause() = Unit
    override fun stop() = Unit
    override fun release() = Unit
    override fun setVolume(volume: Float) = Unit
    override fun isOffloadedPlayback() = false
    override fun getAudioSessionId() = config.audioSessionId
    override fun getSampleRate() = rate
    override fun getBufferSizeInFrames() = (rate / 4).toLong()
    override fun getPlaybackParameters(): PlaybackParameters = PlaybackParameters.DEFAULT
    override fun isStalled() = false
    override fun addListener(listener: AudioOutput.Listener) = Unit
    override fun removeListener(listener: AudioOutput.Listener) = Unit
    override fun setPlaybackParameters(playbackParameters: PlaybackParameters) = Unit
    override fun setOffloadDelayPadding(delayInFrames: Int, paddingInFrames: Int) = Unit
    override fun setOffloadEndOfStream() = Unit
    override fun attachAuxEffect(effectId: Int) = Unit
    override fun setAuxEffectSendLevel(level: Float) = Unit
    override fun setPreferredDevice(preferredDevice: AudioDeviceInfo?) = Unit

    private companion object {
        fun bytesPerSample(encoding: Int): Int = when (encoding) {
            C.ENCODING_PCM_8BIT -> 1
            C.ENCODING_PCM_16BIT, C.ENCODING_PCM_16BIT_BIG_ENDIAN -> 2
            C.ENCODING_PCM_24BIT, C.ENCODING_PCM_24BIT_BIG_ENDIAN -> 3
            else -> 4
        }
    }
}
