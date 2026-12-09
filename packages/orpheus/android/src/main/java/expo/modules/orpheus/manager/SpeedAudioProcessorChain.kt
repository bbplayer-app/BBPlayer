package expo.modules.orpheus.manager

import androidx.media3.common.PlaybackParameters
import androidx.media3.common.audio.AudioProcessor
import androidx.media3.common.audio.AudioProcessorChain
import androidx.media3.common.audio.SonicAudioProcessor
import androidx.media3.common.util.UnstableApi

/**
 * 只做倍速和变调的处理器链，给 [androidx.media3.exoplayer.audio.OrpheusDefaultAudioSink] 用。
 *
 * 默认的 DefaultAudioProcessorChain 里还有去静音处理器，它只接受 16 位 PCM，浮点输出时 configure 会直接失败。
 * App 不用 skipSilence，所以这里只放 Sonic，它 16 位和浮点都能处理。
 */
@UnstableApi
class SpeedAudioProcessorChain : AudioProcessorChain {
    private val sonic = SonicAudioProcessor()

    override fun getAudioProcessors(): Array<AudioProcessor> = arrayOf(sonic)

    override fun applyPlaybackParameters(playbackParameters: PlaybackParameters): PlaybackParameters {
        sonic.setSpeed(playbackParameters.speed)
        sonic.setPitch(playbackParameters.pitch)
        return playbackParameters
    }

    override fun applySkipSilenceEnabled(skipSilenceEnabled: Boolean): Boolean = false

    override fun getMediaDuration(playoutDuration: Long): Long =
        if (sonic.isActive) sonic.getMediaDuration(playoutDuration) else playoutDuration

    override fun getSkippedOutputFrameCount(): Long = 0
}
