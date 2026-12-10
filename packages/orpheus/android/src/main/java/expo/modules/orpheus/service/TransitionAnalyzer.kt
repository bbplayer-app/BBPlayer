package expo.modules.orpheus.service

import android.os.Handler
import android.os.Looper
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer
import expo.modules.bbplayernative.telemetry.NativeLog
import expo.modules.orpheus.mixer.PcmConsumer
import expo.modules.orpheus.telemetry.LogTags
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.Executors

/**
 * 给智能过渡算音量包络：用一个不出声的播放器（见 [expo.modules.orpheus.mixer.AnalysisOutputProvider]）
 * 以解码速度跑一遍上一首的结尾（[Kind.TAIL]）或下一首的开头（[Kind.HEAD]），按块记下响度（结尾 [TAIL_BLOCK_US]，开头 [HEAD_BLOCK_US]，开头要量起音快慢所以更细）。
 *
 * 同一段音频只算一次频谱（[AudioFrontend]），拿去找拍子（[BeatTracker]，有 [BeatModel] 时用模型）和判断调性（[KeyDetector]）。
 *
 * 一次只跑一个任务，结果按歌缓存。只在主线程上使用。
 */
@UnstableApi
class TransitionAnalyzer(
    private val playerFactory: (PcmConsumer) -> ExoPlayer,
    /** 节拍模型；为 null 或加载失败时只用谱通量找拍子 */
    modelLoader: (() -> BeatModel)? = null,
    /** 人声模型（回声收尾躲人声用）；为 null 或加载失败时不做回声收尾 */
    vocalLoader: (() -> VocalModel)? = null,
) {
    enum class Kind { TAIL, HEAD }

    enum class Status { NONE, PENDING, READY, FAILED }

    private class Job(val item: MediaItem, val kind: Kind, val startUs: Long, val endUs: Long) {
        val blockUs = if (kind == Kind.HEAD) HEAD_BLOCK_US else TAIL_BLOCK_US

        /** 包络只要这么长；再往后只喂给节拍检测 */
        val envelopeEndUs = if (kind == Kind.HEAD) HEAD_WINDOW_US else Long.MAX_VALUE
        val key = Key(item.mediaId, kind)
    }

    private data class Key(val mediaId: String, val kind: Kind)

    private val handler = Handler(Looper.getMainLooper())

    /** 解码停在标称时长之前时，用已收到的部分把节拍算完（重活，不放主线程） */
    private val finisher = Executors.newSingleThreadExecutor { Thread(it, "OrpheusAnalysisFinish") }
    private var lastDecodedUs = -1L
    private var stalledChecks = 0
    private val collector = Collector(modelLoader, vocalLoader)
    private var player: ExoPlayer? = null
    private val queue = ArrayDeque<Job>()
    private var running: Job? = null
    private var runningStartedAt = 0L
    private val pending = HashSet<Key>()

    /** 每个任务结束（成功或失败）后在主线程上调用 */
    var onResult: ((mediaId: String, kind: Kind) -> Unit)? = null

    /** 最近的结果，null 表示分析失败 */
    private val results = object : LinkedHashMap<Key, Envelope?>(16, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<Key, Envelope?>?) = size > MAX_RESULTS
    }

    private val timeoutRunnable = Runnable {
        running?.let { job ->
            val p = player
            val diag = if (p == null) {
                "no_player"
            } else {
                "timeout state=${p.playbackState} pos=${p.currentPosition} buffered=${p.bufferedPosition} " +
                    "decoded_to=${collector.decodedToUs() / 1000}"
            }
            complete(job, ok = false, reason = diag)
        }
    }

    /**
     * 实际音频可能比播放器给的时长短（B 站 DASH 的时长按视频算，音频常短几百毫秒），解码到头也到不了
     * [Job.endUs]，分析播放器又停在缓冲里不进 ENDED，只能等超时。每秒看一次解码进度，
     * 连续 [STALL_CHECKS] 次没动、离标称结尾又不远，就按已收到的算完
     */
    private val stallRunnable = object : Runnable {
        override fun run() {
            val job = running ?: return
            val decoded = collector.decodedToUs()
            if (decoded >= 0 && decoded == lastDecodedUs) stalledChecks++ else stalledChecks = 0
            lastDecodedUs = decoded
            if (stalledChecks >= STALL_CHECKS && decoded >= job.endUs - STALL_TOLERANCE_US) {
                NativeLog.info(
                    LogTags.AUDIO,
                    "crossfade.analysis_stalled",
                    mapOf(
                        "track.id" to job.item.mediaId,
                        "crossfade.kind" to job.kind.name.lowercase(),
                        "crossfade.decoded_to_ms" to decoded / 1000,
                        "crossfade.end_ms" to job.endUs / 1000,
                    ),
                )
                finisher.execute {
                    collector.finishNow()
                    handler.post { if (running === job) complete(job, ok = true) }
                }
                return
            }
            handler.postDelayed(this, STALL_CHECK_MS)
        }
    }

    private val playerListener = object : Player.Listener {
        override fun onPlaybackStateChanged(playbackState: Int) {
            if (playbackState == Player.STATE_ENDED) running?.let { complete(it, ok = true) }
        }

        override fun onPlayerError(error: PlaybackException) {
            running?.let { complete(it, ok = false, reason = error.errorCodeName) }
        }
    }

    fun status(mediaId: String, kind: Kind): Status {
        val key = Key(mediaId, kind)
        return when {
            results.containsKey(key) -> if (results[key] != null) Status.READY else Status.FAILED
            key in pending -> Status.PENDING
            else -> Status.NONE
        }
    }

    fun envelope(mediaId: String, kind: Kind): Envelope? = results[Key(mediaId, kind)]

    /**
     * 排队分析。已经有结果或在排队的不重复做。
     *
     * @param durationMs 结尾分析时这首的时长，用来决定从哪里开始解码
     */
    fun request(item: MediaItem, kind: Kind, durationMs: Long = C.TIME_UNSET) {
        val key = Key(item.mediaId, kind)
        if (results.containsKey(key) || key in pending) return
        val job = when (kind) {
            Kind.TAIL -> {
                if (durationMs == C.TIME_UNSET || durationMs <= 0) return
                // 解码到标称时长前一点就算完成，不必等播放器进入 ENDED（实际更长的部分也会继续收，直到 ENDED）
                val durationUs = durationMs * 1000
                Job(item, kind, (durationUs - TAIL_WINDOW_US).coerceAtLeast(0), durationUs - TAIL_END_MARGIN_US)
            }

            Kind.HEAD -> Job(item, kind, 0, HEAD_BEAT_WINDOW_US)
        }
        pending.add(key)
        queue.addLast(job)
        startNext()
    }

    fun release() {
        handler.removeCallbacksAndMessages(null)
        finisher.shutdown()
        queue.clear()
        pending.clear()
        running = null
        collector.end()
        collector.release()
        player?.let {
            it.removeListener(playerListener)
            it.release()
        }
        player = null
    }

    private fun startNext() {
        if (running != null) return
        val job = queue.removeFirstOrNull() ?: return
        running = job
        runningStartedAt = System.nanoTime()
        collector.begin(job.startUs, job.endUs, job.envelopeEndUs, job.blockUs) { handler.post { if (running === job) complete(job, ok = true) } }
        val p = player ?: playerFactory(collector).also {
            it.addListener(playerListener)
            player = it
        }
        p.setMediaItem(job.item, job.startUs / 1000)
        p.prepare()
        p.play()
        handler.postDelayed(timeoutRunnable, JOB_TIMEOUT_MS)
        lastDecodedUs = -1L
        stalledChecks = 0
        handler.postDelayed(stallRunnable, STALL_CHECK_MS)
    }

    private fun complete(job: Job, ok: Boolean, reason: String? = null) {
        if (running !== job) return
        handler.removeCallbacks(timeoutRunnable)
        handler.removeCallbacks(stallRunnable)
        running = null
        val envelope = collector.end().takeIf { ok }
        player?.let {
            it.stop()
            it.clearMediaItems()
        }
        pending.remove(job.key)
        results[job.key] = envelope
        val elapsedMs = (System.nanoTime() - runningStartedAt) / 1_000_000
        if (envelope != null) {
            val attrs = mutableMapOf<String, Any>(
                "track.id" to job.item.mediaId,
                "track.title" to (job.item.mediaMetadata.title?.toString() ?: ""),
                "crossfade.kind" to job.kind.name.lowercase(),
                "crossfade.blocks" to envelope.db.size,
                "crossfade.end_ms" to envelope.endUs / 1000,
                "crossfade.elapsed_ms" to elapsedMs,
                "crossfade.beat_ms" to collector.beatElapsedMs(),
            )
            val b = envelope.beats
            if (b == null) {
                attrs["crossfade.bpm"] = "none"
            } else {
                val g = b.grid
                attrs["crossfade.bpm"] = "%.2f".format(b.bpm)
                attrs["crossfade.beat_confidence"] = "%.2f".format(b.confidence)
                attrs["crossfade.beat_hit"] = "%.2f".format(g.hitRatio)
                attrs["crossfade.beat_contrast"] = "%.2f".format(g.contrast)
                attrs["crossfade.beat_jitter_ms"] = "%.1f".format(g.jitterMs)
                attrs["crossfade.beat_drift_pct"] = "%.2f".format(g.driftPercent)
                attrs["crossfade.first_beat_ms"] = b.firstBeatUs / 1000
                attrs["crossfade.beat_count"] = b.count
                attrs["crossfade.tempo_agreement"] = "%.2f".format(g.tempoAgreement)
                attrs["crossfade.percussion"] = "%.3f".format(g.percussion)
                attrs["crossfade.beat_model"] = g.model
                attrs["crossfade.beat_valid_ms"] = "${b.validFromUs / 1000}-${if (b.validToUs == Long.MAX_VALUE) "end" else b.validToUs / 1000}"
                g.structure?.let { st ->
                    attrs["crossfade.bar_beats"] = st.barBeats
                    attrs["crossfade.downbeat_ms"] = (b.firstBeatUs + st.downbeat * b.periodUs).toLong() / 1000
                    attrs["crossfade.downbeat_confidence"] = "%.2f".format(st.downbeatConfidence)
                    attrs["crossfade.phrase_ms"] = (b.firstBeatUs + st.phraseStart * b.periodUs).toLong() / 1000
                    attrs["crossfade.phrase_confidence"] = "%.2f".format(st.phraseConfidence)
                }
            }
            envelope.key?.let { k ->
                attrs["crossfade.key"] = k.name
                attrs["crossfade.camelot"] = k.camelot
                attrs["crossfade.key_confidence"] = "%.2f".format(k.confidence)
            }
            envelope.vocal?.let { v ->
                attrs["crossfade.vocal_ms"] = collector.vocalElapsedMs()
                attrs["crossfade.vocal_windows"] = v.probs.size
                attrs["crossfade.vocal_max"] = "%.2f".format(v.probs.maxOrNull() ?: 0f)
                attrs["crossfade.vocal_min"] = "%.2f".format(v.probs.minOrNull() ?: 0f)
            }
            NativeLog.info(LogTags.AUDIO, "crossfade.analyzed", attrs)
        } else {
            NativeLog.info(
                LogTags.AUDIO,
                "crossfade.analysis_failed",
                mapOf(
                    "track.id" to job.item.mediaId,
                    "track.title" to (job.item.mediaMetadata.title?.toString() ?: ""),
                    "crossfade.kind" to job.kind.name.lowercase(),
                    "crossfade.reason" to (reason ?: "no_audio"),
                    "crossfade.elapsed_ms" to elapsedMs,
                ),
            )
        }
        startNext()
        onResult?.invoke(job.item.mediaId, job.kind)
    }

    /** 在分析播放器的播放线程上收 PCM，交给 [SegmentAnalysis] */
    private class Collector(
        private val modelLoader: (() -> BeatModel)?,
        private val vocalLoader: (() -> VocalModel)?,
    ) : PcmConsumer {
        private val lock = Any()
        private var segment: SegmentAnalysis? = null
        private var onReachedEnd: (() -> Unit)? = null
        private var floats = FloatArray(0)
        private var model: BeatModel? = null
        private var modelFailed = false
        private var vocalModel: VocalModel? = null
        private var vocalFailed = false

        fun begin(startUs: Long, endUs: Long, envelopeEndUs: Long, blockUs: Long, onReachedEnd: () -> Unit) {
            synchronized(lock) {
                segment = SegmentAnalysis(
                    windowStartUs = startUs,
                    windowEndUs = endUs,
                    envelopeEndUs = envelopeEndUs,
                    blockUs = blockUs,
                    tail = envelopeEndUs == Long.MAX_VALUE,
                )
                this.onReachedEnd = onReachedEnd
            }
        }

        fun beatElapsedMs(): Long = synchronized(lock) { (segment?.beatNanos ?: lastBeatNanos) / 1_000_000 }

        private var lastBeatNanos = 0L

        /** 第一次用到时加载模型；失败一次就不再试 */
        private fun beatModel(): BeatModel? {
            model?.let { return it }
            val loader = modelLoader ?: return null
            if (modelFailed) return null
            return runCatching { loader() }
                .onSuccess { model = it }
                .onFailure {
                    modelFailed = true
                    NativeLog.warning(LogTags.AUDIO, "crossfade.beat_model_failed", error = it)
                }
                .getOrNull()
        }

        /** 同 [beatModel]，只在结尾分析时用到 */
        private fun vocalModel(): VocalModel? {
            vocalModel?.let { return it }
            val loader = vocalLoader ?: return null
            if (vocalFailed) return null
            return runCatching { loader() }
                .onSuccess { vocalModel = it }
                .onFailure {
                    vocalFailed = true
                    NativeLog.warning(LogTags.AUDIO, "crossfade.vocal_model_failed", error = it)
                }
                .getOrNull()
        }

        fun vocalElapsedMs(): Long = synchronized(lock) { (segment?.vocalNanos ?: lastVocalNanos) / 1_000_000 }

        private var lastVocalNanos = 0L

        fun release() {
            synchronized(lock) {
                model?.close()
                model = null
                vocalModel?.close()
                vocalModel = null
            }
        }

        fun decodedToUs(): Long = synchronized(lock) {
            val end = segment?.decodedToUs ?: SegmentAnalysis.UNSET
            if (end == SegmentAnalysis.UNSET) -1 else end
        }

        /** 结束当前任务，返回结果（一块数据都没有时返回 null）。没算完的节拍直接放弃，不在主线程上跑重活 */
        fun end(): Envelope? {
            synchronized(lock) {
                val s = segment ?: return null
                segment = null
                onReachedEnd = null
                s.abandonBeats()
                lastBeatNanos = s.beatNanos
                lastVocalNanos = s.vocalNanos
                return s.result()
            }
        }

        override fun onPcm(mediaTimeUs: Long, sampleRate: Int, channels: Int, encoding: Int, buffer: ByteBuffer) {
            synchronized(lock) {
                val s = segment ?: return
                val isFloat = encoding == C.ENCODING_PCM_FLOAT
                if (!isFloat && encoding != C.ENCODING_PCM_16BIT) return
                val data = buffer.order(ByteOrder.nativeOrder())
                val frameBytes = channels * (if (isFloat) 4 else 2)
                val frames = data.remaining() / frameBytes
                val samples = frames * channels
                if (floats.size < samples) floats = FloatArray(samples)
                val base = data.position()
                if (isFloat) {
                    for (i in 0 until samples) floats[i] = data.getFloat(base + i * 4)
                } else {
                    for (i in 0 until samples) floats[i] = data.getShort(base + i * 2) / 32768f
                }
                s.push(mediaTimeUs, sampleRate, channels, floats, frames)
                if (s.reachedEnd && !s.beatsDone) {
                    // 在分析播放器的线程上算，避免占主线程
                    finish(s)
                    onReachedEnd?.invoke()
                    onReachedEnd = null
                }
            }
        }

        private fun finish(s: SegmentAnalysis) {
            runCatching {
                s.finishBeats(
                    net = beatModel(),
                    onModelError = { NativeLog.warning(LogTags.AUDIO, "crossfade.beat_model_failed", error = it) },
                    vocalNet = if (s.tail) vocalModel() else null,
                    onVocalError = { NativeLog.warning(LogTags.AUDIO, "crossfade.vocal_model_failed", error = it) },
                )
            }.onFailure {
                s.abandonBeats()
                NativeLog.warning(LogTags.AUDIO, "crossfade.beat_analysis_failed", error = it)
            }
        }

        /** 解码停在窗口结尾之前：按已收到的部分把节拍算完，之后不再等 [onReachedEnd] */
        fun finishNow() {
            synchronized(lock) {
                val s = segment ?: return
                if (!s.beatsDone) finish(s)
                onReachedEnd = null
            }
        }

        override fun onFlush() {
            synchronized(lock) { segment?.discontinuity() }
        }
    }

    companion object {
        /** 结尾包络一块的长度 */
        const val TAIL_BLOCK_US = 50_000L

        /** 开头包络一块的长度：要分辨几十毫秒的起音 */
        const val HEAD_BLOCK_US = 10_000L

        /** 结尾分析最后多长 */
        const val TAIL_WINDOW_US = 45_000_000L
        private const val TAIL_END_MARGIN_US = 100_000L

        /** 开头的响度包络最前面多长 */
        const val HEAD_WINDOW_US = 15_000_000L

        /** 开头分析实际解码多长：节拍检测要更长一段才稳 */
        private const val HEAD_BEAT_WINDOW_US = 30_000_000L

        private const val JOB_TIMEOUT_MS = 20_000L
        private const val STALL_CHECK_MS = 1000L
        private const val STALL_CHECKS = 2

        /** 解码停在离标称结尾这么近以内，才当成“音频比标称短”按已收到的算 */
        private const val STALL_TOLERANCE_US = 3_000_000L
        private const val MAX_RESULTS = 32
    }
}
