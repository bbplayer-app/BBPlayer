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
import kotlin.math.log10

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
) {
    enum class Kind { TAIL, HEAD }

    enum class Status { NONE, PENDING, READY, FAILED }

    /**
     * 一段音频的响度包络。
     *
     * @param startUs 第一块的媒体时间
     * @param blockUs 一块多长
     * @param db 每块的均方响度（dBFS），这一块没有数据时是 NaN
     * @param endUs 实际解码到的最后的媒体时间（结尾分析时就是这首真正的长度）
     * @param beats 节拍网格（拍子不清楚、太短时是 null），时间换成了媒体时间
     * @param key 这一段的调性，算不出来时是 null
     */
    class Envelope(
        val startUs: Long,
        val blockUs: Long,
        val db: FloatArray,
        val endUs: Long,
        val beats: Beats?,
        val key: KeyDetector.Key? = null,
    ) {
        fun blockStartUs(i: Int): Long = startUs + i * blockUs
    }

    /**
     * 节拍网格。第 n 拍在 [firstBeatUs] + n * [periodUs]（媒体时间）。
     *
     * [BeatTracker] 只认一个层级，可能是真实速度的一半或两倍；比较两首时要把 2 倍关系也算作一致。
     */
    class Beats(
        val bpm: Double,
        val periodUs: Double,
        val firstBeatUs: Long,
        val count: Int,
        val confidence: Double,
        val grid: BeatTracker.Grid,
    )

    private class Job(val item: MediaItem, val kind: Kind, val startUs: Long, val endUs: Long) {
        val blockUs = if (kind == Kind.HEAD) HEAD_BLOCK_US else TAIL_BLOCK_US

        /** 包络只要这么长；再往后只喂给节拍检测 */
        val envelopeEndUs = if (kind == Kind.HEAD) HEAD_WINDOW_US else Long.MAX_VALUE
        val key = Key(item.mediaId, kind)
    }

    private data class Key(val mediaId: String, val kind: Kind)

    private val handler = Handler(Looper.getMainLooper())
    private val collector = Collector(modelLoader)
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
    }

    private fun complete(job: Job, ok: Boolean, reason: String? = null) {
        if (running !== job) return
        handler.removeCallbacks(timeoutRunnable)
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
                g.structure?.let { st ->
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

    /** 在分析播放器的播放线程上收 PCM，按块累加 */
    private class Collector(private val modelLoader: (() -> BeatModel)?) : PcmConsumer {
        private val lock = Any()
        private var active = false
        private var windowStartUs = 0L
        private var windowEndUs = 0L
        private var envelopeEndUs = Long.MAX_VALUE
        private var blockUs = TAIL_BLOCK_US
        private var beatsBeforeFade = false

        /** 频谱：按第一次收到的采样率建，中途采样率变了或跳转过就放弃 */
        private var frontend: AudioFrontend? = null
        private var trackerRate = 0
        private var model: BeatModel? = null
        private var modelFailed = false
        private var key: KeyDetector.Key? = null
        private var trackerFailed = false
        private var trackerOriginUs = C.TIME_UNSET
        private var mono = FloatArray(0)
        private var grid: BeatTracker.Grid? = null
        private var gridDone = false
        private var beatNanos = 0L
        private var sumSq = DoubleArray(0)
        private var counts = IntArray(0)
        private var lastEndUs = C.TIME_UNSET
        private var maxEndUs = C.TIME_UNSET
        private var onReachedEnd: (() -> Unit)? = null

        fun begin(startUs: Long, endUs: Long, envelopeEndUs: Long, blockUs: Long, onReachedEnd: () -> Unit) {
            synchronized(lock) {
                // 多留一点余量，实际时长可能比标称的长
                val blocks = ((minOf(endUs, envelopeEndUs) - startUs + TAIL_SLACK_US) / blockUs).toInt()
                active = true
                this.blockUs = blockUs
                beatsBeforeFade = envelopeEndUs == Long.MAX_VALUE
                windowStartUs = startUs
                windowEndUs = endUs
                this.envelopeEndUs = envelopeEndUs
                frontend = null
                key = null
                trackerRate = 0
                trackerFailed = false
                trackerOriginUs = C.TIME_UNSET
                grid = null
                gridDone = false
                beatNanos = 0
                sumSq = DoubleArray(blocks)
                counts = IntArray(blocks)
                lastEndUs = C.TIME_UNSET
                maxEndUs = C.TIME_UNSET
                this.onReachedEnd = onReachedEnd
            }
        }

        fun beatElapsedMs(): Long = synchronized(lock) { beatNanos / 1_000_000 }

        /**
         * 算频谱、跑模型、找拍子、判调性（只跑一次）。在分析播放器的线程上调用，避免占主线程。
         * [heavy] 为 false 时（超时等走主线程的收尾）直接放弃，不在主线程上跑这些
         */
        private fun finishBeats(heavy: Boolean = true) {
            if (gridDone) return
            gridDone = true
            val fe = frontend ?: return
            frontend = null
            if (trackerFailed || !heavy) return
            val start = System.nanoTime()
            runCatching {
                val spectra = fe.finish() ?: return@runCatching
                val activations = beatModel()?.let { m ->
                    runCatching { m.run(spectra) }
                        .onFailure { NativeLog.warning(LogTags.AUDIO, "crossfade.beat_model_failed", error = it) }
                        .getOrNull()
                }
                // 结尾只用渐弱开始之前的部分：渐弱里的拍子越来越弱，会把置信度拉低
                val fadeStartUs = if (beatsBeforeFade) {
                    buildEnvelope(null)?.let { TransitionPlanner.tailShape(it) }?.fadeStartUs
                } else {
                    null
                }
                grid = BeatTracker().analyze(
                    spectra,
                    activations,
                    fadeStartUs?.let { (it - trackerOriginUs).toDouble() } ?: Double.MAX_VALUE,
                )
                key = KeyDetector.detect(spectra)
            }
            beatNanos += System.nanoTime() - start
        }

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

        fun release() {
            synchronized(lock) {
                model?.close()
                model = null
            }
        }

        fun decodedToUs(): Long = synchronized(lock) { if (maxEndUs == C.TIME_UNSET) -1 else maxEndUs }

        /** 结束当前任务，返回包络（一块数据都没有时返回 null） */
        fun end(): Envelope? {
            synchronized(lock) {
                if (!active) return null
                active = false
                onReachedEnd = null
                finishBeats(heavy = false)
                val g = grid
                val beats = if (g == null || trackerOriginUs == C.TIME_UNSET) {
                    null
                } else {
                    Beats(
                        bpm = g.bpm,
                        periodUs = g.periodUs,
                        firstBeatUs = trackerOriginUs + g.firstBeatUs.toLong(),
                        count = g.beatCount,
                        confidence = g.confidence,
                        grid = g,
                    )
                }
                return buildEnvelope(beats)?.let { Envelope(it.startUs, it.blockUs, it.db, it.endUs, it.beats, key) }
            }
        }

        /** 用目前收到的数据拼包络，调用方持有锁 */
        private fun buildEnvelope(beats: Beats?): Envelope? {
            var last = -1
            for (i in counts.indices) if (counts[i] > 0) last = i
            if (last < 0 || maxEndUs == C.TIME_UNSET) return null
            val db = FloatArray(last + 1) { i ->
                if (counts[i] == 0) Float.NaN else (10 * log10(sumSq[i] / counts[i] + 1e-12)).toFloat()
            }
            return Envelope(windowStartUs, blockUs, db, maxEndUs, beats)
        }

        override fun onPcm(mediaTimeUs: Long, sampleRate: Int, channels: Int, encoding: Int, buffer: ByteBuffer) {
            synchronized(lock) {
                if (!active) return
                val startUs = if (mediaTimeUs != C.TIME_UNSET) mediaTimeUs else lastEndUs
                if (startUs == C.TIME_UNSET) return
                val isFloat = encoding == C.ENCODING_PCM_FLOAT
                if (!isFloat && encoding != C.ENCODING_PCM_16BIT) return
                val data = buffer.order(ByteOrder.nativeOrder())
                val frameBytes = channels * (if (isFloat) 4 else 2)
                val frames = data.remaining() / frameBytes
                val base = data.position()
                val feedBeats = !gridDone && !trackerFailed
                if (feedBeats && mono.size < frames) mono = FloatArray(frames)
                var monoStart = -1
                var monoCount = 0
                for (f in 0 until frames) {
                    val t = startUs + f * C.MICROS_PER_SECOND / sampleRate
                    if (t < windowStartUs) continue
                    var sum = 0.0
                    var power = 0.0
                    val off = base + f * frameBytes
                    for (c in 0 until channels) {
                        val v = if (isFloat) {
                            data.getFloat(off + c * 4).toDouble()
                        } else {
                            data.getShort(off + c * 2) / 32768.0
                        }
                        sum += v
                        power += v * v
                    }
                    if (feedBeats) {
                        if (monoStart < 0) monoStart = f
                        mono[monoCount++] = (sum / channels).toFloat()
                    }
                    if (t >= envelopeEndUs) continue
                    val block = ((t - windowStartUs) / blockUs).toInt()
                    if (block >= sumSq.size) continue
                    sumSq[block] += power / channels
                    counts[block]++
                }
                if (feedBeats && monoCount > 0) {
                    val beatStart = System.nanoTime()
                    if (frontend == null) {
                        frontend = AudioFrontend(sampleRate)
                        trackerRate = sampleRate
                        trackerOriginUs = startUs + monoStart * C.MICROS_PER_SECOND / sampleRate
                    }
                    if (sampleRate != trackerRate) {
                        trackerFailed = true
                    } else {
                        frontend?.push(mono, 0, monoCount)
                    }
                    beatNanos += System.nanoTime() - beatStart
                }
                val endUs = startUs + frames * C.MICROS_PER_SECOND / sampleRate
                lastEndUs = endUs
                if (maxEndUs == C.TIME_UNSET || endUs > maxEndUs) maxEndUs = endUs
                if (endUs >= windowEndUs) {
                    finishBeats()
                    onReachedEnd?.invoke()
                    onReachedEnd = null
                }
            }
        }

        override fun onFlush() {
            synchronized(lock) {
                lastEndUs = C.TIME_UNSET
                // 跳转过就接不上了，节拍网格不可信
                if (frontend != null) trackerFailed = true
            }
        }
    }

    companion object {
        /** 结尾包络一块的长度 */
        const val TAIL_BLOCK_US = 50_000L

        /** 开头包络一块的长度：要分辨几十毫秒的起音 */
        const val HEAD_BLOCK_US = 10_000L

        /** 结尾分析最后多长 */
        const val TAIL_WINDOW_US = 30_000_000L
        private const val TAIL_SLACK_US = 5_000_000L
        private const val TAIL_END_MARGIN_US = 100_000L

        /** 开头的响度包络最前面多长 */
        const val HEAD_WINDOW_US = 15_000_000L

        /** 开头分析实际解码多长：节拍检测要更长一段才稳 */
        private const val HEAD_BEAT_WINDOW_US = 30_000_000L

        private const val JOB_TIMEOUT_MS = 20_000L
        private const val MAX_RESULTS = 32
    }
}
