package expo.modules.orpheus.service

import android.content.Context
import org.tensorflow.lite.Interpreter
import java.nio.ByteBuffer
import java.nio.ByteOrder

/**
 * 节拍模型：beat_this 的 small0（CPJKU，MIT 许可），转成 LiteRT 并把权重量化成 int8，放在 assets 里（beat_this_small0.int8.tflite）。
 *
 * 输入 [FRAMES] 帧 × 128 维的对数梅尔谱（[AudioFrontend.Spectra.mel]，不够长的补 0），
 * 输出每帧“是拍点”“是小节第一拍”的概率。一次只能跑 15 秒（模型固定了输入长度），更长的由 [BeatChunks] 切块。
 *
 * 导出时输入长度定为 750 帧（原版 1500），并把时间方向的注意力改成按 batch×head 一片一片算（数学上不变）。
 * 注意力分数矩阵随帧数平方增长：原版 1500 帧一次推理要七八百 MB，现在约 200 MB；评测集上 BPM 与置信度基本不变。
 *
 * 不是线程安全的，只在分析线程上用。
 */
class BeatModel private constructor(private val interpreter: Interpreter) : BeatNetwork {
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

    override val frames: Int get() = FRAMES

    override fun infer(mel: FloatArray, valid: Int, beat: FloatArray, downbeat: FloatArray) {
        input.clear()
        input.asFloatBuffer().put(mel, 0, FRAMES * MEL)
        input.rewind()
        val outputs = HashMap<Int, Any>()
        outputs[beatIndex] = beatOut
        outputs[downIndex] = downOut
        interpreter.runForMultipleInputsOutputs(arrayOf(input), outputs)
        for (i in 0 until valid) {
            beat[i] = BeatChunks.sigmoid(beatOut[0][i])
            downbeat[i] = BeatChunks.sigmoid(downOut[0][i])
        }
    }

    fun close() = interpreter.close()

    companion object {
        const val FRAMES = 750
        private const val MEL = AudioFrontend.MEL_BANDS
        private const val ASSET = "beat_this_small0.int8.tflite"
        private const val THREADS = 2

        /** 从 assets 读进一块直接内存（2.7MB）；不用 mmap，免得依赖 App 给 tflite 配 noCompress */
        fun load(context: Context, threads: Int = THREADS): BeatModel {
            val bytes = context.assets.open(ASSET).use { it.readBytes() }
            val buffer = ByteBuffer.allocateDirect(bytes.size).order(ByteOrder.nativeOrder())
            buffer.put(bytes).rewind()
            val options = Interpreter.Options().setNumThreads(threads)
            return BeatModel(Interpreter(buffer, options))
        }
    }
}
