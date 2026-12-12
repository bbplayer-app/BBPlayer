package expo.modules.orpheus.service

import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import androidx.media3.common.C
import androidx.media3.common.MediaItem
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
    /** 发给界面的事件（onTransitionChanged），在主线程上调用 */
    private val onEvent: (name: String, body: Map<String, Any?>) -> Unit = { _, _ -> },
    /** 过渡历史（调试页用），为 null 时不记 */
    private val history: TransitionHistory? = null,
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

    /** 当前这次过渡（或计划）是哪两首、怎么过渡，界面显示用 */
    private var shownPlan: TransitionPlanner.Plan? = null
    private var shownFromId: String? = null
    private var shownToId: String? = null
    private var publishedSignature: String? = null

    /** 当前这次过渡的计划和两首歌，记过渡历史用 */
    private var armedPlan: TransitionPlanner.Plan? = null
    private var armedFrom: MediaItem? = null
    private var armedTo: MediaItem? = null

    /** 当前这次过渡已经切到下一首、没有被打断：上一首淡完就算完成 */
    private var completedSwitch = false

    /** 用户对当前这首结尾的选择：skip 不过渡，plain 不对拍 */
    private var userChoice: Pair<TrackKey, String>? = null

    /** 过渡信息，界面打开时先取一次，之后跟着 onTransitionChanged 更新 */
    var transitionInfo: Map<String, Any?> = mapOf("phase" to "idle")
        private set

    /** 主播放器正在因为过渡切到下一首：这次切歌算自然切歌，不算用户操作 */
    var isSeekingForCrossfade = false
        private set

    /**
     * 过渡自己切歌时 seek 到的下标和时间。
     *
     * Media3 的 onPositionDiscontinuity 在 seekTo 返回之后才派发，[isSeekingForCrossfade] 只覆盖得到
     * 同步回调，所以再用目标下标 + 时间窗识别一次，免得把自然切歌当成用户跳转去打断过渡。
     */
    private var ownSeekIndex = C.INDEX_UNSET
    private var ownSeekAtMs = 0L

    private fun durationOf(index: Int): Long {
        if (index == C.INDEX_UNSET) return C.TIME_UNSET
        return runCatching { mainPlayer.currentTimeline.getWindow(index, Timeline.Window()).durationMs }
            .getOrDefault(C.TIME_UNSET)
    }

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
            if (isOwnSwitchSeek(newPosition.mediaItemIndex)) return
            if (reason == Player.DISCONTINUITY_REASON_SEEK ||
                reason == Player.DISCONTINUITY_REASON_SEEK_ADJUSTMENT ||
                reason == Player.DISCONTINUITY_REASON_REMOVE ||
                oldPosition.mediaItemIndex != newPosition.mediaItemIndex
            ) {
                decidedFor = null
                userChoice = null
                ownSeekIndex = C.INDEX_UNSET
                interrupt("seek")
                if (state == State.IDLE) publish("idle")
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
            publish("idle")
        }
    }

    init {
        analyzer.onResult = { _, _ -> poll() }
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
        if (!GeneralStorage.isCrossfadeEnabled()) {
            publish("idle")
            return
        }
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
        val nextDurationMs = durationOf(nextIndex)

        if (positionMs >= durationMs - ANALYZE_LEAD_MS) {
            analyzer.request(item, TransitionAnalyzer.Kind.TAIL, durationMs)
            nextItem?.let { analyzer.request(it, TransitionAnalyzer.Kind.HEAD) }
            analyzer.requestFull(item.mediaId, durationMs)
            nextItem?.let { analyzer.requestFull(it.mediaId, nextDurationMs) }
        }
        val fixed = TransitionPlanner.fixed(durationMs, maxFadeMs)
        val choice = userChoice?.takeIf { it.first == key }?.second
        // 下一首的开头通常比结尾先分析完；还没好就按普通开头处理，交接时再取一次起点
        val headEnv = nextItem?.let { analyzer.headEnvelope(it.mediaId) }
        val head = TransitionPlanner.head(headEnv)
        val tailEnv = analyzer.tailEnvelope(item.mediaId, durationMs)
        val tailStatus = analyzer.status(item.mediaId, TransitionAnalyzer.Kind.TAIL)
        val plan = when {
            tailEnv != null ->
                tailEnv
                    .let { TransitionPlanner.plan(it, durationMs, maxFadeMs, head) }
                    ?.let {
                        // 用户选了普通过渡就不对拍
                        if (choice == Choice.PLAIN) {
                            it.copy(beatSkip = "user")
                        } else {
                            TransitionPlanner.alignBeats(
                                it,
                                tailEnv?.beats,
                                headEnv?.beats,
                                tailEnv?.key,
                                headEnv?.key,
                                tailEnv?.vocal,
                                headEnv?.vocal,
                            )
                        }
                    }
                    ?: fixed

            // 分析还在跑，固定切点还没到准备的时候就再等等
            tailStatus == TransitionAnalyzer.Status.PENDING || tailStatus == TransitionAnalyzer.Status.NONE ->
                if (positionMs < fixed.cutMs - PREPARE_LEAD_MS) return else fixed

            else -> fixed
        }
        val cutMs = plan.cutMs
        // 下一首的开头还在分析：先不发计划，免得界面先画上一首、几秒后再补下一首（还会多一次重排）。
        // 到了该准备的时候就不等了
        val headPending = nextItem != null && headEnv == null &&
            analyzer.status(nextItem.mediaId, TransitionAnalyzer.Kind.HEAD).let { st ->
                st == TransitionAnalyzer.Status.PENDING || st == TransitionAnalyzer.Status.NONE
            }
        if (headPending && positionMs < cutMs - PREPARE_LEAD_MS) return
        if (positionMs < cutMs - PREPARE_LEAD_MS) {
            when {
                choice == Choice.SKIP -> {
                    decidedFor = key
                    logSkipped("user", item.mediaId)
                    record("skipped", "user", plan, item, nextItem)
                    publish("skipped", plan, item.mediaId, nextItem?.mediaId, "user")
                }
                // 节拍网格要了这首的结尾时很早就能定下计划，界面仍然到快放完时才显示
                nextItem == null || p.repeatMode == Player.REPEAT_MODE_ONE ||
                    positionMs < durationMs - ANALYZE_LEAD_MS -> publish("idle")
                else -> publish("planned", plan, item.mediaId, nextItem.mediaId)
            }
            return
        }

        decidedFor = key
        val skipReason = when {
            choice == Choice.SKIP -> "user"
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
            if (nextItem == null || skipReason == "repeat_one") {
                publish("idle")
            } else {
                record("skipped", skipReason, plan, item, nextItem)
                publish("skipped", plan, item.mediaId, nextItem.mediaId, skipReason)
            }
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
                    record("aborted", reason, plan, item, nextItem)
                    finish()
                    publish("skipped", plan, item.mediaId, nextItem?.mediaId, reason)
                }
            }

            override fun onOutgoingFinished(stats: Map<String, Any?>) {
                handler.post {
                    if (gen != generation) return@post
                    val done = completedSwitch
                    // 被打断的在打断时已经记过
                    if (done) record("done", null, plan, item, armedTo ?: nextItem, stats)
                    finish()
                    if (done) publish("done", shownPlan, shownFromId, shownToId) else publish("idle")
                }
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
            washBeforeUs = if (plan.wash) TransitionPlanner.WASH_BEFORE_MS * 1000 else 0,
            washAfterUs = if (plan.wash) TransitionPlanner.WASH_AFTER_MS * 1000 else 0,
            outRateRampUs = TEMPO_RAMP_MS * 1000,
            sourceEndUs = mainPlayer.duration.takeIf { it != C.TIME_UNSET && it > 0 }?.let { it * 1000 } ?: C.TIME_UNSET,
        )
        mixer.startTransition(request, listener)?.let { reason ->
            logSkipped(reason, item.mediaId)
            record("aborted", reason, plan, item, nextItem)
            publish("skipped", plan, item.mediaId, nextItem?.mediaId, reason)
            return
        }
        state = State.ARMED
        completedSwitch = false
        armedPlan = plan
        armedFrom = item
        armedTo = nextItem
        publish("armed", plan, item.mediaId, nextItem?.mediaId)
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
                "crossfade.wash" to plan.wash,
                "crossfade.vocal_clash" to plan.vocalClash?.let { "%.2f".format(it) },
                "crossfade.tail_beat_ms" to plan.beats?.tailBeatMs,
                "crossfade.head_beat_ms" to plan.beats?.headBeatMs,
                "track.duration_ms" to durationMs,
                "player.position_ms" to positionMs,
            ) + beatAttrs(item.mediaId, nextItem?.mediaId, durationMs),
        )
    }

    /** automix 前期只记日志：两首的速度、置信度和速度差（把 2 倍关系当作同一速度） */
    private fun beatAttrs(tailId: String, nextId: String?, tailDurationMs: Long): Map<String, Any?> {
        val tailEnv = analyzer.tailEnvelope(tailId, tailDurationMs)
        val headEnv = nextId?.let { analyzer.headEnvelope(it) }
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
        publish("mixing", shownPlan, shownFromId, shownToId)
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
                armedTo = p.getMediaItemAt(next)
                nextStartMs = plannedNextStartMs.takeIf { nextId == armedNextId }
                    ?: TransitionPlanner.head(analyzer.headEnvelope(nextId))?.startMs
                    ?: 0
                // 起点由混音器精确裁剪（精确到帧，对拍要靠它）；主播放器 seek 到前面一点，免得 seek 落点偏后
                mixer.setIncomingStart(nextStartMs * 1000)
                ownSeekIndex = next
                ownSeekAtMs = SystemClock.elapsedRealtime()
                p.seekTo(next, (nextStartMs - INCOMING_PREROLL_MS).coerceAtLeast(0))
                completedSwitch = true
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
                record("cancelled", reason, armedPlan, armedFrom, armedTo)
                finish()
                publish("idle")
            }

            State.SPLICED, State.SWITCHED -> {
                // 上一首很快淡完，淡完后混音器回调 onOutgoingFinished 再停辅助播放器。
                // 主播放器还没切歌的话，混音器让它恢复出声，不再切
                state = State.SWITCHED
                completedSwitch = false
                mixer.cancelTransition(INTERRUPT_FADE_MS)
                NativeLog.info(LogTags.AUDIO, "crossfade.interrupted", mapOf("crossfade.reason" to reason))
                record("interrupted", reason, armedPlan, armedFrom, armedTo)
                publish("idle")
            }
        }
    }

    /** 收尾：停掉辅助播放器（它的 deck 随之离开混音器） */
    private fun finish() {
        generation++
        state = State.IDLE
        ownSeekIndex = C.INDEX_UNSET
        auxPlayer?.let {
            it.stop()
            it.clearMediaItems()
        }
    }

    /**
     * 这次 discontinuity 是不是过渡自己切到下一首造成的 seek。
     *
     * 时间窗是为了让同一目标下标之后可能再来的 SEEK_ADJUSTMENT 也一起忽略；超出窗口就当作普通跳转。
     */
    private fun isOwnSwitchSeek(index: Int): Boolean {
        if (ownSeekIndex == C.INDEX_UNSET || index != ownSeekIndex) return false
        return SystemClock.elapsedRealtime() - ownSeekAtMs <= OWN_SEEK_WINDOW_MS
    }

    /**
     * 用户对这首结尾的过渡的选择：[Choice.SKIP] 这次不过渡，[Choice.PLAIN] 不对拍、用普通过渡，[Choice.AUTO] 恢复默认。
     * 上一首已经交给辅助 deck 以后不能再改，返回 false。
     */
    fun setUserChoice(choice: String): Boolean {
        if (state == State.SPLICED || state == State.SWITCHED) return false
        val p = mainPlayer
        val item = p.currentMediaItem ?: return false
        val key = TrackKey(p.currentMediaItemIndex, item.mediaId)
        if (state == State.ARMED) {
            mixer.cancelTransition(0)
            NativeLog.info(LogTags.AUDIO, "crossfade.cancelled", mapOf("crossfade.reason" to "user_$choice"))
            record("cancelled", "user_$choice", armedPlan, armedFrom, armedTo)
            finish()
        }
        if (decidedFor == key) decidedFor = null
        userChoice = if (choice == Choice.AUTO) null else key to choice
        publishedSignature = null
        poll()
        return true
    }

    /** 记一条过渡历史：[outcome] 是 done、skipped、aborted、cancelled、interrupted */
    private fun record(
        outcome: String,
        reason: String?,
        plan: TransitionPlanner.Plan?,
        from: MediaItem?,
        to: MediaItem?,
        mixerStats: Map<String, Any?>? = null,
    ) {
        val h = history ?: return
        runCatching {
            val tail = from?.let { analyzer.envelope(it.mediaId, TransitionAnalyzer.Kind.TAIL) }
            val head = to?.let { analyzer.envelope(it.mediaId, TransitionAnalyzer.Kind.HEAD) }
            fun track(item: MediaItem?) = item?.let {
                mapOf(
                    "id" to it.mediaId,
                    "title" to it.mediaMetadata.title?.toString(),
                    "artist" to it.mediaMetadata.artist?.toString(),
                )
            }
            fun key(env: Envelope?) = env?.key?.let {
                mapOf("name" to it.name, "camelot" to it.camelot, "confidence" to it.confidence)
            }
            h.add(
                mapOf(
                    "at" to System.currentTimeMillis(),
                    "outcome" to outcome,
                    "reason" to reason,
                    "from" to track(from),
                    "to" to track(to),
                    "tailStatus" to from?.let { analyzer.status(it.mediaId, TransitionAnalyzer.Kind.TAIL).name.lowercase() },
                    "headStatus" to to?.let { analyzer.status(it.mediaId, TransitionAnalyzer.Kind.HEAD).name.lowercase() },
                    "plan" to plan?.let { TransitionReport.plan(it) },
                    "tailBeats" to TransitionReport.beats(tail?.beats, plan?.halved == "tail" || plan?.halved == "both"),
                    "headBeats" to TransitionReport.beats(head?.beats, plan?.halved == "head" || plan?.halved == "both"),
                    "tailKey" to key(tail),
                    "headKey" to key(head),
                    "mixer" to mixerStats,
                    "userChoice" to userChoice?.second,
                ),
            )
        }.onFailure { NativeLog.warning(LogTags.AUDIO, "crossfade.history_failed", error = it) }
    }

    /** 把过渡信息发给界面；内容没变时不发 */
    private fun publish(
        phase: String,
        plan: TransitionPlanner.Plan? = null,
        fromId: String? = null,
        toId: String? = null,
        skipReason: String? = null,
    ) {
        val signature = "$phase|$fromId|$toId|${plan?.mode}|${plan?.cutMs}|${plan?.inOffsetMs}|${plan?.inStartMs}|" +
            "${plan?.beatSkip}|${plan?.source}|$skipReason|${userChoice?.second}"
        if (signature == publishedSignature) return
        publishedSignature = signature
        shownPlan = plan
        shownFromId = fromId
        shownToId = toId
        val info = HashMap<String, Any?>()
        info["phase"] = phase
        info["fromId"] = fromId
        info["toId"] = toId
        info["skipReason"] = skipReason
        info["userChoice"] = userChoice?.second
        if (plan != null) {
            info["plan"] = TransitionReport.plan(plan)
            val tail = fromId?.let { analyzer.envelope(it, TransitionAnalyzer.Kind.TAIL) }
            val head = toId?.let { analyzer.envelope(it, TransitionAnalyzer.Kind.HEAD) }
            info["tail"] = TransitionReport.envelope(tail)
            info["head"] = TransitionReport.envelope(head)
            info["tailBeats"] = TransitionReport.beats(tail?.beats, plan.halved == "tail" || plan.halved == "both")
            info["headBeats"] = TransitionReport.beats(head?.beats, plan.halved == "head" || plan.halved == "both")
        }
        transitionInfo = info
        onEvent("onTransitionChanged", info)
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

    object Choice {
        const val SKIP = "skip"
        const val PLAIN = "plain"
        const val AUTO = "auto"
    }

    internal companion object {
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

        /** 切到下一首后，这段时间内的 discontinuity 都算这次 seek 的余波 */
        const val OWN_SEEK_WINDOW_MS = 2000L

        const val INTERRUPT_FADE_MS = 100

        /**
         * 上一首变速（混音器里变速不变调）从接上起连续地变多久；
         * 要比 [TransitionPlanner.TEMPO_RAMP_LEAD_MS] 短，下一首进来前已经稳定
         */
        const val TEMPO_RAMP_MS = 2500L
        const val AUX_ERROR_FADE_MS = 50
    }
}
