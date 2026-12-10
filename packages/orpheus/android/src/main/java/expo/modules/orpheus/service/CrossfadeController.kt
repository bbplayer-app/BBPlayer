package expo.modules.orpheus.service

import android.os.Handler
import android.os.Looper
import androidx.media3.common.C
import androidx.media3.common.PlaybackException
import androidx.media3.common.PlaybackParameters
import androidx.media3.common.Player
import androidx.media3.common.Timeline
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer
import expo.modules.bbplayernative.telemetry.NativeLog
import expo.modules.orpheus.mixer.OrpheusMixer
import expo.modules.orpheus.telemetry.LogTags
import expo.modules.orpheus.util.GeneralStorage
import kotlin.math.abs

/**
 * 歌曲之间的淡入淡出（crossfade）。
 *
 * 主播放器始终是用户看到的那首歌（通知、歌词、队列都只跟它走）；辅助播放器只负责放上一首的尾巴：
 *
 * 0. 上一首 A 快放完时（[ANALYZE_LEAD_MS]），[TransitionAnalyzer] 分析 A 的结尾和下一首 B 的开头，
 *    [TransitionPlanner] 据此定切点 x 和过渡方式：去掉 A 尾部的静音，交叉放在 A 自然淡出的地方，B 跳过开头的静音；
 *    再按 A 结尾是否渐弱、B 起音快慢，选等功率交叉、A 淡完 B 满音量进、硬切或只淡入 B。
 *    分析没赶上时按固定时长（时长 - 设置的过渡时长）等功率交叉。
 * 1. A 播到切点 x 前几秒，辅助播放器从 x 前一点开始解码 A，它的 deck 只攒数据不出声。
 * 2. 主 deck 放到 x 时，混音器把 A 的声音从主 deck 按采样对齐接到辅助 deck 上（[OrpheusMixer.TransitionListener.onSpliced]）。
 * 3. 主播放器先静音跟着放 A，界面和进度仍是 A；离 B 该进来还有一点时间时（[OrpheusMixer.TransitionListener.onIncomingDue]）
 *    才切到 B。B 按计划的时间进来并淡入，A 在辅助 deck 上淡出，淡完后停掉辅助播放器。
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
    /**
     * ARMED：辅助播放器在预载，等切点。SPLICED：上一首已经交给辅助 deck，主播放器还静音放着上一首，等下一首该进来。
     * SWITCHED：主播放器已经切到下一首（或者过渡被打断不再切），等上一首淡完。
     */
    private enum class State { IDLE, ARMED, SPLICED, SWITCHED }

    private val handler = Handler(Looper.getMainLooper())
    private var state = State.IDLE
    private var auxPlayer: ExoPlayer? = null

    /** 每次过渡一个编号，回调晚到时用它判断是不是当前这次 */
    private var generation = 0

    /** 当前这首已经判断过不做过渡（或者已经做过），换歌或跳转后重新判断 */
    private var decidedFor: Any? = null

    /** 当前这次过渡下一首从哪里开始放 */
    private var nextStartMs = 0L

    /** arm 时排在下一首的歌，过渡方式按它的开头定 */
    private var armedNextId: String? = null

    /** 规划时定好的下一首起点，下一首没变时交接用它 */
    private var plannedNextStartMs: Long? = null

    /** 这次过渡里上一首在辅助播放器上要变到的倍速，1 表示不变速 */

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
        override fun onPlaybackStateChanged(playbackState: Int) {
            if (state != State.IDLE) logPlayerState("main", playbackState)
        }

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

        override fun onTimelineChanged(timeline: Timeline, reason: Int) {
            // 还没拼接时下一首换了：过渡方式是按原来那首的开头定的，取消重新规划（来不及就按 late 跳过）
            if (state != State.ARMED) return
            val p = mainPlayer
            val next = p.nextMediaItemIndex
            val nextId = if (next != C.INDEX_UNSET) p.getMediaItemAt(next).mediaId else null
            if (nextId == armedNextId) return
            interrupt("queue_changed")
            decidedFor = null
        }

        override fun onRepeatModeChanged(repeatMode: Int) {
            if (repeatMode == Player.REPEAT_MODE_ONE && state == State.ARMED) interrupt("repeat_one")
        }

        override fun onPlayerError(error: PlaybackException) {
            interrupt("main_error")
        }
    }

    private val auxListener = object : Player.Listener {
        override fun onPlaybackStateChanged(playbackState: Int) {
            if (state != State.IDLE) logPlayerState("aux", playbackState)
        }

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
        // 下一首的开头通常比结尾先分析完；还没好就按普通开头处理，交接时再取一次起点
        val head = nextItem?.let { TransitionPlanner.head(analyzer.envelope(it.mediaId, TransitionAnalyzer.Kind.HEAD)) }
        val plan = when (analyzer.status(item.mediaId, TransitionAnalyzer.Kind.TAIL)) {
            TransitionAnalyzer.Status.READY ->
                analyzer.envelope(item.mediaId, TransitionAnalyzer.Kind.TAIL)
                    ?.let { TransitionPlanner.plan(it, durationMs, maxFadeMs, head) }
                    ?.let {
                        val tailEnv = analyzer.envelope(item.mediaId, TransitionAnalyzer.Kind.TAIL)
                        val headEnv = nextItem?.let { n -> analyzer.envelope(n.mediaId, TransitionAnalyzer.Kind.HEAD) }
                        TransitionPlanner.alignBeats(it, tailEnv?.beats, headEnv?.beats, tailEnv?.key, headEnv?.key, tailEnv?.vocal)
                    }
                    ?: fixed

            // 分析还在跑，固定切点还没到准备的时候就再等等
            TransitionAnalyzer.Status.PENDING, TransitionAnalyzer.Status.NONE ->
                if (positionMs < fixed.cutMs - PREPARE_LEAD_MS) return else fixed

            TransitionAnalyzer.Status.FAILED -> fixed
        }
        val cutMs = plan.cutMs
        if (positionMs < cutMs - PREPARE_LEAD_MS) return

        decidedFor = key
        val skipReason = when {
            positionMs > cutMs - MIN_PREPARE_LEAD_MS -> "late"
            nextItem == null -> "last_track"
            p.repeatMode == Player.REPEAT_MODE_ONE -> "repeat_one"
            p.playbackParameters.speed != 1f -> "speed"
            cutMs < plan.outTotalMs + MIN_PREPARE_LEAD_MS -> "too_short"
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

            override fun onIncomingDue() {
                handler.post { if (gen == generation) handleIncomingDue() }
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
            outHoldUs = plan.outHoldMs * 1000,
            outFadeUs = plan.outFadeMs * 1000,
            inOffsetUs = plan.inOffsetMs * 1000,
            inFadeUs = plan.inFadeMs * 1000,
            mainPositionUs = positionMs * 1000,
            bassSwapUs = plan.bassSwapMs?.let { it * 1000 } ?: C.TIME_UNSET,
            scheduleByMedia = plan.mode == TransitionPlanner.Mode.BEAT_MIX,
            outRate = plan.auxSpeed,
            echoDelayUs = (plan.echoDelayMs ?: 0L) * 1000,
            outRateRampUs = TEMPO_RAMP_MS * 1000,
        )
        mixer.startTransition(request, listener)?.let { reason ->
            logSkipped(reason, item.mediaId)
            return
        }
        state = State.ARMED
        armedNextId = nextItem?.mediaId
        // 按分析结果定的起点（对拍时必须用这个）；没分析出开头时交接那一刻再取
        plannedNextStartMs = if (plan.source == "analyzed" && head != null) plan.inStartMs else null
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
                "track.title" to item.mediaMetadata.title?.toString(),
                "crossfade.next_id" to nextItem?.mediaId,
                "crossfade.next_title" to nextItem?.mediaMetadata?.title?.toString(),
                "crossfade.cut_ms" to cutMs,
                "crossfade.mode" to plan.mode.name.lowercase(),
                "crossfade.out_hold_ms" to plan.outHoldMs,
                "crossfade.out_fade_ms" to plan.outFadeMs,
                "crossfade.in_offset_ms" to plan.inOffsetMs,
                "crossfade.in_fade_ms" to plan.inFadeMs,
                "crossfade.plan" to plan.source,
                "crossfade.head_shape" to head?.shape?.name?.lowercase(),
                "crossfade.head_attack_ms" to head?.attackMs,
                "crossfade.head_first_second_db" to head?.firstSecondDb?.let { Math.round(it * 10) / 10f },
                "crossfade.audio_end_ms" to plan.audioEndMs,
                "crossfade.natural_fade_ms" to plan.naturalFadeMs,
                "crossfade.beat_align" to (if (plan.beats != null) "aligned" else plan.beatSkip),
                "crossfade.beat_shift_ms" to plan.beats?.shiftMs,
                "crossfade.mix_beats" to plan.mixBeats,
                "crossfade.halved" to plan.halved,
                "crossfade.tail_grid" to plan.tailGrid,
                "crossfade.head_grid" to plan.headGrid,
                "crossfade.tail_density_db" to plan.tailDensityDb?.let { "%.1f".format(it) },
                "crossfade.head_density_db" to plan.headDensityDb?.let { "%.1f".format(it) },
                "crossfade.bass_swap_ms" to plan.bassSwapMs,
                "crossfade.aux_speed" to plan.auxSpeed.takeIf { it != 1.0 }?.let { "%.4f".format(it) },
                "crossfade.echo_delay_ms" to plan.echoDelayMs,
                "crossfade.echo_skip" to plan.echoSkip,
                "crossfade.echo_vocal" to plan.echoVocal?.let { "%.2f".format(it) },
                "crossfade.echo_back_ms" to plan.echoBackMs,
                "crossfade.cost" to plan.cost?.let { "%.2f".format(it) },
                "crossfade.tail_beat_ms" to plan.beats?.tailBeatMs,
                "crossfade.head_beat_ms" to plan.beats?.headBeatMs,
                "track.duration_ms" to durationMs,
                "player.position_ms" to positionMs,
            ) + beatAttrs(item.mediaId, nextItem?.mediaId),
        )
    }

    /** automix 前期只记日志：两首的速度、置信度和速度差（把 2 倍关系当作同一速度） */
    private fun beatAttrs(tailId: String, nextId: String?): Map<String, Any?> {
        val tailEnv = analyzer.envelope(tailId, TransitionAnalyzer.Kind.TAIL)
        val headEnv = nextId?.let { analyzer.envelope(it, TransitionAnalyzer.Kind.HEAD) }
        val tail = tailEnv?.beats
        val head = headEnv?.beats
        val diff = if (tail != null && head != null) {
            listOf(0.5, 1.0, 2.0).minOf { abs(head.bpm * it / tail.bpm - 1) } * 100
        } else {
            null
        }
        return mapOf(
            "crossfade.tail_bpm" to tail?.bpm?.let { "%.2f".format(it) },
            "crossfade.tail_beat_confidence" to tail?.confidence?.let { "%.2f".format(it) },
            "crossfade.tail_percussion" to tail?.grid?.percussion?.let { "%.3f".format(it) },
            "crossfade.tail_downbeat_confidence" to tail?.grid?.structure?.downbeatConfidence?.let { "%.2f".format(it) },
            "crossfade.tail_phrase_confidence" to tail?.grid?.structure?.phraseConfidence?.let { "%.2f".format(it) },
            "crossfade.head_bpm" to head?.bpm?.let { "%.2f".format(it) },
            "crossfade.head_beat_confidence" to head?.confidence?.let { "%.2f".format(it) },
            "crossfade.head_percussion" to head?.grid?.percussion?.let { "%.3f".format(it) },
            "crossfade.head_downbeat_confidence" to head?.grid?.structure?.downbeatConfidence?.let { "%.2f".format(it) },
            "crossfade.head_phrase_confidence" to head?.grid?.structure?.phraseConfidence?.let { "%.2f".format(it) },
            "crossfade.tempo_diff_pct" to diff?.let { "%.2f".format(it) },
            "crossfade.tail_key" to tailEnv?.key?.let { "${it.name} ${it.camelot} %.2f".format(it.confidence) },
            "crossfade.head_key" to headEnv?.key?.let { "${it.name} ${it.camelot} %.2f".format(it.confidence) },
            "crossfade.beat_model" to tail?.grid?.model,
        )
    }

    private fun handleSpliced() {
        if (state != State.ARMED) return
        state = State.SPLICED
        NativeLog.info(LogTags.AUDIO, "crossfade.spliced", emptyMap())
    }

    /**
     * 下一首快该进来了，主播放器这时才切过去：在这之前它一直静音放着上一首，界面、通知和进度都和听到的一致。
     * 下一首比该进来的时间早到就在混音器里等着，到点准时进。
     */
    private fun handleIncomingDue() {
        if (state != State.SPLICED) return
        state = State.SWITCHED
        val p = mainPlayer
        val next = p.nextMediaItemIndex
        isSeekingForCrossfade = true
        try {
            if (next != C.INDEX_UNSET) {
                val nextId = p.getMediaItemAt(next).mediaId
                nextStartMs = plannedNextStartMs.takeIf { nextId == armedNextId }
                    ?: TransitionPlanner.head(analyzer.envelope(nextId, TransitionAnalyzer.Kind.HEAD))?.startMs
                    ?: 0
                // 起点由混音器精确裁剪（精确到帧，对拍要靠它）；主播放器 seek 到前面一点，免得 seek 落点偏后
                mixer.setIncomingStart(nextStartMs * 1000)
                p.seekTo(next, (nextStartMs - INCOMING_PREROLL_MS).coerceAtLeast(0))
            } else {
                // 队列在等待期间变了，没有下一首：主 deck 恢复出声接着放，上一首在辅助 deck 上很快淡出
                mixer.cancelTransition(INTERRUPT_FADE_MS)
            }
        } finally {
            isSeekingForCrossfade = false
        }
        NativeLog.info(
            LogTags.AUDIO,
            "crossfade.started",
            mapOf(
                "player.next_index" to next,
                "crossfade.next_id" to (if (next != C.INDEX_UNSET) p.getMediaItemAt(next).mediaId else null),
                "crossfade.next_start_ms" to nextStartMs,
            ),
        )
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

            State.SPLICED, State.SWITCHED -> {
                // 上一首很快淡完，淡完后混音器回调 onOutgoingFinished 再停辅助播放器。
                // 主播放器还没切歌的话，混音器让它恢复出声，不再切
                state = State.SWITCHED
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

    /** 过渡期间播放器状态变化（诊断卡顿用：缓冲会让对应的 deck 暂停） */
    private fun logPlayerState(player: String, playbackState: Int) {
        NativeLog.info(
            LogTags.AUDIO,
            "crossfade.player_state",
            mapOf(
                "crossfade.player" to player,
                "crossfade.state" to when (playbackState) {
                    Player.STATE_BUFFERING -> "buffering"
                    Player.STATE_READY -> "ready"
                    Player.STATE_ENDED -> "ended"
                    else -> "idle"
                },
                "crossfade.phase" to state.name.lowercase(),
            ),
        )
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

        /** 下一首比起点提前多少开始解码，多出来的由混音器丢掉 */
        const val INCOMING_PREROLL_MS = 200L

        const val INTERRUPT_FADE_MS = 100

        /**
         * 上一首变速（混音器里变速不变调）从接上起连续地变多久；
         * 要比 [TransitionPlanner.TEMPO_RAMP_LEAD_MS] 短，下一首进来前已经稳定
         */
        const val TEMPO_RAMP_MS = 2500L
        const val AUX_ERROR_FADE_MS = 50
    }
}
