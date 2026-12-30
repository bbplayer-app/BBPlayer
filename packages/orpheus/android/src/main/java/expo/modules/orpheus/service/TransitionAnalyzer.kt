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
import expo.modules.orpheus.util.playbackKey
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
    /** 磁盘缓存；为 null 时只在内存里缓存 */
    private val store: AnalysisStore? = null,
) {
    enum class Kind { TAIL, HEAD }

    enum class Status { NONE, PENDING, READY, FAILED }

    private class Job(
        val item: MediaItem,
        val sourceKey: String,
        val kind: Kind,
        val startUs: Long,
        val endUs: Long,
        val durationMs: Long,
    ) {
        val blockUs = if (kind == Kind.HEAD) HEAD_BLOCK_US else TAIL_BLOCK_US

        /** 包络只要这么长；再往后只喂给节拍检测 */
        val envelopeEndUs = if (kind == Kind.HEAD) HEAD_WINDOW_US else Long.MAX_VALUE
        val key = Key(item.playbackKey, kind)

        /** 已经交给 finisher 算节拍、等它收尾 */
        var finishing = false

        /** [Collector.begin] 给的编号 */
        var generation = 0
    }

    private data class Key(val mediaId: String, val kind: Kind)

    private val handler = Handler(Looper.getMainLooper())

    /** 解码停在标称时长之前时，用已收到的部分把节拍算完（重活，不放主线程） */
    private val finisher = Executors.newSingleThreadExecutor { Thread(it, "OrpheusAnalysisFinish") }
    private var lastDecodedUs = -1L
    private var lastBufferedMs = -1L
    private var stalledChecks = 0
    private val collector = Collector(modelLoader, vocalLoader)
    private var player: ExoPlayer? = null
    private val queue = ArrayDeque<Job>()
    private var running: Job? = null
    private var runningStartedAt = 0L
    private val pending = HashSet<Key>()
    private var released = false

    /** 每次 [clearResults] 加一；之前发出的磁盘读取回来时作废 */
    private var epoch = 0

    /** 每个任务结束（成功或失败）后在主线程上调用 */
    var onResult: ((mediaId: String, kind: Kind) -> Unit)? = null

    /** 最近的结果，null 表示分析失败 */
    private val results = object : LinkedHashMap<Key, Envelope?>(16, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<Key, Envelope?>?) = size > MAX_RESULTS
    }

    /** 磁盘里的整首结果，只用于头尾结果缺失时兜底 */
    private val fullResults = object : LinkedHashMap<String, Envelope?>(8, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, Envelope?>?) = size > MAX_RESULTS
    }
    private val fullProfiles = object : LinkedHashMap<String, FullProfile>(8, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, FullProfile>?) = size > MAX_RESULTS
    }
    private val fullPending = HashSet<String>()
    private val fullMissAt = HashMap<String, Long>()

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
            // 还在下载或解码就继续等：高码率音源（如 96kHz FLAC）在慢网络上下载只比实时快一点，
            // 固定时限会在它快下完时判失败。超时只在连续 JOB_TIMEOUT_MS 毫无进展时触发，总时长不超过 JOB_MAX_MS
            val buffered = player?.bufferedPosition ?: -1L
            val progressed = decoded > lastDecodedUs || buffered > lastBufferedMs
            lastDecodedUs = decoded
            lastBufferedMs = buffered
            if (progressed && (System.nanoTime() - runningStartedAt) / 1_000_000 < JOB_MAX_MS - JOB_TIMEOUT_MS) {
                handler.removeCallbacks(timeoutRunnable)
                handler.postDelayed(timeoutRunnable, JOB_TIMEOUT_MS)
            }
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
                finishThenComplete(job)
                return
            }
            handler.postDelayed(this, STALL_CHECK_MS)
        }
    }

    private val playerListener = object : Player.Listener {
        override fun onPlaybackStateChanged(playbackState: Int) {
            // 解码到头了：节拍要是还没算（实际音频比窗口短），在 finisher 上算完再收尾
            if (playbackState == Player.STATE_ENDED) running?.let { finishThenComplete(it) }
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

    fun fullEnvelope(mediaId: String): Envelope? = fullResults[mediaId]

    /** 整首语义摘要（EffNet 向量 / 风格 / LUFS），还没读到时为 null */
    fun fullProfile(mediaId: String): FullProfile? = fullProfiles[mediaId]

    /** 上一首结尾：优先 TAIL 的 50ms 包络，缺失时从 FULL 的整首包络切最后 45 秒 */
    fun tailEnvelope(mediaId: String, durationMs: Long): Envelope? {
        results[Key(mediaId, Kind.TAIL)]?.let { return it }
        return fullResults[mediaId]?.let { tailWindow(it, durationMs) }
    }

    /** 下一首开头：优先 HEAD 的 10ms 包络，缺失时从 FULL 的整首包络切最前 30 秒 */
    fun headEnvelope(mediaId: String): Envelope? {
        results[Key(mediaId, Kind.HEAD)]?.let { return it }
        return fullResults[mediaId]?.let { headWindow(it) }
    }

    /** 异步读磁盘里的 FULL 明细；没有就留空，不触发任何解码分析 */
    fun requestFull(item: MediaItem, durationMs: Long) {
        val mediaId = item.playbackKey
        if (released || fullResults.containsKey(mediaId) || mediaId in fullPending) return
        val now = System.currentTimeMillis()
        if (now - (fullMissAt[mediaId] ?: 0L) < FULL_RETRY_MS) return
        fullPending.add(mediaId)
        val s = store
        if (s == null) {
            fullPending.remove(mediaId)
            return
        }
        val e = epoch
        s.loadFull(mediaId, SourceVariant.of(item), durationMs) { envelope, profile ->
            if (released || e != epoch) return@loadFull
            fullPending.remove(mediaId)
            if (envelope != null) {
                fullResults[mediaId] = envelope
                fullMissAt.remove(mediaId)
            } else {
                fullMissAt[mediaId] = System.currentTimeMillis()
            }
            if (profile != null) fullProfiles[mediaId] = profile
        }
    }

    /**
     * 排队分析。已经有结果或在排队的不重复做。
     *
     * @param durationMs 结尾分析时这首的时长，用来决定从哪里开始解码
     */
    fun request(item: MediaItem, kind: Kind, durationMs: Long = C.TIME_UNSET) {
        val key = Key(item.playbackKey, kind)
        if (released || results.containsKey(key) || key in pending) return
        if (kind == Kind.TAIL && (durationMs == C.TIME_UNSET || durationMs <= 0)) return
        pending.add(key)
        val sourceKey = SourceVariant.of(item)
        val s = store
        if (s == null) {
            enqueue(item, sourceKey, kind, durationMs)
            return
        }
        // 先查磁盘；读的时候状态是 PENDING
        val e = epoch
        s.load(key.mediaId, sourceKey, kind, durationMs) { envelope ->
            if (released || e != epoch || key !in pending) return@load
            if (envelope == null) {
                enqueue(item, sourceKey, kind, durationMs)
                return@load
            }
            pending.remove(key)
            results[key] = envelope
            NativeLog.info(
                LogTags.AUDIO,
                "crossfade.analysis_cached",
                mapOf(
                    "track.id" to item.mediaId,
                    "track.title" to (item.mediaMetadata.title?.toString() ?: ""),
                    "crossfade.kind" to kind.name.lowercase(),
                    "crossfade.bpm" to (envelope.beats?.let { "%.2f".format(it.bpm) } ?: "none"),
                ),
            )
            onResult?.invoke(item.mediaId, kind)
        }
    }

    /** 清掉内存里的结果（磁盘那份由 [AnalysisStore.clear] 清）；正在跑的任务照常跑完 */
    fun clearResults() {
        epoch++
        results.clear()
        fullResults.clear()
        fullProfiles.clear()
        fullPending.clear()
        fullMissAt.clear()
        // 还在等磁盘的那些不会再回来了，让下次 request 重新发
        val waiting = pending.filter { k -> running?.key != k && queue.none { it.key == k } }
        pending.removeAll(waiting.toSet())
    }

    private fun enqueue(item: MediaItem, sourceKey: String, kind: Kind, durationMs: Long) {
        val job = when (kind) {
            Kind.TAIL -> {
                // 解码到标称时长前一点就算完成，不必等播放器进入 ENDED（实际更长的部分也会继续收，直到 ENDED）
                val durationUs = durationMs * 1000
                Job(
                    item,
                    sourceKey,
                    kind,
                    (durationUs - TAIL_WINDOW_US).coerceAtLeast(0),
                    durationUs - TAIL_END_MARGIN_US,
                    durationMs,
                )
            }

            Kind.HEAD -> Job(item, sourceKey, kind, 0, HEAD_BEAT_WINDOW_US, durationMs)
        }
        queue.addLast(job)
        startNext()
    }

    fun release() {
        released = true
        handler.removeCallbacksAndMessages(null)
        queue.clear()
        pending.clear()
        fullResults.clear()
        fullPending.clear()
        fullMissAt.clear()
        running = null
        collector.end()
        // 模型可能正在 finisher 上推理，排在它后面释放
        if (!finisher.isShutdown) finisher.execute { collector.release() }
        finisher.shutdown()
        player?.let {
            it.removeListener(playerListener)
            it.release()
        }
        player = null
    }

    private fun tailWindow(full: Envelope, durationMs: Long): Envelope? {
        val endUs = if (durationMs > 0) minOf(full.endUs, durationMs * 1000) else full.endUs
        if (endUs <= full.startUs || full.blockUs <= 0) return null
        val from = ((endUs - TAIL_WINDOW_US - full.startUs) / full.blockUs).toInt().coerceAtLeast(0)
        if (from >= full.db.size) return null
        return Envelope(
            full.startUs + from * full.blockUs,
            full.blockUs,
            full.db.copyOfRange(from, full.db.size),
            endUs,
            full.beats,
            full.key,
            full.vocal,
        )
    }

    private fun headWindow(full: Envelope): Envelope? {
        if (full.blockUs <= 0) return null
        val count = ((HEAD_BEAT_WINDOW_US + full.blockUs - 1) / full.blockUs).toInt().coerceAtMost(full.db.size)
        if (count <= 0) return null
        val endUs = minOf(full.endUs, full.startUs + count * full.blockUs)
        return Envelope(full.startUs, full.blockUs, full.db.copyOfRange(0, count), endUs, full.beats, full.key, full.vocal)
    }

    private fun startNext() {
        if (running != null) return
        val job = queue.removeFirstOrNull() ?: run {
            // 队列空了就把模型放掉：节拍模型推理要几百 MB 原生内存，留着的话两次过渡之间一直占着。
            // 下次分析再加载，只多花几百毫秒。模型只在 finisher 上用，排在它后面放
            if (!finisher.isShutdown) finisher.execute { collector.release() }
            return
        }
        running = job
        runningStartedAt = System.nanoTime()
        // 在播放线程上回调：推理交给 finisher，不占解码线程也不占主线程
        job.generation = collector.begin(job.startUs, job.endUs, job.envelopeEndUs, job.blockUs) { handler.post { finishThenComplete(job) } }
        val p = player ?: playerFactory(collector).also {
            it.addListener(playerListener)
            player = it
        }
        p.setMediaItem(job.item, job.startUs / 1000)
        p.prepare()
        p.play()
        handler.postDelayed(timeoutRunnable, JOB_TIMEOUT_MS)
        lastDecodedUs = -1L
        lastBufferedMs = -1L
        stalledChecks = 0
        handler.postDelayed(stallRunnable, STALL_CHECK_MS)
    }

    /**
     * 节拍在 finisher 上算完再回主线程收尾。同一个任务可能触发多次（到窗口结尾、ENDED、停住），
     * 只收尾一次；finisher 是单线程的，后来的那次排在前一次推理之后，只会白跑一个空任务
     */
    private fun finishThenComplete(job: Job) {
        if (running !== job || job.finishing || finisher.isShutdown) return
        job.finishing = true
        handler.removeCallbacks(stallRunnable)
        // 推理本身要几秒；原来的超时可能就快到了，从这里重新给一段
        handler.removeCallbacks(timeoutRunnable)
        handler.postDelayed(timeoutRunnable, FINISH_TIMEOUT_MS)
        finisher.execute {
            collector.finishBeats(job.generation)
            handler.post { if (running === job) complete(job, ok = true) }
        }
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
            store?.save(job.key.mediaId, job.sourceKey, job.kind, job.durationMs, envelope)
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

    /**
     * 在分析播放器的播放线程上收 PCM，交给 [SegmentAnalysis]。
     *
     * 锁只护着收数据这一小段；节拍推理（几百毫秒到几秒）在 [finishBeats] 里放开锁做，
     * 只在 finisher 线程上调。否则主线程上取进度、收尾时会等这把锁，界面卡住
     */
    private class Collector(
        private val modelLoader: (() -> BeatModel)?,
        private val vocalLoader: (() -> VocalModel)?,
    ) : PcmConsumer {
        private val lock = Any()
        private var segment: SegmentAnalysis? = null
        private var onReachedEnd: (() -> Unit)? = null
        private var floats = FloatArray(0)
        private var generation = 0

        // 模型只在 finisher 线程上碰（加载、推理、释放），不用锁
        private var model: BeatModel? = null
        private var modelFailed = false
        private var vocalModel: VocalModel? = null
        private var vocalFailed = false

        @Volatile private var decodedUs = SegmentAnalysis.UNSET

        @Volatile private var lastBeatNanos = 0L

        @Volatile private var lastVocalNanos = 0L

        /** 开始一个任务，返回它的编号（[finishBeats] 用来认任务） */
        fun begin(startUs: Long, endUs: Long, envelopeEndUs: Long, blockUs: Long, onReachedEnd: () -> Unit): Int {
            synchronized(lock) {
                generation++
                segment = SegmentAnalysis(
                    windowStartUs = startUs,
                    windowEndUs = endUs,
                    envelopeEndUs = envelopeEndUs,
                    blockUs = blockUs,
                    tail = envelopeEndUs == Long.MAX_VALUE,
                )
                this.onReachedEnd = onReachedEnd
                decodedUs = SegmentAnalysis.UNSET
                return generation
            }
        }

        fun beatElapsedMs(): Long = lastBeatNanos / 1_000_000

        fun vocalElapsedMs(): Long = lastVocalNanos / 1_000_000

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

        /** 放掉模型；只在 finisher 线程上调 */
        fun release() {
            model?.close()
            model = null
            vocalModel?.close()
            vocalModel = null
        }

        /** 解码到了哪里（媒体时间），还没数据时 -1。不拿锁，主线程每秒看一次 */
        fun decodedToUs(): Long = decodedUs.let { if (it == SegmentAnalysis.UNSET) -1 else it }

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
            val reached: (() -> Unit)?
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
                decodedUs = s.decodedToUs
                reached = if (s.reachedEnd) onReachedEnd else null
                if (reached != null) onReachedEnd = null
            }
            reached?.invoke()
        }

        /**
         * 按已收到的部分把节拍算完（重活，只在 finisher 线程上调）。推理时不拿锁；
         * 算完时任务已经被换掉或收尾了就丢掉结果
         */
        fun finishBeats(gen: Int) {
            val s: SegmentAnalysis
            val input = synchronized(lock) {
                if (gen != generation) return
                s = segment ?: return
                onReachedEnd = null
                s.takeBeatInput()
            } ?: return
            val result = runCatching {
                input.compute(
                    net = beatModel(),
                    onModelError = { NativeLog.warning(LogTags.AUDIO, "crossfade.beat_model_failed", error = it) },
                    vocalNet = vocalModel(),
                    onVocalError = { NativeLog.warning(LogTags.AUDIO, "crossfade.vocal_model_failed", error = it) },
                )
            }.onFailure {
                NativeLog.warning(LogTags.AUDIO, "crossfade.beat_analysis_failed", error = it)
            }.getOrNull() ?: return
            synchronized(lock) {
                if (segment === s) s.applyBeats(result)
            }
        }

        override fun onFlush() {
            synchronized(lock) { segment?.discontinuity() }
        }
    }

    companion object {
        /**
         * 分析算法的版本，存进 [AnalysisStore]。模型、块长、节拍或调性算法变了就加一，旧结果自动作废。
         * 2：分析用原样的 PCM（不再带响度增益、均衡器），加了全曲分析的 PARTIAL 段
         * 3：人声模型带出 EffNet embedding 和风格分数（后来只保留全曲平均，头尾段不再单写）
         * 4：全曲追加 PARTIAL 段
         * 5：FULL 带整首明细并在晋升后删掉 PARTIAL；全曲 embedding 的 start_us 改为 -1
         */
        const val ANALYZER_VERSION = 5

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

        /** 连续这么久下载、解码都没进展才判超时 */
        private const val JOB_TIMEOUT_MS = 20_000L

        /** 一次分析最多等这么久（一直有进展也不例外） */
        private const val JOB_MAX_MS = 90_000L

        /** 开始算节拍后最多再等多久 */
        private const val FINISH_TIMEOUT_MS = 15_000L
        private const val STALL_CHECK_MS = 1000L
        private const val STALL_CHECKS = 2

        /** 解码停在离标称结尾这么近以内，才当成“音频比标称短”按已收到的算 */
        private const val STALL_TOLERANCE_US = 3_000_000L
        private const val FULL_RETRY_MS = 3_000L
        private const val MAX_RESULTS = 32
    }
}
