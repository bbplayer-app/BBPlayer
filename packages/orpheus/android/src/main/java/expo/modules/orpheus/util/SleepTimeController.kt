package expo.modules.orpheus.util

import android.os.Handler
import android.os.SystemClock
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer

@androidx.annotation.OptIn(UnstableApi::class)
class SleepTimeController(
    private val player: ExoPlayer,
    private val onExpired: () -> Unit,
    private val onWaitForTrackEnd: () -> Unit,
) : Player.Listener {
    private val handler = Handler(player.applicationLooper)
    private var targetMs: Long? = null
    private var finishTrack = false
    private var waiting = false

    private val stopRunnable = Runnable {
        onExpired()
        if (finishTrack && player.playWhenReady && player.currentMediaItem != null &&
            player.playbackState != Player.STATE_ENDED && player.playbackState != Player.STATE_IDLE
        ) {
            waiting = true
            onWaitForTrackEnd()
            player.addListener(this)
            player.pauseAtEndOfMediaItems = true
        } else {
            player.pause()
            cancel()
        }
    }

    fun start(durationMs: Long, finishTrack: Boolean) {
        cancel()
        if (durationMs <= 0) return
        this.finishTrack = finishTrack
        targetMs = SystemClock.elapsedRealtime() + durationMs
        handler.postDelayed(stopRunnable, durationMs)
    }

    fun cancel() {
        handler.removeCallbacks(stopRunnable)
        targetMs = null
        finishTrack = false
        if (waiting) {
            waiting = false
            player.removeListener(this)
            player.pauseAtEndOfMediaItems = false
        }
    }

    override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) {
        if (reason == Player.PLAY_WHEN_READY_CHANGE_REASON_END_OF_MEDIA_ITEM) cancel()
    }

    override fun onPlaybackStateChanged(playbackState: Int) {
        if (playbackState == Player.STATE_ENDED || playbackState == Player.STATE_IDLE) cancel()
    }

    fun getStopTimeMs(): Long? {
        val target = targetMs ?: return null
        return System.currentTimeMillis() + (target - SystemClock.elapsedRealtime())
    }

    fun state(): Map<String, Any>? {
        val endAt = getStopTimeMs() ?: return null
        return mapOf("endAt" to endAt, "finishTrack" to finishTrack, "waiting" to waiting)
    }
}
