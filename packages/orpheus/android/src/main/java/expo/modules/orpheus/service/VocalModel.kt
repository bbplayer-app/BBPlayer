package expo.modules.orpheus.service

import android.content.Context
import org.tensorflow.lite.Interpreter
import java.nio.ByteBuffer
import java.nio.ByteOrder

/**
 * 人声模型：Essentia 的 Discogs-EffNet 加 voice/instrumental 分类头（MTG/UPF，CC BY-NC-SA 4.0，见 assets 里的
 * vocal_effnet_LICENSE.txt），合成一个图转成 LiteRT、权重量化成 int8（vocal_effnet.int8.tflite，5.0MB）。
 *
 * 输入 1×128×96 的对数梅尔谱（[VocalDetector] 算），三个输出：voice（“有人声”的概率）、embedding（EffNet 的
 * 1280 维向量，算歌和歌像不像用）、styles（400 个 Discogs 风格各自的分数）。后两个是同一次推理顺带的，几乎不多花时间。
 * 不是线程安全的，只在分析线程上用。
 */
class VocalModel private constructor(private val interpreter: Interpreter) : VocalNetwork {
    private val input = ByteBuffer.allocateDirect(VocalDetector.PATCH_FRAMES * VocalDetector.MEL_BANDS * 4)
        .order(ByteOrder.nativeOrder())
    private val voice = Array(1) { FloatArray(1) }
    private val embedding = Array(1) { FloatArray(VocalDetector.EMBEDDING_DIM) }
    private val styles = Array(1) { FloatArray(VocalDetector.STYLE_COUNT) }
    private val outputs: Map<Int, Any> = buildMap {
        put(interpreter.getOutputIndex("voice"), voice)
        put(interpreter.getOutputIndex("embedding"), embedding)
        put(interpreter.getOutputIndex("styles"), styles)
    }

    override val lastEmbedding: FloatArray get() = embedding[0]
    override val lastStyles: FloatArray get() = styles[0]

    override fun infer(mel: FloatArray): Float {
        input.clear()
        input.asFloatBuffer().put(mel, 0, VocalDetector.PATCH_FRAMES * VocalDetector.MEL_BANDS)
        input.rewind()
        interpreter.runForMultipleInputsOutputs(arrayOf(input), outputs)
        return voice[0][0]
    }

    fun close() = interpreter.close()

    companion object {
        private const val ASSET = "vocal_effnet.int8.tflite"
        private const val THREADS = 2

        /** [threads]：头尾分析要快，用 2；全曲分析在后台慢慢跑，用 1 */
        fun load(context: Context, threads: Int = THREADS): VocalModel {
            val bytes = context.assets.open(ASSET).use { it.readBytes() }
            val buffer = ByteBuffer.allocateDirect(bytes.size).order(ByteOrder.nativeOrder())
            buffer.put(bytes).rewind()
            return VocalModel(Interpreter(buffer, Interpreter.Options().setNumThreads(threads)))
        }
    }
}
