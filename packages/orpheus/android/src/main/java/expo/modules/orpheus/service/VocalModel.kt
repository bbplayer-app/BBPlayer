package expo.modules.orpheus.service

import android.content.Context
import org.tensorflow.lite.Interpreter
import java.nio.ByteBuffer
import java.nio.ByteOrder

/**
 * 人声模型：Essentia 的 Discogs-EffNet 加 voice/instrumental 分类头（MTG/UPF，CC BY-NC-SA 4.0，见 assets 里的
 * vocal_effnet_LICENSE.txt），合成一个图转成 LiteRT、权重量化成 int8（vocal_effnet.int8.tflite，4.5MB）。
 *
 * 输入 1×128×96 的对数梅尔谱（[VocalDetector] 算），输出“有人声”的概率。不是线程安全的，只在分析线程上用。
 */
class VocalModel private constructor(private val interpreter: Interpreter) : VocalNetwork {
    private val input = ByteBuffer.allocateDirect(VocalDetector.PATCH_FRAMES * VocalDetector.MEL_BANDS * 4)
        .order(ByteOrder.nativeOrder())
    private val output = Array(1) { FloatArray(1) }

    override fun infer(mel: FloatArray): Float {
        input.clear()
        input.asFloatBuffer().put(mel, 0, VocalDetector.PATCH_FRAMES * VocalDetector.MEL_BANDS)
        input.rewind()
        interpreter.run(input, output)
        return output[0][0]
    }

    fun close() = interpreter.close()

    companion object {
        private const val ASSET = "vocal_effnet.int8.tflite"
        private const val THREADS = 2

        fun load(context: Context): VocalModel {
            val bytes = context.assets.open(ASSET).use { it.readBytes() }
            val buffer = ByteBuffer.allocateDirect(bytes.size).order(ByteOrder.nativeOrder())
            buffer.put(bytes).rewind()
            return VocalModel(Interpreter(buffer, Interpreter.Options().setNumThreads(THREADS)))
        }
    }
}
