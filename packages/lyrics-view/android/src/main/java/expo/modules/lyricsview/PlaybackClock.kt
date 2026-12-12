package expo.modules.lyricsview

import expo.modules.orpheus.service.OrpheusMusicService

/**
 * 逐字歌词的播放时钟。
 *
 * 不能直接用 ExoPlayer 的 currentPosition：它只在播放线程被唤醒时刷新（本机约 280ms 一级），
 * 逐字动画会把每一级台阶当成 jump，反复往回拉。用 service 里按墙钟外推的平滑位置。
 * 只能在主线程调用（ExoPlayer 绑定在主线程 Looper 上）。
 */
internal class PlaybackClock {
    private var lastMs = 0L

    var isPlaying = false
        private set

    fun sample(): Long {
        val service = OrpheusMusicService.instance ?: return lastMs
        isPlaying = service.player?.isPlaying == true
        lastMs = service.samplePositionMs()
        return lastMs
    }

    /** 读取并清除「上一帧之后发生过 seek / 切歌」的标记 */
    fun consumeSeek(): Boolean = OrpheusMusicService.instance?.consumePositionSeek() == true
}
