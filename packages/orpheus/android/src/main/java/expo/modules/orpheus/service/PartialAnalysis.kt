package expo.modules.orpheus.service

import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.DataOutputStream
import java.util.zip.DeflaterOutputStream
import java.util.zip.InflaterInputStream
import kotlin.math.PI
import kotlin.math.min
import kotlin.math.pow
import kotlin.math.tan

/**
 * 全曲流式分析的中间结果（库里的 PARTIAL 段）：按整首歌固定的时间网格分块，每块要么算过要么是 NaN。
 *
 * 不同次播放、不同音质听到的块直接按“填空”合并，不存在冲突；最终结果（LUFS、调性、拍点）以后从这里一次性算。
 *
 * - [db]：每 [BLOCK_US] 一块的均方响度（dBFS，各声道平均）；
 * - [kEnergy]：同样分块，BS.1770 K 加权后各声道均方之和（算 LUFS 用，带门限，只能最后统一积分）；
 * - [chroma]：每 [CHROMA_BLOCK_US] 一块、12 个音级，是块内各帧“先归一再开方”的和，和 [KeyDetector.detect] 的累加方式一样；
 * - [beat]、[downbeat]：节拍模型逐帧（[FRAME_US]，和 [AudioFrontend] 的帧一样）的拍点、小节第一拍概率，量化成 0–255；
 *   模型每 [BEAT_TILE_FRAMES] 帧（10 秒）一块地跑，[beatTiles] 记哪些块算过（见 [beatWindow]）；
 * - [vocal]：每 [TILE_US] 一块（块长 [VocalDetector] 的一个 patch，约 2.06 秒，比间隔略长）的人声概率；
 *   同一批块的 EffNet embedding 和风格分数只存累加和（[embeddingSum]、[styleSum]、[tiles]），整首的平均直接除。
 *
 * 只在全曲分析的线程上访问。
 */
class PartialAnalysis(val durationMs: Long) {
    val blocks = blocksFor(durationMs, BLOCK_US)
    val chromaBlocks = blocksFor(durationMs, CHROMA_BLOCK_US)
    val db = FloatArray(blocks) { Float.NaN }
    val kEnergy = FloatArray(blocks) { Float.NaN }
    val chroma = FloatArray(chromaBlocks * 12) { Float.NaN }
    val tileCount = blocksFor(durationMs, TILE_US)
    val vocal = FloatArray(tileCount) { Float.NaN }
    /** 全曲的帧数（按标称时长） */
    val frameCount = ((durationMs * 1000) / FRAME_US).toInt().coerceAtLeast(0)
    val beatTileCount = (frameCount + BEAT_TILE_FRAMES - 1) / BEAT_TILE_FRAMES
    val beat = ByteArray(frameCount)
    val downbeat = ByteArray(frameCount)
    val beatTiles = BooleanArray(beatTileCount)
    val embeddingSum = DoubleArray(VocalDetector.EMBEDDING_DIM)
    val styleSum = DoubleArray(VocalDetector.STYLE_COUNT)

    /** 已经算过 EffNet 的块数（[embeddingSum] 是这么多块的和） */
    var tiles = 0
        private set

    /** 最近一次听到时的格式（换音质后会变，只是记录） */
    var sampleRate = 0
    var channels = 0

    /** 已经算过的响度块数 */
    var filledBlocks = 0
        private set

    var filledChromaBlocks = 0
        private set

    /** 填一块响度；这块已经有了就不动，返回是否新填 */
    fun fillLevel(block: Int, levelDb: Float, k: Float): Boolean {
        if (block !in 0 until blocks || !db[block].isNaN()) return false
        db[block] = levelDb
        kEnergy[block] = k
        filledBlocks++
        return true
    }

    fun fillChroma(block: Int, values: DoubleArray): Boolean {
        if (block !in 0 until chromaBlocks || !chroma[block * 12].isNaN()) return false
        for (p in 0 until 12) chroma[block * 12 + p] = values[p].toFloat()
        filledChromaBlocks++
        return true
    }

    var filledBeatTiles = 0
        private set

    fun hasBeatTile(tile: Int) = tile in 0 until beatTileCount && beatTiles[tile]

    /**
     * 填一块节拍模型的输出。[beatOut]、[downOut] 是 [beatWindow] 那一段的结果（从窗口第一帧开始），
     * 只取这块自己的 [BEAT_TILE_FRAMES] 帧。
     */
    fun fillBeatTile(tile: Int, beatOut: FloatArray, downOut: FloatArray): Boolean {
        if (tile !in 0 until beatTileCount || beatTiles[tile]) return false
        val w = beatWindow(tile)
        val from = tile * BEAT_TILE_FRAMES
        val to = min(from + BEAT_TILE_FRAMES, frameCount)
        for (f in from until to) {
            beat[f] = quantize(beatOut[f - w.first])
            downbeat[f] = quantize(downOut[f - w.first])
        }
        beatTiles[tile] = true
        filledBeatTiles++
        return true
    }

    /**
     * 算第 [tile] 块要喂给模型的帧：[first, first + count)。窗口比块长，两边各多看一点（块边缘的拍子不准），
     * 贴着开头、结尾时往里收；整首不够一个窗口长时就是整首。
     */
    fun beatWindow(tile: Int): IntRange {
        val first = (tile * BEAT_TILE_FRAMES - BEAT_CONTEXT_FRAMES)
            .coerceAtMost(frameCount - BeatModel.FRAMES)
            .coerceAtLeast(0)
        val last = min(first + BeatModel.FRAMES, frameCount) - 1
        return first..last
    }

    /** 节拍块的覆盖率 */
    val beatCoverage: Double get() = if (beatTileCount == 0) 0.0 else filledBeatTiles.toDouble() / beatTileCount

    /** 逐帧概率（没算过的帧是 0） */
    fun beatActivations(): BeatTracker.Activations = BeatTracker.Activations(
        FloatArray(frameCount) { (beat[it].toInt() and 0xFF) / 255f },
        FloatArray(frameCount) { (downbeat[it].toInt() and 0xFF) / 255f },
    )

    fun hasTile(tile: Int) = tile in 0 until tileCount && !vocal[tile].isNaN()

    /** 填一块 EffNet 的结果；已经有了或超出范围时不动 */
    fun fillTile(tile: Int, voice: Float, embedding: FloatArray?, styles: FloatArray?): Boolean {
        if (tile !in 0 until tileCount || !vocal[tile].isNaN()) return false
        vocal[tile] = voice
        if (embedding != null) for (i in embeddingSum.indices) embeddingSum[i] += embedding[i]
        if (styles != null) for (i in styleSum.indices) styleSum[i] += styles[i]
        tiles++
        return true
    }

    /** 整首（听到的部分）embedding 的平均；还没有时为 null */
    fun meanEmbedding(): FloatArray? = if (tiles == 0) null else FloatArray(embeddingSum.size) { (embeddingSum[it] / tiles).toFloat() }

    fun meanStyles(): FloatArray? = if (tiles == 0) null else FloatArray(styleSum.size) { (styleSum[it] / tiles).toFloat() }

    /** 响度块的覆盖率（0–1），按标称时长算 */
    val coverage: Double get() = filledBlocks.toDouble() / maxOf(1, nominalBlocks)

    private val nominalBlocks get() = ((durationMs * 1000) / BLOCK_US).toInt()

    fun encode(): ByteArray {
        val bytes = ByteArrayOutputStream()
        DataOutputStream(bytes).use { o ->
            o.writeShort(PAYLOAD_VERSION)
            o.writeLong(durationMs)
            o.writeInt(sampleRate)
            o.writeInt(channels)
            o.flush()
            // NaN 一长串一长串的，压一下小很多
            val z = DataOutputStream(DeflaterOutputStream(bytes))
            z.writeFloats(db)
            z.writeFloats(kEnergy)
            z.writeFloats(chroma)
            z.writeFloats(vocal)
            z.writeInt(tiles)
            z.writeDoubles(embeddingSum)
            z.writeDoubles(styleSum)
            z.writeBytes(beat)
            z.writeBytes(downbeat)
            z.writeInt(beatTileCount)
            for (t in beatTiles) z.writeBoolean(t)
            z.close()
        }
        return bytes.toByteArray()
    }

    companion object {
        const val BLOCK_US = 100_000L
        const val CHROMA_BLOCK_US = 500_000L
        const val PAYLOAD_VERSION = 3

        /** 一帧 20 毫秒，和 [AudioFrontend] 的帧移一样；第 f 帧的中心在媒体时间 f × 20 毫秒 */
        const val FRAME_US = 20_000L

        /** 节拍块 10 秒，窗口往前多看 2.5 秒、往后 2.5 秒（模型一次 15 秒） */
        const val BEAT_TILE_FRAMES = 500
        const val BEAT_CONTEXT_FRAMES = (BeatModel.FRAMES - BEAT_TILE_FRAMES) / 2

        private fun quantize(p: Float): Byte = (p.coerceIn(0f, 1f) * 255 + 0.5f).toInt().toByte()

        /** EffNet 块的间隔：块 k 从媒体时间 k × 2 秒开始，长一个 patch */
        const val TILE_US = 2_000_000L

        /** 多留两块：实际解码出来的可能比标称时长长一点 */
        private fun blocksFor(durationMs: Long, blockUs: Long) = ((durationMs * 1000 + blockUs - 1) / blockUs).toInt() + 2

        /** 解不开（格式版本不对、数据坏了）时抛异常 */
        fun decode(payload: ByteArray): PartialAnalysis {
            val input = ByteArrayInputStream(payload)
            val i = DataInputStream(input)
            val version = i.readShort().toInt()
            require(version == PAYLOAD_VERSION) { "partial payload version $version" }
            val p = PartialAnalysis(i.readLong())
            p.sampleRate = i.readInt()
            p.channels = i.readInt()
            DataInputStream(InflaterInputStream(input)).use { z ->
                z.readFloatsInto(p.db)
                z.readFloatsInto(p.kEnergy)
                z.readFloatsInto(p.chroma)
                z.readFloatsInto(p.vocal)
                p.tiles = z.readInt()
                z.readDoublesInto(p.embeddingSum)
                z.readDoublesInto(p.styleSum)
                z.readBytesInto(p.beat)
                z.readBytesInto(p.downbeat)
                val tiles = z.readInt()
                require(tiles == p.beatTileCount) { "partial beat tiles $tiles != ${p.beatTileCount}" }
                for (t in 0 until tiles) p.beatTiles[t] = z.readBoolean()
            }
            p.filledBeatTiles = p.beatTiles.count { it }
            p.filledBlocks = p.db.count { !it.isNaN() }
            p.filledChromaBlocks = (0 until p.chromaBlocks).count { !p.chroma[it * 12].isNaN() }
            return p
        }

        private fun DataOutputStream.writeFloats(a: FloatArray) {
            writeInt(a.size)
            for (v in a) writeFloat(v)
        }

        private fun DataOutputStream.writeBytes(a: ByteArray) {
            writeInt(a.size)
            write(a)
        }

        private fun DataInputStream.readBytesInto(dst: ByteArray) {
            val n = readInt()
            require(n == dst.size) { "partial frame count $n != ${dst.size}" }
            readFully(dst)
        }

        private fun DataOutputStream.writeDoubles(a: DoubleArray) {
            writeInt(a.size)
            for (v in a) writeDouble(v)
        }

        private fun DataInputStream.readDoublesInto(dst: DoubleArray) {
            val n = readInt()
            require(n == dst.size) { "partial vector size $n != ${dst.size}" }
            for (k in 0 until n) dst[k] = readDouble()
        }

        private fun DataInputStream.readFloatsInto(dst: FloatArray) {
            val n = readInt()
            require(n == dst.size) { "partial block count $n != ${dst.size}" }
            for (k in 0 until n) dst[k] = readFloat()
        }
    }
}

/**
 * ITU-R BS.1770 的 K 加权（高架 + 高通两级 biquad），按采样率现算系数（和 libebur128 一样从模拟原型推出来），
 * 一个声道一个实例。
 */
class KWeighting(sampleRate: Int) {
    private val b = DoubleArray(5)
    private val a = DoubleArray(5)
    private var x1 = 0.0
    private var x2 = 0.0
    private var y1 = 0.0
    private var y2 = 0.0
    private var z1 = 0.0
    private var z2 = 0.0
    private var w1 = 0.0
    private var w2 = 0.0

    init {
        val fs = sampleRate.toDouble()
        // 第一级：高架
        run {
            val f0 = 1681.974450955533
            val g = 3.999843853973347
            val q = 0.7071752369554196
            val k = tan(PI * f0 / fs)
            val vh = 10.0.pow(g / 20)
            val vb = vh.pow(0.4996667741545416)
            val a0 = 1 + k / q + k * k
            b[0] = (vh + vb * k / q + k * k) / a0
            b[1] = 2 * (k * k - vh) / a0
            b[2] = (vh - vb * k / q + k * k) / a0
            a[0] = 2 * (k * k - 1) / a0
            a[1] = (1 - k / q + k * k) / a0
        }
        // 第二级：高通（RLB）
        run {
            val f0 = 38.13547087602444
            val q = 0.5003270373238773
            val k = tan(PI * f0 / fs)
            val a0 = 1 + k / q + k * k
            a[2] = 2 * (k * k - 1) / a0
            a[3] = (1 - k / q + k * k) / a0
        }
    }

    /** 过滤一个采样，返回滤波后的值 */
    fun process(x: Double): Double {
        val y = b[0] * x + b[1] * x1 + b[2] * x2 - a[0] * y1 - a[1] * y2
        x2 = x1
        x1 = x
        y2 = y1
        y1 = y
        // 高通的分子是 1, -2, 1
        val z = y - 2 * z1 + z2 - a[2] * w1 - a[3] * w2
        z2 = z1
        z1 = y
        w2 = w1
        w1 = z
        return z
    }
}
