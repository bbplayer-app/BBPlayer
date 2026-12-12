package expo.modules.orpheus.service

import android.net.Uri
import androidx.media3.common.MediaItem
import expo.modules.orpheus.manager.AudioQualityInfo
import expo.modules.orpheus.manager.AudioQualityStore
import expo.modules.orpheus.manager.DownloadQualityStore
import expo.modules.orpheus.util.DownloadUtil
import expo.modules.orpheus.util.GeneralStorage
import java.io.File

/**
 * 音源变体的标识，分析库按它分行（见 [AnalysisDatabase]）。
 *
 * 用 `实际档位:流 id` 表示，例如 `normal:30280`、`hires:30251`、`dolby:30250`。
 * 同一首歌的普通 / 各档 AAC / Hi-Res / 杜比是不同的文件，响度可能差十几 LU，
 * 拍点也可能不同，必须各存一套，互相不能复用。
 */
object SourceVariant {
    /** 还没解析出音质（第一次播放某个变体时）：先单独存一份，不影响正确性 */
    const val UNKNOWN = "unknown"

    /** 本地文件，不走 B 站取流 */
    const val LOCAL = "local"

    /** 一个变体的分析键，以及这个变体对应的整文件字节数（认不出就是 null） */
    data class SourceInfo(val sourceKey: String, val contentLength: Long?)

    fun of(item: MediaItem): String = of(item.localConfiguration?.uri?.toString())

    fun infoOf(item: MediaItem): SourceInfo = infoOf(item.localConfiguration?.uri?.toString())

    fun of(uri: String?): String {
        return infoOf(uri).sourceKey
    }

    fun infoOf(uri: String?): SourceInfo {
        if (uri.isNullOrBlank()) return SourceInfo(UNKNOWN, null)
        val parsed = runCatching { Uri.parse(uri) }.getOrNull()
            ?: return SourceInfo(UNKNOWN, null)
        if (!DownloadUtil.isBilibiliUri(parsed)) return SourceInfo(LOCAL, localFileLength(parsed))
        // 下载下来的歌也不受偏好影响，以下载时实际取到的流为准
        DownloadQualityStore.get(DownloadUtil.downloadCacheKeyOf(parsed))?.let {
            return SourceInfo(tag(it), it.contentLength)
        }
        val preferred = AudioQualityStore.normalizePreference(
            DownloadUtil.pinnedPlaybackQualityOf(uri) ?: GeneralStorage.getPreferredAudioQuality(),
        )
        AudioQualityStore.get(uri, preferred)?.let { return SourceInfo(tag(it), it.contentLength) }
        return SourceInfo(UNKNOWN, null)
    }

    private fun localFileLength(uri: Uri): Long? {
        val path = uri.path ?: return null
        return runCatching { File(path).length() }.getOrNull()?.takeIf { it > 0 }
    }

    private fun tag(info: AudioQualityInfo): String {
        val stream = info.actualStreamId?.toString()
            ?: info.codecs?.takeIf { it.isNotBlank() }
            ?: UNKNOWN
        return "${info.actualKind}:$stream"
    }
}
