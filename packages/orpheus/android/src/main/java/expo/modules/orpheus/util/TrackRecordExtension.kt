package expo.modules.orpheus.util

import android.os.Bundle
import androidx.core.net.toUri
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.Player
import expo.modules.orpheus.model.TrackRecord
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json

internal val TrackRecord.downloadId: String
    get() = sourceKey?.takeIf { it.isNotBlank() } ?: id

fun TrackRecord.toMediaItem(context: android.content.Context? = null): MediaItem {
    val start = startMs
    val end = endMs
    val builder = MediaItem.Builder()
    if (start != null || end != null) {
        require(start != null && end != null && start >= 0 && end > start && end <= Long.MAX_VALUE / 1000) {
            "Expected paired playback bounds 0 <= startMs < endMs"
        }
        // Media3 在源层裁剪，时间线、后台控制和循环都以片段起点为零。
        builder.setClippingConfiguration(
            MediaItem.ClippingConfiguration.Builder()
                .setStartPositionMs(start)
                .setEndPositionMs(end)
                .build()
        )
        duration = (end - start) / 1000.0
    }
    val trackJson = Json.encodeToString(this)

    val extras = Bundle()
    extras.putString("track_json", trackJson)

    val downloadedCoverUri = context?.let { 
        expo.modules.orpheus.manager.CoverDownloadManager.getCoverFile(it, downloadId)?.absolutePath?.let { path -> "file://$path" }
    }

    val finalArtUri = downloadedCoverUri ?: this.artwork

    val artUri = if (GeneralStorage.isNotificationArtworkEnabled() && !finalArtUri.isNullOrEmpty()) {
        finalArtUri.toUri()
    } else null

    val metadata = MediaMetadata.Builder()
        .setTitle(this.title)
        .setArtist(this.artist)
        .setArtworkUri(artUri)
        .setExtras(extras)
        .build()

    return builder
        .setMediaId(this.id)
        .setUri(this.url)
        .setMediaMetadata(metadata)
        .build()
}

internal val MediaItem.isSegment: Boolean
    get() = clippingConfiguration != MediaItem.ClippingConfiguration.UNSET

// 独立曲目有自己的 ID；在原曲上设置的 AB 区间只用于截取播放。
private const val SEGMENT_PREFIX = "segment::"
private const val CLIP_SUFFIX = "#clip="

internal val MediaItem.allowsAutoMix: Boolean
    get() = !isSegment || mediaId.startsWith(SEGMENT_PREFIX)

internal fun mediaIdFromPlaybackKey(key: String): String =
    if (key.startsWith(SEGMENT_PREFIX)) key.substringBefore(CLIP_SUFFIX) else key

// 保留整曲原有断点键，同一来源的不同片段独立续播。
internal val MediaItem.playbackKey: String
    get() = if (isSegment) {
        "$mediaId$CLIP_SUFFIX${clippingConfiguration.startPositionMs}-${clippingConfiguration.endPositionMs}"
    } else mediaId

internal val MediaItem.segmentDurationMs: Long?
    get() = if (isSegment) clippingConfiguration.endPositionMs - clippingConfiguration.startPositionMs else null

internal fun MediaItem.boundPositionMs(positionMs: Long): Long =
    segmentDurationMs?.let { positionMs.coerceIn(0L, it) } ?: positionMs

internal val Player.playbackDurationMs: Long
    get() {
        val timelineDuration = duration
        if (timelineDuration > 0) return timelineDuration
        return currentMediaItem?.segmentDurationMs ?: timelineDuration
    }
