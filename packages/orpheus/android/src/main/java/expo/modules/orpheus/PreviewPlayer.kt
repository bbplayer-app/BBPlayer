package expo.modules.orpheus

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.media.AudioManager
import android.os.Handler
import android.os.Looper
import androidx.core.content.ContextCompat
import androidx.media3.common.AudioAttributes
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.DefaultRenderersFactory
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import expo.modules.orpheus.model.TrackRecord
import expo.modules.orpheus.service.OrpheusMusicService
import expo.modules.orpheus.util.DownloadUtil
import expo.modules.orpheus.util.toMediaItem
import java.lang.ref.WeakReference

/** Main-thread only. A request owns its listener and boundary timer, even across same-source seeks. */
@UnstableApi
internal class PreviewPlayer(private val emit: (String, Map<String, Any>) -> Unit) {
    companion object {
        private var session: WeakReference<PreviewPlayer>? = null

        fun onSleepTimerExpired() {
            session?.get()?.pauseAndCancelResume()
        }
    }

    private var receiverContext: Context? = null
    private val noisyReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            if (intent.action == AudioManager.ACTION_AUDIO_BECOMING_NOISY) pauseAndCancelResume()
        }
    }

    // ExoPlayer stops listening when paused, but release can still resume the main track.
    private fun beginSession(context: Context) {
        if (receiverContext != null) return
        val app = context.applicationContext
        ContextCompat.registerReceiver(
            app, noisyReceiver, IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY),
            ContextCompat.RECEIVER_NOT_EXPORTED
        )
        receiverContext = app
        session = WeakReference(this)
    }

    private val handler = Handler(Looper.getMainLooper())
    private var player: ExoPlayer? = null
    private var active: Request? = null
    private var resumePlayer: Player? = null
    private var resumeItem: MediaItem? = null

    private fun createPlayer(context: Context): ExoPlayer {
        val data = DefaultDataSource.Factory(context, DownloadUtil.getPlayerDataSourceFactory(context))
        val renderers = DefaultRenderersFactory(context)
            .setExtensionRendererMode(DefaultRenderersFactory.EXTENSION_RENDERER_MODE_OFF)
        val loadControl = DefaultLoadControl.Builder()
            .setBufferDurationsMs(2_000, 10_000, 250, 500)
            .setBackBuffer(15_000, false)
            .build()
        return ExoPlayer.Builder(context, renderers)
            .setLoadControl(loadControl)
            .setMediaSourceFactory(DefaultMediaSourceFactory(context).setDataSourceFactory(data))
            .setAudioAttributes(AudioAttributes.DEFAULT, true)
            .build()
    }

    fun play(context: Context, track: TrackRecord, id: String, start: Long, end: Long, loop: Boolean, foreground: Boolean) {
        active?.detach()
        val request = Request(id, start, end, loop)
        active = request
        try {
            require(start >= 0 && end > start && end <= Long.MAX_VALUE / 1000) { "Invalid preview bounds" }
            require(track.startMs == null && track.endMs == null) { "Preview requires a full source" }
            if (!foreground) {
                player?.pause()
                request.state("paused")
                return
            }
            beginSession(context)
            val preview = player ?: createPlayer(context).also { player = it }

            val main = OrpheusMusicService.instance?.player
            if (main != null && main.playWhenReady && main.playbackState != Player.STATE_ENDED &&
                main.playbackState != Player.STATE_IDLE && main.currentMediaItem != null
            ) {
                resumePlayer = main
                resumeItem = main.currentMediaItem
                main.pause()
            }

            val current = preview.currentMediaItem
            if (current?.mediaId == track.id && current.localConfiguration?.uri?.toString() == track.url) {
                preview.seekTo(start)
            } else {
                preview.setMediaItem(track.toMediaItem(), start)
            }
            if (preview.playbackState == Player.STATE_IDLE) preview.prepare()
            preview.addListener(request)
            preview.play()
            request.update()
        } catch (error: Exception) {
            request.fail(error)
        }
    }

    fun pause(id: String? = null) {
        val request = active ?: return
        if (id != null && request.id != id) return
        player?.pause()
        request.update()
    }

    fun position(id: String): Double {
        val request = active?.takeIf { it.id == id } ?: return -1.0
        return request.position().toDouble()
    }

    fun pauseAndCancelResume() {
        resumePlayer = null
        resumeItem = null
        pause()
    }

    fun release(id: String? = null) {
        if (id != null && active?.id != id) return
        receiverContext?.unregisterReceiver(noisyReceiver)
        receiverContext = null
        if (session?.get() === this) session = null
        active?.detach()
        active = null
        player?.release()
        player = null
        val main = resumePlayer
        val item = resumeItem
        resumePlayer = null
        resumeItem = null
        // Destruction (no id) and queue replacement both cancel the old resume intent.
        if (id != null && main != null && main === OrpheusMusicService.instance?.player &&
            main.currentMediaItem === item && !main.playWhenReady && main.playbackState != Player.STATE_IDLE
        ) {
            main.play()
        }
    }

    private inner class Request(val id: String, val start: Long, val end: Long, val loop: Boolean) :
        Player.Listener, Runnable {
        private var lastState: String? = null
        private var finishedAt: Long? = null
        private var failed = false

        fun detach() {
            handler.removeCallbacks(this)
            player?.removeListener(this)
        }

        fun state(value: String) {
            if (lastState == value) return
            lastState = value
            emit("onPreviewStateChanged", mapOf("requestId" to id, "state" to value))
        }

        fun position(): Long = finishedAt ?: (player?.currentPosition ?: start).coerceIn(start, end)

        private fun reportPosition() {
            emit("onPreviewPositionChanged", mapOf("requestId" to id, "positionMs" to position().toDouble()))
        }

        override fun onPlayerError(error: PlaybackException) = fail(error)

        fun fail(error: Exception) {
            if (active !== this || failed) return
            failed = true
            detach()
            player?.pause()
            emit("onPreviewError", mapOf("requestId" to id, "message" to (error.message ?: "Preview failed")))
        }

        override fun onEvents(player: Player, events: Player.Events) {
            if (events.containsAny(
                    Player.EVENT_PLAYBACK_STATE_CHANGED,
                    Player.EVENT_PLAY_WHEN_READY_CHANGED,
                    Player.EVENT_PLAYBACK_SUPPRESSION_REASON_CHANGED,
                    Player.EVENT_IS_PLAYING_CHANGED
                )
            ) update()
        }

        fun update() {
            if (active !== this || failed || finishedAt != null) return
            val preview = player ?: return
            handler.removeCallbacks(this)
            // Clear playWhenReady on transient focus loss so focus gain cannot restart a paused UI.
            if (preview.playbackSuppressionReason != Player.PLAYBACK_SUPPRESSION_REASON_NONE) {
                preview.pause()
            }
            when {
                !preview.playWhenReady -> {
                    if (lastState != "paused") reportPosition()
                    state("paused")
                }
                preview.playbackState == Player.STATE_ENDED -> boundary(preview)
                preview.isPlaying -> {
                    state("playing")
                    handler.post(this)
                }
                else -> state("buffering")
            }
        }

        override fun run() {
            if (active !== this || failed || finishedAt != null) return
            val preview = player ?: return
            if (!preview.isPlaying) return
            val remaining = end - preview.currentPosition
            if (remaining <= 0) {
                boundary(preview)
            } else {
                reportPosition()
                handler.postDelayed(this, remaining.coerceIn(1L, 125L))
            }
        }

        private fun boundary(preview: ExoPlayer) {
            if (loop && preview.currentPosition > start && (preview.duration < 0 || start < preview.duration)) {
                preview.seekTo(start)
                // A buffered seek can complete without a playback state change.
                handler.removeCallbacks(this)
                handler.post(this)
            } else {
                finishedAt = position()
                preview.pause()
                reportPosition()
                state("ended")
            }
        }
    }
}
