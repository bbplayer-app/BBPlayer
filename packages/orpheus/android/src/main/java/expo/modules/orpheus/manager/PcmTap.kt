package expo.modules.orpheus.manager

import java.nio.ByteBuffer

/**
 * 从 [PcmProcessingAudioSink] 抄出处理之前的 PCM（解码器原样的输出：没有响度增益、均衡器、限制器，也没有倍速）。
 *
 * 全部在播放线程上调用，实现不能阻塞，也不能改 buffer 的 position。
 */
interface PcmTap {
    /** 新的格式；之后开头 [encoderDelayFrames] 帧会被里面的 sink 裁掉，不算 */
    fun onConfigure(sampleRate: Int, channels: Int, pcmEncoding: Int, encoderDelayFrames: Int)

    /** 直通或处理器不支持的格式：之后的数据不经过这里 */
    fun onUnsupported()

    /** 从下一个 buffer 起是新的流（下一首），时间戳要减去这个偏移才是媒体时间 */
    fun onStreamStarted(outputStreamOffsetUs: Long)

    /**
     * 跳转等：接不上了。
     *
     * @param keepEncoderDelay configure 之后还没送过数据，编码器延迟照旧要裁
     */
    fun onFlush(keepEncoderDelay: Boolean)

    /** 一块交错 PCM，第一帧的时间戳是 [presentationTimeUs]（含流偏移） */
    fun onBuffer(buffer: ByteBuffer, presentationTimeUs: Long)
}
