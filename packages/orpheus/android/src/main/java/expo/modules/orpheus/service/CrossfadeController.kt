package expo.modules.orpheus.service

import android.os.Handler
import android.os.Looper
import androidx.media3.common.C
import androidx.media3.common.PlaybackException
import androidx.media3.common.PlaybackParameters
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer
import expo.modules.bbplayernative.telemetry.NativeLog
import expo.modules.orpheus.mixer.OrpheusMixer
import expo.modules.orpheus.telemetry.LogTags
import expo.modules.orpheus.util.GeneralStorage

/**
 * 歌曲之间的淡入淡出（crossfade）。
 *
 * 主播放器始终是用户看到的那首歌（通知、歌词、队列都只跟它走）；辅助播放器只负责放上一首的尾巴：
 *
 * 0. 上一首 A 快放完时（[ANALYZE_LEAD_MS]），[TransitionAnalyzer] 分析 A 的结尾和下一首 B 的开头，
 *    [TransitionPlanner] 据此定切点 x 和交叉长度：去掉 A 尾部的静音，交叉放在 A 自然淡出的地方，B 跳过开头的静音。
 *    分析没赶上时按固定时长（时长 - 设置的过渡时长）。
 * 1. A 播到切点 x 前几秒，辅助播放器从 x 前一点开始解码 A，它的 deck 只攒数据不出声。
 * 2. 主 deck 放到 x 时，混音器把 A 的声音从主 deck 按采样对齐接到辅助 deck 上（[OrpheusMixer.TransitionListener.onSpliced]）。
 * 3. 主播放器随即切到下一首 B，B 在混音器里淡入，A 在辅助 deck 上淡出，淡完后停掉辅助播放器。
 *
 * 用户在过渡中跳转、切歌、改倍速时，A 在 100ms 内淡出；暂停时两边一起暂停。
 * 任何一步没准备好都放弃这次过渡，主播放器照常播完，结果和关掉 crossfade 一样。
 *
 * 只在主线程上使用。
 */
@UnstableApi
class CrossfadeController(
    private val mainPlayer: ExoPlayer,
    private val mixer: OrpheusMixer,
    private val auxPlayerFactory: () -> ExoPlayer,
    private val analyzer: TransitionAnalyzer,
    /** 定时停止的时间（System.currentTimeMillis），没开时为 null */
    private val sleepTimerStopAt: () -> Long?,
) {
    private enum class State { IDLE, ARMED, SPLICED }

    private val handler = Handler(Looper.getMainLooper())
    private var state = State.IDLE
    private var auxPlayer: ExoPlayer? = null

    /** 每次过渡一个编号，回调晚到时用它判断是不是当前这次 */
    private var generation = 0

    /** 当前这首已经判断过不做过渡（或者已经做过），换歌或跳转后重新判断 */
    private var decidedFor: Any? = null

    /** 当前这次过渡下一首从哪里开始放 */
    private var nextStartMs = 0L

    /** 主播放器正在因为过渡切到下一首：这次切歌算自然切歌，不算用户操作 */
    var isSeekingForCrossfade = false
        private set

    private val pollRunnable = object : Runnable {
        override fun run() {
            poll()
            handler.postDelayed(this, POLL_INTERVAL_MS)
        }
    }

    private val mainListener = object : Player.Listener {
        override fun onIsPlayingChanged(isPlaying: Boolean) {
            handler.removeCallbacks(pollRunnable)
            if (isPlaying) handler.post(pollRunnable)
        }

        override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) {
            if (state != State.IDLE) auxPlayer?.playWhenReady = playWhenReady
        }

        override fun onPositionDiscontinuity(
            oldPosition: Player.PositionInfo,
            newPosition: Player.PositionInfo,
            reason: Int,
        ) {
            if (isSeekingForCrossfade) return
            if (reason == Player.DISCONTINUITY_REASON_SEEK ||
                reason == Player.DISCONTINUITY_REASON_SEEK_ADJUSTMENT ||
                reason == Player.DISCONTINUITY_REASON_REMOVE ||
                oldPosition.mediaItemIndex != newPosition.mediaItemIndex
            ) {
                decidedFor = null
                interrupt("seek")
            }
        }

        override fun onPlaybackParametersChanged(playbackParameters: PlaybackParameters) {
            if (playbackParameters.speed != 1f) interrupt("speed")
        }

        override fun onRepeatModeChanged(repeatMode: Int) {
            if (repeatMode == Player.REPEAT_MODE_ONE && state == State.ARMED) interrupt("repeat_one")
        }

        override fun onPlayerError(error: PlaybackException) {
            interrupt("main_error")
        }
    }

    private val auxListener = object : Player.Listener {
        override fun onPlayerError(error: PlaybackException) {
            NativeLog.warning(
                LogTags.AUDIO,
                "crossfade.aux_error",
                mapOf("error.code_name" to error.errorCodeName),
                error,
            )
            mixer.cancelTransition(AUX_ERROR_FADE_MS)
            finish()
        }
    }

    init {
        mainPlayer.addListener(mainListener)
        if (mainPlayer.isPlaying) handler.post(pollRunnable)
    }

    fun release() {
        handler.removeCallbacks(pollRunnable)
        mainPlayer.removeListener(mainListener)
        mixer.cancelTransition(0)
        generation++
        state = State.IDLE
        auxPlayer?.let {
            it.removeListener(auxListener)
            it.release()
        }
        auxPlayer = null
        analyzer.release()
    }

    private fun poll() {
        if (state != State.IDLE) return
        if (!GeneralStorage.isCrossfadeEnabled()) return
        val p = mainPlayer
        if (!p.isPlaying) return
        val item = p.currentMediaItem ?: return
        val key = TrackKey(p.currentMediaItemIndex, item.mediaId)
        if (decidedFor == key) return

        val durationMs = p.duration
        if (durationMs == C.TIME_UNSET || durationMs <= 0) return
        val maxFadeMs = GeneralStorage.getCrossfadeDurationMs().toLong()
        val positionMs = p.currentPosition
        val nextIndex = p.nextMediaItemIndex
        val nextItem = if (nextIndex != C.INDEX_UNSET) p.getMediaItemAt(nextIndex) else null

        if (positionMs >= durationMs - ANALYZE_LEAD_MS) {
            analyzer.request(item, TransitionAnalyzer.Kind.TAIL, durationMs)
            nextItem?.let { analyzer.request(it, TransitionAnalyzer.Kind.HEAD) }
        }
        val fixed = TransitionPlanner.fixed(durationMs, maxFadeMs)
        val plan = when (analyzer.status(item.mediaId, TransitionAnalyzer.Kind.TAIL)) {
            TransitionAnalyzer.Status.READY ->
                analyzer.envelope(item.mediaId, TransitionAnalyzer.Kind.TAIL)
                    ?.let { TransitionPlanner.planTail(it, durationMs, maxFadeMs) }
                    ?: fixed

            // 分析还在跑，固定切点还没到准备的时候就再等等
            TransitionAnalyzer.Status.PENDING, TransitionAnalyzer.Status.NONE ->
                if (positionMs < fixed.cutMs - PREPARE_LEAD_MS) return else fixed

            TransitionAnalyzer.Status.FAILED -> fixed
        }
        val cutMs = plan.cutMs
        val fadeMs = plan.fadeMs
        if (positionMs < cutMs - PREPARE_LEAD_MS) return

        decidedFor = key
        val skipReason = when {
            positionMs > cutMs - MIN_PREPARE_LEAD_MS -> "late"
            nextItem == null -> "last_track"
            p.repeatMode == Player.REPEAT_MODE_ONE -> "repeat_one"
            p.playbackParameters.speed != 1f -> "speed"
            cutMs < fadeMs + MIN_PREPARE_LEAD_MS -> "too_short"
            sleepTimerStopAt()?.let { it < System.currentTimeMillis() + (durationMs - positionMs) } == true ->
                "sleep_timer"
            else -> null
        }
        if (skipReason != null) {
            logSkipped(skipReason, item.mediaId)
            return
        }

        val sourceStartMs = (cutMs - PREROLL_MS).coerceAtLeast(0)
        val gen = ++generation
        val listener = object : OrpheusMixer.TransitionListener {
            override fun onSpliced() {
                handler.post { if (gen == generation) handleSpliced() }
            }

            override fun onAborted(reason: String) {
                handler.post {
                    if (gen != generation) return@post
                    logSkipped(reason, item.mediaId)
                    finish()
                }
            }

            override fun onOutgoingFinished() {
                handler.post { if (gen == generation) finish() }
            }
        }
        val request = OrpheusMixer.TransitionRequest(
            sourceStartUs = sourceStartMs * 1000,
            cutUs = cutMs * 1000,
            fadeUs = fadeMs * 1000,
            mainPositionUs = positionMs * 1000,
        )
        mixer.startTransition(request, listener)?.let { reason ->
            logSkipped(reason, item.mediaId)
            return
        }
        state = State.ARMED
        val aux = auxPlayer ?: auxPlayerFactory().also {
            it.addListener(auxListener)
            auxPlayer = it
        }
        aux.setAudioSessionId(p.audioSessionId)
        aux.setMediaItem(item, sourceStartMs)
        aux.playWhenReady = p.playWhenReady
        aux.prepare()
        NativeLog.info(
            LogTags.AUDIO,
            "crossfade.armed",
            mapOf(
                "track.id" to item.mediaId,
                "crossfade.cut_ms" to cutMs,
                "crossfade.fade_ms" to fadeMs,
                "crossfade.plan" to plan.source,
                "crossfade.audio_end_ms" to plan.audioEndMs,
                "crossfade.natural_fade_ms" to plan.naturalFadeMs,
                "track.duration_ms" to durationMs,
                "player.position_ms" to positionMs,
            ),
        )
    }

    private fun handleSpliced() {
        if (state != State.ARMED) return
        state = State.SPLICED
        val p = mainPlayer
        val next = p.nextMediaItemIndex
        isSeekingForCrossfade = true
        try {
            if (next != C.INDEX_UNSET) {
                val nextId = p.getMediaItemAt(next).mediaId
                nextStartMs = TransitionPlanner.headStartMs(analyzer.envelope(nextId, TransitionAnalyzer.Kind.HEAD))
                p.seekTo(next, nextStartMs)
            } else {
                // 队列在等待期间变了，没有下一首：主播放器从原位置接着放，上一首在辅助 deck 上很快淡出
                mixer.cancelTransition(INTERRUPT_FADE_MS)
                p.seekTo(p.currentPosition)
            }
        } finally {
            isSeekingForCrossfade = false
        }
        NativeLog.info(LogTags.AUDIO, "crossfade.started", mapOf("player.next_index" to next, "crossfade.next_start_ms" to nextStartMs))
    }

    /** 用户操作打断过渡 */
    private fun interrupt(reason: String) {
        when (state) {
            State.IDLE -> return
            State.ARMED -> {
                mixer.cancelTransition(0)
                NativeLog.info(LogTags.AUDIO, "crossfade.cancelled", mapOf("crossfade.reason" to reason))
                finish()
            }

            State.SPLICED -> {
                // 上一首很快淡完，淡完后混音器回调 onOutgoingFinished 再停辅助播放器
                mixer.cancelTransition(INTERRUPT_FADE_MS)
                NativeLog.info(LogTags.AUDIO, "crossfade.interrupted", mapOf("crossfade.reason" to reason))
            }
        }
    }

    /** 收尾：停掉辅助播放器（它的 deck 随之离开混音器） */
    private fun finish() {
        generation++
        state = State.IDLE
        auxPlayer?.let {
            it.stop()
            it.clearMediaItems()
        }
    }

    private fun logSkipped(reason: String, mediaId: String) {
        NativeLog.info(
            LogTags.AUDIO,
            "crossfade.skipped",
            mapOf("crossfade.reason" to reason, "track.id" to mediaId),
        )
    }

    private data class TrackKey(val index: Int, val mediaId: String)

    private companion object {
        const val POLL_INTERVAL_MS = 250L

        /** 离结尾多久开始分析这首的结尾和下一首的开头 */
        const val ANALYZE_LEAD_MS = 60_000L

        /** 切点前多久开始准备辅助播放器 */
        const val PREPARE_LEAD_MS = 5000L

        /** 离切点不到这么久就来不及准备了，这首不做过渡 */
        const val MIN_PREPARE_LEAD_MS = 1500L

        /** 辅助播放器从切点前多久开始解码，给对齐留出余量 */
        const val PREROLL_MS = 1000L

        const val INTERRUPT_FADE_MS = 100
        const val AUX_ERROR_FADE_MS = 50
    }
}
