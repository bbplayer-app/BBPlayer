package expo.modules.orpheus.service

import kotlin.math.abs

/**
 * 把 ExoPlayer 台阶式的 currentPosition 变成平滑、单调的播放时钟。
 *
 * ExoPlayer 只在播放线程下一次被唤醒时才更新 `PlaybackInfo.positionUs`。开了动态调度后，
 * 唤醒间隔由渲染器的 buffer 决定（本机约 280ms），所以 currentPosition 是一级一级跳的。
 * 台阶的步长和墙钟一致，但到达时间有抖动；如果拿每一级台阶重新校准，时钟会“停一下再跳”，
 * 桌面歌词这类自己按墙钟外推的消费方再被采样值覆盖时就会往回退。
 *
 * 所以播放中只以墙钟推进（乘以播放倍速），原始位置只用来做 seek 检测；
 * 起播、暂停恢复、切歌、seek 时才重新锚定。
 */
class PositionEstimator {
    private var anchorMs = 0L
    private var anchorNanos = 0L
    private var lastIndex = Int.MIN_VALUE
    private var lastSpeed = 0f
    private var lastOutputMs = 0L
    private var valid = false
    private var wasPlaying = false
    private var pendingSeek = false

    /** seek / 切歌：下一帧重新锚定，并让消费端知道动画需要重来 */
    fun invalidate() {
        if (valid) pendingSeek = true
        valid = false
    }

    fun consumeSeek(): Boolean = pendingSeek.also { pendingSeek = false }

    @Synchronized
    fun sample(
        rawMs: Long,
        playing: Boolean,
        speed: Float,
        mediaIndex: Int,
        nowNanos: Long = System.nanoTime(),
    ): Long {
        if (!playing) {
            // 暂停时原始位置就是权威值（拖动进度条也会立即反映），不能继续外推
            anchor(rawMs, nowNanos)
            lastIndex = mediaIndex
            lastSpeed = speed
            wasPlaying = false
            return rawMs
        }
        if (!valid || mediaIndex != lastIndex) {
            if (valid) pendingSeek = true
            anchor(rawMs, nowNanos)
            lastIndex = mediaIndex
            lastSpeed = speed
            wasPlaying = true
            return rawMs
        }
        if (!wasPlaying || speed != lastSpeed) {
            // 暂停恢复 / 变速：从现在的位置重新起算
            anchor(rawMs, nowNanos)
            lastSpeed = speed
            wasPlaying = true
            return rawMs
        }
        val estimated = estimate(nowNanos)
        if (abs(rawMs - estimated) > SEEK_JUMP_MS) {
            pendingSeek = true
            anchor(rawMs, nowNanos)
            return rawMs
        }
        lastOutputMs = maxOf(estimated, lastOutputMs)
        return lastOutputMs
    }

    private fun anchor(rawMs: Long, nowNanos: Long) {
        anchorMs = rawMs
        anchorNanos = nowNanos
        lastOutputMs = rawMs
        valid = true
    }

    private fun estimate(nowNanos: Long): Long {
        val elapsedUs = (nowNanos - anchorNanos) / 1_000
        return anchorMs + (elapsedUs * lastSpeed / 1_000.0).toLong()
    }

    private companion object {
        /** 与当前外推值相差超过这个值，认为是 seek 而不是位置台阶 */
        const val SEEK_JUMP_MS = 1_000L
    }
}
