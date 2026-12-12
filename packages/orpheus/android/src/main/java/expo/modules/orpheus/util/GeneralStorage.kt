package expo.modules.orpheus.util

import expo.modules.bbplayernative.telemetry.NativeLog

import android.content.Context
import androidx.core.graphics.toColorInt
import androidx.media3.common.MediaItem
import com.tencent.mmkv.MMKV
import expo.modules.orpheus.manager.AudioQualityStore
import expo.modules.orpheus.manager.EQ_BAND_COUNT
import expo.modules.orpheus.manager.EqualizerConfigHolder
import expo.modules.orpheus.manager.sanitizeEqGain
import expo.modules.orpheus.model.TrackRecord
import expo.modules.orpheus.telemetry.LogTags
import expo.modules.orpheus.telemetry.OrpheusTelemetry
import kotlinx.serialization.Serializable
import kotlinx.serialization.decodeFromString
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import org.json.JSONObject

object GeneralStorage {
    /** 均衡器配置读写锁：模块的写入与冷启动恢复共用，避免并发时互相覆盖 */
    val equalizerConfigLock = Any()

    private var kv: MMKV? = null
    private val json = Json { ignoreUnknownKeys = true }
    private var lastSavedQueueSnapshot: List<String>? = null
    private const val KEY_RESTORE_POSITION_ENABLED = "config_restore_position_enabled"
    private const val KEY_BILIBILI_CDN = "config_bilibili_cdn"
    private const val KEY_PREFERRED_AUDIO_QUALITY = "config_preferred_audio_quality"

    /** EQ 的开关、前级、限幅、增益与当前预设整体存成一个 JSON，保证每次提交只有一次写入 */
    private const val KEY_EQUALIZER_CONFIG_JSON = "config_equalizer_json"
    private const val KEY_CUSTOM_EQUALIZER_PRESETS_JSON = "config_custom_equalizer_presets_json"

    /** 空串表示存储不可用；"[]" 才是明确的空列表 */
    private const val DEFAULT_CUSTOM_EQUALIZER_PRESETS_JSON = ""

    private const val KEY_LOUDNESS_NORMALIZATION_ENABLED = "config_loudness_normalization_enabled"
    private const val KEY_CROSSFADE_ENABLED = "config_crossfade_enabled"
    private const val KEY_CROSSFADE_DURATION_MS = "config_crossfade_duration_ms"
    private const val KEY_AUTOMIX_INTRO_SKIP_ENABLED = "config_automix_intro_skip_enabled"
    private const val KEY_AUTOMIX_BIAS = "config_automix_bias"
    private const val KEY_MIXER_BYPASS = "config_mixer_bypass"
    const val CROSSFADE_MIN_DURATION_MS = 1000
    const val CROSSFADE_MAX_DURATION_MS = 12000
    private const val CROSSFADE_DEFAULT_DURATION_MS = 6000
    private const val KEY_SAVED_QUEUE = "saved_queue_json_list"
    private const val KEY_SAVED_INDEX = "saved_index"
    private const val KEY_SAVED_POSITION = "saved_position"
    private const val KEY_SAVED_REPEAT_MODE = "saved_repeat_mode"
    private const val KEY_SAVED_SHUFFLE_MODE = "saved_shuffle_mode"
    private const val KEY_AUTOPLAY_ON_START_ENABLED = "config_autoplay_on_start_enabled"
    private const val KEY_NOTIFICATION_ARTWORK_ENABLED = "config_notification_artwork_enabled"
    private const val KEY_SPECTRUM_VISUALIZER_ENABLED = "config_spectrum_visualizer_enabled"
    private const val KEY_DESKTOP_LYRICS_SHOWN = "state_desktop_lyrics_shown"
    private const val KEY_DESKTOP_LYRICS_LOCKED = "state_desktop_lyrics_locked"
    private const val KEY_STATUS_BAR_LYRICS_ENABLED = "config_status_bar_lyrics_enabled"
    private const val KEY_STATUS_BAR_LYRICS_PROVIDER = "config_status_bar_lyrics_provider"
    private const val KEY_CAR_LYRICS_ENABLED = "config_car_lyrics_enabled"
    private const val KEY_DESKTOP_LYRICS_DISPLAY_MODE = "config_desktop_lyrics_display_mode"
    private const val KEY_DESKTOP_LYRICS_HIGHLIGHT_COLOR = "config_desktop_lyrics_highlight_color"
    private const val KEY_DESKTOP_LYRICS_TEXT_SIZE = "config_desktop_lyrics_text_size"
    private const val KEY_DESKTOP_LYRICS_Y = "config_desktop_lyrics_y"

    // 功耗测量用的开关，在音频调试页设置，重启 App 后生效
    private const val KEY_TEST_FORCE_MEDIA_CODEC = "debug_test_force_media_codec"


    @Synchronized
    fun initialize(context: Context) {
        if (kv == null) {
            MMKV.initialize(context)
            kv = MMKV.mmkvWithID("player_queue_store")
        }
    }

    private val safeKv: MMKV
        get() = kv ?: throw IllegalStateException("MediaItemStorer not initialized")

    fun setRestoreEnabled(enabled: Boolean) {
        try {
            safeKv.encode(KEY_RESTORE_POSITION_ENABLED, enabled)
        } catch (e: Exception) {
            NativeLog.error(LogTags.STORAGE, "storage.restore_position.set_failed", error = e)
        }
    }

    fun setLoudnessNormalizationEnabled(enabled: Boolean) {
        try {
            safeKv.encode(KEY_LOUDNESS_NORMALIZATION_ENABLED, enabled)
        } catch (e: Exception) {
            NativeLog.error(LogTags.STORAGE, "storage.loudness.set_failed", error = e)
        }
    }

    fun isRestoreEnabled(): Boolean {
        return safeKv.decodeBool(KEY_RESTORE_POSITION_ENABLED, false)
    }

    fun getPreferredBilibiliCdn() = kv?.decodeString(KEY_BILIBILI_CDN, "auto") ?: "auto"

    fun setPreferredBilibiliCdn(preference: String) {
        val value = preference.takeIf { it in setOf("auto", "ali", "tencent", "huawei", "akamai") } ?: "auto"
        safeKv.encode(KEY_BILIBILI_CDN, value)
    }

    fun getPreferredAudioQuality(): String =
        AudioQualityStore.normalizePreference(kv?.decodeString(KEY_PREFERRED_AUDIO_QUALITY))

    fun setPreferredAudioQuality(value: String) {
        try {
            safeKv.encode(KEY_PREFERRED_AUDIO_QUALITY, AudioQualityStore.normalizePreference(value))
        } catch (e: Exception) {
            NativeLog.error(LogTags.STORAGE, "storage.audio_quality.set_failed", error = e)
        }
    }

    fun isLoudnessNormalizationEnabled(): Boolean {
        return safeKv.decodeBool(KEY_LOUDNESS_NORMALIZATION_ENABLED, true)
    }

    fun isCrossfadeEnabled(): Boolean = kv?.decodeBool(KEY_CROSSFADE_ENABLED, false) ?: false

    /** 终极 opt-out：完全绕过混音器，播放回到原始管线（默认关） */
    fun isMixerBypassed(): Boolean = kv?.decodeBool(KEY_MIXER_BYPASS, false) ?: false

    fun setMixerBypassed(enabled: Boolean) {
        try {
            safeKv.encode(KEY_MIXER_BYPASS, enabled)
        } catch (e: Exception) {
            NativeLog.error(LogTags.STORAGE, "storage.mixer_bypass.set_failed", error = e)
        }
    }

    /** 实验：允许跳过下一首没拍子的前奏，从拍子可信处开始对拍（默认关） */
    fun isAutoMixIntroSkipEnabled(): Boolean = kv?.decodeBool(KEY_AUTOMIX_INTRO_SKIP_ENABLED, false) ?: false

    fun setAutoMixIntroSkipEnabled(enabled: Boolean) {
        try {
            safeKv.encode(KEY_AUTOMIX_INTRO_SKIP_ENABLED, enabled)
        } catch (e: Exception) {
            NativeLog.error(LogTags.STORAGE, "storage.automix_intro_skip.set_failed", error = e)
        }
    }

    /** 各过渡方式的偏好等级（-2..2）的 JSON；只影响模型最终排序，不影响候选是否合法 */
    fun getAutoMixBiasJson(): String = kv?.decodeString(KEY_AUTOMIX_BIAS, "{}") ?: "{}"

    fun setAutoMixBiasJson(json: String) {
        val normalized = runCatching {
            val input = JSONObject(json)
            val out = JSONObject()

            for (key in input.keys()) {
                val level = input.optInt(key, 0).coerceIn(-2, 2)

                if (level != 0) out.put(key, level)
            }
            out.toString()
        }.onFailure {
            NativeLog.warning(LogTags.STORAGE, "storage.automix_bias.invalid", error = it)
        }.getOrDefault("{}")

        try {
            safeKv.encode(KEY_AUTOMIX_BIAS, normalized)
        } catch (e: Exception) {
            NativeLog.error(LogTags.STORAGE, "storage.automix_bias.set_failed", error = e)
        }
    }

    /** 非零偏好：模式名 → 等级（-2..2） */
    fun getAutoMixBias(): Map<String, Int> = runCatching {
        val obj = JSONObject(getAutoMixBiasJson())

        obj.keys().asSequence()
            .associateWith { obj.optInt(it, 0).coerceIn(-2, 2) }
            .filterValues { it != 0 }
    }.getOrDefault(emptyMap())

    fun setCrossfadeEnabled(enabled: Boolean) {
        try {
            safeKv.encode(KEY_CROSSFADE_ENABLED, enabled)
        } catch (e: Exception) {
            NativeLog.error(LogTags.STORAGE, "storage.crossfade.set_failed", error = e)
        }
    }

    fun getCrossfadeDurationMs(): Int =
        (kv?.decodeInt(KEY_CROSSFADE_DURATION_MS, CROSSFADE_DEFAULT_DURATION_MS) ?: CROSSFADE_DEFAULT_DURATION_MS)
            .coerceIn(CROSSFADE_MIN_DURATION_MS, CROSSFADE_MAX_DURATION_MS)

    fun setCrossfadeDurationMs(durationMs: Int) {
        try {
            safeKv.encode(
                KEY_CROSSFADE_DURATION_MS,
                durationMs.coerceIn(CROSSFADE_MIN_DURATION_MS, CROSSFADE_MAX_DURATION_MS),
            )
        } catch (e: Exception) {
            NativeLog.error(LogTags.STORAGE, "storage.crossfade.set_failed", error = e)
        }
    }

    fun isAutoplayOnStartEnabled(): Boolean {
        return safeKv.decodeBool(KEY_AUTOPLAY_ON_START_ENABLED, false)
    }

    fun isNotificationArtworkEnabled() = kv?.decodeBool(KEY_NOTIFICATION_ARTWORK_ENABLED, true) ?: true

    fun setNotificationArtworkEnabled(enabled: Boolean) = safeKv.encode(KEY_NOTIFICATION_ARTWORK_ENABLED, enabled)

    fun setAutoplayOnStartEnabled(enabled: Boolean) {
        try {
            safeKv.encode(KEY_AUTOPLAY_ON_START_ENABLED, enabled)
        } catch (e: Exception) {
            NativeLog.error(LogTags.STORAGE, "storage.autoplay.set_failed", error = e)
        }
    }

    fun isSpectrumVisualizerEnabled(): Boolean {
        return safeKv.decodeBool(KEY_SPECTRUM_VISUALIZER_ENABLED, false)
    }

    fun setSpectrumVisualizerEnabled(enabled: Boolean) {
        try {
            safeKv.encode(KEY_SPECTRUM_VISUALIZER_ENABLED, enabled)
        } catch (e: Exception) {
            NativeLog.error(LogTags.STORAGE, "storage.spectrum.set_failed", error = e)
        }
    }

    /** 测量用：不用 FFmpeg，PCM 也交给 MediaCodec 解码 */
    fun isTestForceMediaCodec(): Boolean = safeKv.decodeBool(KEY_TEST_FORCE_MEDIA_CODEC, false)

    fun setTestForceMediaCodec(enabled: Boolean) {
        safeKv.encode(KEY_TEST_FORCE_MEDIA_CODEC, enabled)
    }

    fun saveQueue(mediaItems: List<MediaItem>) {
        try {
            val jsonList = mediaItems.mapNotNull { item ->
                item.mediaMetadata.extras?.getString("track_json")
            }

            if (jsonList == lastSavedQueueSnapshot) return
            lastSavedQueueSnapshot = jsonList

            val jsonListString = json.encodeToString(jsonList)
            safeKv.encode(KEY_SAVED_QUEUE, jsonListString)

        } catch (e: Exception) {
            NativeLog.error(LogTags.STORAGE, "storage.queue.save_failed", error = e)
        }
    }

    fun restoreQueue(context: Context): List<MediaItem> {
        return try {
            val jsonListString = kv?.decodeString(KEY_SAVED_QUEUE)

            if (jsonListString.isNullOrEmpty()) return emptyList()
            // 启动时就 OOM 的情况下，这是 JS 侧日志还没开启前唯一能留下的线索
            OrpheusTelemetry.update("restoredQueueChars" to jsonListString.length)

            val trackJsonList: List<String> = json.decodeFromString(jsonListString)
            lastSavedQueueSnapshot = trackJsonList

            trackJsonList.mapNotNull { trackJson ->
                try {
                    val track = json.decodeFromString<TrackRecord>(trackJson)

                    track.toMediaItem(context)

                } catch (e: Exception) {
                    NativeLog.error(
                        LogTags.STORAGE,
                        "storage.track.parse_failed",
                        mapOf(
                            "storage.track_json_length" to trackJson.length,
                        ),
                        e,
                    )
                    null
                }
            }
        } catch (e: Exception) {
            NativeLog.error(LogTags.STORAGE, "storage.queue.restore_failed", error = e)
            emptyList()
        }
    }

    fun savePosition(index: Int, position: Long) {
        safeKv.encode(KEY_SAVED_INDEX, index)
        safeKv.encode(KEY_SAVED_POSITION, position)
    }

    fun saveRepeatMode(repeatMode: Int) = safeKv.encode(KEY_SAVED_REPEAT_MODE, repeatMode)
    fun saveShuffleMode(shuffleMode: Boolean) = safeKv.encode(KEY_SAVED_SHUFFLE_MODE, shuffleMode)
    fun getShuffleMode() = kv?.decodeBool(KEY_SAVED_SHUFFLE_MODE, false) ?: false

    fun getSavedIndex() = kv?.decodeInt(KEY_SAVED_INDEX, 0) ?: 0
    fun getSavedPosition() = kv?.decodeLong(KEY_SAVED_POSITION, 0L) ?: 0L
    fun getRepeatMode() = kv?.decodeInt(KEY_SAVED_REPEAT_MODE, 0) ?: 0

    fun isDesktopLyricsShown() = kv?.decodeBool(KEY_DESKTOP_LYRICS_SHOWN, false) ?: false
    fun setDesktopLyricsShown(shown: Boolean) = safeKv.encode(KEY_DESKTOP_LYRICS_SHOWN, shown)

    fun isDesktopLyricsLocked() = kv?.decodeBool(KEY_DESKTOP_LYRICS_LOCKED, false) ?: false
    fun setDesktopLyricsLocked(locked: Boolean) = safeKv.encode(KEY_DESKTOP_LYRICS_LOCKED, locked)

    fun isStatusBarLyricsEnabled() = kv?.decodeBool(KEY_STATUS_BAR_LYRICS_ENABLED, false) ?: false
    fun setStatusBarLyricsEnabled(enabled: Boolean) = safeKv.encode(KEY_STATUS_BAR_LYRICS_ENABLED, enabled)

    /** Returns "superlyric", "lyricon", or "meizu" */
    fun getStatusBarLyricsProvider() = kv?.decodeString(KEY_STATUS_BAR_LYRICS_PROVIDER, "superlyric") ?: "superlyric"
    fun setStatusBarLyricsProvider(provider: String) = safeKv.encode(KEY_STATUS_BAR_LYRICS_PROVIDER, provider)

    fun isCarLyricsEnabled() = kv?.decodeBool(KEY_CAR_LYRICS_ENABLED, false) ?: false
    fun setCarLyricsEnabled(enabled: Boolean) = safeKv.encode(KEY_CAR_LYRICS_ENABLED, enabled)

    /**
     * Desktop Lyrics Display Mode:
     * 0: Translation
     * 1: Romaji
     * 2: None
     */
    fun getDesktopLyricsMode() = kv?.decodeInt(KEY_DESKTOP_LYRICS_DISPLAY_MODE, 0) ?: 0
    fun setDesktopLyricsMode(mode: Int) = safeKv.encode(KEY_DESKTOP_LYRICS_DISPLAY_MODE, mode)

    fun getDesktopLyricsHighlightColor() = kv?.decodeInt(KEY_DESKTOP_LYRICS_HIGHLIGHT_COLOR, "#FFC107".toColorInt()) ?: "#FFC107".toColorInt()
    fun setDesktopLyricsHighlightColor(color: Int) = safeKv.encode(KEY_DESKTOP_LYRICS_HIGHLIGHT_COLOR, color)

    fun getDesktopLyricsTextSize() = kv?.decodeFloat(KEY_DESKTOP_LYRICS_TEXT_SIZE, 18f) ?: 18f
    fun setDesktopLyricsTextSize(size: Float) = safeKv.encode(KEY_DESKTOP_LYRICS_TEXT_SIZE, size)

    fun getDesktopLyricsY() = kv?.decodeInt(KEY_DESKTOP_LYRICS_Y, 200) ?: 200
    fun setDesktopLyricsY(y: Int) = safeKv.encode(KEY_DESKTOP_LYRICS_Y, y)

    fun exportConfig(): Map<String, Any> {
        return mapOf(
            KEY_BILIBILI_CDN to getPreferredBilibiliCdn(),
            KEY_PREFERRED_AUDIO_QUALITY to getPreferredAudioQuality(),
            KEY_RESTORE_POSITION_ENABLED to isRestoreEnabled(),
            KEY_LOUDNESS_NORMALIZATION_ENABLED to isLoudnessNormalizationEnabled(),
            KEY_CROSSFADE_ENABLED to isCrossfadeEnabled(),
            KEY_CROSSFADE_DURATION_MS to getCrossfadeDurationMs(),
            KEY_AUTOPLAY_ON_START_ENABLED to isAutoplayOnStartEnabled(),
            KEY_SPECTRUM_VISUALIZER_ENABLED to isSpectrumVisualizerEnabled(),
            KEY_EQUALIZER_CONFIG_JSON to json.encodeToString(getEqualizerConfig()),
            KEY_CUSTOM_EQUALIZER_PRESETS_JSON to getCustomEqualizerPresetsJson(),
            KEY_STATUS_BAR_LYRICS_ENABLED to isStatusBarLyricsEnabled(),
            KEY_STATUS_BAR_LYRICS_PROVIDER to getStatusBarLyricsProvider(),
            KEY_CAR_LYRICS_ENABLED to isCarLyricsEnabled(),
            KEY_DESKTOP_LYRICS_DISPLAY_MODE to getDesktopLyricsMode(),
            KEY_DESKTOP_LYRICS_HIGHLIGHT_COLOR to getDesktopLyricsHighlightColor(),
            KEY_DESKTOP_LYRICS_TEXT_SIZE to getDesktopLyricsTextSize(),
            KEY_DESKTOP_LYRICS_Y to getDesktopLyricsY(),
        )
    }

    fun importConfig(data: Map<String, Any>) {
        (data[KEY_BILIBILI_CDN] as? String)?.let { setPreferredBilibiliCdn(it) }
        (data[KEY_PREFERRED_AUDIO_QUALITY] as? String)?.let { setPreferredAudioQuality(it) }
        (data[KEY_RESTORE_POSITION_ENABLED] as? Boolean)?.let { setRestoreEnabled(it) }
        (data[KEY_LOUDNESS_NORMALIZATION_ENABLED] as? Boolean)?.let { setLoudnessNormalizationEnabled(it) }
        (data[KEY_CROSSFADE_ENABLED] as? Boolean)?.let { setCrossfadeEnabled(it) }
        (data[KEY_CROSSFADE_DURATION_MS] as? Number)?.let { setCrossfadeDurationMs(it.toInt()) }
        (data[KEY_AUTOPLAY_ON_START_ENABLED] as? Boolean)?.let { setAutoplayOnStartEnabled(it) }
        (data[KEY_SPECTRUM_VISUALIZER_ENABLED] as? Boolean)?.let { setSpectrumVisualizerEnabled(it) }
        (data[KEY_EQUALIZER_CONFIG_JSON] as? String)?.let { value ->
            runCatching { setEqualizerConfig(json.decodeFromString<StoredEqualizerConfig>(value)) }
                .onFailure {
                    NativeLog.error(LogTags.STORAGE, "storage.equalizer.config.import_failed", error = it)
                }
        }
        (data[KEY_CUSTOM_EQUALIZER_PRESETS_JSON] as? String)?.takeIf { it.isNotBlank() }?.let { value ->
            runCatching { setCustomEqualizerPresetsJson(value) }
                .onFailure {
                    NativeLog.error(LogTags.STORAGE, "storage.equalizer.presets.import_failed", error = it)
                }
        }
        (data[KEY_STATUS_BAR_LYRICS_ENABLED] as? Boolean)?.let { setStatusBarLyricsEnabled(it) }
        (data[KEY_STATUS_BAR_LYRICS_PROVIDER] as? String)?.let { setStatusBarLyricsProvider(it) }
        (data[KEY_CAR_LYRICS_ENABLED] as? Boolean)?.let { setCarLyricsEnabled(it) }
        (data[KEY_DESKTOP_LYRICS_DISPLAY_MODE] as? Int)?.let { setDesktopLyricsMode(it) }
        (data[KEY_DESKTOP_LYRICS_HIGHLIGHT_COLOR] as? Int)?.let { setDesktopLyricsHighlightColor(it) }
        (data[KEY_DESKTOP_LYRICS_TEXT_SIZE] as? Float)?.let { setDesktopLyricsTextSize(it) }
        (data[KEY_DESKTOP_LYRICS_Y] as? Int)?.let { setDesktopLyricsY(it) }
        restoreEqualizerConfigToHolder()
    }

    private val defaultEqualizerConfig = StoredEqualizerConfig()

    /** 读取持久化的 EQ 配置；缺失或损坏时回退到默认值，所有数值都经过清洗 */
    fun getEqualizerConfig(): StoredEqualizerConfig {
        val raw = kv?.decodeString(KEY_EQUALIZER_CONFIG_JSON, null) ?: return defaultEqualizerConfig
        return try {
            json.decodeFromString<StoredEqualizerConfig>(raw).sanitized()
        } catch (e: Exception) {
            NativeLog.warning(LogTags.STORAGE, "storage.equalizer.config.parse_failed", error = e)
            defaultEqualizerConfig
        }
    }

    /** 一次 encode 写入整份配置，失败直接抛出，不会留下新旧混合的状态 */
    fun setEqualizerConfig(config: StoredEqualizerConfig) {
        val value = json.encodeToString(config.sanitized())
        val saved = try {
            safeKv.encode(KEY_EQUALIZER_CONFIG_JSON, value)
        } catch (e: Exception) {
            NativeLog.error(LogTags.STORAGE, "storage.equalizer.config.set_failed", error = e)
            throw e
        }
        if (!saved) {
            val error = IllegalStateException("storage.equalizer.config.set_failed: encode returned false")
            NativeLog.error(LogTags.STORAGE, "storage.equalizer.config.set_failed", error = error)
            throw error
        }
    }

    fun isEqualizerEnabled(): Boolean = getEqualizerConfig().enabled

    fun getCustomEqualizerPresetsJson(): String {
        // 键不存在是首次使用，返回明确的空列表；键存在但读不到值才返回空串（视为存储不可用）
        if (!safeKv.containsKey(KEY_CUSTOM_EQUALIZER_PRESETS_JSON)) return "[]"
        return safeKv.decodeString(KEY_CUSTOM_EQUALIZER_PRESETS_JSON, DEFAULT_CUSTOM_EQUALIZER_PRESETS_JSON)
            ?: DEFAULT_CUSTOM_EQUALIZER_PRESETS_JSON
    }

    fun setCustomEqualizerPresetsJson(value: String) {
        val saved = try {
            safeKv.encode(KEY_CUSTOM_EQUALIZER_PRESETS_JSON, value)
        } catch (e: Exception) {
            NativeLog.error(LogTags.STORAGE, "storage.equalizer.presets.set_failed", error = e)
            throw e
        }
        if (!saved) {
            val error = IllegalStateException("storage.equalizer.presets.set_failed: encode returned false")
            NativeLog.error(LogTags.STORAGE, "storage.equalizer.presets.set_failed", error = error)
            throw error
        }
    }

    /** 冷启动时一次性把持久化状态写进 DSP 共用配置，避免逐项更新时反复重算滤波系数 */
    fun restoreEqualizerConfigToHolder() {
        synchronized(equalizerConfigLock) {
            val config = getEqualizerConfig()
            EqualizerConfigHolder.update(
                enabled = config.enabled,
                preampDb = config.preampDb,
                limiterEnabled = config.limiterEnabled,
                gainsDb = config.gainsDb.toFloatArray(),
            )
        }
    }
}

@Serializable
data class StoredEqualizerConfig(
    val enabled: Boolean = false,
    val preampDb: Float = 0f,
    val limiterEnabled: Boolean = true,
    val gainsDb: List<Float> = List(EQ_BAND_COUNT) { 0f },
    /** null 表示当前增益不属于任何预设 */
    val activePresetId: String? = "flat",
) {
    fun sanitized(): StoredEqualizerConfig = copy(
        preampDb = sanitizeEqGain(preampDb),
        gainsDb = List(EQ_BAND_COUNT) { index -> sanitizeEqGain(gainsDb.getOrElse(index) { 0f }) },
        activePresetId = activePresetId?.takeIf { it.isNotBlank() },
    )
}
