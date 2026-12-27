package expo.modules.orpheus.service

import expo.modules.core.utilities.EmulatorUtilities
import org.tensorflow.lite.Interpreter

/**
 * 统一构造 LiteRT 解释器选项。
 *
 * LiteRT 1.4.2 的 XNNPACK delegate 在 Android 模拟器上初始化时会触发 SIGILL
 * （allocateTensors 阶段，libtensorflowlite_jni.so），模拟器上关闭 XNNPACK 走普通内核；
 * 真机继续使用 XNNPACK。
 */
internal fun liteRtOptions(threads: Int): Interpreter.Options =
    Interpreter.Options()
        .setNumThreads(threads)
        .apply {
            if (EmulatorUtilities.isRunningOnEmulator()) {
                setUseXNNPACK(false)
            }
        }
