package expo.modules.orpheus.mixer

import android.content.Context
import android.media.AudioDeviceInfo
import androidx.media3.common.C
import androidx.media3.common.PlaybackParameters
import androidx.media3.common.util.Clock
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.analytics.PlayerId
import androidx.media3.exoplayer.audio.AudioOutput
import androidx.media3.exoplayer.audio.AudioOutputProvider
import androidx.media3.exoplayer.audio.AudioTrackAudioOutputProvider
import expo.modules.bbplayernative.telemetry.NativeLog
import expo.modules.orpheus.telemetry.LogTags
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.CopyOnWriteArraySet

/**
 * 把多路 sink 的 PCM 混到同一个 AudioTrack 里。
 *
 * 每个 [androidx.media3.exoplayer.audio.OrpheusDefaultAudioSink] 通过 [createDeckProvider] 拿到一个
 * [AudioOutputProvider]，它给 sink 的 [AudioOutput] 是一个虚拟输出（[Deck]）：sink 照常做裁剪、声道映射、
 * 倍速、PTS 和间断处理，最后写进来的浮点 PCM 先进 deck 自己的小环形缓冲，再由混音器逐帧相加后写进唯一的
 * 真实输出（[AudioTrackAudioOutputProvider] 给的 AudioTrack）。
 *
 * 时钟：混音器记录每个 deck 的帧被放到了真实输出的第几帧（[Segment]），deck 的 [Deck.getPositionUs]
 * 用真实输出的播放位置反查出“这个 deck 自己已经播出了多少帧”，sink 再按原来的逻辑换算成媒体时间。
 * 所以进度、歌词、频谱拿到的时间和以前一样，都是喇叭实际放到的位置。
 *
 * 第 0 步只是把输出接管过来，行为保持不变：
 * - 真实输出的生命周期跟着 deck 走：第一个 deck 加入时创建，最后一个 deck 释放时释放。sink 每次 flush 都会
 *   释放输出，所以只有一个 deck 时，每次 seek 依然会换一个新的 AudioTrack，和原来一样。
 * - 只接受浮点 PCM、非 offload、非 tunneling、不用 AudioTrack 倍速的配置。其余情况（直通、杜比等）以及
 *   和当前真实输出参数不一致、或真实输出已经 stop 的 deck，都直接拿一个独立的 AudioTrack（旁路），
 *   等同于没有混音器。
 * - 主 deck（[DeckRole.MAIN]）的音量直接设到真实 AudioTrack 上，响应和原来一样快；辅助 deck 的音量在混音时乘。
 *
 * 所有调用都来自播放线程，这里仍然加锁，防止真实输出的回调线程和播放线程交错。
 */
@UnstableApi
class OrpheusMixer(context: Context) {

    enum class DeckRole {
        /** 主播放器的 deck，音量作为总音量 */
        MAIN,

        /** 辅助 deck（以后做 crossfade 用），音量在混音时生效 */
        AUX,
    }

    private val appContext = context.applicationContext
    private val lock = Any()

    private var outputProvider: AudioTrackAudioOutputProvider? = null
    private var providerRefCount = 0

    private var real: AudioOutput? = null
    private var realConfig: AudioOutputProvider.OutputConfig? = null
    private var realListener: RealOutputListener? = null
    private var realChannels = 0
    private var realStopped = false
    private var realPlaying = false
    private var masterVolume = 1f

    /** 已经混好并排进真实输出的帧数（包括 [pendingOut] 里还没写进去的） */
    private var mixedFrames = 0L
    private val decks = ArrayList<Deck>()

    private var pendingOut: ByteBuffer = EMPTY_BUFFER
    private var mixScratch = FloatArray(0)
    private var pendingWriteException: AudioOutput.WriteException? = null

    /** 给一个 sink 用的 provider。每个 sink 一个，sink 释放时会调用它的 [AudioOutputProvider.release]。 */
    fun createDeckProvider(role: DeckRole): AudioOutputProvider {
        synchronized(lock) {
            providerRefCount++
            return DeckProvider(role)
        }
    }

    private fun sharedProvider(): AudioTrackAudioOutputProvider {
        outputProvider?.let { return it }
        return AudioTrackAudioOutputProvider.Builder(appContext).build().also { outputProvider = it }
    }

    private fun releaseProviderRef() {
        synchronized(lock) {
            providerRefCount--
            if (providerRefCount > 0) return
            providerRefCount = 0
            outputProvider?.release()
            outputProvider = null
        }
    }

    // region 加入与离开

    private fun openOutput(role: DeckRole, config: AudioOutputProvider.OutputConfig): AudioOutput {
        synchronized(lock) {
            val provider = sharedProvider()
            val bypassReason = bypassReason(config)
            if (bypassReason != null) {
                NativeLog.info(
                    LogTags.AUDIO,
                    "mixer.bypass",
                    mapOf(
                        "mixer.reason" to bypassReason,
                        "mixer.role" to role.name,
                        "audio.encoding" to config.encoding,
                        "audio.sample_rate" to config.sampleRate,
                    ),
                )
                return provider.getAudioOutput(config)
            }
            if (real == null) {
                createRealOutput(provider, config)
            }
            val deck = Deck(role, config.sampleRate, realChannels)
            decks.add(deck)
            return deck
        }
    }

    private fun bypassReason(config: AudioOutputProvider.OutputConfig): String? {
        if (config.encoding != C.ENCODING_PCM_FLOAT) return "not_float_pcm"
        if (config.isOffload) return "offload"
        if (config.isTunneling) return "tunneling"
        if (config.usePlaybackParameters) return "output_playback_parameters"
        val current = realConfig ?: return null
        // 第 0 步只让一个 deck 走混音器。两个渲染器的 sink 交接时（换格式），前一个还在放尾巴，后一个
        // 照旧用独立的 AudioTrack，和以前一样。多路同时混音等辅助 deck 接进来再打开
        if (decks.isNotEmpty()) return "busy"
        if (realStopped) return "output_stopped"
        if (current.sampleRate != config.sampleRate ||
            current.channelMask != config.channelMask ||
            current.audioSessionId != config.audioSessionId ||
            current.audioAttributes != config.audioAttributes
        ) {
            return "config_mismatch"
        }
        return null
    }

    private fun createRealOutput(
        provider: AudioTrackAudioOutputProvider,
        config: AudioOutputProvider.OutputConfig,
    ) {
        val output = provider.getAudioOutput(config)
        val listener = RealOutputListener()
        output.addListener(listener)
        output.setVolume(masterVolume)
        real = output
        realConfig = config
        realListener = listener
        realChannels = Integer.bitCount(config.channelMask).coerceAtLeast(1)
        realStopped = false
        realPlaying = false
        mixedFrames = 0
        pendingOut = EMPTY_BUFFER
        pendingWriteException = null
        val chunkSamples = MIX_CHUNK_FRAMES * realChannels
        if (mixScratch.size < chunkSamples) mixScratch = FloatArray(chunkSamples)
    }

    private fun removeDeck(deck: Deck) {
        val output = real
        decks.remove(deck)
        if (decks.isNotEmpty() || output == null) {
            deck.notifyReleased()
            updatePlayState()
            return
        }
        // 最后一个 deck 走了，真实输出跟着释放。deck 的 onReleased 等真实 AudioTrack 释放完再通知，
        // 和 sink 原来等 AudioTrack 释放的时机一致
        realListener?.pendingReleased?.add(deck)
        real = null
        realConfig = null
        realListener = null
        pendingOut = EMPTY_BUFFER
        output.release()
    }

    // endregion

    // region 混音

    /**
     * 把各 deck 缓冲里能混的帧混好写进真实输出，直到真实输出写不下或者没有可混的数据。
     *
     * 正在播放且没 stop 的 deck 是“必须到齐”的：混多少帧取它们缓冲里的最小值，谁没数据就整体等它，
     * 等同于原来 sink 不写数据时 AudioTrack 欠载。已经 stop 的 deck 只是把剩下的数据放完，不足的部分补静音。
     */
    private fun pump() {
        val output = real ?: return
        if (pendingWriteException != null) return
        try {
            while (true) {
                if (pendingOut.hasRemaining()) {
                    output.write(pendingOut, 1, framesToUs(mixedFrames))
                    if (pendingOut.hasRemaining()) break
                }
                if (!mixChunk()) break
            }
        } catch (e: AudioOutput.WriteException) {
            pendingWriteException = e
            NativeLog.warning(
                LogTags.AUDIO,
                "mixer.write_failed",
                mapOf("audio.error_code" to e.errorCode, "audio.recoverable" to e.isRecoverable),
            )
            return
        }
        maybeStopRealOutput(output)
    }

    private fun mixChunk(): Boolean {
        var gatingFrames = Int.MAX_VALUE
        var hasGating = false
        var drainingFrames = 0
        for (deck in decks) {
            if (!deck.playing) continue
            if (deck.stopped) {
                drainingFrames = maxOf(drainingFrames, deck.ring.size)
            } else {
                hasGating = true
                gatingFrames = minOf(gatingFrames, deck.ring.size)
            }
        }
        val frames = minOf(if (hasGating) gatingFrames else drainingFrames, MIX_CHUNK_FRAMES)
        if (frames <= 0) return false

        val samples = frames * realChannels
        val mix = mixScratch
        mix.fill(0f, 0, samples)
        for (deck in decks) {
            if (!deck.playing) continue
            val take = minOf(frames, deck.ring.size)
            if (take == 0) continue
            val gain = if (deck.role == DeckRole.MAIN) 1f else deck.gain
            deck.ring.readAdd(mix, take, gain)
            deck.recordSegment(mixedFrames, take)
        }
        mixedFrames += frames

        val bytes = samples * BYTES_PER_FLOAT
        if (pendingOut.capacity() < bytes) {
            pendingOut = ByteBuffer.allocateDirect(MIX_CHUNK_FRAMES * realChannels * BYTES_PER_FLOAT)
                .order(ByteOrder.nativeOrder())
        }
        pendingOut.clear()
        pendingOut.asFloatBuffer().put(mix, 0, samples)
        pendingOut.limit(bytes)
        return true
    }

    private fun maybeStopRealOutput(output: AudioOutput) {
        if (realStopped || decks.isEmpty() || pendingOut.hasRemaining()) return
        if (decks.any { !it.stopped || it.ring.size > 0 }) return
        realStopped = true
        output.stop()
    }

    private fun updatePlayState() {
        val output = real ?: return
        val shouldPlay = decks.any { it.playing }
        if (shouldPlay == realPlaying) return
        realPlaying = shouldPlay
        if (shouldPlay) output.play() else output.pause()
    }

    private fun framesToUs(frames: Long): Long {
        val rate = realConfig?.sampleRate ?: return 0
        return frames * C.MICROS_PER_SECOND / rate
    }

    // endregion

    private class Segment(val mixStart: Long, val deckStart: Long, var length: Long)

    /** 一路 sink 的虚拟输出 */
    private inner class Deck(
        val role: DeckRole,
        private val sampleRate: Int,
        channels: Int,
    ) : AudioOutput {
        val ring = FloatRing(RING_FRAMES, channels)
        var playing = false
        var stopped = false
        var gain = 1f
        private var released = false
        private val listeners = CopyOnWriteArraySet<AudioOutput.Listener>()

        /** 已经被混进去的本 deck 帧数 */
        private var consumedFrames = 0L
        private val segments = ArrayDeque<Segment>()

        fun recordSegment(mixStart: Long, frames: Int) {
            val last = segments.lastOrNull()
            if (last != null &&
                last.mixStart + last.length == mixStart &&
                last.deckStart + last.length == consumedFrames
            ) {
                last.length += frames
            } else {
                segments.addLast(Segment(mixStart, consumedFrames, frames.toLong()))
            }
            consumedFrames += frames
        }

        fun forEachListener(action: (AudioOutput.Listener) -> Unit) = listeners.forEach(action)

        fun notifyReleased() = listeners.forEach { it.onReleased() }

        override fun write(buffer: ByteBuffer, encodedAccessUnitCount: Int, presentationTimeUs: Long): Boolean {
            synchronized(lock) {
                pendingWriteException?.let {
                    pendingWriteException = null
                    throw it
                }
                // 先把缓冲里已有的推出去腾位置，再收新数据，再推一次
                pump()
                ring.write(buffer)
                pump()
                pendingWriteException?.let {
                    pendingWriteException = null
                    throw it
                }
                return !buffer.hasRemaining()
            }
        }

        override fun getPositionUs(): Long {
            synchronized(lock) {
                val output = real
                if (released || output == null) return 0
                pump()
                val realUs = output.getPositionUs()
                val playedFrames = realUs * sampleRate / C.MICROS_PER_SECOND
                while (segments.size > 1 && segments[1].mixStart <= playedFrames) {
                    segments.removeFirst()
                }
                val segment = segments.firstOrNull() ?: return 0
                return when {
                    playedFrames < segment.mixStart -> deckFramesToUs(segment.deckStart)
                    playedFrames < segment.mixStart + segment.length ->
                        // 在这一段里，deck 帧和真实输出帧是一一对应的，直接平移真实输出的时间，保留它的平滑
                        realUs - deckFramesToUs(segment.mixStart - segment.deckStart)
                    else -> deckFramesToUs(segment.deckStart + segment.length)
                }
            }
        }

        // 向上取整：sink 判断“是否还有没播完的数据”时会把这个时间再换回帧数，向下取整会少一帧，永远播不完
        private fun deckFramesToUs(frames: Long) =
            (frames * C.MICROS_PER_SECOND + sampleRate - 1) / sampleRate

        override fun play() {
            synchronized(lock) {
                if (released) return
                playing = true
                updatePlayState()
                pump()
            }
        }

        override fun pause() {
            synchronized(lock) {
                if (released) return
                playing = false
                updatePlayState()
            }
        }

        override fun stop() {
            synchronized(lock) {
                if (released) return
                stopped = true
                pump()
            }
        }

        override fun flush() {
            synchronized(lock) {
                if (released) return
                ring.clear()
                segments.clear()
                consumedFrames = 0
                stopped = false
                if (decks.size == 1) {
                    real?.flush()
                    mixedFrames = 0
                    pendingOut = EMPTY_BUFFER
                    realStopped = false
                }
            }
        }

        override fun release() {
            synchronized(lock) {
                if (released) return
                released = true
                playing = false
                removeDeck(this)
            }
        }

        override fun setVolume(volume: Float) {
            synchronized(lock) {
                gain = volume
                if (role == DeckRole.MAIN && !released) {
                    masterVolume = volume
                    real?.setVolume(volume)
                }
            }
        }

        override fun isOffloadedPlayback() = false

        override fun getAudioSessionId(): Int = synchronized(lock) {
            real?.audioSessionId ?: C.AUDIO_SESSION_ID_UNSET
        }

        override fun getSampleRate() = sampleRate

        override fun getBufferSizeInFrames(): Long = synchronized(lock) {
            (real?.bufferSizeInFrames ?: 0L) + RING_FRAMES
        }

        override fun getPlaybackParameters(): PlaybackParameters = PlaybackParameters.DEFAULT

        override fun setPlaybackParameters(playbackParameters: PlaybackParameters) {
            // 混音的 deck 不用 AudioTrack 倍速（见 bypassReason），倍速在 sink 里用 Sonic 做
        }

        override fun isStalled(): Boolean = synchronized(lock) { real?.isStalled ?: false }

        override fun addListener(listener: AudioOutput.Listener) {
            listeners.add(listener)
        }

        override fun removeListener(listener: AudioOutput.Listener) {
            listeners.remove(listener)
        }

        override fun setOffloadDelayPadding(delayInFrames: Int, paddingInFrames: Int) = Unit

        override fun setOffloadEndOfStream() = Unit

        override fun setPlayerId(playerId: PlayerId) {
            synchronized(lock) { real?.setPlayerId(playerId) }
        }

        override fun attachAuxEffect(effectId: Int) {
            synchronized(lock) { real?.attachAuxEffect(effectId) }
        }

        override fun setAuxEffectSendLevel(level: Float) {
            synchronized(lock) { real?.setAuxEffectSendLevel(level) }
        }

        override fun setPreferredDevice(preferredDevice: AudioDeviceInfo?) {
            synchronized(lock) { real?.setPreferredDevice(preferredDevice) }
        }
    }

    /** 真实输出的回调转给当前所有 deck */
    private inner class RealOutputListener : AudioOutput.Listener {
        val pendingReleased = ArrayList<Deck>()

        private fun currentDecks(): List<Deck> = synchronized(lock) {
            if (realListener !== this) emptyList() else decks.toList()
        }

        override fun onPositionAdvancing(playoutStartSystemTimeMs: Long) {
            currentDecks().forEach { deck ->
                deck.forEachListener { it.onPositionAdvancing(playoutStartSystemTimeMs) }
            }
        }

        override fun onUnderrun() {
            currentDecks().forEach { deck -> deck.forEachListener { it.onUnderrun() } }
        }

        override fun onReleased() {
            val released = synchronized(lock) { pendingReleased.toList().also { pendingReleased.clear() } }
            released.forEach { it.notifyReleased() }
        }

        override fun onOffloadDataRequest() = Unit

        override fun onOffloadPresentationEnded() = Unit
    }

    private inner class DeckProvider(private val role: DeckRole) : AudioOutputProvider {
        private val listeners = ArrayList<AudioOutputProvider.Listener>()
        private var released = false

        override fun getFormatSupport(
            formatConfig: AudioOutputProvider.FormatConfig,
        ): AudioOutputProvider.FormatSupport = synchronized(lock) {
            sharedProvider().getFormatSupport(formatConfig)
        }

        override fun getOutputConfig(
            formatConfig: AudioOutputProvider.FormatConfig,
        ): AudioOutputProvider.OutputConfig = synchronized(lock) {
            sharedProvider().getOutputConfig(formatConfig)
        }

        override fun getAudioOutput(config: AudioOutputProvider.OutputConfig): AudioOutput =
            openOutput(role, config)

        override fun addListener(listener: AudioOutputProvider.Listener) {
            synchronized(lock) {
                listeners.add(listener)
                sharedProvider().addListener(listener)
            }
        }

        override fun removeListener(listener: AudioOutputProvider.Listener) {
            synchronized(lock) {
                listeners.remove(listener)
                outputProvider?.removeListener(listener)
            }
        }

        override fun setClock(clock: Clock) {
            synchronized(lock) { sharedProvider().setClock(clock) }
        }

        override fun release() {
            synchronized(lock) {
                if (released) return
                released = true
                listeners.forEach { outputProvider?.removeListener(it) }
                listeners.clear()
            }
            releaseProviderRef()
        }
    }

    private companion object {
        /** 每个 deck 自己最多攒多少帧。只在真实输出写满时才会攒，单路播放时基本是空的 */
        const val RING_FRAMES = 4096

        /** 一次混多少帧 */
        const val MIX_CHUNK_FRAMES = 1024

        const val BYTES_PER_FLOAT = 4

        val EMPTY_BUFFER: ByteBuffer = ByteBuffer.allocateDirect(0).order(ByteOrder.nativeOrder())
    }
}

/** 交错浮点 PCM 的环形缓冲，按帧计数 */
internal class FloatRing(private val capacityFrames: Int, private val channels: Int) {
    private val data = FloatArray(capacityFrames * channels)
    private var readFrame = 0

    /** 缓冲里的帧数 */
    var size = 0
        private set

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

    /** 取出 [frames] 帧乘上 [gain] 加到 [dst] 开头 */
    fun readAdd(dst: FloatArray, frames: Int, gain: Float) {
        var dstIndex = 0
        var remaining = frames
        while (remaining > 0) {
            val run = minOf(remaining, capacityFrames - readFrame)
            var srcIndex = readFrame * channels
            val end = srcIndex + run * channels
            if (gain == 1f) {
                while (srcIndex < end) dst[dstIndex++] += data[srcIndex++]
            } else {
                while (srcIndex < end) dst[dstIndex++] += data[srcIndex++] * gain
            }
            readFrame = (readFrame + run) % capacityFrames
            remaining -= run
        }
        size -= frames
    }
}
