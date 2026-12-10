package expo.modules.orpheus.service

import android.content.Context
import org.tensorflow.lite.Interpreter
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.exp
import kotlin.math.min

/**
 * 节拍模型：beat_this 的 small0（CPJKU，MIT 许可），转成 LiteRT 并把权重量化成 int8，放在 assets 里（beat_this_small0.int8.tflite）。
 *
 * 输入 [FRAMES] 帧 × 128 维的对数梅尔谱（[AudioFrontend.Spectra.mel]，不够长的补 0），
 * 输出每帧“是拍点”“是小节第一拍”的概率。一次只能跑 30 秒（模型固定了输入长度）。
 *
 * 不是线程安全的，只在分析线程上用。
 */
class BeatModel private constructor(private val interpreter: Interpreter) {
    private val input = ByteBuffer.allocateDirect(FRAMES * MEL * 4).order(ByteOrder.nativeOrder())
    private val beatOut = Array(1) { FloatArray(FRAMES) }
    private val downOut = Array(1) { FloatArray(FRAMES) }
    private val beatIndex: Int
    private val downIndex: Int

    init {
        // 转换出来的输出名是 output_0（拍点）、output_1（小节第一拍），顺序不一定按名字排
        val names = (0 until interpreter.outputTensorCount).map { interpreter.getOutputTensor(it).name() }
        beatIndex = names.indexOfFirst { it.contains("output_0") }.takeIf { it >= 0 } ?: 0
        downIndex = names.indexOfFirst { it.contains("output_1") }.takeIf { it >= 0 } ?: 1
    }

    /** 跑一遍，返回逐帧概率；长度和 [spectra] 的帧数一样，超出 [FRAMES] 的部分是 0 */
    fun run(spectra: AudioFrontend.Spectra): BeatTracker.Activations {
        val n = min(spectra.frames, FRAMES)
        input.clear()
        val fb = input.asFloatBuffer()
        fb.put(spectra.mel, 0, n * MEL)
        for (i in n * MEL until FRAMES * MEL) fb.put(0f)
        input.rewind()
        val outputs = HashMap<Int, Any>()
        outputs[beatIndex] = beatOut
        outputs[downIndex] = downOut
        interpreter.runForMultipleInputsOutputs(arrayOf(input), outputs)
        val beat = FloatArray(spectra.frames)
        val down = FloatArray(spectra.frames)
        for (i in 0 until n) {
            beat[i] = sigmoid(beatOut[0][i])
            down[i] = sigmoid(downOut[0][i])
        }
        return BeatTracker.Activations(beat, down)
    }

    fun close() = interpreter.close()

    companion object {
        const val FRAMES = 1500
        private const val MEL = AudioFrontend.MEL_BANDS
        private const val ASSET = "beat_this_small0.int8.tflite"
        private const val THREADS = 2

        private fun sigmoid(x: Float) = (1 / (1 + exp(-x.toDouble()))).toFloat()

        /** 从 assets 读进一块直接内存（2.7MB）；不用 mmap，免得依赖 App 给 tflite 配 noCompress */
        fun load(context: Context): BeatModel {
            val bytes = context.assets.open(ASSET).use { it.readBytes() }
            val buffer = ByteBuffer.allocateDirect(bytes.size).order(ByteOrder.nativeOrder())
            buffer.put(bytes).rewind()
            val options = Interpreter.Options().setNumThreads(THREADS)
            return BeatModel(Interpreter(buffer, options))
        }
    }
}
