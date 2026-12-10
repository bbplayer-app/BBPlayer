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
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.roundToLong
import kotlin.math.log10
import kotlin.math.sin
import kotlin.math.sqrt

/**
 * 把多路 sink 的 PCM 混到同一个 AudioTrack 里。
 *
 * 每个 [androidx.media3.exoplayer.audio.OrpheusDefaultAudioSink] 通过 [createDeckProvider] 拿到一个
 * [AudioOutputProvider]，它给 sink 的 [AudioOutput] 是一个虚拟输出（[Deck]）：sink 照常做裁剪、声道映射、
 * 倍速、PTS 和间断处理，最后写进来的浮点 PCM 先进 deck 自己的环形缓冲，再由混音器逐帧相加后写进唯一的
 * 真实输出（[AudioTrackAudioOutputProvider] 给的 AudioTrack）。
 *
 * 时钟：混音器记录每个 deck 的帧被放到了真实输出的第几帧（[Segment]），deck 的 [Deck.getPositionUs]
 * 用真实输出的播放位置反查出“这个 deck 自己已经播出了多少帧”，sink 再按原来的逻辑换算成媒体时间。
 * 所以进度、歌词、频谱拿到的时间和以前一样，都是喇叭实际放到的位置。
 *
 * - 真实输出按参数分组（[Output]）：同一组的 deck 采样率、声道一致，逐帧相加后写进这一组的 AudioTrack。
 *   平时只有一组；主 deck 参数和当前组不一致（比如下一首采样率不同）或者当前组已经 stop 时另开一组，
 *   过渡时上一首在旧组里淡出、下一首在新组里淡入，两个 AudioTrack 同时出声。
 * - 每组的生命周期跟着它的 deck 走：第一个 deck 加入时创建，最后一个 deck 释放时释放。sink 每次 flush 都会
 *   释放输出，所以只有一个 deck 时，每次 seek 依然会换一个新的 AudioTrack，和原来一样。
 * - 只接受浮点 PCM、非 offload、非 tunneling、不用 AudioTrack 倍速的配置。其余情况（直通、杜比等）直接拿一个
 *   独立的 AudioTrack（旁路），等同于没有混音器。
 * - 主 deck（[DeckRole.MAIN]）的音量直接设到真实 AudioTrack 上，响应和原来一样快；辅助 deck 的音量在混音时乘。
 *
 * 过渡（crossfade）见 [startTransition]：辅助播放器从切点前一点开始解码同一首歌，混音器在切点把这首歌的
 * 声音从主 deck 无缝接到辅助 deck 上（按采样对齐，见 [align]），之后辅助 deck 淡出，主播放器切到下一首淡入。
 *
 * 所有 deck 的调用来自各自播放器的播放线程，过渡的控制来自主线程，统一用 [lock] 串行。
 */
@UnstableApi
class OrpheusMixer(context: Context) {

    enum class DeckRole {
        /** 主播放器的 deck，音量作为总音量 */
        MAIN,

        /** 辅助播放器的 deck，只用来放过渡时上一首的尾巴，音量在混音时生效 */
        AUX,
    }

    /** 过渡的回调，都在音频线程上、持锁调用，实现里只能 post 出去，不能阻塞或回调混音器 */
    interface TransitionListener {
        /** 上一首已经从主 deck 接到辅助 deck，主 deck 之后静音跟着走，主播放器还停在上一首 */
        fun onSpliced()

        /**
         * 离下一首该进来还有 [INCOMING_LEAD_US]（或者已经过了），主播放器现在该切到下一首了。
         * 切歌前主播放器一直放着上一首（静音），所以界面和进度在等待期间仍然是上一首。
         */
        fun onIncomingDue()

        /** 没能接上（辅助 deck 没准备好、对不齐、主 deck 被换掉等），主 deck 照常播放 */
        fun onAborted(reason: String)

        /** 辅助 deck 已经淡出完（或提前收尾），辅助播放器可以停了 */
        fun onOutgoingFinished()
    }

    /**
     * 一次过渡的参数，时间都是上一首的媒体时间。
     *
     * @param sourceStartUs 辅助播放器从哪里开始解码（seek 的位置）
     * @param cutUs 从哪里开始交给辅助 deck（之后的时间都从这里算起）
     * @param outHoldUs 上一首接过去之后先保持原音量多久
     * @param outFadeUs 上一首保持之后淡出多长（等功率 cos）
     * @param inOffsetUs 下一首在切点之后多久进来；下一首来得早就先等着，来晚了就立刻进
     * @param inFadeUs 下一首淡入多长（等功率 sin），0 表示直接满音量
     * @param mainPositionUs 调用时主播放器的播放位置，用来把主 deck 的帧换算成媒体时间
     * @param bassSwapUs 切点之后多久换低音（上一首的低音切掉、下一首的放出来），TIME_UNSET 表示不换；
     *   在这之前下一首的低音是切掉的
     * @param scheduleByMedia 为 true 时 [outHoldUs]、[inOffsetUs]、[bassSwapUs] 是上一首的媒体时间（相对 [cutUs]），
     *   按辅助 deck 实际写进来的媒体时间换算成帧。上一首在辅助播放器上变速时要用这个，变速什么时候生效都能对准；
     *   [outFadeUs]、[inFadeUs] 仍是实际听到的时长
     * @param outRate 接上之后上一首在混音器里按这个倍率变速（[TimeStretch]，音高不变），1 表示不变。
     *   从接上那一刻起在 [outRateRampUs] 内连续地从 1 变过去。要求 [scheduleByMedia]
     */
    class TransitionRequest(
        val sourceStartUs: Long,
        val cutUs: Long,
        val outHoldUs: Long,
        val outFadeUs: Long,
        val inOffsetUs: Long,
        val inFadeUs: Long,
        val mainPositionUs: Long,
        val bassSwapUs: Long = C.TIME_UNSET,
        val scheduleByMedia: Boolean = false,
        val outRate: Double = 1.0,
        val outRateRampUs: Long = 0,
    )

    private enum class DeckMode {
        /** 正常参与混音 */
        ACTIVE,

        /** 辅助 deck 在等切点：只攒数据不混音 */
        ARMED,

        /** 辅助 deck 接过了上一首，正在淡出 */
        OUTGOING,

        /** 主 deck 在切点之后：静音跟着输出走（除了切点处极短的交叉），进度照常往前，等主播放器切歌把它释放 */
        HELD,

        /** 不再需要的 deck：写进来的数据直接丢掉 */
        DONE,
    }

    private enum class Phase { ARMED, SPLICED }

    private val appContext = context.applicationContext
    private val lock = Any()

    private var outputProvider: AudioTrackAudioOutputProvider? = null
    private var providerRefCount = 0

    /** 所有还活着的输出组。平时只有一个；过渡时下一首参数不同会多出一个，上一首淡完后旧的那个随之释放 */
    private val outputs = ArrayList<Output>()

    /** 新的主 deck 默认加入的输出组（最近一个为主 deck 创建的） */
    private var current: Output? = null
    private var masterVolume = 1f

    private var transition: Transition? = null

    private fun allDecks(): Sequence<Deck> = outputs.asSequence().flatMap { it.decks.asSequence() }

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

    // region 过渡

    /**
     * 准备一次过渡。之后辅助播放器要从 [TransitionRequest.sourceStartUs] 开始播同一首歌，
     * 它的 deck 会先只攒数据；主 deck 放到切点时混音器把两边对齐后接过去，回调 [TransitionListener.onSpliced]。
     *
     * @return null 表示已经准备好，否则是不能做的原因
     */
    fun startTransition(request: TransitionRequest, listener: TransitionListener): String? {
        synchronized(lock) {
            if (transition != null) return "busy"
            val main = currentMainDeck() ?: return "main_not_mixed"
            if (allDecks().any { it.role == DeckRole.AUX && it.mode != DeckMode.DONE }) return "aux_busy"
            val rate = main.rate
            val t = Transition(
                request = request,
                listener = listener,
                mainDeck = main,
                sampleRate = rate,
                mainAnchorFrame = main.playedFrames(),
                holdFrames = usToFrames(request.outHoldUs, rate),
                fadeFrames = usToFrames(request.outFadeUs, rate).coerceAtLeast(1),
                inOffsetFrames = usToFrames(request.inOffsetUs, rate),
                inFadeFrames = usToFrames(request.inFadeUs, rate),
                bassSwapFrames = if (request.bassSwapUs == C.TIME_UNSET) -1 else usToFrames(request.bassSwapUs, rate),
                bassRampFrames = usToFrames(BASS_SWAP_RAMP_US, rate).coerceAtLeast(1),
            )
            main.history = MonoHistory(HISTORY_FRAMES)
            transition = t
            NativeLog.info(
                LogTags.AUDIO,
                "mixer.transition.armed",
                mapOf(
                    "mixer.source_start_ms" to request.sourceStartUs / 1000,
                    "mixer.cut_ms" to request.cutUs / 1000,
                    "mixer.out_hold_ms" to request.outHoldUs / 1000,
                    "mixer.out_fade_ms" to request.outFadeUs / 1000,
                    "mixer.in_offset_ms" to request.inOffsetUs / 1000,
                    "mixer.in_fade_ms" to request.inFadeUs / 1000,
                    "mixer.main_position_ms" to request.mainPositionUs / 1000,
                    "mixer.bass_swap_ms" to request.bassSwapUs.takeIf { it != C.TIME_UNSET }?.let { it / 1000 },
                    "mixer.out_rate" to request.outRate.takeIf { it != 1.0 },
                ),
            )
            return null
        }
    }

    /**
     * 取消当前的过渡。还没接上时直接作废（不回调）；已经接上时让上一首在 [fadeMs] 内淡出，
     * 淡完后照常回调 [TransitionListener.onOutgoingFinished]。
     */
    /**
     * 下一首要从媒体时间 [startUs] 开始（精确到帧）。主播放器 seek 到它之前一点就行，
     * 混音器会把多出来的部分跳过；下一首来晚了，起点跟着往后挪，保证和上一首的相对位置（对拍）不变。
     * 要在主播放器切到下一首之前调用。
     */
    fun setIncomingStart(startUs: Long) {
        synchronized(lock) {
            val t = transition ?: return
            t.inStartUs = startUs
            t.incoming?.trimTargetUs = startUs
        }
    }

    fun cancelTransition(fadeMs: Int) {
        synchronized(lock) {
            val t = transition ?: return
            when (t.phase) {
                Phase.ARMED -> {
                    NativeLog.info(LogTags.AUDIO, "mixer.transition.cancelled", mapOf("mixer.phase" to "armed"))
                    clearTransition(t)
                }

                Phase.SPLICED -> {
                    val outgoing = t.outgoing
                    val quickFrames = usToFrames(fadeMs * 1000L, t.sampleRate).coerceAtLeast(1)
                    restoreHeldMain(t, quickFrames)
                    if (outgoing == null || !outgoing.playing) {
                        finishOutgoing(t, "cancelled")
                        return
                    }
                    if (t.quickFadeFrames > 0) return
                    t.quickFadeFrom = t.outgoingGain(t.outgoingPos)
                    t.quickFadeStart = t.outgoingPos
                    t.quickFadeFrames = quickFrames
                    // 用户已经离开了这次过渡，正在淡入的下一首直接给满音量
                    t.incoming?.let { it.fadeInFrames = 0 }
                    t.incomingClosed = true
                    NativeLog.info(
                        LogTags.AUDIO,
                        "mixer.transition.cancelled",
                        mapOf("mixer.phase" to "spliced", "mixer.fade_ms" to fadeMs),
                    )
                }
            }
        }
    }

    private fun currentMainDeck(): Deck? =
        current?.decks?.lastOrNull { it.role == DeckRole.MAIN && it.mode == DeckMode.ACTIVE && !it.stopped }

    private fun clearTransition(t: Transition) {
        if (transition !== t) return
        transition = null
        t.releaseStretcher()
        t.mainDeck.history = null
        allDecks().forEach { if (it.role == DeckRole.AUX && it.mode == DeckMode.ARMED) it.retire() }
        updatePlayStates()
    }

    private fun abortTransition(t: Transition, reason: String, fields: Map<String, Any?> = emptyMap()) {
        NativeLog.info(LogTags.AUDIO, "mixer.transition.aborted", fields + ("mixer.reason" to reason))
        clearTransition(t)
        t.listener.onAborted(reason)
    }

    /**
     * 过渡等切点时每混一块之前调用一次。
     *
     * @return 这一块最多能混多少帧（主 deck 不能越过切点），不受限制时返回 Int.MAX_VALUE
     */
    private fun checkArmed(t: Transition): Int {
        val main = t.mainDeck
        if (main.mode != DeckMode.ACTIVE || main.released) {
            abortTransition(t, "main_changed")
            return Int.MAX_VALUE
        }
        val headUs = t.mainFrameToUs(main.readIndex)
        if (headUs < t.request.cutUs) {
            val toCut = usToFrames(t.request.cutUs - headUs, t.sampleRate)
            return toCut.coerceIn(1L, Int.MAX_VALUE.toLong()).toInt()
        }
        if (headUs > t.request.cutUs + SPLICE_DEADLINE_US) {
            abortTransition(t, "aux_not_ready")
            return Int.MAX_VALUE
        }
        val aux = main.out.decks.firstOrNull { it.role == DeckRole.AUX && it.mode == DeckMode.ARMED }
            ?: return Int.MAX_VALUE
        when (val result = align(t, main, aux, headUs)) {
            AlignResult.NotReady -> Unit
            is AlignResult.Failed -> abortTransition(t, result.reason, result.fields)
            is AlignResult.Found -> splice(t, main, aux, result)
        }
        return Int.MAX_VALUE
    }

    private sealed class AlignResult {
        object NotReady : AlignResult()
        class Failed(val reason: String, val fields: Map<String, Any?> = emptyMap()) : AlignResult()
        class Found(val auxIndex: Long, val error: Double, val offsetFrames: Long) : AlignResult()
    }

    /**
     * 在辅助 deck 攒的数据里找到和主 deck 下一帧对应的位置。
     *
     * 两个播放器各自 seek、各自的流偏移和解码器延迟，时间戳只能大致对上（几十毫秒内），所以用主 deck 刚播出的
     * 一段波形，在预期位置附近的辅助 deck 数据里找最像的那一段：先在低通后的稀疏点上粗找，再在全采样上细找。
     * 两边是同一首歌同样的处理，对上时误差接近 0。安静段落直接按预期位置接，听不出差别。
     */
    private fun align(t: Transition, main: Deck, aux: Deck, headUs: Long): AlignResult {
        val history = main.history ?: return AlignResult.Failed("no_history")
        if (history.count < HISTORY_FRAMES) return AlignResult.Failed("short_history")
        val rate = t.sampleRate
        val window = usToFrames(ALIGN_WINDOW_US, rate)
        // 优先用 sink 给的时间找辅助 deck 上的对应帧；没有时退回「seek 位置 + 帧数」
        val ptsExpected = aux.mediaUsToFrame(headUs)
        val expected = ptsExpected ?: usToFrames(headUs - t.request.sourceStartUs, rate)
        t.timeSource = if (ptsExpected != null && main.frameToMediaUs(main.readIndex) != null) "pts" else "estimate"
        val auxBase = aux.readIndex
        val auxEnd = auxBase + aux.ring.size
        val lo = maxOf(expected - window, auxBase + HISTORY_FRAMES)
        val hi = expected + window
        if (hi > auxEnd) {
            return if (aux.ring.isFull || aux.ended) {
                AlignResult.Failed("aux_out_of_range", mapOf("mixer.expected" to expected, "mixer.aux_end" to auxEnd))
            } else {
                AlignResult.NotReady
            }
        }
        if (lo > hi) {
            return AlignResult.Failed("aux_out_of_range", mapOf("mixer.expected" to expected, "mixer.aux_base" to auxBase))
        }

        val template = FloatArray(HISTORY_FRAMES)
        history.copyTo(template)
        var energy = 0.0
        for (v in template) energy += v * v
        if (energy < HISTORY_FRAMES * SILENCE_POWER) {
            return AlignResult.Found(expected.coerceIn(lo, hi), 0.0, expected.coerceIn(lo, hi) - expected)
        }

        // 辅助 deck 在 [lo - L, hi) 这一段的单声道数据
        val start = lo - HISTORY_FRAMES
        val span = (hi - start).toInt()
        val auxMono = FloatArray(span)
        val ringOffset = (start - auxBase).toInt()
        for (i in 0 until span) auxMono[i] = aux.ring.monoAt(ringOffset + i)

        // 粗找：两边都做 COARSE_BOX 帧的滑动平均（低通），候选位置每 COARSE_STEP 帧一个，比较点每 COARSE_BOX 帧一个
        val auxPrefix = DoubleArray(span + 1)
        for (i in 0 until span) auxPrefix[i + 1] = auxPrefix[i] + auxMono[i]
        val templatePrefix = DoubleArray(HISTORY_FRAMES + 1)
        for (i in 0 until HISTORY_FRAMES) templatePrefix[i + 1] = templatePrefix[i] + template[i]
        val points = (HISTORY_FRAMES - COARSE_BOX) / COARSE_BOX + 1
        val templateBox = DoubleArray(points) { k ->
            val i = k * COARSE_BOX
            templatePrefix[i + COARSE_BOX] - templatePrefix[i]
        }
        var bestCoarse = lo
        var bestCoarseError = Double.MAX_VALUE
        var candidate = lo
        while (candidate <= hi) {
            val base = (candidate - HISTORY_FRAMES - start).toInt()
            var err = 0.0
            for (k in 0 until points) {
                val i = base + k * COARSE_BOX
                val d = (auxPrefix[i + COARSE_BOX] - auxPrefix[i]) - templateBox[k]
                err += d * d
                if (err >= bestCoarseError) break
            }
            if (err < bestCoarseError) {
                bestCoarseError = err
                bestCoarse = candidate
            }
            candidate += COARSE_STEP
        }

        // 细找：粗找结果附近逐帧比较全部样本
        var best = bestCoarse
        var bestError = Double.MAX_VALUE
        val fineLo = maxOf(lo, bestCoarse - COARSE_STEP * 2)
        val fineHi = minOf(hi, bestCoarse + COARSE_STEP * 2)
        for (c in fineLo..fineHi) {
            val base = (c - HISTORY_FRAMES - start).toInt()
            var err = 0.0
            for (k in 0 until HISTORY_FRAMES) {
                val d = (auxMono[base + k] - template[k]).toDouble()
                err += d * d
                if (err >= bestError) break
            }
            if (err < bestError) {
                bestError = err
                best = c
            }
        }
        val normalized = bestError / energy
        if (normalized > ALIGN_MAX_ERROR) {
            return AlignResult.Failed(
                "align_failed",
                mapOf("mixer.align_error" to normalized, "mixer.offset_frames" to best - expected),
            )
        }
        return AlignResult.Found(best, normalized, best - expected)
    }

    private fun splice(t: Transition, main: Deck, aux: Deck, found: AlignResult.Found) {
        aux.skip((found.auxIndex - aux.readIndex).toInt())
        aux.mode = DeckMode.OUTGOING
        t.spliceAuxFrame = aux.readIndex
        // 两边接下来的帧是同一段声音，在极短的一段里交叉一下，万一差了几帧也不会有爆音
        val ramp = minOf(SPLICE_RAMP_FRAMES, main.ring.size, aux.ring.size)
        main.mode = DeckMode.HELD
        main.history = null
        main.spliceRampTotal = ramp
        main.spliceRampLeft = ramp
        t.spliceRampFrames = ramp
        t.phase = Phase.SPLICED
        t.outgoing = aux
        if (t.request.outRate != 1.0) {
            val rampFrames = usToFrames(t.request.outRateRampUs, t.sampleRate).coerceAtLeast(1)
            t.stretcher = TimeStretch(aux.out.channels, t.sampleRate).also {
                it.setTarget(t.request.outRate, rampFrames)
                // 延迟要先用开头一段输入算好；缓冲不够就等混的时候再来
                if (it.prime(aux.ring, aux.ended)) aux.recordSegment(aux.out.mixedFrames, it.takeConsumed())
            }
        }
        NativeLog.info(
            LogTags.AUDIO,
            "mixer.transition.spliced",
            mapOf(
                "mixer.align_error" to found.error,
                "mixer.offset_ms" to found.offsetFrames * 1000 / t.sampleRate,
                "mixer.offset_frames" to found.offsetFrames,
                "mixer.time_source" to t.timeSource,
                "mixer.splice_ramp_frames" to ramp,
                "mixer.cut_ms" to t.mainFrameToUs(main.readIndex) / 1000,
            ),
        )
        updatePlayStates()
        t.listener.onSpliced()
        maybeSendIncomingDue(t)
    }

    private fun maybeSendIncomingDue(t: Transition, force: Boolean = false) {
        if (t.incomingDueSent) return
        if (!force && t.outgoingPos < t.inOffsetFrames - usToFrames(INCOMING_LEAD_US, t.sampleRate)) return
        t.incomingDueSent = true
        t.listener.onIncomingDue()
    }

    /** 过渡取消且主播放器还没切歌：主 deck 恢复出声，用 [fadeFrames] 淡回来，接着放上一首 */
    private fun restoreHeldMain(t: Transition, fadeFrames: Long) {
        if (t.incomingDueSent) return
        t.incomingDueSent = true
        val main = t.mainDeck
        if (main.released || main.mode != DeckMode.HELD) return
        main.mode = DeckMode.ACTIVE
        main.spliceRampLeft = 0
        main.fadeInPos = 0
        main.fadeInFrames = fadeFrames * main.rate / t.sampleRate
        NativeLog.info(LogTags.AUDIO, "mixer.transition.main_restored", emptyMap())
        updatePlayStates()
    }

    /**
     * 下一首的 deck 来了：还没到 [TransitionRequest.inOffsetUs] 就先等着（只攒数据不混），
     * 来晚了就立刻进，淡入按原定的结束时间缩短（较长的淡入至少留 [MIN_FADE_IN_US]，免得突然变响）。
     */
    private fun joinIncoming(t: Transition, deck: Deck) {
        val pos = t.outgoingPos
        val lateFrames = pos - t.inOffsetFrames
        val inFadeFrames = if (lateFrames <= 0) {
            deck.waitingForOutgoing = true
            t.inFadeFrames
        } else if (t.inFadeFrames >= usToFrames(MIN_FADE_IN_US, t.sampleRate)) {
            maxOf(t.inFadeFrames - lateFrames, usToFrames(MIN_FADE_IN_US, t.sampleRate))
        } else {
            t.inFadeFrames
        }
        deck.fadeInFrames = inFadeFrames * deck.rate / t.sampleRate
        NativeLog.info(
            LogTags.AUDIO,
            "mixer.transition.incoming",
            mapOf(
                "mixer.late_ms" to lateFrames * 1000 / t.sampleRate,
                "mixer.in_fade_ms" to inFadeFrames * 1000 / t.sampleRate,
            ),
        )
    }

    /** 下一首的 deck 是否还在等上一首放到它该进来的位置 */
    private fun isWaiting(deck: Deck, t: Transition?): Boolean {
        if (!deck.waitingForOutgoing) return false
        if (t == null || t.incoming !== deck || t.quickFadeFrames > 0 || t.outgoingPos >= t.inOffsetFrames) {
            deck.waitingForOutgoing = false
            return false
        }
        return true
    }

    private fun finishOutgoing(t: Transition, reason: String) {
        // 上一首放完了下一首还没叫进来（比如辅助播放器提前到了结尾）：现在就切
        if (t.phase == Phase.SPLICED) maybeSendIncomingDue(t, force = true)
        t.outgoing?.retire()
        NativeLog.info(
            LogTags.AUDIO,
            "mixer.transition.finished",
            mapOf(
                "mixer.reason" to reason,
                "mixer.peak_db" to "%.1f".format(20 * log10(maxOf(t.peak, 1e-6f).toDouble())),
                "mixer.mid_dip_ms" to t.midDipFrames * 1000 / t.sampleRate,
                "mixer.mid_dip_max_db" to "%.1f".format(t.midDipMaxDb),
                "mixer.limited_ms" to t.limitedFrames * 1000 / t.sampleRate,
                "mixer.clipped_samples" to t.clippedSamples,
                "mixer.in_gap_ms" to t.inGapFrames * 1000 / t.sampleRate,
                "mixer.in_gaps" to t.inGaps,
                "mixer.in_jumps" to t.inJumps,
                "mixer.out_jumps" to t.outJumps,
                "mixer.max_jump_ms" to t.maxJumpUs / 1000.0,
                "mixer.out_rate" to t.stretcher?.let { "%.4f".format(it.rate) },
            ),
        )
        t.releaseStretcher()
        if (transition === t) transition = null
        updatePlayStates()
        t.listener.onOutgoingFinished()
    }

    // endregion

    // region 加入与离开

    private fun openOutput(role: DeckRole, config: AudioOutputProvider.OutputConfig): AudioOutput {
        synchronized(lock) {
            val formatBypass = formatBypassReason(config)
            if (role == DeckRole.AUX) return openAuxDeck(config, formatBypass)
            if (formatBypass != null) {
                logBypass(role, config, formatBypass)
                return sharedProvider().getAudioOutput(config)
            }
            val t = transition
            val joining = t != null && t.phase == Phase.SPLICED && !t.incomingClosed
            // 过渡里的下一首采样率不同：重采样进上一首所在的组，两首在同一个 AudioTrack 里逐帧对齐、共用限幅。
            // 其他情况参数和当前输出组不一样，或者当前组已经 stop：另开一组
            val mixTarget = if (joining) t!!.outgoing?.out ?: current else null
            val out = current?.takeIf { it.accepts(config) }
                ?: mixTarget?.takeIf { it.acceptsResampled(config) }?.also { logResampled(role, config, it) }
                ?: createOutput(config).also { current = it }
            val deck = Deck(role, out, MAIN_RING_FRAMES, config)
            if (t != null && joining) {
                // 接上之后主播放器出来的第一个 deck 就是下一首
                t.incomingClosed = true
                t.incoming = deck
                if (t.inStartUs != C.TIME_UNSET) deck.trimTargetUs = t.inStartUs
                joinIncoming(t, deck)
            }
            out.decks.add(deck)
            return deck
        }
    }

    /**
     * 辅助 deck 不能旁路：旁路就是另开一个 AudioTrack，上一首的尾巴会和主播放器同时出声。
     * 它要加入上一首所在的输出组；不能混的时候给一个丢弃数据的 deck，并取消过渡。
     */
    private fun openAuxDeck(config: AudioOutputProvider.OutputConfig, formatBypass: String?): AudioOutput {
        val t = transition
        val target = t?.mainDeck?.out
        val reason = when {
            formatBypass != null -> formatBypass
            t == null || t.phase != Phase.ARMED || target == null -> "no_transition"
            !target.acceptsResampled(config) -> "config_mismatch"
            else -> null
        }
        if (reason == null && target != null) {
            if (!target.accepts(config)) logResampled(DeckRole.AUX, config, target)
            val deck = Deck(DeckRole.AUX, target, usToFrames(AUX_RING_US, target.rate).toInt(), config)
            deck.mode = DeckMode.ARMED
            target.decks.add(deck)
            return deck
        }
        // 丢弃数据的 deck 不出声，挂在一个不出声的占位组上
        val placeholder = target ?: current ?: createOutput(config).also { current = it }
        val deck = Deck(DeckRole.AUX, placeholder, 1, config)
        deck.mode = DeckMode.DONE
        placeholder.decks.add(deck)
        logBypass(DeckRole.AUX, config, reason ?: "no_output")
        if (t != null && t.phase == Phase.ARMED) abortTransition(t, reason ?: "no_output")
        return deck
    }

    private fun logResampled(role: DeckRole, config: AudioOutputProvider.OutputConfig, out: Output) {
        NativeLog.info(
            LogTags.AUDIO,
            "mixer.deck_resampled",
            mapOf(
                "mixer.role" to role.name,
                "audio.sample_rate" to config.sampleRate,
                "mixer.output_rate" to out.rate,
            ),
        )
    }

    /**
     * 重采样进别的组的 deck 已经一个人在放了，sink 又 flush（seek 等）：换一个按它自己采样率的真实输出，
     * 回到直通。flush 本来就会清空 AudioTrack，这时换输出听不出区别。
     */
    private fun moveToNativeOutput(deck: Deck) {
        val old = deck.out
        old.decks.remove(deck)
        outputs.remove(old)
        old.release()
        val fresh = createOutput(deck.config)
        if (current === old || current == null) current = fresh
        deck.out = fresh
        deck.resampler = null
        fresh.decks.add(deck)
        fresh.updatePlayState()
        NativeLog.info(
            LogTags.AUDIO,
            "mixer.deck_native",
            mapOf("mixer.role" to deck.role.name, "audio.sample_rate" to deck.config.sampleRate),
        )
    }

    private fun logBypass(role: DeckRole, config: AudioOutputProvider.OutputConfig, reason: String) {
        NativeLog.info(
            LogTags.AUDIO,
            "mixer.bypass",
            mapOf(
                "mixer.reason" to reason,
                "mixer.role" to role.name,
                "audio.encoding" to config.encoding,
                "audio.sample_rate" to config.sampleRate,
            ),
        )
    }

    /** 这些格式混音器处理不了，直接拿一个独立的 AudioTrack */
    private fun formatBypassReason(config: AudioOutputProvider.OutputConfig): String? {
        if (config.encoding != C.ENCODING_PCM_FLOAT) return "not_float_pcm"
        if (config.isOffload) return "offload"
        if (config.isTunneling) return "tunneling"
        if (config.usePlaybackParameters) return "output_playback_parameters"
        return null
    }

    private fun createOutput(config: AudioOutputProvider.OutputConfig): Output {
        val real = sharedProvider().getAudioOutput(config)
        val out = Output(real, config)
        real.addListener(out.listener)
        real.setVolume(masterVolume)
        outputs.add(out)
        if (outputs.size > 1) {
            NativeLog.info(
                LogTags.AUDIO,
                "mixer.output_added",
                mapOf("audio.sample_rate" to config.sampleRate, "mixer.outputs" to outputs.size),
            )
        }
        return out
    }

    private fun removeDeck(deck: Deck) {
        val out = deck.out
        out.decks.remove(deck)
        transition?.let { t ->
            when {
                t.phase == Phase.ARMED && deck === t.mainDeck -> abortTransition(t, "main_changed")
                t.phase == Phase.ARMED && deck.role == DeckRole.AUX && deck.mode == DeckMode.ARMED ->
                    abortTransition(t, "aux_released")
                t.phase == Phase.SPLICED && deck === t.outgoing -> {
                    // 辅助播放器被提前停掉，过渡到此为止
                    t.releaseStretcher()
                    transition = null
                }
            }
        }
        if (out.decks.isNotEmpty()) {
            deck.notifyReleased()
            out.updatePlayState()
            return
        }
        // 最后一个 deck 走了，真实输出跟着释放。deck 的 onReleased 等真实 AudioTrack 释放完再通知，
        // 和 sink 原来等 AudioTrack 释放的时机一致
        out.listener.pendingReleased.add(deck)
        outputs.remove(out)
        if (current === out) current = null
        out.release()
    }

    // endregion

    // region 混音

    private fun updatePlayStates() = outputs.forEach { it.updatePlayState() }

    // endregion

    /**
     * 一个真实输出（AudioTrack）和混进它的 deck。同一组里的 deck 采样率、声道都和它一样，所以可以逐帧相加。
     */
    private inner class Output(
        val real: AudioOutput,
        val config: AudioOutputProvider.OutputConfig,
    ) {
        val decks = ArrayList<Deck>()
        val channels = Integer.bitCount(config.channelMask).coerceAtLeast(1)
        val rate = config.sampleRate
        val listener = RealOutputListener(this)
        var stopped = false
        private var playing = false

        /** 已经混好并排进真实输出的帧数（包括 [pendingOut] 里还没写进去的） */
        var mixedFrames = 0L
        var pendingOut: ByteBuffer = EMPTY_BUFFER
        private val mixScratch = FloatArray(MIX_CHUNK_FRAMES * channels)
        private val midDip = MidDip(channels, rate)
        var pendingWriteException: AudioOutput.WriteException? = null

        fun accepts(config: AudioOutputProvider.OutputConfig): Boolean =
            this.config.sampleRate == config.sampleRate && acceptsResampled(config)

        /** 除了采样率都一样：可以在 deck 入口重采样后混进来 */
        fun acceptsResampled(config: AudioOutputProvider.OutputConfig): Boolean =
            !stopped &&
                this.config.channelMask == config.channelMask &&
                this.config.audioSessionId == config.audioSessionId &&
                this.config.audioAttributes == config.audioAttributes

        fun release() {
            pendingOut = EMPTY_BUFFER
            real.release()
        }

        /** 只有一个 deck 时 sink flush 输出，等同于原来 flush AudioTrack */
        fun flush() {
            real.flush()
            mixedFrames = 0
            pendingOut = EMPTY_BUFFER
            stopped = false
        }

        /**
         * 把各 deck 缓冲里能混的帧混好写进真实输出，直到真实输出写不下或者没有可混的数据。
         *
         * 正在播放、没 stop 且已经开始出声的 deck 是“必须到齐”的：混多少帧取它们缓冲里的最小值，谁没数据就整体
         * 等它，等同于原来 sink 不写数据时 AudioTrack 欠载。已经 stop 的 deck 只是把剩下的数据放完，不足的部分补静音。
         */
        fun pump() {
            if (pendingWriteException != null) return
            try {
                while (true) {
                    if (pendingOut.hasRemaining()) {
                        real.write(pendingOut, 1, framesToUs(mixedFrames))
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
            maybeStop()
        }

        private fun mixChunk(): Boolean {
            for (deck in decks) deck.refill()
            var limit = MIX_CHUNK_FRAMES
            val t = transition
            if (t != null) {
                if (t.phase == Phase.SPLICED) t.outgoing?.let { t.reschedule(it) }
                if (t.phase == Phase.ARMED && t.mainDeck.out === this) limit = minOf(limit, checkArmed(t))
                // 下一首在同一组里等着进来：这一块只混到它该进来的那一帧，让它准时进
                val incoming = t.incoming
                if (incoming != null && incoming.out === this && t.outgoing?.out === this && isWaiting(incoming, t)) {
                    limit = minOf(limit, (t.inOffsetFrames - t.outgoingPos).toInt().coerceAtLeast(1))
                }
                // 下一首来晚了：起点跟着上一首已经多放的部分往后挪，两首的相对位置不变
                if (incoming != null && incoming.trimTargetUs != C.TIME_UNSET && t.inStartUs != C.TIME_UNSET &&
                    t.quickFadeFrames == 0L && t.outgoingPos > t.inOffsetFrames
                ) {
                    incoming.trimTargetUs =
                        t.inStartUs + (t.outgoingPos - t.inOffsetFrames) * C.MICROS_PER_SECOND / t.sampleRate
                }
            }
            var trimming: Deck? = null
            for (deck in decks) {
                // 等着进来的时候也先跳，免得缓冲被要丢掉的数据占满
                if (deck.playing && deck.isMixed && deck.trimPending()) trimming = deck
            }

            var gatingFrames = Int.MAX_VALUE
            var hasGating = false
            var drainingFrames = 0
            for (deck in decks) {
                if (!deck.playing || !deck.isMixed || isWaiting(deck, t) || deck === trimming) continue
                // 时间拉伸的上一首：缓冲里的帧能出多少输出帧
                val stretcher = t?.stretcher
                val available = if (stretcher != null && deck === t.outgoing && deck.mode == DeckMode.OUTGOING) {
                    stretcher.available(deck.ring, deck.ended, MIX_CHUNK_FRAMES)
                } else {
                    deck.ring.size
                }
                if (deck.stopped) {
                    drainingFrames = maxOf(drainingFrames, available)
                } else if (deck.started || deck.ring.size > 0) {
                    hasGating = true
                    gatingFrames = minOf(gatingFrames, available)
                }
            }
            val frames = minOf(if (hasGating) gatingFrames else drainingFrames, limit)
            if (frames <= 0) return false

            val samples = frames * channels
            val mix = mixScratch
            mix.fill(0f, 0, samples)
            var outgoingDone = false
            // 这一块里各 deck 增益的平方和（起止），用来在两首叠在一起时把总功率拉回一首的水平
            var pow0 = 0f
            var pow1 = 0f
            var mixedDecks = 0
            // 这一块结束时上一首和下一首的增益，两首都在响时压一点中频
            var outGain = 0f
            var inGain = 0f
            for (deck in decks) {
                val isIncoming = t != null && deck === t.incoming && deck.mode == DeckMode.ACTIVE &&
                    !isWaiting(deck, t) && deck !== trimming && deck.started
                if (!deck.playing) {
                    if (isIncoming) recordInGap(t!!, frames)
                    continue
                }
                when (deck.mode) {
                    DeckMode.ACTIVE -> {
                        if (isWaiting(deck, t) || deck === trimming) continue
                        val take = minOf(frames, deck.ring.size)
                        if (isIncoming && take < frames) recordInGap(t!!, frames - take)
                        if (take == 0) continue
                        var g0 = if (deck.role == DeckRole.MAIN) 1f else deck.gain
                        var g1 = g0
                        if (deck.fadeInFrames > 0) {
                            g0 *= fadeInGain(deck.fadeInPos, deck.fadeInFrames)
                            g1 *= fadeInGain(deck.fadeInPos + take, deck.fadeInFrames)
                            deck.fadeInPos += take
                            if (deck.fadeInPos >= deck.fadeInFrames) deck.fadeInFrames = 0
                        }
                        val (l0, l1) = incomingLowGains(deck, t, take)
                        if (isIncoming) inGain = g1
                        deck.ring.readAdd(mix, take, g0, g1, deck.history, deck.bass, l0, l1)
                        pow0 += g0 * g0
                        pow1 += g1 * g1
                        mixedDecks++
                        if (l1 >= 1f) deck.bass = null
                        deck.recordSegment(mixedFrames, take)
                    }

                    DeckMode.HELD -> {
                        // 先是切点处的极短交叉，之后静音读掉，让主播放器的进度和听到的上一首一起走
                        val ramp = minOf(frames, deck.spliceRampLeft, deck.ring.size)
                        if (ramp > 0) {
                            val total = deck.spliceRampTotal.toFloat()
                            val g0 = deck.spliceRampLeft / total
                            val g1 = (deck.spliceRampLeft - ramp) / total
                            deck.spliceRampLeft -= ramp
                            deck.ring.readAdd(mix, ramp, g0, g1, null)
                            deck.recordSegment(mixedFrames, ramp)
                            mixedDecks++
                        }
                        val muted = minOf(frames - ramp, deck.ring.size)
                        if (muted > 0) {
                            deck.ring.skip(muted)
                            deck.recordSegment(mixedFrames + ramp, muted)
                        }
                    }

                    DeckMode.OUTGOING -> {
                        if (t == null || deck !== t.outgoing) continue
                        val stretcher = t.stretcher
                        val take = if (stretcher != null) stretchOutgoing(stretcher, deck, frames) else minOf(frames, deck.ring.size)
                        if (take == 0) {
                            if (if (stretcher != null) stretcher.drained(deck.ring.size, deck.ended) else deck.ended) outgoingDone = true
                            continue
                        }
                        val k0 = t.outgoingPos
                        val k1 = k0 + take
                        val g0 = deck.gain * t.outgoingGain(k0) * t.spliceInGain(k0)
                        val g1 = deck.gain * t.outgoingGain(k1) * t.spliceInGain(k1)
                        outGain = g1
                        if (t.bassSwapFrames >= 0 && deck.bass == null) deck.bass = BassFilter(channels, rate)
                        deck.bass?.setCutoff(t.outgoingCutoffHz(k0 + take / 2))
                        if (stretcher != null) {
                            addFrames(mix, stretchScratch, take, channels, g0, g1, deck.bass, t.outgoingLow(k0), t.outgoingLow(k1))
                        } else {
                            deck.ring.readAdd(mix, take, g0, g1, null, deck.bass, t.outgoingLow(k0), t.outgoingLow(k1))
                            deck.recordSegment(mixedFrames, take)
                        }
                        pow0 += g0 * g0
                        pow1 += g1 * g1
                        mixedDecks++
                        t.outgoingPos = k1
                        val drained = if (stretcher != null) stretcher.drained(deck.ring.size, deck.ended) else deck.ended && deck.ring.size == 0
                        if (t.outgoingGain(k1) <= 0f || drained) outgoingDone = true
                    }

                    DeckMode.ARMED, DeckMode.DONE -> Unit
                }
            }
            val dipDb = MID_DIP_DB * minOf(1f, minOf(outGain, inGain) / EQUAL_POWER_GAIN)
            midDip.process(mix, frames, dipDb)
            if (t != null && dipDb > 0f) {
                t.midDipFrames += frames
                t.midDipMaxDb = maxOf(t.midDipMaxDb, dipDb)
            }
            if (mixedDecks > 1 || limiterGain < 1f) {
                if (mixedDecks > 1) {
                    val n0 = 1f / sqrt(maxOf(1f, pow0))
                    val n1 = 1f / sqrt(maxOf(1f, pow1))
                    if (n0 < 1f || n1 < 1f) applyRamp(mix, frames, n0, n1)
                }
                limit(mix, frames, t)
            }
            mixedFrames += frames
            if (t != null && t.phase == Phase.SPLICED) maybeSendIncomingDue(t)
            if (outgoingDone && t != null) finishOutgoing(t, "faded")

            val bytes = samples * BYTES_PER_FLOAT
            if (pendingOut.capacity() < bytes) {
                pendingOut = ByteBuffer.allocateDirect(MIX_CHUNK_FRAMES * channels * BYTES_PER_FLOAT)
                    .order(ByteOrder.nativeOrder())
            }
            pendingOut.clear()
            pendingOut.asFloatBuffer().put(mix, 0, samples)
            pendingOut.limit(bytes)
            return true
        }

        private val stretchScratch = FloatArray(MIX_CHUNK_FRAMES * channels)

        /**
         * 上一首按 [TransitionRequest.outRate] 变速不变调（[TimeStretch]），
         * 最多出 [maxFrames] 帧到 [stretchScratch]，返回实际出了多少帧。消耗掉的输入从缓冲里取走。
         */
        private fun stretchOutgoing(stretcher: TimeStretch, deck: Deck, maxFrames: Int): Int {
            val n = stretcher.read(deck.ring, deck.ended, stretchScratch, maxFrames)
            val consumed = stretcher.takeConsumed()
            if (consumed > 0) deck.recordSegment(mixedFrames, consumed)
            return n
        }

        private fun recordInGap(t: Transition, frames: Int) {
            if (t.inGaps < 5) {
                NativeLog.info(LogTags.AUDIO, "mixer.transition.in_gap", mapOf("mixer.frames" to frames))
            }
            t.inGapFrames += frames
            t.inGaps++
        }

        /** 当前限幅增益，1 表示没在压 */
        private var limiterGain = 1f
        private var limiterNeed = FloatArray(MIX_CHUNK_FRAMES)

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
        private fun limit(mix: FloatArray, frames: Int, t: Transition?) {
            if (limiterNeed.size < frames) limiterNeed = FloatArray(frames)
            val need = limiterNeed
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
                g = if (need[f] < g) maxOf(need[f], g - attack) else minOf(need[f], g + release, 1f)
                if (g < 1f) limited++
                for (c in 0 until channels) {
                    var v = mix[i] * g
                    if (v > 1f) { v = 1f; clipped++ } else if (v < -1f) { v = -1f; clipped++ }
                    mix[i++] = v
                }
            }
            limiterGain = g
            if (t != null) {
                t.peak = maxOf(t.peak, peak)
                t.limitedFrames += limited
                t.clippedSamples += clipped
            }
        }

        /**
         * 下一首这一块低音的增益（起止）。换低音之前是 0；过渡取消或结束后在这一块里升回 1，之后不再过滤。
         */
        private fun incomingLowGains(deck: Deck, t: Transition?, take: Int): Pair<Float, Float> {
            val swapping = t != null && t.incoming === deck && t.bassSwapFrames >= 0 && t.quickFadeFrames == 0L
            if (swapping) {
                if (deck.bass == null) deck.bass = BassFilter(channels, rate)
                val k0 = t!!.outgoingPos
                deck.bass!!.setCutoff(t.incomingCutoffHz(k0 + take / 2))
                val g0 = 1f - t.outgoingLow(k0)
                val g1 = 1f - t.outgoingLow(k0 + take)
                deck.bassLow = g1
                return g0 to g1
            }
            if (deck.bass == null) return 1f to 1f
            deck.bass!!.setCutoff(BASS_SWAP_CUTOFF_HZ)
            val from = deck.bassLow
            deck.bassLow = 1f
            return from to 1f
        }

        private fun maybeStop() {
            if (stopped || pendingOut.hasRemaining()) return
            val mixed = decks.filter { it.isMixed }
            if (mixed.isEmpty() || decks.any { it.mode == DeckMode.HELD || it.mode == DeckMode.ARMED }) return
            if (mixed.any { !it.ended || it.ring.size > 0 }) return
            stopped = true
            real.stop()
        }

        fun updatePlayState() {
            val shouldPlay = decks.any { it.playing && it.isMixed }
            if (shouldPlay == playing) return
            playing = shouldPlay
            if (shouldPlay) real.play() else real.pause()
        }

        private fun framesToUs(frames: Long): Long = frames * C.MICROS_PER_SECOND / rate
    }

    private class Segment(val mixStart: Long, val deckStart: Long, var length: Long)

    private class TimeAnchor(val frame: Long, val mediaUs: Long, val speed: Float)

    private class Transition(
        val request: TransitionRequest,
        val listener: TransitionListener,
        val mainDeck: Deck,
        val sampleRate: Int,
        /** [TransitionRequest.mainPositionUs] 对应的主 deck 帧号 */
        val mainAnchorFrame: Long,
        /** 以下都是上一首接过去之后的帧数（输出组的采样率） */
        var holdFrames: Long,
        val fadeFrames: Long,
        var inOffsetFrames: Long,
        val inFadeFrames: Long,
        /** 接上后第几帧换低音，-1 表示不换 */
        var bassSwapFrames: Long,
        val bassRampFrames: Long,
    ) {
        /** 下一首该混却没数据（断流）的帧数和次数、两首媒体时间不连续的次数和最大跳变（诊断卡顿用） */
        var inGapFrames = 0L
        var inGaps = 0
        var inJumps = 0
        var outJumps = 0
        var maxJumpUs = 0L

        /** 限幅前的最大峰值、限幅压了多少帧、兜底硬限了多少个采样（诊断用） */
        var peak = 0f
        var limitedFrames = 0L

        /** 压中频（[MidDip]）的帧数和最深压了多少 dB */
        var midDipFrames = 0L
        var midDipMaxDb = 0f
        var clippedSamples = 0L

        /** 接上那一刻辅助 deck 的帧号，[TransitionRequest.scheduleByMedia] 换算用 */
        var spliceAuxFrame = 0L

        /**
         * 按上一首的媒体时间重新算保持、进入和换低音在第几帧（[TransitionRequest.scheduleByMedia]）。
         * 已经过去的点不再动，免得增益跳变。
         */
        fun reschedule(aux: Deck) {
            if (!request.scheduleByMedia || quickFadeFrames > 0) return
            fun frames(relUs: Long): Long? =
                aux.mediaUsToFrame(request.cutUs + relUs)?.let { inputToOutputFrame(it - spliceAuxFrame, aux) }
            if (outgoingPos < holdFrames) frames(request.outHoldUs)?.let { holdFrames = maxOf(it, outgoingPos) }
            if (outgoingPos < inOffsetFrames) frames(request.inOffsetUs)?.let { inOffsetFrames = maxOf(it, outgoingPos) }
            if (bassSwapFrames >= 0 && outgoingPos < bassSwapFrames - bassRampFrames / 2) {
                frames(request.bassSwapUs)?.let { bassSwapFrames = maxOf(it, outgoingPos + bassRampFrames / 2) }
            }
        }

        var phase = Phase.ARMED
        var outgoing: Deck? = null

        /** 上一首变速（[TransitionRequest.outRate] 不为 1 时，接上那一刻创建） */
        var stretcher: TimeStretch? = null

        fun releaseStretcher() {
            stretcher?.release()
            stretcher = null
        }

        /**
         * 接上后上一首第 [inputFrames] 帧（辅助 deck 的帧）会在接上后第几个输出帧放出来。
         * 按当前倍率和剩下的变速斜坡推算；每混一块都会重算，所以估计误差会收敛。
         */
        fun inputToOutputFrame(inputFrames: Long, aux: Deck): Long {
            val st = stretcher
            if (st == null) return outgoingPos + (inputFrames - (aux.readIndex - spliceAuxFrame))
            var ahead = (inputFrames - (aux.readIndex - spliceAuxFrame)) - st.cursor()
            var r = st.rate
            if (ahead <= 0) return outgoingPos + Math.round(ahead / r)
            var out = outgoingPos.toDouble()
            val target = st.targetRate
            val step = st.stepPerFrame
            if (step != 0.0 && r != target) {
                val rampOut = (target - r) / step
                val rampIn = rampOut * (r + target) / 2
                if (ahead <= rampIn) {
                    // ahead = r·x + step·x²/2
                    val x = (-r + sqrt(r * r + 2 * step * ahead)) / step
                    return Math.round(out + x)
                }
                out += rampOut
                ahead -= rampIn
                r = target
            }
            return Math.round(out + ahead / r)
        }

        /** 接上之后辅助 deck 已经混了多少帧 */
        var outgoingPos = 0L
        var spliceRampFrames = 0

        var quickFadeFrames = 0L
        var quickFadeStart = 0L
        var quickFadeFrom = 1f

        var incoming: Deck? = null

        /** 对齐时预期位置是怎么算的：pts（sink 给的媒体时间）或 estimate（按 seek 位置推算） */
        var timeSource = "estimate"

        /** 下一首的 deck 已经分配过（或者不再需要淡入） */
        var incomingClosed = false

        /** 下一首应该从哪个媒体时间开始（[setIncomingStart]），没设时是 TIME_UNSET */
        var inStartUs = C.TIME_UNSET

        /** 已经通知过主播放器切歌（[TransitionListener.onIncomingDue]），或者过渡取消了不再需要 */
        var incomingDueSent = false

        /** 主 deck 第 [frame] 帧的媒体时间：优先用 sink 给的时间，没有时按调用时的播放位置推算 */
        fun mainFrameToUs(frame: Long): Long =
            mainDeck.frameToMediaUs(frame)
                ?: (request.mainPositionUs + (frame - mainAnchorFrame) * C.MICROS_PER_SECOND / sampleRate)

        /** 上一首在接上后第 [k] 帧的增益：先保持，再按等功率曲线 cos 淡出；提前收尾时从当前值线性降到 0 */
        fun outgoingGain(k: Long): Float {
            if (quickFadeFrames > 0) {
                val p = (k - quickFadeStart).toFloat() / quickFadeFrames
                return (quickFadeFrom * (1f - p)).coerceAtLeast(0f)
            }
            if (k < holdFrames) return 1f
            val f = k - holdFrames
            if (f >= fadeFrames) return 0f
            return cos(PI / 2 * f / fadeFrames).toFloat()
        }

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

        /** 上一首在第 [k] 帧的低音增益：换低音那拍前后 [bassRampFrames] 内从 1 降到 0 */
        fun outgoingLow(k: Long): Float {
            if (bassSwapFrames < 0) return 1f
            val start = bassSwapFrames - bassRampFrames / 2
            return (1f - (k - start).toFloat() / bassRampFrames).coerceIn(0f, 1f)
        }

        fun spliceInGain(k: Long): Float =
            if (spliceRampFrames <= 0 || k >= spliceRampFrames) 1f else k.toFloat() / spliceRampFrames
    }

    /** 一路 sink 的虚拟输出 */
    private inner class Deck(
        val role: DeckRole,
        /** 这个 deck 混进哪个输出组，声道跟它一致；采样率不同时在入口重采样到组的采样率 */
        var out: Output,
        ringFrames: Int,
        /** sink 要的输出参数 */
        val config: AudioOutputProvider.OutputConfig,
    ) : AudioOutput, MediaTimedOutput {
        /** 缓冲、帧号都按输出组的采样率 */
        val rate: Int get() = out.rate
        private val channels = out.channels
        val ring = FloatRing(ringFrames, channels)

        /** sink 的采样率和输出组不同时，写进来的数据先过它 */
        var resampler: StreamResampler? =
            if (config.sampleRate != out.rate) StreamResampler(channels, config.sampleRate, out.rate) else null

        /** sink 已经 stop，而且写进来的数据都已经进了缓冲 */
        val ended: Boolean get() = stopped && resampler?.hasPending != true
        var mode = DeckMode.ACTIVE
        var playing = false
        var stopped = false
        var gain = 1f

        /** 已经有帧被混进去过：之后缺数据时要等它（欠载），而不是跳过它 */
        var started = false

        /** 主 deck 最近混出去的单声道波形，过渡对齐用，只在等切点时记录 */
        var history: MonoHistory? = null

        var fadeInFrames = 0L
        var fadeInPos = 0L

        /** 过渡里的下一首，还没到它进来的位置：只攒数据不混，也不卡住别的 deck */
        var waitingForOutgoing = false

        /** 过渡里换低音用的滤波器，不换时为 null */
        var bass: BassFilter? = null
        var bassLow = 1f
        var spliceRampTotal = 0
        var spliceRampLeft = 0

        /** 还要跳到的媒体时间：这之前的帧直接丢掉，跳到之前不参与混音，也不卡住别的 deck */
        var trimTargetUs = C.TIME_UNSET
        private var trimmedFrames = 0L

        var released = false
            private set
        private val listeners = CopyOnWriteArraySet<AudioOutput.Listener>()

        /** 已经从缓冲里取走（混掉或跳过）的本 deck 帧数 */
        private var consumedFrames = 0L
        private val segments = ArrayDeque<Segment>()

        /** 本 deck 帧号到媒体时间的锚点，来自 sink 写数据时给的时间（[onWriteMediaTime]），按帧号递增 */
        private val timeAnchors = ArrayDeque<TimeAnchor>()

        val readIndex: Long get() = consumedFrames

        val isMixed: Boolean get() = mode == DeckMode.ACTIVE || mode == DeckMode.OUTGOING

        fun recordSegment(mixStart: Long, frames: Int) {
            started = true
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

        /**
         * 把缓冲里 [trimTargetUs] 之前的帧丢掉。
         * @return true 表示还没跳到（数据不够或还不知道媒体时间），这一块先不混它
         */
        fun trimPending(): Boolean {
            val target = trimTargetUs
            if (target == C.TIME_UNSET) return false
            if (ring.size == 0) return true
            val frame = mediaUsToFrame(target) ?: return true
            val need = frame - consumedFrames
            if (need > 0) {
                val n = minOf(need, ring.size.toLong()).toInt()
                skip(n)
                trimmedFrames += n
                if (need > n) return true
            }
            trimTargetUs = C.TIME_UNSET
            NativeLog.info(
                LogTags.AUDIO,
                "mixer.transition.in_trimmed",
                mapOf(
                    "mixer.target_ms" to target / 1000,
                    "mixer.trim_ms" to trimmedFrames * 1000 / rate,
                    // 缓冲里第一帧已经在目标之后：起点晚了这么多
                    "mixer.start_error_ms" to (if (need < 0) -need * 1000.0 / rate else 0.0),
                ),
            )
            trimmedFrames = 0
            return false
        }

        fun skip(frames: Int) {
            if (frames <= 0) return
            ring.skip(frames)
            consumedFrames += frames
        }

        /** 不再参与混音，之后写进来的数据直接丢掉，免得卡住它的播放器 */
        fun retire() {
            mode = DeckMode.DONE
            consumedFrames += ring.size
            ring.clear()
        }

        /** 真实输出当前放到了本 deck 的第几帧 */
        fun playedFrames(): Long {
            val playedRealFrames = out.real.getPositionUs() * rate / C.MICROS_PER_SECOND
            while (segments.size > 1 && segments[1].mixStart <= playedRealFrames) {
                segments.removeFirst()
            }
            val segment = segments.firstOrNull() ?: return consumedFrames
            return when {
                playedRealFrames < segment.mixStart -> segment.deckStart
                playedRealFrames < segment.mixStart + segment.length ->
                    segment.deckStart + (playedRealFrames - segment.mixStart)
                else -> segment.deckStart + segment.length
            }
        }

        /** 本 deck 第 [frame] 帧的媒体时间，sink 没给过时间时返回 null */
        fun frameToMediaUs(frame: Long): Long? {
            val anchor = timeAnchors.lastOrNull { it.frame <= frame } ?: timeAnchors.firstOrNull() ?: return null
            return anchor.mediaUs + ((frame - anchor.frame) * C.MICROS_PER_SECOND * anchor.speed.toDouble() / rate).toLong()
        }

        /** 媒体时间 [mediaUs] 对应本 deck 的第几帧，sink 没给过时间时返回 null */
        fun mediaUsToFrame(mediaUs: Long): Long? {
            val anchor = timeAnchors.lastOrNull { it.mediaUs <= mediaUs } ?: timeAnchors.firstOrNull() ?: return null
            return anchor.frame + ((mediaUs - anchor.mediaUs) * rate / (C.MICROS_PER_SECOND * anchor.speed.toDouble())).roundToLong()
        }

        override fun onWriteMediaTime(mediaTimeUs: Long, speed: Float) {
            synchronized(lock) {
                if (released) return
                val r = resampler
                val frame = if (r != null) {
                    // 同一首歌从哪开始都落在同一组采样点上，两个播放器的 deck 才能逐帧对齐
                    if (r.inputFrames == 0L) r.alignToMedia(mediaTimeUs)
                    r.outputFrameOf(r.inputFrames).roundToLong()
                } else {
                    consumedFrames + ring.size
                }
                val last = timeAnchors.lastOrNull()
                if (last != null && last.speed == speed) {
                    // 和上一个锚点推算出来的一致（差不到一帧）就不用记，只有不连续或变速时才加新锚点
                    val predicted = last.mediaUs + ((frame - last.frame) * C.MICROS_PER_SECOND * speed.toDouble() / rate).toLong()
                    if (abs(predicted - mediaTimeUs) * rate < C.MICROS_PER_SECOND) return
                }
                if (last != null && last.speed == speed) recordJump(mediaTimeUs - last.mediaUs -
                    ((frame - last.frame) * C.MICROS_PER_SECOND * speed.toDouble() / rate).toLong())
                if (last != null && last.frame == frame) timeAnchors.removeLast()
                timeAnchors.addLast(TimeAnchor(frame, mediaTimeUs, speed))
                // 已经播掉的锚点只留最近一个，作为当前帧的起点
                while (timeAnchors.size > 1 && timeAnchors[1].frame <= consumedFrames) timeAnchors.removeFirst()
                while (timeAnchors.size > MAX_TIME_ANCHORS) timeAnchors.removeFirst()
            }
        }

        /** 过渡期间这一路写进来的数据在媒体时间上跳了一下（丢数据或重复） */
        private fun recordJump(jumpUs: Long) {
            val t = transition ?: return
            when {
                this === t.incoming && mode == DeckMode.ACTIVE -> t.inJumps++
                this === t.outgoing -> t.outJumps++
                else -> return
            }
            t.maxJumpUs = maxOf(t.maxJumpUs, abs(jumpUs))
            NativeLog.info(
                LogTags.AUDIO,
                "mixer.transition.media_jump",
                mapOf("mixer.role" to role.name.lowercase(), "mixer.jump_ms" to jumpUs / 1000.0),
            )
        }

        fun forEachListener(action: (AudioOutput.Listener) -> Unit) = listeners.forEach(action)

        /** 重采样器里还有没进缓冲的输出时补进去（缓冲被混掉一部分之后） */
        fun refill() {
            resampler?.render(ring)
        }

        fun notifyReleased() = listeners.forEach { it.onReleased() }

        override fun write(buffer: ByteBuffer, encodedAccessUnitCount: Int, presentationTimeUs: Long): Boolean {
            synchronized(lock) {
                out.pendingWriteException?.let {
                    out.pendingWriteException = null
                    throw it
                }
                if (mode == DeckMode.DONE) {
                    consumedFrames += buffer.remaining().toLong() / (channels * BYTES_PER_FLOAT) * rate / config.sampleRate
                    buffer.position(buffer.limit())
                    return true
                }
                // 缓冲只有几十毫秒：收一段推一段，直到真实输出也写满再告诉 sink「满了」。
                // 只收一个缓冲就返回的话，真实 AudioTrack 只会存着一两个缓冲的数据，蓝牙这种按大块取数的输出会频繁欠载
                out.pump()
                while (buffer.hasRemaining()) {
                    val before = buffer.remaining()
                    val r = resampler
                    if (r != null) {
                        r.write(buffer)
                        r.render(ring)
                    } else {
                        ring.write(buffer)
                    }
                    out.pump()
                    if (buffer.remaining() == before || ring.isFull) break
                }
                out.pendingWriteException?.let {
                    out.pendingWriteException = null
                    throw it
                }
                return !buffer.hasRemaining()
            }
        }

        override fun getPositionUs(): Long {
            synchronized(lock) {
                if (released) return 0
                out.pump()
                val realUs = out.real.getPositionUs()
                val playedFrames = realUs * rate / C.MICROS_PER_SECOND
                while (segments.size > 1 && segments[1].mixStart <= playedFrames) {
                    segments.removeFirst()
                }
                val segment = segments.firstOrNull() ?: return deckFramesToUs(consumedFrames)
                return when {
                    playedFrames < segment.mixStart -> deckFramesToUs(segment.deckStart)
                    playedFrames < segment.mixStart + segment.length ->
                        // 在这一段里，deck 帧和真实输出帧是一一对应的，直接平移真实输出的时间，保留它的平滑
                        realUs - deckFramesToUs(segment.mixStart - segment.deckStart)
                    // 缓冲空了说明后面的帧都已经混掉或者丢弃了，算作放完
                    ring.size == 0 -> maxOf(deckFramesToUs(consumedFrames), endedInputUs())
                    else -> deckFramesToUs(segment.deckStart + segment.length)
                }
            }
        }

        /**
         * 重采样时输出帧数按采样点取整，可能比输入少算一点时间；输入已经全部放完时按输入的时长报，
         * 否则 sink 会以为还有一帧没播
         */
        private fun endedInputUs(): Long {
            val r = resampler ?: return 0
            if (!ended) return 0
            return (r.inputFrames * C.MICROS_PER_SECOND + config.sampleRate - 1) / config.sampleRate
        }

        // 向上取整：sink 判断“是否还有没播完的数据”时会把这个时间再换回帧数，向下取整会少一帧，永远播不完
        private fun deckFramesToUs(frames: Long) =
            (frames * C.MICROS_PER_SECOND + rate - 1) / rate

        override fun play() {
            synchronized(lock) {
                if (released) return
                playing = true
                out.updatePlayState()
                out.pump()
            }
        }

        override fun pause() {
            synchronized(lock) {
                if (released) return
                playing = false
                if (transition != null) {
                    NativeLog.info(LogTags.AUDIO, "mixer.deck.paused", mapOf("mixer.role" to role.name.lowercase()))
                }
                out.updatePlayState()
            }
        }

        override fun stop() {
            synchronized(lock) {
                if (released) return
                stopped = true
                resampler?.let {
                    it.end()
                    it.render(ring)
                }
                out.pump()
            }
        }

        override fun flush() {
            synchronized(lock) {
                if (released) return
                ring.clear()
                segments.clear()
                timeAnchors.clear()
                consumedFrames = 0
                stopped = false
                started = false
                resampler?.reset()
                if (out.decks.size == 1) {
                    // 一个人放的时候 seek 是天然的断点：重采样进来的 deck 借这个机会回到原采样率直通
                    if (resampler != null && transition == null) moveToNativeOutput(this) else out.flush()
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
                    outputs.forEach { it.real.setVolume(volume) }
                }
            }
        }

        override fun isOffloadedPlayback() = false

        override fun getAudioSessionId(): Int = synchronized(lock) {
            out.real.audioSessionId
        }

        override fun getSampleRate() = config.sampleRate

        override fun getBufferSizeInFrames(): Long = synchronized(lock) {
            (out.real.bufferSizeInFrames + MAIN_RING_FRAMES) * config.sampleRate / rate
        }

        override fun getPlaybackParameters(): PlaybackParameters = PlaybackParameters.DEFAULT

        override fun setPlaybackParameters(playbackParameters: PlaybackParameters) {
            // 混音的 deck 不用 AudioTrack 倍速（见 bypassReason），倍速在 sink 里用 Sonic 做
        }

        override fun isStalled(): Boolean = synchronized(lock) { out.real.isStalled }

        override fun addListener(listener: AudioOutput.Listener) {
            listeners.add(listener)
        }

        override fun removeListener(listener: AudioOutput.Listener) {
            listeners.remove(listener)
        }

        override fun setOffloadDelayPadding(delayInFrames: Int, paddingInFrames: Int) = Unit

        override fun setOffloadEndOfStream() = Unit

        override fun setPlayerId(playerId: PlayerId) {
            if (role != DeckRole.MAIN) return
            synchronized(lock) { out.real.setPlayerId(playerId) }
        }

        override fun attachAuxEffect(effectId: Int) {
            if (role != DeckRole.MAIN) return
            synchronized(lock) { out.real.attachAuxEffect(effectId) }
        }

        override fun setAuxEffectSendLevel(level: Float) {
            if (role != DeckRole.MAIN) return
            synchronized(lock) { out.real.setAuxEffectSendLevel(level) }
        }

        override fun setPreferredDevice(preferredDevice: AudioDeviceInfo?) {
            if (role != DeckRole.MAIN) return
            synchronized(lock) { out.real.setPreferredDevice(preferredDevice) }
        }
    }

    /** 真实输出的回调转给当前所有 deck */
    private inner class RealOutputListener(private val out: Output) : AudioOutput.Listener {
        val pendingReleased = ArrayList<Deck>()

        private fun currentDecks(): List<Deck> = synchronized(lock) { out.decks.toList() }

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

    /**
     * Media3 的 [AudioTrackAudioOutputProvider] 只能在一个播放线程上用，辅助播放器有自己的播放线程，
     * 所以它拿一个自己的 provider 回答格式查询；真实输出只由主播放器那份 provider 创建。
     */
    private inner class DeckProvider(private val role: DeckRole) : AudioOutputProvider {
        private val listeners = ArrayList<AudioOutputProvider.Listener>()
        private var released = false
        private var ownProvider: AudioTrackAudioOutputProvider? = null

        private fun provider(): AudioTrackAudioOutputProvider {
            if (role == DeckRole.MAIN) return sharedProvider()
            ownProvider?.let { return it }
            return AudioTrackAudioOutputProvider.Builder(appContext).build().also { ownProvider = it }
        }

        override fun getFormatSupport(
            formatConfig: AudioOutputProvider.FormatConfig,
        ): AudioOutputProvider.FormatSupport = synchronized(lock) {
            provider().getFormatSupport(formatConfig)
        }

        override fun getOutputConfig(
            formatConfig: AudioOutputProvider.FormatConfig,
        ): AudioOutputProvider.OutputConfig = synchronized(lock) {
            provider().getOutputConfig(formatConfig)
        }

        override fun getAudioOutput(config: AudioOutputProvider.OutputConfig): AudioOutput =
            openOutput(role, config)

        override fun addListener(listener: AudioOutputProvider.Listener) {
            synchronized(lock) {
                listeners.add(listener)
                provider().addListener(listener)
            }
        }

        override fun removeListener(listener: AudioOutputProvider.Listener) {
            synchronized(lock) {
                listeners.remove(listener)
                (if (role == DeckRole.MAIN) outputProvider else ownProvider)?.removeListener(listener)
            }
        }

        override fun setClock(clock: Clock) {
            synchronized(lock) { provider().setClock(clock) }
        }

        override fun release() {
            synchronized(lock) {
                if (released) return
                released = true
                val p = if (role == DeckRole.MAIN) outputProvider else ownProvider
                listeners.forEach { p?.removeListener(it) }
                listeners.clear()
                ownProvider?.release()
                ownProvider = null
            }
            releaseProviderRef()
        }
    }

    private companion object {
        /** 主 deck 自己最多攒多少帧。只在真实输出写满时才会攒，单路播放时基本是空的 */
        const val MAIN_RING_FRAMES = 4096

        /** 辅助 deck 等切点时能攒多长：要盖住 seek 位置到切点之后对齐窗口的范围 */
        const val AUX_RING_US = 3_000_000L

        /** 一次混多少帧 */
        const val MIX_CHUNK_FRAMES = 1024

        /** 换低音的过渡时长，短到听着像 DJ 推一下 EQ，长到不出爆音 */
        const val BASS_SWAP_RAMP_US = 60_000L

        /** 限幅的上限（约 −0.3dBFS）、起压和松开的时间 */
        const val LIMIT_CEILING = 0.966f
        const val LIMIT_ATTACK_SEC = 0.002
        const val LIMIT_RELEASE_SEC = 0.25

        /** 换低音的分频点 */
        const val BASS_SWAP_CUTOFF_HZ = 200.0

        /** 滤波扫频的高端：下一首刚进来、上一首快走完时只留这以上的声音（镲、军鼓的亮部） */
        const val SWEEP_TOP_HZ = 1000.0

        const val BYTES_PER_FLOAT = 4

        /** 对齐用的主 deck 波形长度 */
        const val HISTORY_FRAMES = 4096

        /** 每个 deck 最多留多少个时间锚点，正常播放只有一个，seek/变速才会多 */
        const val MAX_TIME_ANCHORS = 64

        /** 在预期位置前后多大范围里找对齐点 */
        const val ALIGN_WINDOW_US = 400_000L

        const val COARSE_BOX = 16
        const val COARSE_STEP = 4

        /** 归一化误差超过这个值就认为没对上 */
        const val ALIGN_MAX_ERROR = 0.05

        /** 低于这个平均功率（约 -80 dB）当作静音，不用对齐 */
        const val SILENCE_POWER = 1e-8

        /** 主 deck 越过切点多久辅助 deck 还没准备好就放弃 */
        const val SPLICE_DEADLINE_US = 800_000L

        /**
         * 两首叠在一起时中频最多压多少 dB（两首一样响时压满，叠得越少压得越少）。
         * 两首的人声、主旋律都挤在中频，压一点能少打架；和低音互换一起用
         */
        const val MID_DIP_DB = 3f

        /** 等功率交叉的中点，两首增益都是 √½ */
        const val EQUAL_POWER_GAIN = 0.70710677f

        /** 切点处交叉的长度（48 kHz 下 10 ms） */
        const val SPLICE_RAMP_FRAMES = 480

        /** 下一首来晚了的时候，淡入至少这么长 */
        const val MIN_FADE_IN_US = 500_000L

        /** 提前多久让主播放器切到下一首：切歌（seek、重建输出、解码第一块）一般要 200–300ms */
        const val INCOMING_LEAD_US = 400_000L

        val EMPTY_BUFFER: ByteBuffer = ByteBuffer.allocateDirect(0).order(ByteOrder.nativeOrder())

        fun usToFrames(us: Long, sampleRate: Int): Long = us * sampleRate / C.MICROS_PER_SECOND

        /** 下一首第 [k] 帧的淡入增益：等功率曲线 sin */
        fun fadeInGain(k: Long, frames: Long): Float =
            if (k >= frames) 1f else sin(PI / 2 * k / frames).toFloat()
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
