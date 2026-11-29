package expo.modules.orpheus.manager

import androidx.media3.common.C
import androidx.media3.common.audio.AudioProcessor.AudioFormat
import androidx.media3.common.audio.AudioProcessor.StreamMetadata
import androidx.media3.common.audio.BaseAudioProcessor
import androidx.media3.common.util.UnstableApi
import java.nio.ByteBuffer
import java.nio.ByteOrder

@UnstableApi
class EqualizerAudioProcessor(
    private val configHolder: EqualizerConfigHolder = EqualizerConfigHolder,
) : BaseAudioProcessor() {
    private val dsp = EqualizerDsp(configHolder)
    private var frameSize = 0
    private var wasEnabled = false

    override fun onConfigure(inputAudioFormat: AudioFormat): AudioFormat {
        val supportedEncoding = inputAudioFormat.encoding == C.ENCODING_PCM_16BIT ||
            inputAudioFormat.encoding == C.ENCODING_PCM_FLOAT
        val bytesPerFrame = inputAudioFormat.bytesPerFrame
        if (
            !supportedEncoding ||
            inputAudioFormat.sampleRate <= 0 ||
            inputAudioFormat.channelCount <= 0 ||
            bytesPerFrame <= 0
        ) {
            return AudioFormat.NOT_SET
        }
        frameSize = bytesPerFrame
        wasEnabled = false
        dsp.configure(inputAudioFormat.sampleRate, inputAudioFormat.channelCount)
        return inputAudioFormat
    }

    override fun queueInput(inputBuffer: ByteBuffer) {
        if (inputBuffer.remaining() <= 0) return
        val enabled = configHolder.get().enabled
        if (enabled != wasEnabled) {
            wasEnabled = enabled
            dsp.reset()
        }
        val output = replaceOutputBuffer(inputBuffer.remaining())
        output.order(ByteOrder.nativeOrder())
        if (!enabled || frameSize <= 0) {
            output.put(inputBuffer)
            output.flip()
            return
        }
        // AudioSink 交给处理器的缓冲区总是按帧对齐；万一有不足一帧的尾巴就原样透传，保持字节数不变
        val wholeBytes = inputBuffer.remaining() - inputBuffer.remaining() % frameSize
        if (wholeBytes > 0) {
            val slice = inputBuffer.duplicate()
            slice.limit(slice.position() + wholeBytes)
            dispatchProcess(slice, output)
            inputBuffer.position(slice.position())
        }
        output.put(inputBuffer)
        output.flip()
    }

    @Suppress("OVERRIDE_DEPRECATION")
    override fun onFlush() {
        wasEnabled = false
        dsp.reset()
    }

    override fun onFlush(streamMetadata: StreamMetadata) {
        wasEnabled = false
        dsp.reset()
    }

    override fun onReset() {
        wasEnabled = false
        dsp.reset()
    }

    private fun dispatchProcess(input: ByteBuffer, output: ByteBuffer) {
        when (inputAudioFormat.encoding) {
            C.ENCODING_PCM_16BIT -> dsp.processPcm16(input, output)
            C.ENCODING_PCM_FLOAT -> dsp.processPcmFloat(input, output)
            else -> output.put(input)
        }
    }
}
