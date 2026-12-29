package expo.modules.bbplayernative

import android.content.Context
import android.media.AudioFormat
import android.media.MediaCodec
import android.media.MediaExtractor
import android.media.MediaFormat
import android.net.Uri
import android.os.SystemClock
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.ConcurrentHashMap
import kotlin.math.abs
import kotlinx.coroutines.Job
import kotlinx.coroutines.job
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext

class BBPlayerWaveformModule : Module() {
    private val jobs = ConcurrentHashMap<String, Job>()

    override fun definition() = ModuleDefinition {
        Name("BBPlayerWaveform")

        Events("onWaveformProgress")

        Function("cancelExtraction") { id: String ->
            jobs.remove(id)?.cancel()
        }

        AsyncFunction("extractProgressiveAsync") Coroutine { uri: String, durationMs: Double, bins: Int, id: String ->
            val context = checkNotNull(appContext.reactContext)
            require(durationMs.isFinite() && durationMs > 0 && bins in 1..65536)
            withContext(Dispatchers.IO) {
                jobs[id] = currentCoroutineContext().job
                try {
                    extract(context, Uri.parse(uri), durationMs, bins, id)
                } finally {
                    jobs.remove(id)
                }
            }
        }

        AsyncFunction("extractAsync") Coroutine { uri: String, durationMs: Double, bins: Int ->
            val context = checkNotNull(appContext.reactContext)
            require(durationMs.isFinite() && durationMs > 0 && bins in 1..65536)
            withContext(Dispatchers.IO) {
                extract(context, Uri.parse(uri), durationMs, bins)
            }
        }
    }

    private suspend fun extract(context: Context, uri: Uri, durationMs: Double, bins: Int, id: String? = null): List<Double> {
        val source = MediaExtractor()
        try {
            source.setDataSource(context, uri, null)
            val index = (0 until source.trackCount).first {
                source.getTrackFormat(it).getString(MediaFormat.KEY_MIME)?.startsWith("audio/") == true
            }
            source.selectTrack(index)
            val format = source.getTrackFormat(index)
            val mime = checkNotNull(format.getString(MediaFormat.KEY_MIME))
            val decoder = MediaCodec.createDecoderByType(mime)
            try {
                decoder.configure(format, null, null, 0)
                decoder.start()
                val peaks = DoubleArray(bins)
                decode(source, decoder, peaks, durationMs * 1000 / bins, id)
                return peaks.toList()
            } finally {
                decoder.release()
            }
        } finally {
            source.release()
        }
    }

    private suspend fun decode(
        source: MediaExtractor,
        decoder: MediaCodec,
        peaks: DoubleArray,
        binUs: Double,
        id: String?
    ) {
        val info = MediaCodec.BufferInfo()
        var inputEnded = false
        var hasAudio = false
        var lastProgress = SystemClock.elapsedRealtime()
        var lastReport = lastProgress
        var reported = 0
        var format: MediaFormat? = null
        val collector = PeakCollector()
        while (true) {
            currentCoroutineContext().ensureActive()
            check(SystemClock.elapsedRealtime() - lastProgress < 15000) { "Audio decoder stalled" }
            var submitted = false
            if (!inputEnded) {
                val input = decoder.dequeueInputBuffer(0)
                if (input >= 0) {
                    val size = source.readSampleData(checkNotNull(decoder.getInputBuffer(input)), 0)
                    if (size < 0) {
                        decoder.queueInputBuffer(input, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
                        inputEnded = true
                    } else {
                        decoder.queueInputBuffer(input, 0, size, source.sampleTime, 0)
                        source.advance()
                    }
                    submitted = true
                    lastProgress = SystemClock.elapsedRealtime()
                }
            }

            val output = decoder.dequeueOutputBuffer(info, if (submitted) 0L else 1000L)
            if (output == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) format = decoder.outputFormat
            if (output < 0) continue
            try {
                if (info.size > 0 && info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG == 0) {
                    val data = checkNotNull(decoder.getOutputBuffer(output))
                    val pcm = format ?: decoder.outputFormat.also { format = it }
                    collector.collect(data, pcm, info.presentationTimeUs, binUs, peaks)
                    val now = SystemClock.elapsedRealtime()
                    if (id != null && now - lastReport >= 450) {
                        val end = (info.presentationTimeUs / binUs).toInt().coerceIn(0, peaks.size)
                        if (end > reported) {
                            sendEvent("onWaveformProgress", mapOf(
                                "id" to id, "offset" to reported, "values" to peaks.copyOfRange(reported, end).toList()
                            ))
                            reported = end
                            lastReport = now
                        }
                    }
                    hasAudio = true
                }
            } finally {
                decoder.releaseOutputBuffer(output, false)
            }
            lastProgress = SystemClock.elapsedRealtime()
            if (info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0) break
        }
        check(hasAudio) { "Empty audio stream" }
    }

    // Copy PCM in bulk to avoid a direct ByteBuffer read and a division per sample.
    private class PeakCollector {
        private var shorts = ShortArray(0)
        private var floats = FloatArray(0)

        fun collect(data: ByteBuffer, format: MediaFormat, timeUs: Long, binUs: Double, peaks: DoubleArray) {
            data.order(ByteOrder.nativeOrder())
            val channels = format.getInteger(MediaFormat.KEY_CHANNEL_COUNT)
            val rate = format.getInteger(MediaFormat.KEY_SAMPLE_RATE)
            val floatPcm = format.containsKey(MediaFormat.KEY_PCM_ENCODING) &&
                format.getInteger(MediaFormat.KEY_PCM_ENCODING) == AudioFormat.ENCODING_PCM_FLOAT
            val samples = data.remaining() / if (floatPcm) 4 else 2
            if (floatPcm) {
                if (floats.size < samples) floats = FloatArray(samples)
                data.asFloatBuffer().get(floats, 0, samples)
            } else {
                if (shorts.size < samples) shorts = ShortArray(samples)
                data.asShortBuffer().get(shorts, 0, samples)
            }

            val frames = samples / channels
            var frame = 0
            while (frame < frames) {
                val bin = kotlin.math.floor((timeUs + frame * 1_000_000.0 / rate) / binUs).toInt()
                if (bin >= peaks.size) break
                val boundary = ((bin + 1) * binUs - timeUs) * rate / 1_000_000.0
                val end = kotlin.math.ceil(boundary).toInt().coerceIn(frame + 1, frames)
                if (bin >= 0) {
                    var peak = 0
                    if (floatPcm) {
                        var maximum = peaks[bin]
                        for (i in frame * channels until end * channels) maximum = maxOf(maximum, abs(floats[i].toDouble()))
                        peaks[bin] = maximum
                    } else {
                        for (i in frame * channels until end * channels) peak = maxOf(peak, abs(shorts[i].toInt()))
                        peaks[bin] = maxOf(peaks[bin], peak / 32768.0)
                    }
                }
                frame = end
            }
        }
    }
}
