package expo.modules.orpheus.util

import androidx.media3.common.Player

/**
 * 队列已经就绪但播放器还停在 IDLE 时先 prepare，
 * 否则 seek 之后不会真正开始加载和播放。
 */
fun prepareIfIdle(player: Player) {
    if (player.playbackState == Player.STATE_IDLE && player.mediaItemCount > 0) {
        player.prepare()
    }
}
