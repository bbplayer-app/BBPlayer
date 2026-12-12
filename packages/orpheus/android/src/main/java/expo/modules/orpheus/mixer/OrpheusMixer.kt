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
import kotlin.math.sin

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
     */
    class TransitionRequest(
        val sourceStartUs: Long,
        val cutUs: Long,
        val outHoldUs: Long,
        val outFadeUs: Long,
        val inOffsetUs: Long,
        val inFadeUs: Long,
        val mainPositionUs: Long,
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
                ),
            )
            return null
        }
    }

    /**
     * 取消当前的过渡。还没接上时直接作废（不回调）；已经接上时让上一首在 [fadeMs] 内淡出，
     * 淡完后照常回调 [TransitionListener.onOutgoingFinished]。
     */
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
            return if (aux.ring.isFull || aux.stopped) {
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
        // 两边接下来的帧是同一段声音，在极短的一段里交叉一下，万一差了几帧也不会有爆音
        val ramp = minOf(SPLICE_RAMP_FRAMES, main.ring.size, aux.ring.size)
        main.mode = DeckMode.HELD
        main.history = null
        main.spliceRampTotal = ramp
        main.spliceRampLeft = ramp
        t.spliceRampFrames = ramp
        t.phase = Phase.SPLICED
        t.outgoing = aux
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
        NativeLog.info(LogTags.AUDIO, "mixer.transition.finished", mapOf("mixer.reason" to reason))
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
            // 参数和当前输出组不一样（比如下一首采样率不同），或者当前组已经 stop：另开一组。
            // 旧组里如果还有上一首在淡出，两组同时出声，下一首照样能淡入
            val out = current?.takeIf { it.accepts(config) } ?: createOutput(config).also { current = it }
            val deck = Deck(role, out, MAIN_RING_FRAMES)
            val t = transition
            if (t != null && t.phase == Phase.SPLICED && !t.incomingClosed) {
                // 接上之后主播放器出来的第一个 deck 就是下一首
                t.incomingClosed = true
                t.incoming = deck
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
            !target.accepts(config) -> "config_mismatch"
            else -> null
        }
        if (reason == null && target != null) {
            val deck = Deck(DeckRole.AUX, target, usToFrames(AUX_RING_US, config.sampleRate).toInt())
            deck.mode = DeckMode.ARMED
            target.decks.add(deck)
            return deck
        }
        // 丢弃数据的 deck 不出声，挂在一个不出声的占位组上
        val placeholder = target ?: current ?: createOutput(config).also { current = it }
        val deck = Deck(DeckRole.AUX, placeholder, 1)
        deck.mode = DeckMode.DONE
        placeholder.decks.add(deck)
        logBypass(DeckRole.AUX, config, reason ?: "no_output")
        if (t != null && t.phase == Phase.ARMED) abortTransition(t, reason ?: "no_output")
        return deck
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
        var pendingWriteException: AudioOutput.WriteException? = null

        fun accepts(config: AudioOutputProvider.OutputConfig): Boolean =
            !stopped &&
                this.config.sampleRate == config.sampleRate &&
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
            var limit = MIX_CHUNK_FRAMES
            val t = transition
            if (t != null) {
                if (t.phase == Phase.ARMED && t.mainDeck.out === this) limit = minOf(limit, checkArmed(t))
                // 下一首在同一组里等着进来：这一块只混到它该进来的那一帧，让它准时进
                val incoming = t.incoming
                if (incoming != null && incoming.out === this && t.outgoing?.out === this && isWaiting(incoming, t)) {
                    limit = minOf(limit, (t.inOffsetFrames - t.outgoingPos).toInt().coerceAtLeast(1))
                }
            }

            var gatingFrames = Int.MAX_VALUE
            var hasGating = false
            var drainingFrames = 0
            for (deck in decks) {
                if (!deck.playing || !deck.isMixed || isWaiting(deck, t)) continue
                if (deck.stopped) {
                    drainingFrames = maxOf(drainingFrames, deck.ring.size)
                } else if (deck.started || deck.ring.size > 0) {
                    hasGating = true
                    gatingFrames = minOf(gatingFrames, deck.ring.size)
                }
            }
            val frames = minOf(if (hasGating) gatingFrames else drainingFrames, limit)
            if (frames <= 0) return false

            val samples = frames * channels
            val mix = mixScratch
            mix.fill(0f, 0, samples)
            var outgoingDone = false
            for (deck in decks) {
                if (!deck.playing) continue
                when (deck.mode) {
                    DeckMode.ACTIVE -> {
                        if (isWaiting(deck, t)) continue
                        val take = minOf(frames, deck.ring.size)
                        if (take == 0) continue
                        var g0 = if (deck.role == DeckRole.MAIN) 1f else deck.gain
                        var g1 = g0
                        if (deck.fadeInFrames > 0) {
                            g0 *= fadeInGain(deck.fadeInPos, deck.fadeInFrames)
                            g1 *= fadeInGain(deck.fadeInPos + take, deck.fadeInFrames)
                            deck.fadeInPos += take
                            if (deck.fadeInPos >= deck.fadeInFrames) deck.fadeInFrames = 0
                        }
                        deck.ring.readAdd(mix, take, g0, g1, deck.history)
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
                        }
                        val muted = minOf(frames - ramp, deck.ring.size)
                        if (muted > 0) {
                            deck.ring.skip(muted)
                            deck.recordSegment(mixedFrames + ramp, muted)
                        }
                    }

                    DeckMode.OUTGOING -> {
                        if (t == null || deck !== t.outgoing) continue
                        val take = minOf(frames, deck.ring.size)
                        if (take == 0) {
                            if (deck.stopped) outgoingDone = true
                            continue
                        }
                        val k0 = t.outgoingPos
                        val k1 = k0 + take
                        val g0 = deck.gain * t.outgoingGain(k0) * t.spliceInGain(k0)
                        val g1 = deck.gain * t.outgoingGain(k1) * t.spliceInGain(k1)
                        deck.ring.readAdd(mix, take, g0, g1, null)
                        deck.recordSegment(mixedFrames, take)
                        t.outgoingPos = k1
                        if (t.outgoingGain(k1) <= 0f || (deck.stopped && deck.ring.size == 0)) outgoingDone = true
                    }

                    DeckMode.ARMED, DeckMode.DONE -> Unit
                }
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

        private fun maybeStop() {
            if (stopped || pendingOut.hasRemaining()) return
            val mixed = decks.filter { it.isMixed }
            if (mixed.isEmpty() || decks.any { it.mode == DeckMode.HELD || it.mode == DeckMode.ARMED }) return
            if (mixed.any { !it.stopped || it.ring.size > 0 }) return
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
        val holdFrames: Long,
        val fadeFrames: Long,
        val inOffsetFrames: Long,
        val inFadeFrames: Long,
    ) {
        var phase = Phase.ARMED
        var outgoing: Deck? = null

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

        fun spliceInGain(k: Long): Float =
            if (spliceRampFrames <= 0 || k >= spliceRampFrames) 1f else k.toFloat() / spliceRampFrames
    }

    /** 一路 sink 的虚拟输出 */
    private inner class Deck(
        val role: DeckRole,
        /** 这个 deck 混进哪个输出组，采样率和声道跟它一致 */
        val out: Output,
        ringFrames: Int,
    ) : AudioOutput, MediaTimedOutput {
        val rate = out.rate
        private val channels = out.channels
        val ring = FloatRing(ringFrames, channels)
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
        var spliceRampTotal = 0
        var spliceRampLeft = 0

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
                val frame = consumedFrames + ring.size
                val last = timeAnchors.lastOrNull()
                if (last != null && last.speed == speed) {
                    // 和上一个锚点推算出来的一致（差不到一帧）就不用记，只有不连续或变速时才加新锚点
                    val predicted = last.mediaUs + ((frame - last.frame) * C.MICROS_PER_SECOND * speed.toDouble() / rate).toLong()
                    if (abs(predicted - mediaTimeUs) * rate < C.MICROS_PER_SECOND) return
                }
                if (last != null && last.frame == frame) timeAnchors.removeLast()
                timeAnchors.addLast(TimeAnchor(frame, mediaTimeUs, speed))
                // 已经播掉的锚点只留最近一个，作为当前帧的起点
                while (timeAnchors.size > 1 && timeAnchors[1].frame <= consumedFrames) timeAnchors.removeFirst()
                while (timeAnchors.size > MAX_TIME_ANCHORS) timeAnchors.removeFirst()
            }
        }

        fun forEachListener(action: (AudioOutput.Listener) -> Unit) = listeners.forEach(action)

        fun notifyReleased() = listeners.forEach { it.onReleased() }

        override fun write(buffer: ByteBuffer, encodedAccessUnitCount: Int, presentationTimeUs: Long): Boolean {
            synchronized(lock) {
                out.pendingWriteException?.let {
                    out.pendingWriteException = null
                    throw it
                }
                if (mode == DeckMode.DONE) {
                    consumedFrames += buffer.remaining() / (channels * BYTES_PER_FLOAT)
                    buffer.position(buffer.limit())
                    return true
                }
                // 缓冲只有几十毫秒：收一段推一段，直到真实输出也写满再告诉 sink「满了」。
                // 只收一个缓冲就返回的话，真实 AudioTrack 只会存着一两个缓冲的数据，蓝牙这种按大块取数的输出会频繁欠载
                out.pump()
                while (buffer.hasRemaining()) {
                    val before = buffer.remaining()
                    ring.write(buffer)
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
                    else -> deckFramesToUs(if (ring.size == 0) consumedFrames else segment.deckStart + segment.length)
                }
            }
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
                out.updatePlayState()
            }
        }

        override fun stop() {
            synchronized(lock) {
                if (released) return
                stopped = true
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
                if (out.decks.size == 1) out.flush()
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

        override fun getSampleRate() = rate

        override fun getBufferSizeInFrames(): Long = synchronized(lock) {
            out.real.bufferSizeInFrames + MAIN_RING_FRAMES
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

    /** 读指针之后第 [offset] 帧的各声道平均值 */
    fun monoAt(offset: Int): Float {
        val base = ((readFrame + offset) % capacityFrames) * channels
        var sum = 0f
        for (c in 0 until channels) sum += data[base + c]
        return sum / channels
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
    fun readAdd(dst: FloatArray, frames: Int, gainStart: Float, gainEnd: Float, history: MonoHistory?) {
        var dstIndex = 0
        var remaining = frames
        var frameIndex = 0
        val constant = gainStart == gainEnd
        val step = if (frames > 0) (gainEnd - gainStart) / frames else 0f
        while (remaining > 0) {
            val run = minOf(remaining, capacityFrames - readFrame)
            var srcIndex = readFrame * channels
            if (history == null && constant && gainStart == 1f) {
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
