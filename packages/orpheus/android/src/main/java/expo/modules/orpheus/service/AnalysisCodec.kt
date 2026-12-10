package expo.modules.orpheus.service

import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.DataOutputStream

/**
 * [Envelope] 的二进制编码，存进 [AnalysisStore] 的 payload 列。纯 Kotlin，评测台也能用。
 */
object AnalysisCodec {
    /** 格式版本，只在编码方式变化时加一（和分析算法的版本 [TransitionAnalyzer.ANALYZER_VERSION] 分开） */
    const val PAYLOAD_VERSION = 1

    /** 整个 [Envelope] 无损编码；字段顺序就是格式，改了要加 [PAYLOAD_VERSION] */
    fun encode(e: Envelope): ByteArray {
        val bytes = ByteArrayOutputStream(4096)
        DataOutputStream(bytes).use { o ->
            o.writeShort(PAYLOAD_VERSION)
            o.writeLong(e.startUs)
            o.writeLong(e.blockUs)
            o.writeLong(e.endUs)
            o.writeFloats(e.db)
            val b = e.beats
            o.writeBoolean(b != null)
            if (b != null) {
                o.writeLong(b.originUs)
                val g = b.grid
                o.writeDouble(g.bpm)
                o.writeDouble(g.periodUs)
                o.writeDouble(g.firstBeatUs)
                o.writeInt(g.beatCount)
                o.writeDouble(g.confidence)
                o.writeDouble(g.hitRatio)
                o.writeDouble(g.contrast)
                o.writeDouble(g.jitterMs)
                o.writeDouble(g.driftPercent)
                o.writeDouble(g.tempoAgreement)
                o.writeDouble(g.percussion)
                o.writeBoolean(g.model)
                o.writeDouble(g.validFromUs)
                o.writeDouble(g.validToUs)
                o.writeInt(g.beatTimesUs.size)
                g.beatTimesUs.forEach { o.writeDouble(it) }
                val st = g.structure
                o.writeBoolean(st != null)
                if (st != null) {
                    o.writeInt(st.downbeat)
                    o.writeDouble(st.downbeatConfidence)
                    o.writeInt(st.phraseStart)
                    o.writeDouble(st.phraseConfidence)
                    o.writeInt(st.barBeats)
                    o.writeFloats(st.density)
                }
                // Beats 的派生字段和 grid 一致时可以从 grid 算回来；不一致（例如以后对 Beats 单独修正）也照存
                o.writeDouble(b.bpm)
                o.writeDouble(b.periodUs)
                o.writeLong(b.firstBeatUs)
                o.writeInt(b.count)
                o.writeDouble(b.confidence)
            }
            val k = e.key
            o.writeBoolean(k != null)
            if (k != null) {
                o.writeInt(k.tonic)
                o.writeBoolean(k.minor)
                o.writeDouble(k.confidence)
            }
            val v = e.vocal
            o.writeBoolean(v != null)
            if (v != null) {
                o.writeLong(v.firstCenterUs)
                o.writeLong(v.hopUs)
                o.writeFloats(v.probs)
            }
        }
        return bytes.toByteArray()
    }

    fun decode(payload: ByteArray): Envelope {
        DataInputStream(ByteArrayInputStream(payload)).use { i ->
            val version = i.readShort().toInt()
            require(version == PAYLOAD_VERSION) { "payload version $version" }
            val startUs = i.readLong()
            val blockUs = i.readLong()
            val endUs = i.readLong()
            val db = i.readFloats()
            val beats = if (i.readBoolean()) {
                val originUs = i.readLong()
                val bpm = i.readDouble()
                val periodUs = i.readDouble()
                val firstBeatUs = i.readDouble()
                val beatCount = i.readInt()
                val confidence = i.readDouble()
                val hitRatio = i.readDouble()
                val contrast = i.readDouble()
                val jitterMs = i.readDouble()
                val driftPercent = i.readDouble()
                val tempoAgreement = i.readDouble()
                val percussion = i.readDouble()
                val model = i.readBoolean()
                val validFromUs = i.readDouble()
                val validToUs = i.readDouble()
                val beatTimes = DoubleArray(i.readInt()) { i.readDouble() }
                val structure = if (i.readBoolean()) {
                    val downbeat = i.readInt()
                    val downbeatConfidence = i.readDouble()
                    val phraseStart = i.readInt()
                    val phraseConfidence = i.readDouble()
                    val barBeats = i.readInt()
                    val density = i.readFloats()
                    BeatTracker.Structure(downbeat, downbeatConfidence, phraseStart, phraseConfidence, density, barBeats)
                } else {
                    null
                }
                val grid = BeatTracker.Grid(
                    bpm = bpm,
                    periodUs = periodUs,
                    firstBeatUs = firstBeatUs,
                    beatCount = beatCount,
                    confidence = confidence,
                    hitRatio = hitRatio,
                    contrast = contrast,
                    jitterMs = jitterMs,
                    driftPercent = driftPercent,
                    structure = structure,
                    tempoAgreement = tempoAgreement,
                    percussion = percussion,
                    model = model,
                    validFromUs = validFromUs,
                    validToUs = validToUs,
                    beatTimesUs = beatTimes,
                )
                Beats(
                    bpm = i.readDouble(),
                    periodUs = i.readDouble(),
                    firstBeatUs = i.readLong(),
                    count = i.readInt(),
                    confidence = i.readDouble(),
                    grid = grid,
                    originUs = originUs,
                )
            } else {
                null
            }
            val key = if (i.readBoolean()) KeyDetector.Key(i.readInt(), i.readBoolean(), i.readDouble()) else null
            val vocal = if (i.readBoolean()) VocalCurve(i.readLong(), i.readLong(), i.readFloats()) else null
            return Envelope(startUs, blockUs, db, endUs, beats, key, vocal)
        }
    }

    private fun DataOutputStream.writeFloats(a: FloatArray) {
        writeInt(a.size)
        a.forEach { writeFloat(it) }
    }

    private fun DataInputStream.readFloats(): FloatArray = FloatArray(readInt()) { readFloat() }
}
