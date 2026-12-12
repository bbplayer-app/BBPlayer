package expo.modules.orpheus.service

import android.os.Handler
import android.os.HandlerThread
import android.os.Process
import androidx.media3.common.C
import androidx.media3.common.util.UnstableApi
import androidx.media3.common.util.Util
import expo.modules.bbplayernative.telemetry.NativeLog
import expo.modules.orpheus.manager.LoudnessStreamTracker
import expo.modules.orpheus.manager.PcmTap
import expo.modules.orpheus.telemetry.LogTags
import expo.modules.orpheus.util.GeneralStorage
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.abs
import kotlin.math.log10
import kotlin.math.min
import kotlin.math.sqrt

/**
 * 全曲流式分析（第 1 步）：正常播放时，从主播放器和辅助播放器的处理链之前抄出 PCM（见 [PcmTap]），
 * 在后台线程上按整首歌固定的时间网格算响度、K 加权能量、色度，以及每 2 秒一块的 EffNet（人声概率、embedding、风格）、
 * 每 10 秒一块的节拍模型（逐帧拍点概率），填进 [PartialAnalysis]，存成库里的 PARTIAL 段；
 * 整首平均的 embedding 和风格同时写进 embedding / tag_score 表。
 * 听够了（见 [FullTrackSummary.eligible]）就晋升：算出整首的速度、调性、响度等，存成 FULL 段和 FULL 摘要。
 *
 * EffNet 每块只算一次（库里已经有的块重听时跳过），模型用到时才加载、空闲 [MODEL_IDLE_MS] 后释放。
 * 节拍模型大（约 200MB），攒够 [BEAT_BATCH] 块（约一分钟）或一段播放结束时才在单独的线程上加载一次、跑完马上释放。
 *
 * 播放线程上只做格式转换和一次拷贝，排队的数据超过 [MAX_PENDING_SAMPLES] 就丢掉并当作断点，不会拖慢播放。
 * 每段连续播放（同一首、中间没有跳转、时间戳接得上）单独算，段首段尾不完整的块不要。
 * 只在打开智能过渡时做；时长未知或超过 [MAX_DURATION_MS] 的不做（直播回放、串烧、播客）。
 */
@UnstableApi
class FullTrackAnalyzer(
    private val store: AnalysisStore,
    private val effnetLoader: (() -> VocalModel)? = null,
    private val beatLoader: (() -> BeatModel)? = null,
) {
    private val thread = HandlerThread("orpheus-fulltrack", Process.THREAD_PRIORITY_BACKGROUND).apply { start() }
    private val handler = Handler(thread.looper)
    private val pendingSamples = AtomicLong()
    private val runIds = AtomicLong()

    // 以下只在分析线程上访问
    private val runs = HashMap<Long, Run>()
    private val tracks = LinkedHashMap<String, Track>(8, 0.75f, true)
    private val idleSave = Runnable {
        runBeatBatch()
        saveAll("idle")
    }
    private var effnet: VocalModel? = null
    private var effnetFailed = false
    private var beatFailed = false
    private val beatQueue = ArrayDeque<BeatJob>()
    private var beatQueueSubmitted = 0L
    private var beatRunning = false

    /** 节拍模型单独一个线程（见 [runBeatBatch]） */
    private val beatThread = Executors.newSingleThreadExecutor { r ->
        Thread({
            Process.setThreadPriority(Process.THREAD_PRIORITY_BACKGROUND)
            r.run()
        }, "orpheus-fulltrack-beat")
    }

    /** 一块等着跑节拍模型的梅尔谱（[mel] 是 [BeatModel.FRAMES] 帧，后面不够的补 0） */
    private class BeatJob(val track: Track, val tile: Int, val mel: FloatArray, val valid: Int)
    private val releaseEffnet = Runnable {
        effnet?.close()
        effnet = null
    }

    @Volatile private var released = false

    /** 给一个 sink 用的 tap；[tracker] 用来从流偏移查到是哪首歌 */
    fun newTap(tracker: LoudnessStreamTracker): PcmTap = Tap(tracker)

    /** 存下所有没存的，停掉线程（阻塞一小会儿）。在关库之前调用 */
    fun release() {
        if (released) return
        released = true
        handler.post {
            // 退出时不再跑节拍模型（太慢），排队的块下次听到再算
            beatQueue.clear()
            for (id in runs.keys.toList()) endRun(id)
            saveAll("release")
            releaseEffnet.run()
        }
        thread.quitSafely()
        runCatching { thread.join(RELEASE_WAIT_MS) }
        beatThread.shutdown()
    }

    private fun post(r: () -> Unit) {
        if (!released) handler.post(r)
    }

    /** 分析线程上用；加载失败过就不再试 */
    private fun effnet(): VocalModel? {
        handler.removeCallbacks(releaseEffnet)
        handler.postDelayed(releaseEffnet, MODEL_IDLE_MS)
        effnet?.let { return it }
        val loader = effnetLoader ?: return null
        if (effnetFailed) return null
        return runCatching(loader)
            .onSuccess { effnet = it }
            .onFailure {
                effnetFailed = true
                NativeLog.warning(LogTags.AUDIO, "fulltrack.effnet_load_failed", error = it)
            }
            .getOrNull()
    }

    /** 播放线程这一侧：切段、转成浮点、抄一份交出去 */
    private inner class Tap(private val tracker: LoudnessStreamTracker) : PcmTap {
        private var supported = false
        private var sampleRate = 0
        private var channels = 0
        private var encoding = C.ENCODING_INVALID
        private var delayFrames = 0
        private var streamOffsetUs = 0L
        private var runId = 0L
        private var runActive = false
        private var expectedUs = 0L

        // 攒够 [BATCH_US] 再交给分析线程，不然每个 PCM 块唤醒一次分析线程（每秒二三十次）
        private var stage = FloatArray(0)
        private var stageSamples = 0
        private var stageFrames = 0

        override fun onConfigure(sampleRate: Int, channels: Int, pcmEncoding: Int, encoderDelayFrames: Int) {
            closeRun()
            supported = sampleRate > 0 && channels > 0 && pcmEncoding in SUPPORTED_ENCODINGS
            this.sampleRate = sampleRate
            this.channels = channels
            encoding = pcmEncoding
            delayFrames = encoderDelayFrames
        }

        override fun onUnsupported() {
            closeRun()
            supported = false
        }

        override fun onStreamStarted(outputStreamOffsetUs: Long) {
            closeRun()
            streamOffsetUs = outputStreamOffsetUs
        }

        override fun onFlush(keepEncoderDelay: Boolean) {
            closeRun()
            if (!keepEncoderDelay) delayFrames = 0
        }

        override fun onBuffer(buffer: ByteBuffer, presentationTimeUs: Long) {
            if (!supported || released) return
            val depth = Util.getByteDepth(encoding)
            val frames = buffer.remaining() / (depth * channels)
            val skip = min(delayFrames, frames)
            delayFrames -= skip
            val used = frames - skip
            if (used <= 0) return
            // 和里面的 sink 一样：裁掉的编码器延迟不占时间，第一块的时间戳就是第一个留下的采样的时间
            val mediaUs = presentationTimeUs - streamOffsetUs
            if (runId == 0L || abs(mediaUs - expectedUs) > JUMP_TOLERANCE_US) openRun(mediaUs)
            expectedUs = mediaUs + used * 1_000_000L / sampleRate
            if (!runActive) return
            val outChannels = min(channels, 2)
            val n = used * outChannels
            if (pendingSamples.get() + stageSamples + n > MAX_PENDING_SAMPLES) {
                // 分析跟不上：丢掉这块，下一块重新开一段
                closeRun()
                return
            }
            if (stageSamples + n > stage.size) stage = stage.copyOf(maxOf(stageSamples + n, batchSamples(outChannels)))
            val src = buffer.duplicate().order(ByteOrder.LITTLE_ENDIAN)
            src.position(src.position() + skip * depth * channels)
            var k = stageSamples
            for (f in 0 until used) {
                val base = src.position()
                for (c in 0 until outChannels) stage[k++] = readSample(src, base + c * depth)
                src.position(base + depth * channels)
            }
            stageSamples = k
            stageFrames += used
            if (stageFrames.toLong() * 1_000_000L >= BATCH_US * sampleRate) flushStage()
        }

        private fun batchSamples(outChannels: Int) = (BATCH_US * sampleRate / 1_000_000L).toInt() * outChannels * 2

        /** 把攒着的交给分析线程（段落结束前也要先交） */
        private fun flushStage() {
            if (stageFrames == 0) return
            val pcm = stage.copyOf(stageSamples)
            val frames = stageFrames
            val n = stageSamples
            stageSamples = 0
            stageFrames = 0
            if (!runActive) return
            pendingSamples.addAndGet(n.toLong())
            val id = runId
            post {
                pendingSamples.addAndGet(-n.toLong())
                runs[id]?.push(pcm, frames)
                handler.removeCallbacks(idleSave)
                handler.postDelayed(idleSave, IDLE_SAVE_MS)
            }
        }

        private fun readSample(b: ByteBuffer, at: Int): Float = when (encoding) {
            C.ENCODING_PCM_FLOAT -> b.getFloat(at)
            C.ENCODING_PCM_16BIT -> b.getShort(at) / 32768f
            C.ENCODING_PCM_24BIT -> {
                val v = (b.get(at).toInt() and 0xFF) or ((b.get(at + 1).toInt() and 0xFF) shl 8) or (b.get(at + 2).toInt() shl 16)
                v / 8388608f
            }
            else -> b.getInt(at) / 2147483648f
        }.let { if (it.isFinite()) it else 0f }

        private fun openRun(mediaUs: Long) {
            closeRun()
            runId = runIds.incrementAndGet()
            val track = tracker.trackFor(streamOffsetUs)
            val durationMs = track?.second ?: C.TIME_UNSET
            // 关闭智能过渡或旁路了混音器都不再做流式分析
            val enabled = GeneralStorage.isCrossfadeEnabled() && !GeneralStorage.isMixerBypassed()
            runActive = track != null && durationMs != C.TIME_UNSET && durationMs in 1..MAX_DURATION_MS &&
                mediaUs >= 0 && enabled
            if (!runActive) return
            val id = runId
            val rate = sampleRate
            val outChannels = min(channels, 2)
            val mediaId = track!!.first
            val source = SourceVariant.infoOf(tracker.loudnessKeyFor(streamOffsetUs))
            post {
                startRun(
                    id, mediaId, source.sourceKey, durationMs, rate, outChannels, mediaUs,
                    source.contentLength,
                )
            }
        }

        private fun closeRun() {
            flushStage()
            if (runId != 0L && runActive) {
                val id = runId
                post { endRun(id) }
            }
            runId = 0L
            runActive = false
        }
    }

    // ---- 分析线程 ----

    private class Track(
        val mediaId: String,
        val sourceKey: String,
        val partial: PartialAnalysis,
        var promoted: Boolean = false,
    ) {
        /** 上次存了以后新填的块 */
        var unsaved = 0

        /**
         * 正在攒梅尔谱的节拍块（按块号）。放在曲目上而不是播放段上：
         * 播放断开又接上、转场时主副两个播放器各播一段，都能拼进同一个窗口
         */
        val pendingBeat = LinkedHashMap<Int, MelWindow>()
    }

    /** 一个节拍块的模型输入窗口：[window] 里每帧的梅尔谱，[have] 记哪些帧到了 */
    private class MelWindow(val window: IntRange) {
        val size = window.last - window.first + 1
        val mel = FloatArray(BeatModel.FRAMES * AudioFrontend.MEL_BANDS)
        val have = BooleanArray(size)
        var count = 0

        /** 缺的帧：开头那段连续缺的（贴着全曲开头时允许多一点）和其他地方缺的分开数 */
        fun missing(): Pair<Int, Int> {
            var lead = 0
            while (lead < size && !have[lead]) lead++
            return lead to (size - count - lead)
        }

        /** 中间零星缺的帧用前一帧补；开头缺的留 0（相当于静音） */
        fun fillGaps() {
            val bands = AudioFrontend.MEL_BANDS
            var prev = -1
            for (i in 0 until size) {
                if (have[i]) {
                    prev = i
                } else if (prev >= 0) {
                    System.arraycopy(mel, prev * bands, mel, i * bands, bands)
                }
            }
        }
    }

    /** 第 [frame] 帧的梅尔谱到了：写进所有覆盖它的块（窗口有重叠），够了就交给模型 */
    private fun putMel(track: Track, frame: Int, melFrame: FloatArray) {
        if (track.promoted) return
        val p = track.partial
        if (frame !in 0 until p.frameCount) return
        val center = frame / PartialAnalysis.BEAT_TILE_FRAMES
        for (tile in center - 1..center + 1) {
            if (tile !in 0 until p.beatTileCount || p.hasBeatTile(tile)) continue
            val window = p.beatWindow(tile)
            if (frame !in window) continue
            val w = track.pendingBeat.getOrPut(tile) {
                // 同一首里同时攒的块有上限（来回拖进度条时），丢最早开始的
                if (track.pendingBeat.size >= MAX_PENDING_TILES) {
                    track.pendingBeat.remove(track.pendingBeat.keys.first())
                }
                MelWindow(window)
            }
            val i = frame - window.first
            if (!w.have[i]) {
                w.have[i] = true
                w.count++
            }
            System.arraycopy(melFrame, 0, w.mel, i * AudioFrontend.MEL_BANDS, AudioFrontend.MEL_BANDS)
            if (frame >= window.last) tryFinishTile(track, tile, w, endSlack = false)
        }
    }

    /**
     * 窗口播完（或播放段结束）时看缺得多不多：断点处零星缺几帧、全曲开头缺几秒（从中间进的转场）、
     * 全曲结尾缺一点（标称时长比实际音频长）都能接受；其余的留着等后面的播放补
     */
    private fun tryFinishTile(track: Track, tile: Int, w: MelWindow, endSlack: Boolean): Boolean {
        val (lead, other) = w.missing()
        val leadAllowed = if (w.window.first == 0) MAX_HEAD_GAP_FRAMES else 0
        val tailAllowed = if (endSlack && w.window.last >= track.partial.frameCount - 1) END_SLACK_FRAMES else 0
        if (lead > leadAllowed || other > MAX_GAP_FRAMES + tailAllowed) return false
        track.pendingBeat.remove(tile)
        w.fillGaps()
        enqueueBeat(BeatJob(track, tile, w.mel, w.size))
        return true
    }

    /** 播放段结束：已经播过窗口结尾（或到了全曲结尾）的块看看能不能交 */
    private fun finishTiles(track: Track, lastFrame: Int): Int {
        var n = 0
        for ((tile, w) in track.pendingBeat.entries.toList()) {
            val reached = lastFrame >= w.window.last - END_SLACK_FRAMES
            if (reached && tryFinishTile(track, tile, w, endSlack = true)) n++
        }
        return n
    }

    private fun startRun(
        id: Long,
        mediaId: String,
        sourceKey: String,
        durationMs: Long,
        rate: Int,
        channels: Int,
        startUs: Long,
        contentLength: Long?,
    ) {
        val sourceChanged = contentLength != null &&
            store.verifySource(mediaId, sourceKey, durationMs, rate, channels, contentLength)
        if (sourceChanged) {
            // 源换了：库里已经清空，内存里的旧进度也不能再用
            tracks.remove(trackKey(mediaId, sourceKey))
            NativeLog.info(
                LogTags.AUDIO,
                "fulltrack.source_changed",
                mapOf(
                    "track.id" to mediaId,
                    "source.key" to sourceKey,
                    "source.content_length" to contentLength,
                ),
            )
        }
        val track = trackFor(mediaId, sourceKey, durationMs)
        if (track.promoted) return
        track.partial.sampleRate = rate
        track.partial.channels = channels
        runs[id] = Run(track, rate, channels, startUs)
    }

    private fun endRun(id: Long) {
        val run = runs.remove(id) ?: return
        run.finish()
        runBeatBatch()
        val t = run.track
        NativeLog.debug(
            LogTags.AUDIO,
            "fulltrack.run_end",
            mapOf(
                "track.id" to t.mediaId,
                "run.start_ms" to run.startUs / 1000,
                "run.length_ms" to run.lengthUs / 1000,
                "run.new_blocks" to run.newBlocks,
                "partial.coverage" to "%.3f".format(t.partial.coverage),
                "partial.chroma_blocks" to t.partial.filledChromaBlocks,
                "partial.tiles" to t.partial.tiles,
                "run.new_tiles" to run.newTiles,
                "run.effnet_ms" to run.effnetNanos / 1_000_000,
                "partial.beat_tiles" to t.partial.filledBeatTiles,
                "partial.beat_tile_count" to t.partial.beatTileCount,
                "run.new_beat_jobs" to run.newBeatJobs,
            ),
        )
        if (t.unsaved > 0) save(t, "run_end")
    }

    private fun trackKey(mediaId: String, sourceKey: String): String = "$mediaId\u0000$sourceKey"

    private fun trackFor(mediaId: String, sourceKey: String, durationMs: Long): Track {
        val key = trackKey(mediaId, sourceKey)
        tracks[key]?.let { t ->
            if (abs(t.partial.durationMs - durationMs) <= DURATION_TOLERANCE_MS) return t
            tracks.remove(key)
        }
        val promoted = runCatching { store.hasFull(mediaId, sourceKey, durationMs) }
            .onFailure { NativeLog.warning(LogTags.AUDIO, "fulltrack.full_lookup_failed", error = it) }
            .getOrDefault(false)
        val track = if (promoted) {
            Track(mediaId, sourceKey, PartialAnalysis(durationMs), promoted = true)
        } else {
            val loaded = runCatching { store.loadPartial(mediaId, sourceKey, durationMs) }
                .onFailure { NativeLog.warning(LogTags.AUDIO, "fulltrack.load_failed", error = it) }
                .getOrNull()
            Track(mediaId, sourceKey, loaded ?: PartialAnalysis(durationMs))
        }
        tracks[key] = track
        // 内存里最多留几首，旧的先存再丢（正在用的不丢）
        if (tracks.size > MAX_TRACKS) {
            val busy = runs.values.mapTo(HashSet()) { it.track.mediaId }
            val victim = tracks.values.firstOrNull { it.mediaId !in busy && it !== track }
            if (victim != null) {
                if (victim.unsaved > 0) save(victim, "evict")
                tracks.remove(trackKey(victim.mediaId, victim.sourceKey))
            }
        }
        return track
    }

    private fun saveAll(reason: String) {
        for (t in tracks.values) if (t.unsaved > 0) save(t, reason)
    }

    private fun save(t: Track, reason: String) {
        if (t.promoted) return
        val p = t.partial
        val payload = runCatching { p.encode() }
            .onFailure { NativeLog.warning(LogTags.AUDIO, "fulltrack.encode_failed", error = it) }
            .getOrNull() ?: return
        t.unsaved = 0
        store.savePartial(t.mediaId, t.sourceKey, p.durationMs, payload, p.meanEmbedding(), p.meanStyles())
        NativeLog.debug(
            LogTags.AUDIO,
            "fulltrack.saved",
            mapOf(
                "track.id" to t.mediaId,
                "save.reason" to reason,
                "partial.coverage" to "%.3f".format(p.coverage),
                "partial.beat_coverage" to "%.3f".format(p.beatCoverage),
                "partial.bytes" to payload.size,
            ),
        )
        if (FullTrackSummary.eligible(p)) promote(t)
    }

    /** 晋升：整首的结果存成 FULL，成功后删掉 PARTIAL；之后这首歌不再继续流式分析 */
    private fun promote(t: Track) {
        val t0 = System.nanoTime()
        val summary = runCatching { FullTrackSummary.summarize(t.partial) }
            .onFailure { NativeLog.warning(LogTags.AUDIO, "fulltrack.promote_failed", error = it) }
            .getOrNull() ?: return
        t.promoted = true
        t.unsaved = 0
        t.pendingBeat.clear()
        store.saveFull(t.mediaId, t.sourceKey, t.partial.durationMs, summary) { ok ->
            if (!ok) {
                post {
                    t.promoted = false
                    t.unsaved = maxOf(t.unsaved, 1)
                }
                NativeLog.warning(LogTags.AUDIO, "fulltrack.promote_save_failed", mapOf("track.id" to t.mediaId))
            }
        }
        val e = summary.envelope
        NativeLog.info(
            LogTags.AUDIO,
            "fulltrack.promoted",
            mapOf(
                "track.id" to t.mediaId,
                "full.bpm" to e.beats?.bpm?.let { "%.1f".format(it) },
                "full.beat_confidence" to e.beats?.confidence?.let { "%.2f".format(it) },
                "full.bar_beats" to e.beats?.grid?.structure?.barBeats,
                "full.key" to e.key?.let { "${it.name}/${it.camelot}" },
                "full.key_confidence" to e.key?.confidence?.let { "%.2f".format(it) },
                "full.lufs" to summary.integratedLufs?.let { "%.1f".format(it) },
                "full.head_shape" to summary.headShape,
                "full.tail_fade_ms" to summary.tailFadeMs,
                "full.ms" to (System.nanoTime() - t0) / 1_000_000,
            ),
        )
    }

    /**
     * 把排队的块交给节拍线程：加载模型、跑完、马上释放，结果再回到分析线程填进去。
     * 模型一批要跑几秒，放在分析线程上会让播放那边排队的 PCM 溢出被丢掉（实测每批丢 3 秒左右，
     * 跨过去的节拍块全作废），所以单独一个线程；同时只跑一批
     */
    private fun runBeatBatch() {
        if (beatQueue.isEmpty() || beatRunning) return
        val loader = beatLoader
        if (loader == null || beatFailed) {
            beatQueue.clear()
            return
        }
        val jobs = beatQueue.filter { !it.track.promoted && !it.track.partial.hasBeatTile(it.tile) }
        beatQueue.clear()
        if (jobs.isEmpty()) return
        beatRunning = true
        beatThread.execute {
            val t0 = System.nanoTime()
            val results = ArrayList<Pair<BeatJob, Pair<FloatArray, FloatArray>>>()
            var error: Throwable? = null
            var loadFailed = false
            val net = runCatching(loader).onFailure {
                error = it
                loadFailed = true
            }.getOrNull()
            if (net != null) {
                try {
                    for (job in jobs) {
                        if (released) break
                        val beat = FloatArray(BeatModel.FRAMES)
                        val down = FloatArray(BeatModel.FRAMES)
                        net.infer(job.mel, job.valid, beat, down)
                        results.add(job to (beat to down))
                    }
                } catch (e: Throwable) {
                    error = e
                } finally {
                    net.close()
                }
            }
            val ms = (System.nanoTime() - t0) / 1_000_000
            handler.post {
                beatRunning = false
                error?.let {
                    beatFailed = true
                    beatQueue.clear()
                    NativeLog.warning(LogTags.AUDIO, if (loadFailed) "fulltrack.beat_load_failed" else "fulltrack.beat_failed", error = it)
                }
                val touched = LinkedHashSet<Track>()
                for ((job, out) in results) {
                    if (job.track.promoted) continue
                    if (job.track.partial.fillBeatTile(job.tile, out.first, out.second)) {
                        job.track.unsaved++
                        touched.add(job.track)
                    }
                }
                NativeLog.debug(
                    LogTags.AUDIO,
                    "fulltrack.beat_batch",
                    mapOf("batch.count" to jobs.size, "batch.done" to results.size, "batch.ms" to ms),
                )
                // 没在播的曲目马上存（在播的等段落结束或空闲时存）
                val busy = runs.values.mapTo(HashSet()) { it.track }
                for (t in touched) {
                    if (t !in busy && tracks[trackKey(t.mediaId, t.sourceKey)] === t) save(t, "beat_batch")
                }
                if (beatQueue.size >= BEAT_BATCH || (beatQueue.isNotEmpty() && runs.isEmpty())) runBeatBatch()
            }
        }
    }

    private fun enqueueBeat(job: BeatJob) {
        if (job.track.promoted) return
        if (beatQueue.any { it.track === job.track && it.tile == job.tile }) return
        beatQueueSubmitted++
        beatQueue.addLast(job)
        if (beatQueue.size >= BEAT_BATCH) runBeatBatch()
    }

    /** 一段连续播放：样本按到达顺序推进，时间 = 段首媒体时间 + 帧数 / 采样率 */
    private inner class Run(val track: Track, private val rate: Int, private val channels: Int, val startUs: Long) {
        private var frames = 0L
        var newBlocks = 0
            private set

        val lengthUs get() = frames * 1_000_000L / rate

        // 响度块
        private val kw = Array(channels) { KWeighting(rate) }
        private var block = (startUs / PartialAnalysis.BLOCK_US).toInt()
        private var blockEndFrame = frameAt((block + 1) * PartialAnalysis.BLOCK_US)
        private var sumPower = 0.0
        private var sumK = 0.0
        private var blockFrames = 0
        private val fullBlockFrames = rate * PartialAnalysis.BLOCK_US / 1_000_000.0

        // 色度、梅尔谱：重采样到 22.05k 单声道，按 [AudioFrontend] 的帧长、帧移做 STFT。
        // 帧放在整首固定的网格上：第 f 帧的中心是全曲第 f × HOP 个采样（22.05k 下），和头尾分析、模型训练时一样
        private val resampler = AudioFrontend.Resampler(rate, AudioFrontend.SAMPLE_RATE)
        private var mono = FloatArray(0)
        private var ring = FloatArray(RING)
        private var ringStart = (startUs * AudioFrontend.SAMPLE_RATE + 500_000) / 1_000_000
        private var ringLen = 0
        private var nextCenter: Long

        init {
            if (ringStart < AudioFrontend.HOP) {
                // 从头（或几乎从头）开始播：前面补 0（[AudioFrontend] 是镜像补，差别只在最前几帧），第 0 帧也能算
                val pad = AudioFrontend.N_FFT / 2
                ringLen = (ringStart + pad).toInt()
                ringStart = -pad.toLong()
                nextCenter = 0
            } else {
                nextCenter = ceilDiv(ringStart + AudioFrontend.N_FFT / 2, AudioFrontend.HOP.toLong()) * AudioFrontend.HOP
            }
        }

        /** 这段播放算出的第一帧 */
        private val firstFrame = (nextCenter / AudioFrontend.HOP).toInt()
        private var lastFrame = firstFrame - 1

        // 节拍：梅尔谱帧交给曲目去拼窗口（见 [putMel]）
        private val beatEnabled = beatLoader != null && !beatFailed && track.partial.frameCount > 0
        private val melFrame = FloatArray(AudioFrontend.MEL_BANDS)
        var newBeatJobs = 0
            private set
        private var chromaBlock = -1
        private var chromaFrames = 0
        private val chromaSum = DoubleArray(12)
        private val re = DoubleArray(AudioFrontend.N_FFT)
        private val im = DoubleArray(AudioFrontend.N_FFT)
        private val mag = FloatArray(AudioFrontend.BINS)
        private val frameChroma = FloatArray(12)

        // EffNet：另外重采样到 16k（从原采样率直接转），按全局 2 秒网格切块
        private val effnetResampler = AudioFrontend.Resampler(rate, VocalDetector.SAMPLE_RATE)
        private var vbuf = FloatArray(TILE_SAMPLES * 2)
        private var vbufStart = (startUs * VocalDetector.SAMPLE_RATE + 999_999) / 1_000_000
        private var vbufLen = 0
        private var nextTile = ((vbufStart + TILE_STRIDE - 1) / TILE_STRIDE).toInt()
        private val melFrontend by lazy { VocalDetector.MelFrontend() }
        private val patch by lazy { FloatArray(VocalDetector.PATCH_FRAMES * VocalDetector.MEL_BANDS) }
        var newTiles = 0
            private set
        var effnetNanos = 0L
            private set

        /** 段落结束：播过窗口结尾的块补上零星缺的帧交出去 */
        fun finish() {
            if (beatEnabled) newBeatJobs += finishTiles(track, lastFrame)
        }

        /** 媒体时间 [us] 对应段内第几帧（向上取整） */
        private fun frameAt(us: Long): Long {
            val d = us - startUs
            return if (d <= 0) 0 else (d * rate + 999_999) / 1_000_000
        }

        fun push(pcm: FloatArray, n: Int) {
            if (track.promoted) return
            if (mono.size < n) mono = FloatArray(n)
            for (f in 0 until n) {
                val off = f * channels
                var power = 0.0
                var k = 0.0
                var sum = 0f
                for (c in 0 until channels) {
                    val v = pcm[off + c]
                    sum += v
                    power += v.toDouble() * v
                    val w = kw[c].process(v.toDouble())
                    k += w * w
                }
                mono[f] = sum / channels
                if (frames + f >= blockEndFrame) commitLevel()
                sumPower += power / channels
                sumK += k
                blockFrames++
            }
            frames += n
            resampler.process(mono, 0, n) { appendResampled(it) }
            if (effnetLoader != null && !effnetFailed) effnetResampler.process(mono, 0, n) { appendEffnet(it) }
        }

        private fun appendEffnet(v: Float) {
            if (track.promoted) return
            if (vbufLen == vbuf.size) {
                // 丢掉下一块之前的
                val drop = (nextTile.toLong() * TILE_STRIDE - vbufStart).toInt().coerceIn(0, vbufLen)
                System.arraycopy(vbuf, drop, vbuf, 0, vbufLen - drop)
                vbufLen -= drop
                vbufStart += drop
                if (vbufLen == vbuf.size) vbuf = vbuf.copyOf(vbuf.size * 2)
            }
            vbuf[vbufLen++] = v
            val tileStart = nextTile.toLong() * TILE_STRIDE
            if (tileStart + TILE_SAMPLES > vbufStart + vbufLen) return
            val tile = nextTile++
            if (tile >= track.partial.tileCount || track.partial.hasTile(tile)) return
            val net = effnet() ?: return
            val t0 = System.nanoTime()
            val base = (tileStart - vbufStart).toInt()
            for (f in 0 until VocalDetector.PATCH_FRAMES) {
                melFrontend.frame(vbuf, base + f * VocalDetector.HOP, patch, f * VocalDetector.MEL_BANDS)
            }
            val voice = runCatching { net.infer(patch) }
                .onFailure {
                    effnetFailed = true
                    NativeLog.warning(LogTags.AUDIO, "fulltrack.effnet_failed", error = it)
                }
                .getOrNull()
            effnetNanos += System.nanoTime() - t0
            if (voice != null && track.partial.fillTile(tile, voice, net.lastEmbedding, net.lastStyles)) {
                newTiles++
                track.unsaved++
            }
        }

        private fun commitLevel() {
            // 段首段尾不完整的块不要
            if (blockFrames >= fullBlockFrames * MIN_BLOCK_FILL) {
                val levelDb = (10 * log10(sumPower / blockFrames + 1e-12)).toFloat()
                if (track.partial.fillLevel(block, levelDb, (sumK / blockFrames).toFloat())) {
                    newBlocks++
                    track.unsaved++
                }
            }
            block++
            blockEndFrame = frameAt((block + 1) * PartialAnalysis.BLOCK_US)
            sumPower = 0.0
            sumK = 0.0
            blockFrames = 0
        }

        private fun appendResampled(v: Float) {
            if (ringLen == ring.size) compactRing()
            ring[ringLen++] = v
            val end = ringStart + ringLen
            while (nextCenter + AudioFrontend.N_FFT / 2 <= end) {
                chromaFrame(nextCenter)
                nextCenter += AudioFrontend.HOP
            }
        }

        private fun compactRing() {
            // 只留下一帧还要用的
            val keepFrom = nextCenter - AudioFrontend.N_FFT / 2
            val drop = (keepFrom - ringStart).toInt().coerceIn(0, ringLen)
            System.arraycopy(ring, drop, ring, 0, ringLen - drop)
            ringLen -= drop
            ringStart += drop
            if (ringLen == ring.size) ring = ring.copyOf(ring.size * 2)
        }

        private fun chromaFrame(center: Long) {
            val base = (center - AudioFrontend.N_FFT / 2 - ringStart).toInt()
            for (i in 0 until AudioFrontend.N_FFT) {
                re[i] = ring[base + i] * AudioFrontend.WINDOW[i]
                im[i] = 0.0
            }
            AudioFrontend.FFT.transform(re, im)
            for (k in 0 until AudioFrontend.BINS) {
                mag[k] = (sqrt(re[k] * re[k] + im[k] * im[k]) * AudioFrontend.WINDOW_NORM).toFloat()
            }
            frameChroma.fill(0f)
            AudioFrontend.addChroma(mag, frameChroma, 0)
            val frame = (center / AudioFrontend.HOP).toInt()
            lastFrame = frame
            if (beatEnabled) {
                AudioFrontend.melFrame(mag, melFrame, 0)
                val before = beatQueueSubmitted
                putMel(track, frame, melFrame)
                newBeatJobs += (beatQueueSubmitted - before).toInt()
            }
            val centerUs = center * 1_000_000L / AudioFrontend.SAMPLE_RATE
            val b = (centerUs / PartialAnalysis.CHROMA_BLOCK_US).toInt()
            if (b != chromaBlock) {
                commitChroma()
                chromaBlock = b
            }
            chromaFrames++
            // 和 KeyDetector 一样：每帧先归一再开方
            var total = 0.0
            for (p in 0 until 12) total += frameChroma[p]
            if (total > 1e-9) for (p in 0 until 12) chromaSum[p] += sqrt(frameChroma[p] / total)
        }

        private fun commitChroma() {
            if (chromaBlock >= 0 && chromaFrames >= CHROMA_MIN_FRAMES) {
                if (track.partial.fillChroma(chromaBlock, chromaSum)) track.unsaved++
            }
            chromaSum.fill(0.0)
            chromaFrames = 0
        }
    }

    companion object {
        /** 超过这么长的不做全曲分析（直播回放、串烧、播客），只做头尾分析 */
        const val MAX_DURATION_MS = 15 * 60 * 1000L

        private val SUPPORTED_ENCODINGS = setOf(
            C.ENCODING_PCM_16BIT,
            C.ENCODING_PCM_24BIT,
            C.ENCODING_PCM_32BIT,
            C.ENCODING_PCM_FLOAT,
        )

        /** 播放线程攒这么长（200ms）的 PCM 才交给分析线程一次 */
        private const val BATCH_US = 200_000L

        /** 时间戳和按帧数推算的差这么多就当作接不上 */
        private const val JUMP_TOLERANCE_US = 200_000L

        /** 排队等分析的采样上限（约 5 秒的 48k 立体声） */
        private const val MAX_PENDING_SAMPLES = 48_000L * 2 * 5

        /** 一块至少要有这么多比例的帧才算 */
        private const val MIN_BLOCK_FILL = 0.98

        /** 一个色度块 25 帧，至少要 24 帧 */
        private const val CHROMA_MIN_FRAMES = 24

        private const val RING = 1 shl 14

        /** 攒这么多节拍块（10 秒一块）才加载一次模型 */
        private const val BEAT_BATCH = 6

        /** 播到离窗口结尾这么近（1 秒）也算到了结尾（标称时长和实际音频差一点） */
        private const val END_SLACK_FRAMES = 50

        /** 窗口中间零星缺这么多帧（0.5 秒，播放断开接上时丢的几帧）用前一帧补上 */
        private const val MAX_GAP_FRAMES = 25

        /** 贴着全曲开头的窗口开头可以缺这么多（5 秒：转场跳过了下一首的前奏静音或从中间进） */
        private const val MAX_HEAD_GAP_FRAMES = 250

        /** 一首歌同时攒着的节拍块上限（每块约 380KB） */
        private const val MAX_PENDING_TILES = 4

        private fun ceilDiv(a: Long, b: Long) = (a + b - 1) / b

        /** EffNet 块在 16k 下的间隔和长度（一个 patch：127 次帧移 + 一帧） */
        private const val TILE_STRIDE = (PartialAnalysis.TILE_US * VocalDetector.SAMPLE_RATE / 1_000_000L).toInt()
        private const val TILE_SAMPLES = (VocalDetector.PATCH_FRAMES - 1) * VocalDetector.HOP + VocalDetector.N_FFT
        private const val MODEL_IDLE_MS = 60_000L
        private const val MAX_TRACKS = 4
        private const val IDLE_SAVE_MS = 5_000L
        private const val DURATION_TOLERANCE_MS = 1_000L
        private val RELEASE_WAIT_MS = TimeUnit.SECONDS.toMillis(2)
    }
}
