package expo.modules.orpheus.mixer

/**
 * sink 每次往输出写数据之前告诉它：这批数据的第一帧是歌曲里的哪个时间点。
 *
 * 用的是 sink 自己换算播放进度的那套映射（容器 PTS、解码器延迟裁剪、变速检查点），和播放器上报的进度在同一个
 * 时间坐标里，比「seek 位置 + 帧数」准。OrpheusDefaultAudioSink 写数据前会调用实现了它的输出。
 */
interface MediaTimedOutput {
    /**
     * @param mediaTimeUs 接下来写入的第一帧在这首歌里的时间（已减掉渲染器的流偏移，和播放器上报的进度一致）
     * @param speed 这批数据的变速倍率：输出 1 帧对应媒体里的 speed 帧
     */
    fun onWriteMediaTime(mediaTimeUs: Long, speed: Float)
}
