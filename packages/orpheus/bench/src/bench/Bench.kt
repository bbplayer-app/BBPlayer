package bench

import expo.modules.orpheus.mixer.BandIsolator
import expo.modules.orpheus.mixer.BassFilter
import expo.modules.orpheus.mixer.EchoOut
import expo.modules.orpheus.mixer.FloatRing
import expo.modules.orpheus.mixer.MixBus
import expo.modules.orpheus.mixer.TimeStretch
import expo.modules.orpheus.mixer.TransitionShape
import expo.modules.orpheus.mixer.addFrames
import expo.modules.orpheus.mixer.fadeInGain
import expo.modules.orpheus.service.AnalysisCodec
import expo.modules.orpheus.service.AudioFrontend
import expo.modules.orpheus.service.BeatChunks
import expo.modules.orpheus.service.BeatNetwork
import expo.modules.orpheus.service.BeatTracker
import expo.modules.orpheus.service.KeyDetector
import expo.modules.orpheus.service.Envelope
import expo.modules.orpheus.service.FeatureSchema
import expo.modules.orpheus.service.SegmentAnalysis
import expo.modules.orpheus.service.TransitionPlanner
import expo.modules.orpheus.service.TransitionFeatureResolver
import expo.modules.orpheus.service.VocalCurve
import expo.modules.orpheus.service.VocalDetector
import expo.modules.orpheus.service.VocalNetwork
import expo.modules.orpheus.util.calculateLoudnessGainDb
import expo.modules.orpheus.util.dbToLinear
import java.io.DataInputStream
import java.io.File
import java.io.OutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.TimeUnit
import kotlin.math.abs
import kotlin.math.log10
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToLong
import kotlin.math.sqrt

/*
 * 离线评测台：在电脑上用手机里同一份分析 / 规划 / 混音代码跑金标准集，出每对歌的过渡方案、指标和试听文件。
 *
 * 和手机的差别：解码用 ffmpeg；采样率不同时下一首用 ffmpeg 重采样到上一首的采样率；
 * 切点处的拼接是逐采样精确的（手机上靠波形对齐）；响度归一用 ffmpeg 的 EBU R128 测量值。
 */

private const val CHANNELS = 2
private const val BLOCK = 512
private const val MAX_FADE_MS = 6000L
private const val TEMPO_RAMP_MS = 2500L
private const val PRE_SEC = 8.0
private const val POST_SEC = 6.0

/** 交接鼓包的短时响度窗：太短时粉红噪声这种低频多的信号自己就会起伏 1–2 dB */
private const val BUMP_WINDOW_SEC = 1.0

private const val TAIL_WINDOW_US = 45_000_000L
private const val TAIL_END_MARGIN_US = 100_000L
private const val TAIL_BLOCK_US = 50_000L
private const val HEAD_BLOCK_US = 10_000L
private const val HEAD_WINDOW_US = 15_000_000L
private const val HEAD_BEAT_WINDOW_US = 30_000_000L

// ---------- 小工具 ----------

private fun run(vararg cmd: String): String {
    val p = ProcessBuilder(*cmd).redirectErrorStream(true).start()
    val out = p.inputStream.bufferedReader().readText()
    p.waitFor()
    if (p.exitValue() != 0) error("${cmd.joinToString(" ")} failed:\n${out.takeLast(2000)}")
    return out
}

private fun dbfs(x: Double) = if (x <= 0) -200.0 else 20 * log10(x)

private fun fmt(x: Double?, digits: Int = 1) = x?.let { "%.${digits}f".format(it) } ?: "-"

/** 最小的 JSON 输出（只需要写，不需要读） */
private fun json(v: Any?, indent: String = ""): String = when (v) {
    null -> "null"
    is String -> "\"" + v.replace("\\", "\\\\").replace("\"", "\\\"").replace("\n", "\\n") + "\""
    is Double -> if (v.isFinite()) v.toString() else "null"
    is Float -> json(v.toDouble(), indent)
    is Number, is Boolean -> v.toString()
    is Map<*, *> -> if (v.isEmpty()) "{}" else v.entries.joinToString(",\n", "{\n", "\n$indent}") {
        "$indent  ${json(it.key.toString())}: ${json(it.value, "$indent  ")}"
    }
    is Iterable<*> -> v.joinToString(", ", "[", "]") { json(it, indent) }
    is DoubleArray -> json(v.toList(), indent)
    else -> json(v.toString())
}

// ---------- 读清单（Python 转成简单的行格式，省得写 JSON 解析） ----------

private class Case(
    val id: String,
    val suite: String,
    val tracks: List<String>,
    val refBpm: List<Double?>,
    val refKey: List<String?>,
    val allowed: List<String>,
    val forbidModes: List<String>,
    val forbidSkips: List<String>,
    val maxPeakDb: Double,
    val bpmTolPct: Double,
    val variants: List<List<String>>,
    val note: String?,
    /** 不让规划器选、强制用这个模式（目前只支持 CROSSFADE，配 [crossfadeMs]），用来压测混音本身 */
    val forceMode: String?,
    val crossfadeMs: Long?,
    val maxBumpDb: Double?,
)

private fun loadManifest(path: File): List<Case> {
    val script = """
import json, sys
m = json.load(open(sys.argv[1]))
out = []
for c in m['cases']:
    e = c.get('expect', {})
    r = c.get('reference', {}) or {}
    def lst(x): return x if isinstance(x, list) else ([] if x is None else [x])
    out.append({
        'id': c['id'], 'suite': c.get('suite', ''), 'tracks': c['tracks'],
        'bpm': [b if isinstance(b, (int, float)) else None for b in lst(r.get('bpm'))],
        'key': [k if isinstance(k, str) else None for k in lst(r.get('key'))],
        'allowed': lst(e.get('allowed_modes')), 'forbid_modes': lst(e.get('forbid_modes')),
        'forbid_skips': lst(e.get('forbid_skip_reasons')),
        'max_peak': e.get('max_peak_dbfs', -0.3), 'bpm_tol': e.get('bpm_tolerance_pct', 4),
        'variants': e.get('variants') or [], 'note': e.get('note') or c.get('acceptance'),
        'force': e.get('force_mode') or '', 'xfade': e.get('crossfade_ms') or '', 'bump': e.get('max_loudness_bump_db'),
    })
for o in out:
    print('\t'.join([o['id'], o['suite'], '|'.join(o['tracks']),
        '|'.join('' if b is None else str(b) for b in o['bpm']),
        '|'.join('' if k is None else k for k in o['key']),
        '|'.join(o['allowed']), '|'.join(o['forbid_modes']), '|'.join(o['forbid_skips']),
        str(o['max_peak']), str(o['bpm_tol']), ';'.join('|'.join(v) for v in o['variants']),
        (o['note'] or '').replace('\t', ' ').replace('\n', ' '),
        o['force'], str(o['xfade']), '' if o['bump'] is None else str(o['bump'])]))
"""
    val text = run("python3", "-c", script, path.path)
    fun parts(s: String) = if (s.isEmpty()) emptyList() else s.split("|")
    return text.lines().filter { it.isNotBlank() }.map { line ->
        val f = line.split("\t")
        Case(
            id = f[0], suite = f[1], tracks = parts(f[2]),
            refBpm = parts(f[3]).map { it.toDoubleOrNull() }, refKey = parts(f[4]).map { it.ifEmpty { null } },
            allowed = parts(f[5]), forbidModes = parts(f[6]), forbidSkips = parts(f[7]),
            maxPeakDb = f[8].toDouble(), bpmTolPct = f[9].toDouble(),
            variants = if (f[10].isEmpty()) emptyList() else f[10].split(";").map { it.split("|") },
            note = f.getOrNull(11)?.ifEmpty { null },
            forceMode = f.getOrNull(12)?.ifEmpty { null },
            crossfadeMs = f.getOrNull(13)?.toLongOrNull(),
            maxBumpDb = f.getOrNull(14)?.toDoubleOrNull(),
        )
    }
}

// ---------- 解码、响度 ----------

private class Audio(val path: String, val rate: Int, val pcm: FloatArray) {
    val frames get() = pcm.size / CHANNELS
    val durationUs get() = frames * 1_000_000L / rate
}

private class Loudness(val integrated: Double, val truePeak: Double)

private class Decoder(private val golden: File, private val cache: File) {
    private val memo = LinkedHashMap<String, Audio>()

    fun nativeRate(path: String): Int = run(
        "ffprobe", "-v", "error", "-select_streams", "a:0", "-show_entries", "stream=sample_rate",
        "-of", "csv=p=0", File(golden, path).path,
    ).trim().lines().first().trim().toInt()

    /** 解码成交错双声道浮点；[rate] 为 null 时用原采样率 */
    fun decode(path: String, rate: Int? = null): Audio {
        val r = rate ?: nativeRate(path)
        val key = "$path@$r"
        memo[key]?.let { return it }
        // 只留最近几首，整套跑下来解码结果会撑爆堆
        if (memo.size >= MEMO_TRACKS) memo.remove(memo.keys.first())
        return memo.getOrPut(key) {
            val f = File(cache, path.replace('/', '_') + ".$r.f32")
            if (!f.exists()) {
                cache.mkdirs()
                run(
                    "ffmpeg", "-v", "error", "-y", "-i", File(golden, path).path, "-ac", "2",
                    "-af", "aresample=$r:filter_size=64", "-f", "f32le", f.path,
                )
            }
            val bytes = f.readBytes()
            val fb = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN).asFloatBuffer()
            Audio(path, r, FloatArray(fb.remaining()).also { fb.get(it) })
        }
    }

    fun loudness(path: String): Loudness {
        val f = File(cache, path.replace('/', '_') + ".loud")
        if (!f.exists()) {
            val out = run(
                "ffmpeg", "-v", "info", "-nostats", "-i", File(golden, path).path,
                "-af", "ebur128=peak=true", "-f", "null", "-",
            )
            val summary = out.substringAfterLast("Summary:")
            val i = Regex("""I:\s+(-?[\d.]+) LUFS""").find(summary)?.groupValues?.get(1) ?: "0"
            val tp = Regex("""Peak:\s+(-?[\d.]+|-inf) dBFS""").find(summary)?.groupValues?.get(1) ?: "0"
            f.writeText("$i $tp")
        }
        val (i, tp) = f.readText().trim().split(" ")
        return Loudness(i.toDouble(), tp.toDoubleOrNull() ?: -200.0)
    }
}

// ---------- 节拍模型（Python 子进程跑同一个 tflite） ----------

private class PyNet(model: File, script: File) : BeatNetwork, AutoCloseable {
    override val frames = System.getenv("BEAT_FRAMES")?.toInt() ?: 750
    private val proc = ProcessBuilder(
        "uv", "run", "--quiet", "--no-project", "--with", "ai-edge-litert", "--with", "numpy",
        "python", script.path, model.path,
    ).redirectError(ProcessBuilder.Redirect.INHERIT).start()
    private val out: OutputStream = proc.outputStream.buffered(1 shl 20)
    private val inp = DataInputStream(proc.inputStream.buffered(1 shl 16))
    private val buf = ByteBuffer.allocate(4 + frames * AudioFrontend.MEL_BANDS * 4).order(ByteOrder.LITTLE_ENDIAN)
    private val res = ByteArray(frames * 8)

    override fun infer(mel: FloatArray, valid: Int, beat: FloatArray, downbeat: FloatArray) {
        buf.clear()
        buf.putInt(valid)
        buf.asFloatBuffer().put(mel, 0, frames * AudioFrontend.MEL_BANDS)
        out.write(buf.array())
        out.flush()
        inp.readFully(res)
        val fb = ByteBuffer.wrap(res).order(ByteOrder.LITTLE_ENDIAN).asFloatBuffer()
        fb.get(beat, 0, frames)
        fb.get(downbeat, 0, frames)
    }

    override fun close() {
        out.close()
        proc.waitFor(5, TimeUnit.SECONDS)
        proc.destroy()
    }
}

private class PyVocal(model: File, script: File) : VocalNetwork, AutoCloseable {
    private val proc = ProcessBuilder(
        "uv", "run", "--quiet", "--no-project", "--with", "ai-edge-litert", "--with", "numpy",
        "python", script.path, model.path,
    ).redirectError(ProcessBuilder.Redirect.INHERIT).start()
    private val out: OutputStream = proc.outputStream.buffered(1 shl 16)
    private val inp = DataInputStream(proc.inputStream.buffered(64))
    private val buf = ByteBuffer.allocate(VocalDetector.PATCH_FRAMES * VocalDetector.MEL_BANDS * 4).order(ByteOrder.LITTLE_ENDIAN)
    private val res = ByteArray(4)

    override fun infer(mel: FloatArray): Float {
        buf.clear()
        buf.asFloatBuffer().put(mel, 0, VocalDetector.PATCH_FRAMES * VocalDetector.MEL_BANDS)
        out.write(buf.array())
        out.flush()
        inp.readFully(res)
        return ByteBuffer.wrap(res).order(ByteOrder.LITTLE_ENDIAN).float
    }

    override fun close() {
        out.close()
        proc.waitFor(5, TimeUnit.SECONDS)
        proc.destroy()
    }
}

// ---------- 分析（和 TransitionAnalyzer 的两种任务一样） ----------

private class Analyses(private val net: BeatNetwork?, private val vocalNet: VocalNetwork?) {
    private val memo = HashMap<String, Envelope?>()
    var modelErrors = 0

    fun tail(a: Audio) = memo.getOrPut("${a.path}@${a.rate}:tail") {
        val dur = a.durationUs
        analyze(a, SegmentAnalysis((dur - TAIL_WINDOW_US).coerceAtLeast(0), dur - TAIL_END_MARGIN_US, Long.MAX_VALUE, TAIL_BLOCK_US, true))
    }

    fun head(a: Audio) = memo.getOrPut("${a.path}@${a.rate}:head") {
        analyze(a, SegmentAnalysis(0, HEAD_BEAT_WINDOW_US, HEAD_WINDOW_US, HEAD_BLOCK_US, false))
    }

    private fun analyze(a: Audio, s: SegmentAnalysis): Envelope? {
        val chunk = 4096
        val startFrame = (s.windowStartUs * a.rate / 1_000_000L).toInt().coerceIn(0, a.frames)
        val tmp = FloatArray(chunk * CHANNELS)
        var f = startFrame
        while (f < a.frames) {
            val n = min(chunk, a.frames - f)
            System.arraycopy(a.pcm, f * CHANNELS, tmp, 0, n * CHANNELS)
            s.push(f * 1_000_000L / a.rate, a.rate, CHANNELS, tmp, n)
            f += n
            if (s.reachedEnd && !s.beatsDone) finish(s)
            // 开头分析收到窗口结尾就停（手机上也是到这里就结束任务）
            if (s.reachedEnd && s.windowEndUs < a.durationUs - TAIL_END_MARGIN_US) break
        }
        if (!s.beatsDone) finish(s)
        // 走一遍磁盘缓存的编码：后面的规划全用解码出来的，结果不变才说明编码无损
        return s.result()?.let { e ->
            val bytes = AnalysisCodec.encode(e)
            val decoded = AnalysisCodec.decode(bytes)
            check(AnalysisCodec.encode(decoded).contentEquals(bytes)) { "codec round-trip mismatch" }
            decoded
        }
    }

    private fun finish(s: SegmentAnalysis) = s.finishBeats(
        net,
        onModelError = { modelErrors++; System.err.println("model error: $it") },
        vocalNet = vocalNet,
        onVocalError = { System.err.println("vocal error: $it") },
    )
}

// ---------- 渲染一次过渡 ----------

private class Render(
    val pcm: FloatArray,
    val rate: Int,
    /** 切点在输出里的帧号 */
    val cutFrame: Int,
    val stats: Map<String, Any?>,
    /** 每个 [BLOCK] 一组能量：混音输出、上一首原音量、下一首原音量（没在放时为 0），从切点算起 */
    val blockEnergy: List<DoubleArray>,
)

/** 上一首接上后第 k 个输出帧对应的输入帧（相对切点）：倍率在 ramp 个输出帧里从 1 线性变到 target */
private fun outputToInput(k: Double, target: Double, ramp: Double): Double {
    if (target == 1.0) return k
    val step = (target - 1) / ramp
    return if (k <= ramp) k + step * k * k / 2 else ramp * (1 + target) / 2 + (k - ramp) * target
}

private fun inputToOutput(input: Double, target: Double, ramp: Double): Double {
    if (target == 1.0) return input
    val step = (target - 1) / ramp
    val rampIn = ramp * (1 + target) / 2
    return if (input <= rampIn) {
        if (abs(step) < 1e-15) input else (-1 + sqrt(1 + 2 * step * input)) / step
    } else {
        ramp + (input - rampIn) / target
    }
}

private fun render(
    a: Audio,
    b: Audio,
    plan: TransitionPlanner.Plan,
    gainA: Float,
    gainB: Float,
    preSec: Double = PRE_SEC,
    postSec: Double = POST_SEC,
): Render {
    val rate = a.rate
    require(b.rate == rate)
    fun msToFrames(ms: Long) = ms * rate / 1000
    val cut = msToFrames(plan.cutMs).toInt().coerceIn(0, a.frames)
    val pre = (preSec * rate).toInt().coerceAtMost(cut)
    val byMedia = plan.mode == TransitionPlanner.Mode.BEAT_MIX
    val target = plan.auxSpeed
    val ramp = (TEMPO_RAMP_MS * rate / 1000).toDouble()
    fun mediaFrames(ms: Long): Long =
        if (byMedia) inputToOutput(msToFrames(ms).toDouble(), target, ramp).roundToLong() else msToFrames(ms)

    val shape = TransitionShape(
        holdFrames = mediaFrames(plan.outHoldMs),
        fadeFrames = msToFrames(plan.outFadeMs),
        inOffsetFrames = mediaFrames(plan.inOffsetMs),
        inFadeFrames = msToFrames(plan.inFadeMs),
        bassSwapFrames = plan.bassSwapMs?.let { mediaFrames(it) } ?: -1L,
        bassRampFrames = TransitionShape.BASS_SWAP_RAMP_US * rate / 1_000_000L,
        echoDelayFrames = plan.echoDelayMs?.let { msToFrames(it) } ?: 0L,
        washBeforeFrames = if (plan.wash) msToFrames(TransitionPlanner.WASH_BEFORE_MS) else 0L,
        washAfterFrames = if (plan.wash) msToFrames(TransitionPlanner.WASH_AFTER_MS) else 0L,
    )
    val echo = if (shape.echoDelayFrames > 0) EchoOut(CHANNELS, rate, shape.echoDelayFrames.toInt()) else null
    val outEnd = shape.holdFrames + shape.fadeFrames
    val inStart = msToFrames(plan.inStartMs).toInt().coerceIn(0, b.frames)
    val total = (max(outEnd, shape.inOffsetFrames + shape.inFadeFrames) + (postSec * rate).toLong()).toInt()
    val out = FloatArray((pre + total) * CHANNELS)

    // 切点前：上一首单独放
    for (i in 0 until pre * CHANNELS) out[i] = a.pcm[(cut - pre) * CHANNELS + i] * gainA

    // 上一首剩下的部分进缓冲，变速时过 Signalsmith
    val restA = a.frames - cut
    val ring = FloatRing(restA + 16, CHANNELS)
    val tmpA = FloatArray(restA * CHANNELS)
    for (i in tmpA.indices) tmpA[i] = a.pcm[cut * CHANNELS + i] * gainA
    ring.writeFrames(tmpA, restA)
    val stretcher = if (target != 1.0) TimeStretch(CHANNELS, rate).also {
        it.setTarget(target, ramp.toLong().coerceAtLeast(1))
        it.prime(ring, true)
    } else null

    val bus = MixBus(CHANNELS, rate)
    val lr4 = useLr4 && shape.bassSwapFrames >= 0
    val outIso = if (lr4) BandIsolator(CHANNELS, rate) else null
    val inIso = if (lr4) BandIsolator(CHANNELS, rate) else null
    val bands = FloatArray(3)
    val outBass = if (!lr4 && shape.bassSwapFrames >= 0) BassFilter(CHANNELS, rate) else null
    val inBass = if (!lr4 && shape.bassSwapFrames >= 0) BassFilter(CHANNELS, rate) else null
    val mix = FloatArray(BLOCK * CHANNELS)
    val srcA = FloatArray(BLOCK * CHANNELS)
    val srcB = FloatArray(BLOCK * CHANNELS)
    var peak = 0f
    var limited = 0L
    var clipped = 0L
    var dipFrames = 0L
    var maxDip = 0f
    val energy = ArrayList<DoubleArray>()
    var aDone = false
    var k = 0L
    while (k < total) {
        val n = min(BLOCK.toLong(), total - k).toInt()
        mix.fill(0f, 0, n * CHANNELS)
        var outGain = 0f
        var inGain = 0f
        var pow0 = 0f
        var pow1 = 0f
        var decks = 0
        var eA = 0.0
        var eB = 0.0
        if (!aDone && k < outEnd) {
            val take: Int
            if (stretcher != null) {
                take = stretcher.read(ring, true, srcA, n)
            } else {
                take = min(n, ring.size)
                ring.peek(srcA, take)
                ring.skip(take)
            }
            if (take < n) srcA.fill(0f, take * CHANNELS, n * CHANNELS)
            if (take == 0 && ring.size == 0) aDone = true
            eA = blockPower(srcA, n)
            val g0 = shape.outgoingGain(k)
            val g1 = shape.outgoingGain(k + n)
            echo?.process(srcA, n, shape.echoSend(k), shape.echoSend(k + n), shape.echoWet(k), shape.echoWet(k + n), mix)
            if (outIso != null) {
                shape.outgoingBands(k + n, bands)
                outIso.process(srcA, n, bands)
                addFrames(mix, srcA, n, CHANNELS, g0, g1, null, 1f, 1f)
            } else {
                outBass?.setCutoff(shape.outgoingCutoffHz(k + n / 2))
                addFrames(mix, srcA, n, CHANNELS, g0, g1, outBass, shape.outgoingLow(k), shape.outgoingLow(k + n))
            }
            outGain = g1
            pow0 += g0 * g0
            pow1 += g1 * g1
            decks++
        }
        else if (echo != null && k < outEnd) {
            echo.process(null, n, 0f, 0f, shape.echoWet(k), shape.echoWet(k + n), mix)
        }
        if (k + n > shape.inOffsetFrames) {
            val off = (inStart + k - shape.inOffsetFrames).toInt()
            for (i in 0 until n) {
                val src = off + i
                for (c in 0 until CHANNELS) {
                    srcB[i * CHANNELS + c] = if (src in 0 until b.frames) b.pcm[src * CHANNELS + c] * gainB else 0f
                }
            }
            eB = blockPower(srcB, n)
            val r0 = k - shape.inOffsetFrames
            val g0 = if (r0 < 0) 0f else fadeInGain(r0, shape.inFadeFrames)
            val g1 = fadeInGain(r0 + n, shape.inFadeFrames)
            if (inIso != null) {
                shape.incomingBands(k + n, bands)
                inIso.process(srcB, n, bands)
                addFrames(mix, srcB, n, CHANNELS, g0, g1, null, 1f, 1f)
            } else {
                val swapping = inBass != null && k < shape.bassSwapFrames + shape.bassRampFrames
                if (swapping) inBass!!.setCutoff(shape.incomingCutoffHz(k + n / 2))
                addFrames(
                    mix, srcB, n, CHANNELS, g0, g1,
                    if (swapping) inBass else null,
                    1f - shape.outgoingLow(k), 1f - shape.outgoingLow(k + n),
                )
            }
            inGain = g1
            pow0 += g0 * g0
            pow1 += g1 * g1
            decks++
        }
        bus.process(mix, n, outGain, inGain, pow0, pow1, decks, (stretcher != null && outGain > 0f) || lr4, applyMidDip = !lr4)
        peak = max(peak, bus.lastPeak)
        limited += bus.lastLimitedFrames
        clipped += bus.lastClippedSamples
        if (bus.lastDipDb > 0.05f) dipFrames += n
        maxDip = max(maxDip, bus.lastDipDb)
        energy += doubleArrayOf(blockPower(mix, n), if (outGain > 0f) eA else 0.0, if (inGain > 0f) eB else 0.0)
        System.arraycopy(mix, 0, out, ((pre + k) * CHANNELS).toInt(), n * CHANNELS)
        k += n
    }
    stretcher?.release()
    var outPeak = 0f
    var peakAt = 0
    for (j in out.indices) if (abs(out[j]) > outPeak) { outPeak = abs(out[j]); peakAt = j / CHANNELS }
    return Render(
        out, rate, pre,
        mapOf(
            "out_peak_db" to dbfs(outPeak.toDouble()),
            "out_peak_at_ms" to (peakAt - pre) * 1000.0 / rate,
            "mix_peak_before_limit_db" to dbfs(peak.toDouble()),
            "limited_ms" to limited * 1000.0 / rate,
            "clipped_samples" to clipped,
            "mid_dip_ms" to dipFrames * 1000.0 / rate,
            "mid_dip_max_db" to maxDip.toDouble(),
            "hold_frames" to shape.holdFrames,
            "in_offset_frames" to shape.inOffsetFrames,
        ),
        energy,
    )
}

// ---------- 指标 ----------

private fun blockPower(buf: FloatArray, frames: Int): Double {
    var s = 0.0
    for (i in 0 until frames * CHANNELS) s += buf[i].toDouble() * buf[i]
    return s
}

/**
 * 交接时比两首各自原音量里响的那首高出多少（[BUMP_WINDOW_SEC] 窗，两首都在放的地方取最大）。
 * 等功率交叉两首一样响时是 0，两首都满音量叠在一起约 +3 dB；下一首本身前奏忽大忽小不算
 */
private fun overlapBump(r: Render): Double? {
    val win = max(1, (BUMP_WINDOW_SEC * r.rate / BLOCK).toInt())
    val e = r.blockEnergy
    var best: Double? = null
    for (i in 0..e.size - win) {
        var m = 0.0
        var a = 0.0
        var b = 0.0
        var both = 0
        for (j in i until i + win) {
            m += e[j][0]; a += e[j][1]; b += e[j][2]
            if (e[j][1] > 0 && e[j][2] > 0) both++
        }
        if (both < win / 2 || max(a, b) <= 0) continue
        val v = 10 * log10(max(m, 1e-12) / max(a, b))
        if (best == null || v > best) best = v
    }
    return best
}

/** 每 [hop] 帧一个 [win] 帧窗的均方根（dBFS） */
private fun rmsTrack(pcm: FloatArray, rate: Int, from: Int, to: Int, winSec: Double, hopSec: Double): DoubleArray {
    val win = (winSec * rate).toInt()
    val hop = (hopSec * rate).toInt()
    val out = ArrayList<Double>()
    var s = from
    while (s + win <= to) {
        var sum = 0.0
        for (i in s * CHANNELS until (s + win) * CHANNELS) sum += pcm[i] * pcm[i]
        out.add(10 * log10(sum / (win * CHANNELS) + 1e-12))
        s += hop
    }
    return out.toDoubleArray()
}

private fun percentile(x: DoubleArray, p: Double): Double {
    if (x.isEmpty()) return Double.NaN
    val s = x.sorted()
    return s[((s.size - 1) * p).toInt()]
}

private fun transitionMetrics(r: Render, plan: TransitionPlanner.Plan, a: Audio, b: Audio, tail: Envelope?, head: Envelope?): Map<String, Any?> {
    val rate = r.rate
    val frames = r.pcm.size / CHANNELS
    val hold = (r.stats["hold_frames"] as Long).toInt()
    val inOff = (r.stats["in_offset_frames"] as Long).toInt()
    val overlapStart = r.cutFrame + min(inOff, hold)
    val overlapEnd = r.cutFrame + (plan.outTotalMs * rate / 1000).toInt().coerceAtLeast(inOff + 1)
    // 响度上升（旧的“鼓包”）：交接段短时响度的最大值比两边单独放时的高分位高出多少，下一首本身前奏忽大忽小也算进来
    val before = rmsTrack(r.pcm, rate, 0, r.cutFrame, 0.4, 0.1)
    val after = rmsTrack(r.pcm, rate, min(frames, overlapEnd + rate), frames, 0.4, 0.1)
    val during = rmsTrack(r.pcm, rate, max(0, overlapStart - rate / 2), min(frames, overlapEnd + rate / 2), 0.4, 0.1)
    val ref = max(percentile(before, 0.9).takeIf { it.isFinite() } ?: -200.0, percentile(after, 0.9).takeIf { it.isFinite() } ?: -200.0)
    val bump = if (during.isEmpty()) null else during.max() - ref
    // 断档：切点之后最长的一段静音（50ms 窗低于 -45 dBFS）
    fun longestGap(from: Int, to: Int): Int {
        var gap = 0
        var run = 0
        for (v in rmsTrack(r.pcm, rate, from, to, 0.05, 0.05)) {
            run = if (v < -45) run + 1 else 0
            gap = max(gap, run)
        }
        return gap
    }
    // 歌里本来就有的停顿（稀疏的点击、断奏）不算断档：减去切点前同样长的一段里最长的静音
    val gap = longestGap(r.cutFrame, min(frames, overlapEnd + 2 * rate))
    val nativeGap = longestGap(max(0, r.cutFrame - 4 * rate), r.cutFrame)
    val m = linkedMapOf<String, Any?>(
        "loudness_bump_db" to overlapBump(r),
        "loudness_rise_db" to bump,
        "longest_gap_ms" to gap * 50.0,
        "native_gap_ms" to nativeGap * 50.0,
    )
    // 对拍误差：两首模型各自找到的拍点（互相独立）换到输出时间，重叠段里每拍到另一首最近拍点的距离
    if (plan.mode == TransitionPlanner.Mode.BEAT_MIX) {
        val tb = tail?.beats
        val hb = head?.beats
        if (tb != null && hb != null && tb.grid.beatTimesUs.isNotEmpty() && hb.grid.beatTimesUs.isNotEmpty()) {
            val ramp = (TEMPO_RAMP_MS * rate / 1000).toDouble()
            val cutUs = plan.cutMs * 1000.0
            val aOut = tb.grid.beatTimesUs.map { t ->
                val mediaUs = tb.originUs + t
                r.cutFrame + inputToOutput((mediaUs - cutUs) * rate / 1e6, plan.auxSpeed, ramp)
            }
            val bOut = hb.grid.beatTimesUs.map { t ->
                val mediaUs = hb.originUs + t
                r.cutFrame + inOff + (mediaUs - plan.inStartMs * 1000.0) * rate / 1e6
            }
            val lo = (r.cutFrame + inOff).toDouble()
            val hi = (r.cutFrame + hold + plan.outFadeMs * rate / 1000).toDouble()
            val errs = aOut.filter { it in lo..hi }.mapNotNull { x -> bOut.minByOrNull { abs(it - x) }?.let { abs(it - x) * 1000 / rate } }
            if (errs.isNotEmpty()) {
                val e = errs.toDoubleArray()
                m["beat_err_median_ms"] = percentile(e, 0.5)
                m["beat_err_p90_ms"] = percentile(e, 0.9)
                m["beat_err_n"] = e.size
            }
        }
    }
    return m
}

// ---------- 判定 ----------

private fun modeName(p: TransitionPlanner.Plan) =
    if (p.mode == TransitionPlanner.Mode.BEAT_MIX) "BEAT_MIX_${p.mixBeats}" else p.mode.name

private fun bpmMatches(measured: Double?, ref: Double?, tolPct: Double): Boolean? {
    if (ref == null) return null
    if (measured == null) return false
    return listOf(0.5, 1.0, 2.0, 2.0 / 3, 1.5).any { abs(measured * it - ref) / ref * 100 <= tolPct } &&
        abs(measured - ref) / ref * 100 <= tolPct || listOf(0.5, 2.0).any { abs(measured * it - ref) / ref * 100 <= tolPct }
}

private fun bpmExact(measured: Double?, ref: Double?, tolPct: Double): Boolean? {
    if (ref == null || measured == null) return null
    return abs(measured - ref) / ref * 100 <= tolPct
}

/** 调性名统一成 “C#m”/“Eb” 之类的音级号 + 大小调再比 */
private fun keyIndex(name: String?): Pair<Int, Boolean>? {
    if (name == null) return null
    val m = Regex("""^([A-Ga-g])([#b♯♭]?)\s*(m|min|minor)?""").find(name.trim()) ?: return null
    val base = mapOf('C' to 0, 'D' to 2, 'E' to 4, 'F' to 5, 'G' to 7, 'A' to 9, 'B' to 11)[m.groupValues[1][0].uppercaseChar()]!!
    val acc = when (m.groupValues[2]) { "#", "♯" -> 1; "b", "♭" -> -1; else -> 0 }
    return Pair(((base + acc) % 12 + 12) % 12, m.groupValues[3].isNotEmpty())
}

// ---------- 主流程 ----------

private fun writeWav(file: File, pcm: FloatArray, rate: Int) {
    val data = ByteBuffer.allocate(pcm.size * 2).order(ByteOrder.LITTLE_ENDIAN)
    for (v in pcm) data.putShort((v.coerceIn(-1f, 1f) * 32767).toInt().toShort())
    val h = ByteBuffer.allocate(44).order(ByteOrder.LITTLE_ENDIAN)
    h.put("RIFF".toByteArray()).putInt(36 + data.capacity()).put("WAVE".toByteArray())
    h.put("fmt ".toByteArray()).putInt(16).putShort(1).putShort(CHANNELS.toShort()).putInt(rate)
        .putInt(rate * CHANNELS * 2).putShort((CHANNELS * 2).toShort()).putShort(16)
    h.put("data".toByteArray()).putInt(data.capacity())
    file.outputStream().use { it.write(h.array()); it.write(data.array()) }
}

private fun encode(wav: File, m4a: File) {
    run("ffmpeg", "-v", "error", "-y", "-i", wav.path, "-c:a", "aac", "-b:a", "192k", m4a.path)
    wav.delete()
}

private fun beatsInfo(e: Envelope?): Map<String, Any?> {
    val b = e?.beats ?: return mapOf("beats" to null, "key" to e?.key?.name)
    val g = b.grid
    val s = g.structure
    return linkedMapOf(
        "bpm" to b.bpm,
        "confidence" to b.confidence,
        "model" to g.model,
        "hit" to g.hitRatio,
        "contrast" to g.contrast,
        "drift_pct" to g.driftPercent,
        "coverage" to g.tempoAgreement,
        "percussion" to g.percussion,
        "valid_ms" to listOf(b.validFromUs / 1000, if (b.validToUs == Long.MAX_VALUE) null else b.validToUs / 1000),
        "bar_beats" to s?.barBeats,
        "downbeat_confidence" to s?.downbeatConfidence,
        "phrase_confidence" to s?.phraseConfidence,
        "key" to e.key?.name,
        "key_confidence" to e.key?.confidence,
    )
}

// ---------- 盲测导出：每对歌渲染 2–3 个差异明显的候选，交给本地页面打标 ----------

private fun loadTracks(golden: File): List<Pair<String, String>> {
    val script = """
import json, sys
for t in json.load(open(sys.argv[1])):
    print(t['slug'] + '\t' + t['file'])
"""
    return run("python3", "-c", script, File(golden, "tracks.json").path)
        .lines().filter { it.isNotBlank() }.map {
            val f = it.split("\t")
            f[0] to f[1]
        }
}

private fun planSummary(p: TransitionPlanner.Plan): Map<String, Any?> = linkedMapOf(
    "mode" to p.mode.name,
    "cut_ms" to p.cutMs, "out_hold_ms" to p.outHoldMs, "out_fade_ms" to p.outFadeMs,
    "in_offset_ms" to p.inOffsetMs, "in_fade_ms" to p.inFadeMs, "in_start_ms" to p.inStartMs,
    "mix_beats" to p.mixBeats, "aux_speed" to p.auxSpeed, "bass_swap_ms" to p.bassSwapMs,
    "tail_grid" to p.tailGrid, "head_grid" to p.headGrid, "halved" to p.halved,
    "cost" to p.cost, "vocal_clash" to p.vocalClash, "wash" to p.wash,
)

/** 只保留差异足够大的候选：模式、变速、交接长度、切点、B 起点至少一项明显不同 */
private fun pickDiverse(plans: List<TransitionPlanner.Plan>, n: Int): List<TransitionPlanner.Plan> {
    val out = ArrayList<TransitionPlanner.Plan>()
    // 先保证每种模式各有一个：对拍 vs 交叉淡化/回声，盲测才有意义
    for (p in plans) {
        if (out.size >= n) break
        if (out.any { it.mode == p.mode }) continue
        out += p
    }
    for (p in plans) {
        if (out.size >= n) break
        val duplicate = out.any { q ->
            q.mode == p.mode &&
                abs(q.auxSpeed - p.auxSpeed) < 0.001 &&
                q.mixBeats == p.mixBeats &&
                abs(q.cutMs - p.cutMs) < 800 &&
                q.inStartMs == p.inStartMs
        }
        if (duplicate) continue
        out += p
    }
    return out
}

private fun exportBlind(
    here: File,
    dir: File,
    dec: Decoder,
    analyses: Analyses,
    tracks: List<Pair<String, String>>,
    explicit: List<Pair<String, String>>,
    limit: Int,
    perPair: Int,
    seed: Long,
    preSec: Double,
    postSec: Double,
    sliceIndex: Int,
    sliceCount: Int,
) {
    val chosen = if (explicit.isNotEmpty()) {
        explicit.take(limit)
    } else {
        val all = ArrayList<Pair<String, String>>()
        for (i in tracks.indices) for (j in i + 1 until tracks.size) all += tracks[i].first to tracks[j].first
        java.util.Collections.shuffle(all, java.util.Random(seed))
        all.take(limit)
    }
    dir.mkdirs()
    val audio = File(dir, "audio").also { it.mkdirs() }
    val comparisons = ArrayList<Map<String, Any?>>()
    val lines = ArrayList<String>()
    for ((index, pair) in chosen.withIndex()) {
        if (sliceCount > 1 && index % sliceCount != sliceIndex) continue
        val (slugA, slugB) = pair
        val pid = "p_%04d".format(index + 1)
        val a = dec.decode("tracks/$slugA.m4a")
        val b = dec.decode("tracks/$slugB.m4a", a.rate)
        val la = dec.loudness("tracks/$slugA.m4a")
        val lb = dec.loudness("tracks/$slugB.m4a")
        val gainA = dbToLinear(calculateLoudnessGainDb(la.integrated, la.truePeak))
        val gainB = dbToLinear(calculateLoudnessGainDb(lb.integrated, lb.truePeak))
        val tailEnv = analyses.tail(a)
        val headEnv = analyses.head(b)
        val durationMs = a.durationUs / 1000
        val head = TransitionPlanner.head(headEnv)
        val raw = tailEnv?.let { TransitionPlanner.plan(it, durationMs, MAX_FADE_MS, head) }
            ?: TransitionPlanner.fixed(durationMs, MAX_FADE_MS)
        val picked = pickDiverse(
            TransitionPlanner.candidates(
                raw, tailEnv?.beats, headEnv?.beats, tailEnv?.key, headEnv?.key, tailEnv?.vocal, headEnv?.vocal,
            ),
            perPair,
        )
        if (picked.size < 2) {
            println("%s %s→%s 只有 ${picked.size} 个候选，跳过".format(pid, slugA, slugB))
            continue
        }
        val sides = ArrayList<Map<String, Any?>>()
        for ((ci, plan) in picked.withIndex()) {
            val started = System.nanoTime()
            val r = render(a, b, plan, gainA, gainB, preSec = preSec, postSec = postSec)
            val name = "${pid}_c${ci + 1}"
            val wav = File(audio, "$name.wav")
            writeWav(wav, r.pcm, r.rate)
            encode(wav, File(audio, "$name.m4a"))
            val features = TransitionFeatureResolver.resolve(
                plan,
                TransitionFeatureResolver.SideProfile(tailEnv, la.integrated),
                TransitionFeatureResolver.SideProfile(headEnv, lb.integrated),
            )
            sides += linkedMapOf(
                "cand_id" to name,
                "audio_path" to "audio/$name.m4a",
                "duration_ms" to (r.pcm.size / CHANNELS * 1000.0 / r.rate),
                "features" to features.toList().map { if (it.isFinite()) it else null },
                "plan" to planSummary(plan),
            )
            println("%s %s→%s 候选 %d/%d %s cut %dms %.2fs".format(
                pid, slugA, slugB, ci + 1, picked.size, plan.mode.name, plan.cutMs,
                (System.nanoTime() - started) / 1e9,
            ))
        }
        for (i in sides.indices) for (j in i + 1 until sides.size) {
            val rec = linkedMapOf<String, Any?>(
                "pair_id" to "${pid}_${i + 1}_${j + 1}",
                "feature_version" to FeatureSchema.VERSION,
                "feature_count" to FeatureSchema.COUNT,
                "track_a_id" to slugA,
                "track_b_id" to slugB,
                "left" to sides[i],
                "right" to sides[j],
                "label" to null,
                "meta" to linkedMapOf("mode" to "natural", "candidate_count" to sides.size),
            )
            comparisons += rec
            lines += json(rec).lines().joinToString(" ") { it.trim() }
        }
    }
    File(dir, "pairs.jsonl").writeText(lines.joinToString("\n", postfix = if (lines.isEmpty()) "" else "\n"))
    File(dir, "pairs.js").writeText("window.PAIRS = " + json(comparisons) + ";\n")
    File(dir, "feature_schema.json").writeText(
        json(
            mapOf(
                "feature_version" to FeatureSchema.VERSION,
                "feature_count" to FeatureSchema.COUNT,
                "names" to FeatureSchema.NAMES.toList(),
            ),
        ) + "\n",
    )
    val page = File(here, "blind/index.html")
    if (page.exists()) page.copyTo(File(dir, "index.html"), overwrite = true)
    println("\n盲测导出完成：${comparisons.size} 组对比，${chosen.size} 对歌 → ${dir.absolutePath}")
    println("打开：cd ${dir.absolutePath} && python3 -m http.server 8765  然后访问 http://localhost:8765/")
}


/** 交接用三段隔离（和混音器一致）；--no-lr4 换回旧的高通扫频 + 换低音 */
private var useLr4 = true

fun main(args: Array<String>) {
    var golden = File("/Volumes/vault7/Programming/automix-golden")
    var out = File("out")
    var model: File? = null
    var vocalModel: File? = null
    val extraPairs = ArrayList<List<String>>()
    var ignoreVocal = false
    var renderAudio = true
    val only = ArrayList<String>()
    val fullTrack = ArrayList<String>()
    var blind = false
    var blindOut: File? = null
    var blindLimit = 12
    var blindPerPair = 3
    var blindSeed = 20261211L
    var blindPre = 5.0
    var blindPost = 5.0
    var blindSliceIndex = 0
    var blindSliceCount = 1
    var i = 0
    while (i < args.size) {
        when (args[i]) {
            "--golden" -> golden = File(args[++i])
            "--out" -> out = File(args[++i])
            "--model" -> model = File(args[++i])
            "--no-model" -> model = File("")
            "--no-audio" -> renderAudio = false
            "--intro-skip" -> TransitionPlanner.allowIntroSkip = true
            "--echo-unclear-head" -> TransitionPlanner.echoWhenHeadUnclear = true
            "--no-lr4" -> useLr4 = false
            "--no-vocal" -> vocalModel = File("")
            // 试听对比用：照常算人声，但规划时当成全程没有人声（等于以前不看人声的回声选点）
            "--echo-ignore-vocal" -> ignoreVocal = true
            "--case" -> only.addAll(args[++i].split(","))
            // 临时拼一对（不在清单里），例如 --pair clocks,someone_like_you
            "--pair" -> extraPairs.add(args[++i].split(","))
            // 全曲分析对照：分 10 秒块跑模型拼起来（和手机上一样）vs 整段一次跑，例如 --fulltrack clocks,someone_like_you
            "--fulltrack" -> fullTrack.addAll(args[++i].split(","))
            // 盲测导出：每对歌渲染 2–3 个候选（10s + 过渡 + 10s），写 pairs.jsonl / pairs.js / 页面
            "--blind" -> blind = true
            "--blind-out" -> blindOut = File(args[++i])
            "--blind-pairs" -> blindLimit = args[++i].toInt()
            "--blind-candidates" -> blindPerPair = args[++i].toInt()
            "--blind-seed" -> blindSeed = args[++i].toLong()
            "--blind-pre" -> blindPre = args[++i].toDouble()
            "--blind-post" -> blindPost = args[++i].toDouble()
            // 多进程分片：i/n，按全局序号取模，配合同一个 seed 可安全合并且 pid 不冲突
            "--blind-slice" -> {
                val (a, b) = args[++i].split("/")
                blindSliceIndex = a.toInt()
                blindSliceCount = b.toInt()
            }
            else -> error("unknown arg ${args[i]}")
        }
        i++
    }
    val here = File(System.getProperty("bench.dir") ?: ".")
    val modelFile = model ?: File(here, "../android/src/main/assets/beat_this_small0.int8.tflite")
    out.mkdirs()
    val cases = if (extraPairs.isNotEmpty()) {
        extraPairs.map { t ->
            Case(
                "P_${t.joinToString("_to_")}", "P", t.map { "tracks/$it.m4a" }, emptyList(), emptyList(), emptyList(), emptyList(), emptyList(),
                -0.3, 4.0, emptyList(), null, null, null, null,
            )
        }
    } else {
        loadManifest(File(golden, "golden_manifest.json")).filter { only.isEmpty() || only.any { o -> it.id.startsWith(o) } }
    }
    val dec = Decoder(golden, File(out, "cache"))
    val net = if (modelFile.path.isEmpty()) null else PyNet(modelFile, File(here, "beat_net.py"))
    if (fullTrack.isNotEmpty()) {
        try {
            for (name in fullTrack) compareFullTrack(dec.decode("tracks/$name.m4a"), name, net ?: error("--fulltrack 要模型"))
        } finally {
            net?.close()
        }
        return
    }
    val vocalFile = vocalModel ?: File(here, "../android/src/main/assets/vocal_effnet.int8.tflite")
    val vocalNet = if (vocalFile.path.isEmpty()) null else PyVocal(vocalFile, File(here, "vocal_net.py"))
    val analyses = Analyses(net, vocalNet)
    if (blind) {
        try {
            val tracks = loadTracks(golden)
            exportBlind(
                here, blindOut ?: File(out, "blind"), dec, analyses, tracks,
                extraPairs.map { t -> t[0] to t[1] },
                blindLimit, blindPerPair, blindSeed, blindPre, blindPost, blindSliceIndex, blindSliceCount,
            )
        } finally {
            net?.close()
            vocalNet?.close()
        }
        return
    }
    val results = ArrayList<Map<String, Any?>>()
    val rows = ArrayList<String>()
    val skipCounts = HashMap<String, Int>()
    val modeCounts = HashMap<String, Int>()
    var passed = 0
    var judged = 0
    try {
        for (c in cases) {
            val pairs = ArrayList<Pair<String, List<String>>>()
            for (t in 0 until c.tracks.size - 1) pairs.add(Pair(if (c.tracks.size > 2) "${c.id}#${t + 1}" else c.id, listOf(c.tracks[t], c.tracks[t + 1])))
            c.variants.forEachIndexed { vi, v -> pairs.add(Pair("${c.id}~v${vi + 1}", v)) }
            for ((pid, tracks) in pairs) {
                val t0 = System.nanoTime()
                val a = dec.decode(tracks[0])
                val b = dec.decode(tracks[1], a.rate)
                val bNative = dec.nativeRate(tracks[1])
                val la = dec.loudness(tracks[0])
                val lb = dec.loudness(tracks[1])
                val gainA = dbToLinear(calculateLoudnessGainDb(la.integrated, la.truePeak))
                val gainB = dbToLinear(calculateLoudnessGainDb(lb.integrated, lb.truePeak))
                // 开头分析在手机上按下一首原采样率解；这里统一用重采样后的，差别只在频谱前端的重采样
                val tailEnv = analyses.tail(a)
                val headEnv = analyses.head(b)
                val durationMs = a.durationUs / 1000
                val head = TransitionPlanner.head(headEnv)
                val plan = when (c.forceMode) {
                    null -> tailEnv?.let { TransitionPlanner.plan(it, durationMs, MAX_FADE_MS, head) }
                        ?.let { TransitionPlanner.alignBeats(it, tailEnv.beats, headEnv?.beats, tailEnv.key, headEnv?.key,
                            if (ignoreVocal) tailEnv.vocal?.let { v -> VocalCurve(v.firstCenterUs, v.hopUs, FloatArray(v.probs.size)) } else tailEnv.vocal,
                            headEnv?.vocal,
                        ) }
                        ?: TransitionPlanner.fixed(durationMs, MAX_FADE_MS)
                    "CROSSFADE" -> TransitionPlanner.fixed(durationMs, c.crossfadeMs ?: MAX_FADE_MS).copy(source = "forced")
                    else -> error("不支持的 force_mode ${c.forceMode}")
                }
                val r = render(a, b, plan, gainA, gainB)
                val metrics = transitionMetrics(r, plan, a, b, tailEnv, headEnv)
                val mode = modeName(plan)
                modeCounts.merge(mode, 1, Int::plus)
                plan.beatSkip?.let { skipCounts.merge(it, 1, Int::plus) }

                // 判定
                val fails = ArrayList<String>()
                if (c.allowed.isNotEmpty() && mode !in c.allowed) fails.add("mode $mode ∉ ${c.allowed}")
                if (mode in c.forbidModes || (mode.startsWith("BEAT_MIX") && "BEAT_MIX" in c.forbidModes)) fails.add("mode $mode forbidden")
                plan.beatSkip?.let { s -> c.forbidSkips.firstOrNull { s.contains(it) }?.let { fails.add("skip $s") } }
                val outPeak = r.stats["out_peak_db"] as Double
                if (outPeak > c.maxPeakDb + 0.05) fails.add("peak ${fmt(outPeak, 2)}")
                metrics["longest_gap_ms"]?.let { if ((it as Double) - (metrics["native_gap_ms"] as Double) > 300 && mode != "HARD_CUT" && mode != "FADE_THEN_CUT") fails.add("gap ${it.toInt()}ms") }
                metrics["beat_err_median_ms"]?.let { if ((it as Double) > 25) fails.add("beat_err ${fmt(it)}ms") }
                c.maxBumpDb?.let { max -> (metrics["loudness_bump_db"] as Double?)?.let { if (it > max) fails.add("bump ${fmt(it)}dB") } }
                val tailBpm = tailEnv?.beats?.bpm
                val headBpm = headEnv?.beats?.bpm
                // 规划时按半速对待的一侧：表里显示规划用的速度，后面标 ½
                val tailHalved = plan.halved == "tail" || plan.halved == "both"
                val headHalved = plan.halved == "head" || plan.halved == "both"
                fun planBpm(bpm: Double?, halved: Boolean) = if (bpm == null) "-" else if (halved) "${fmt(bpm / 2)}½" else fmt(bpm)
                val pairIndex = if (pid.contains('#')) pid.substringAfter('#').toInt() - 1 else 0
                val refA = if (pid.contains('~')) null else c.refBpm.getOrNull(pairIndex)
                val refB = if (pid.contains('~')) null else c.refBpm.getOrNull(pairIndex + 1)
                val bpmA = bpmExact(tailBpm, refA, c.bpmTolPct)
                val bpmB = bpmExact(headBpm, refB, c.bpmTolPct)
                val bpmAoct = bpmMatches(tailBpm, refA, c.bpmTolPct)
                val bpmBoct = bpmMatches(headBpm, refB, c.bpmTolPct)
                val refKeyA = keyIndex(if (pid.contains('~')) null else c.refKey.getOrNull(pairIndex))
                val refKeyB = keyIndex(if (pid.contains('~')) null else c.refKey.getOrNull(pairIndex + 1))
                val keyA = tailEnv?.key?.let { Pair(it.tonic, it.minor) }
                val keyB = headEnv?.key?.let { Pair(it.tonic, it.minor) }
                val judgedCase = c.allowed.isNotEmpty() || c.forbidModes.isNotEmpty() || c.forbidSkips.isNotEmpty() || c.maxBumpDb != null
                if (judgedCase) {
                    judged++
                    if (fails.isEmpty()) passed++
                }
                val secs = (System.nanoTime() - t0) / 1e9
                val result = linkedMapOf<String, Any?>(
                    "id" to pid,
                    "suite" to c.suite,
                    "tracks" to tracks,
                    "rates" to listOf(a.rate, bNative),
                    "loudness_gain_db" to listOf(dbfs(gainA.toDouble()), dbfs(gainB.toDouble())),
                    "pass" to if (judgedCase) fails.isEmpty() else null,
                    "fails" to fails,
                    "mode" to mode,
                    "beat_skip" to plan.beatSkip,
                    "echo_skip" to plan.echoSkip,
                    "echo_vocal" to plan.echoVocal,
                    "echo_back_ms" to plan.echoBackMs,
                    "vocal_clash" to plan.vocalClash,
                    "wash" to plan.wash,
                    "head_vocal_max" to headEnv?.vocal?.probs?.maxOrNull(),
                    "tail_vocal_max" to tailEnv?.vocal?.probs?.maxOrNull(),
                    "plan" to linkedMapOf(
                        "cut_ms" to plan.cutMs, "out_hold_ms" to plan.outHoldMs, "out_fade_ms" to plan.outFadeMs,
                        "in_offset_ms" to plan.inOffsetMs, "in_fade_ms" to plan.inFadeMs, "in_start_ms" to plan.inStartMs,
                        "source" to plan.source, "aux_speed" to plan.auxSpeed, "bass_swap_ms" to plan.bassSwapMs,
                        "tail_grid" to plan.tailGrid, "head_grid" to plan.headGrid, "halved" to plan.halved,
                        "tempo_diff_pct" to plan.beats?.tempoDiffPct,
                        "plan_bpm" to listOf(tailBpm?.let { if (tailHalved) it / 2 else it }, headBpm?.let { if (headHalved) it / 2 else it }),
                        "tail_density_db" to plan.tailDensityDb, "head_density_db" to plan.headDensityDb,
                    ),
                    "tail" to beatsInfo(tailEnv),
                    "head" to beatsInfo(headEnv),
                    "reference" to mapOf(
                        "bpm" to listOf(refA, refB), "bpm_exact" to listOf(bpmA, bpmB), "bpm_octave_ok" to listOf(bpmAoct, bpmBoct),
                        "key_ok" to listOf(
                            refKeyA?.let { keyA == it }, refKeyB?.let { keyB == it },
                        ),
                    ),
                    "metrics" to r.stats + metrics,
                    "seconds" to secs,
                )
                results.add(result)
                println(
                    "%-34s %-12s %-14s bpm %s/%s conf %s/%s peak %s bump %s err %s %s".format(
                        pid, mode, plan.beatSkip ?: "", planBpm(tailBpm, tailHalved), planBpm(headBpm, headHalved),
                        fmt(tailEnv?.beats?.confidence, 2), fmt(headEnv?.beats?.confidence, 2),
                        fmt(outPeak, 2), fmt(metrics["loudness_bump_db"] as Double?),
                        fmt(metrics["beat_err_median_ms"] as Double?),
                        if (!judgedCase) "" else if (fails.isEmpty()) "PASS" else "FAIL ${fails.joinToString("; ")}",
                    ),
                )
                rows.add(
                    "| $pid | $mode | ${plan.beatSkip ?: ""} | ${planBpm(tailBpm, tailHalved)} / ${planBpm(headBpm, headHalved)} | ${refA?.let { fmt(it) } ?: "-"} / ${refB?.let { fmt(it) } ?: "-"} " +
                        "| ${fmt(tailEnv?.beats?.confidence, 2)} / ${fmt(headEnv?.beats?.confidence, 2)} " +
                        "| ${tailEnv?.key?.name ?: "-"} / ${headEnv?.key?.name ?: "-"} | ${fmt(plan.auxSpeed, 3)} " +
                        "| ${fmt(outPeak, 2)} | ${fmt(metrics["loudness_bump_db"] as Double?)} | ${fmt(metrics["beat_err_median_ms"] as Double?)} " +
                        "| ${if (!judgedCase) "" else if (fails.isEmpty()) "✅" else "❌ " + fails.joinToString("; ")} |",
                )
                if (renderAudio) {
                    val dir = File(out, "audio").also { it.mkdirs() }
                    val wav = File(dir, "$pid.wav")
                    writeWav(wav, r.pcm, r.rate)
                    encode(wav, File(dir, "$pid.m4a"))
                }
            }
        }
    } finally {
        net?.close()
        vocalNet?.close()
    }
    File(out, "results.json").writeText(json(results) + "\n")
    val md = StringBuilder()
    md.appendLine("# AutoMix 评测台结果").appendLine()
    md.appendLine("通过 $passed / $judged（有期望的用例）；模型出错 ${analyses.modelErrors} 次").appendLine()
    md.appendLine("模式分布：" + modeCounts.entries.sortedByDescending { it.value }.joinToString("，") { "${it.key} ${it.value}" })
    md.appendLine().appendLine("没对拍的原因：" + skipCounts.entries.sortedByDescending { it.value }.joinToString("，") { "${it.key} ${it.value}" })
    md.appendLine()
    md.appendLine("| 用例 | 模式 | 没对拍原因 | 规划用 BPM 尾/头（½ = 按认出的一半） | 参考 | 置信度 | 调性 | 变速 | 峰值 dB | 鼓包 dB | 拍误差 ms | 判定 |")
    md.appendLine("|---|---|---|---|---|---|---|---|---|---|---|---|")
    rows.forEach { md.appendLine(it) }
    File(out, "summary.md").writeText(md.toString())
    println("\n通过 $passed / $judged；结果在 ${out.absolutePath}")
}

/** 解码缓存最多留几首 */
private const val MEMO_TRACKS = 4


/** 全曲：10 秒一块、窗口 15 秒（前后各多 2.5 秒），只留块自己的帧，量化成 u8；和整段一次跑比 */
private fun compareFullTrack(a: Audio, name: String, net: BeatNetwork) {
    val fe = AudioFrontend(a.rate)
    val mono = FloatArray(a.frames) { (a.pcm[it * CHANNELS] + a.pcm[it * CHANNELS + 1]) / 2 }
    fe.push(mono, 0, mono.size)
    val sp = fe.finish() ?: return
    val n = sp.frames
    val tile = 500
    val size = net.frames
    val ctx = (size - tile) / 2
    val beat = FloatArray(n)
    val down = FloatArray(n)
    val mel = FloatArray(size * AudioFrontend.MEL_BANDS)
    val bo = FloatArray(size)
    val dout = FloatArray(size)
    var k = 0
    while (k * tile < n) {
        val first = (k * tile - ctx).coerceAtMost(n - size).coerceAtLeast(0)
        val valid = minOf(size, n - first)
        mel.fill(0f)
        System.arraycopy(sp.mel, first * AudioFrontend.MEL_BANDS, mel, 0, valid * AudioFrontend.MEL_BANDS)
        bo.fill(0f)
        dout.fill(0f)
        net.infer(mel, valid, bo, dout)
        for (f in k * tile until minOf((k + 1) * tile, n)) {
            beat[f] = Math.round(bo[f - first].coerceIn(0f, 1f) * 255) / 255f
            down[f] = Math.round(dout[f - first].coerceIn(0f, 1f) * 255) / 255f
        }
        k++
    }
    val tiled = BeatTracker().analyzeActivations(BeatTracker.Activations(beat, down), n) { sp.frameToUs(it) }
    val ref = BeatTracker().analyze(sp, BeatChunks.run(sp, net), a.durationUs.toDouble())
    val keyRef = KeyDetector.detect(sp)
    // 全曲那边是 0.5 秒块的和再相加，等价于所有帧相加
    val sum = DoubleArray(12)
    for (f in 0 until n) {
        var norm = 0.0
        for (p in 0 until 12) norm += sp.chroma[f * 12 + p]
        if (norm <= 1e-9) continue
        for (p in 0 until 12) sum[p] += kotlin.math.sqrt(sp.chroma[f * 12 + p] / norm)
    }
    val keyTiled = KeyDetector.fromSum(sum)
    fun g(x: BeatTracker.Grid?) = x?.let { "bpm %.2f conf %.2f bar %s drift %.2f%%".format(it.bpm, it.confidence, it.structure?.barBeats, it.driftPercent) } ?: "-"
    var maxDiff = 0.0
    if (tiled != null && ref != null) {
        // 两条网格在整首上的最大偏差
        for (b in 0 until ref.beatCount) {
            val t = ref.beatUs(b)
            val j = Math.round((t - tiled.firstBeatUs).toDouble() / tiled.periodUs)
            maxDiff = maxOf(maxDiff, kotlin.math.abs(t - tiled.beatUs(j.toInt())) / 1000.0)
        }
    }
    println("%-34s tiled  %s  key %s/%.2f".format(name, g(tiled), keyTiled?.name, keyTiled?.confidence ?: 0.0))
    println("%-34s whole  %s  key %s/%.2f  grid_max_diff %.1fms".format("", g(ref), keyRef?.name, keyRef?.confidence ?: 0.0, maxDiff))
}
