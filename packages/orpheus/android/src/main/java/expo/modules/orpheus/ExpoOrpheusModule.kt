package expo.modules.orpheus

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import androidx.annotation.OptIn
import androidx.core.net.toUri
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.Timeline
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.offline.Download
import androidx.media3.exoplayer.offline.DownloadManager
import androidx.media3.exoplayer.offline.DownloadRequest
import androidx.media3.exoplayer.offline.DownloadService
import androidx.media3.session.MediaController
import androidx.media3.session.SessionToken
import com.facebook.react.bridge.ReactContext
import com.facebook.react.common.LifecycleState
import com.google.common.util.concurrent.ListenableFuture
import com.google.common.util.concurrent.MoreExecutors
import expo.modules.kotlin.activityresult.AppContextActivityResultLauncher
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.typedarray.Float32Array
import java.io.IOException
import expo.modules.orpheus.util.DirectoryPickerContract
import expo.modules.orpheus.exception.ControllerNotInitializedException
import expo.modules.orpheus.manager.AudioQualityInfo
import expo.modules.orpheus.manager.AudioQualityStore
import expo.modules.orpheus.manager.CoverDownloadManager
import expo.modules.orpheus.manager.EQ_BAND_COUNT
import expo.modules.orpheus.manager.EqualizerConfigHolder
import expo.modules.orpheus.manager.EqualizerState
import expo.modules.orpheus.manager.sanitizeEqGain
import expo.modules.orpheus.manager.DownloadCache
import expo.modules.orpheus.manager.PlaybackCacheMetrics
import expo.modules.orpheus.manager.LyricsConsumer
import expo.modules.orpheus.manager.LyriconBackend
import expo.modules.orpheus.manager.SpectrumAnalyzer
import expo.modules.orpheus.model.DownloadTaskRecord
import expo.modules.orpheus.model.TrackRecord
import expo.modules.orpheus.service.OrpheusDownloadService
import expo.modules.orpheus.service.OrpheusMusicService
import expo.modules.orpheus.service.TransitionPlanner
import expo.modules.orpheus.telemetry.LogTags
import expo.modules.bbplayernative.telemetry.NativeLog
import expo.modules.orpheus.telemetry.OrpheusTelemetry
import expo.modules.orpheus.util.DownloadUtil
import expo.modules.orpheus.util.ExportOptions
import expo.modules.orpheus.util.GeneralStorage
import expo.modules.orpheus.util.StoredEqualizerConfig
import expo.modules.orpheus.util.LoudnessStorage
import expo.modules.orpheus.util.TrackResumeStorage
import expo.modules.orpheus.util.runExportDownloads
import expo.modules.orpheus.util.toJsMap
import expo.modules.orpheus.util.boundPositionMs
import expo.modules.orpheus.util.allowsAutoMix
import expo.modules.orpheus.util.downloadId
import expo.modules.orpheus.util.playbackDurationMs
import expo.modules.orpheus.util.playbackKey
import expo.modules.orpheus.util.segmentDurationMs
import expo.modules.orpheus.util.toMediaItem
import expo.modules.orpheus.telemetry.PlaybackTracer
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/**
 * 查询下载状态时，id 数不超过这个值就逐个按主键查，否则一次扫完整张下载表。
 * 要大于 JS 侧分块查询的块大小（100），否则下载记录很多时每个分块都会重复扫一遍全表；
 * 只有整个歌单一次性查询（比如播放全部）才走扫表
 */
private const val SINGLE_LOOKUP_MAX_IDS = 200

@UnstableApi
class ExpoOrpheusModule : Module() {
    private val uncompletedDownloadStates = intArrayOf(
        Download.STATE_QUEUED,
        Download.STATE_STOPPED,
        Download.STATE_DOWNLOADING,
        Download.STATE_FAILED,
        Download.STATE_REMOVING,
        Download.STATE_RESTARTING,
    )

    // keep this controller only to make sure MediaLibraryService is init.
    private var controllerFuture: ListenableFuture<MediaController>? = null

    private var player: Player? = null

    private val mainHandler = Handler(Looper.getMainLooper())
    private val preview = PreviewPlayer { name, payload -> sendEvent(name, payload) }

    private var downloadManager: DownloadManager? = null

    /** 后台时不向 JS 发送进度事件：JS 端只有界面在用它，发了也只是白白唤醒 JS 线程 */
    private var isAppInForeground = true

    private var tempBuffer: FloatArray? = null

    /** EQ 的 holder 与 MMKV 是两份状态，读改写必须在同一把锁内完成 */
    private val equalizerLock = GeneralStorage.equalizerConfigLock

    private val ioScope = CoroutineScope(Dispatchers.IO + SupervisorJob())

    // applicationContext 在 OnCreate 时缓存，生命周期与 Application 一致，
    // 不受 React Native 组件卸载导致 reactContext 变 null 的影响。
    private var cachedAppContext: Context? = null

    @Volatile
    private var controllerConnectFailureNotified = false

    private lateinit var directoryPickerLauncher: AppContextActivityResultLauncher<String, String?>

    private var audioQualityListener: OrpheusMusicService.AudioQualityEventListener? = null
    private var transitionListener: ((String, Map<String, Any?>) -> Unit)? = null

    val json = Json { ignoreUnknownKeys = true }

    private val playerListener = object : Player.Listener {
        override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) {
            if (playWhenReady && player?.playWhenReady == true) preview.pauseAndCancelResume()
        }

        override fun onTimelineChanged(timeline: Timeline, reason: Int) {
            if (OrpheusMusicService.instance?.replacingTracks == true) return
            sendEvent("onQueueChanged", emptyMap())
        }

        override fun onPositionDiscontinuity(
            oldPosition: Player.PositionInfo,
            newPosition: Player.PositionInfo,
            reason: Int
        ) {
            // Logic moved to Service
        }


        /**
         * 处理播放状态改变
         */
        override fun onPlaybackStateChanged(state: Int) {
            // state: 1=IDLE, 2=BUFFERING, 3=READY, 4=ENDED
            sendEvent(
                "onPlaybackStateChanged", mapOf(
                    "state" to state
                )
            )

            updateProgressRunnerState()
        }

        /**
         * 处理播放/暂停状态
         */
        override fun onIsPlayingChanged(isPlaying: Boolean) {
            sendEvent(
                "onIsPlayingChanged", mapOf(
                    "status" to isPlaying
                )
            )

            updateProgressRunnerState()
        }

        /**
         * 处理错误
         */
        override fun onPlayerError(error: PlaybackException) {
            val service = OrpheusMusicService.instance
            val mediaId = player?.currentMediaItem?.mediaId
            // 续读时流对不上，服务会清缓存后从原位置自动重载，用户无感知，不报给 JS
            if (service?.isRecoverableCacheError(error) == true) {
                NativeLog.warning(
                    LogTags.PLAYER,
                    "player.error.recovering",
                    mapOf("error.code_name" to error.errorCodeName, "track.id" to mediaId),
                    error,
                )
                return
            }
            val audioState = service?.audioDebugTracker?.describeAudioState()
            // 先写 context 再发事件：JS 收到事件后上报的 issue 才能带上它
            OrpheusTelemetry.update(
                "lastPlayerError" to mapOf(
                    "code" to error.errorCodeName,
                    "mediaId" to (mediaId ?: "none"),
                    "positionMs" to (player?.currentPosition ?: -1L),
                    "audio" to (audioState ?: "unknown"),
                ),
            )
            NativeLog.error(
                LogTags.PLAYER,
                "player.error",
                (service?.audioDebugTracker?.logAttributes().orEmpty()) + mapOf(
                    "error.code_name" to error.errorCodeName,
                    "error.code" to error.errorCode,
                    "track.id" to mediaId,
                    "player.position_ms" to player?.currentPosition,
                ),
                error,
            )
            val map = error.toJsMap().toMutableMap()
            map["platform"] = "android"
            sendEvent("onPlayerError", map)
        }

        override fun onRepeatModeChanged(repeatMode: Int) {
            super.onRepeatModeChanged(repeatMode)
            GeneralStorage.saveRepeatMode(repeatMode)
        }

        override fun onShuffleModeEnabledChanged(shuffleModeEnabled: Boolean) {
            super.onShuffleModeEnabledChanged(shuffleModeEnabled)
            sendEvent("onQueueChanged", emptyMap())
        }

        override fun onPlaybackParametersChanged(playbackParameters: androidx.media3.common.PlaybackParameters) {
            sendEvent(
                "onPlaybackSpeedChanged", mapOf(
                    "speed" to playbackParameters.speed
                )
            )
        }
    }

    /**
     * 频谱开着就一直采集 PCM（包括后台）：写进 AudioTrack 的 PCM 要等已缓冲的数据播完才播出，
     * 等频谱可见了才开始采集的话，这段时间没有和声音对齐的数据，频谱会空白。
     * 采集只是在播放线程本来就要写 AudioTrack 时顺手混成单声道，不会多唤醒；FFT 只在 JS 读取时才算
     */
    private fun updateSpectrumCapture() {
        SpectrumAnalyzer.isCapturing = GeneralStorage.isSpectrumVisualizerEnabled()
    }

    private fun buildEqualizerSettingsMap(): Map<String, Any?> =
        synchronized(equalizerLock) {
            val state = EqualizerConfigHolder.get()
            mapOf<String, Any?>(
                "enabled" to state.enabled,
                "preampDb" to state.preampDb.toDouble(),
                "limiterEnabled" to state.limiterEnabled,
                "gainsDb" to state.copyOfGains().map { it.toDouble() },
                "activePresetId" to GeneralStorage.getEqualizerConfig().activePresetId,
            )
        }

    private fun toEqualizerGains(gainsDb: List<Double>): FloatArray =
        FloatArray(EQ_BAND_COUNT) { index -> gainsDb.getOrElse(index) { 0.0 }.toFloat() }

    private class EqualizerUpdate(
        val enabled: Boolean,
        val preampDb: Float,
        val limiterEnabled: Boolean,
        val gainsDb: FloatArray,
        val activePresetId: String?
    )

    /**
     * 以当前状态为基准写入一次 EQ 变更：读当前状态、落盘、更新 holder、生成快照与发送事件都在锁内，
     * 保证并发提交时事件顺序与状态提交顺序一致；落盘失败会直接抛出，holder 保持旧值
     */
    private fun applyEqualizerSettings(update: (EqualizerState) -> EqualizerUpdate): Map<String, Any?> =
        synchronized(equalizerLock) {
            val state = EqualizerConfigHolder.get()
            val next = update(state)
            GeneralStorage.setEqualizerConfig(
                StoredEqualizerConfig(
                    enabled = next.enabled,
                    preampDb = next.preampDb,
                    limiterEnabled = next.limiterEnabled,
                    gainsDb = next.gainsDb.toList(),
                    activePresetId = next.activePresetId,
                )
            )
            EqualizerConfigHolder.update(
                enabled = next.enabled,
                preampDb = next.preampDb,
                limiterEnabled = next.limiterEnabled,
                gainsDb = next.gainsDb,
            )
            buildEqualizerSettingsMap().also { settings ->
                runCatching { sendEvent("onEqualizerChanged", settings) }
            }
        }

    @OptIn(UnstableApi::class)
    override fun definition() = ModuleDefinition {
        Name("Orpheus")

        Events(
            "onPreviewStateChanged",
            "onPreviewPositionChanged",
            "onPreviewError",
            "onPlaybackStateChanged",
            "onPlayerError",
            "onPositionUpdate",
            "onIsPlayingChanged",
            "onDownloadUpdated",
            "onPlaybackSpeedChanged",
            "onTrackStarted",
            "onTrackFinished",
            "onCoverDownloadProgress",
            "onExportProgress",
            "onStatusBarLyricsStatusChanged",
            "onSpectrumVisualizerEnabledChanged",
            "onRequestClearLyrics",
            "onQueueChanged",
            "onAudioQualityChanged",
            "onEqualizerChanged",
            "onControllerConnectFailed",
            "onTransitionChanged"
        )

        RegisterActivityContracts {
            directoryPickerLauncher = registerForActivityResult(DirectoryPickerContract())
        }

        OnCreate {
            val context = appContext.reactContext ?: return@OnCreate
            cachedAppContext = context.applicationContext
            // 模块可能在 Activity 已经退到后台时才创建，这时不会再补发后台事件
            isAppInForeground = (context as? ReactContext)?.let { it.lifecycleState == LifecycleState.RESUMED } ?: true
            GeneralStorage.initialize(context)
            GeneralStorage.restoreEqualizerConfigToHolder()
            updateSpectrumCapture()
            LoudnessStorage.initialize(context)
            TrackResumeStorage.initialize(context)
            AudioQualityStore.init(context)
            PlaybackCacheMetrics.initialize(context)
            expo.modules.orpheus.manager.DownloadQualityStore.init(context)
            expo.modules.orpheus.manager.DolbySupport.init(context)
            expo.modules.orpheus.manager.CachedUriManager.initialize(context)
            controllerFuture = buildControllerFuture(context)


            OrpheusMusicService.addOnServiceReadyListener { service ->
                mainHandler.post {
                    if (this@ExpoOrpheusModule.player != service.player) {
                        this@ExpoOrpheusModule.player?.removeListener(playerListener)
                        this@ExpoOrpheusModule.player = service.player
                        this@ExpoOrpheusModule.player?.addListener(playerListener)
                        if (service.player?.playWhenReady == true) preview.pauseAndCancelResume()
                    }

                    sendEvent("onQueueChanged", emptyMap<String, Any>())

                    service.statusBarLyricsManager.setStatusChangeListener(object :
                        expo.modules.orpheus.manager.StatusBarLyricsManager.StatusChangeListener {
                        override fun onStatusChanged() {
                            sendEvent("onStatusBarLyricsStatusChanged", emptyMap<String, Any>())
                        }
                    })

                    service.addTrackEventListener(object : OrpheusMusicService.TrackEventListener {
                        override fun onTrackStarted(trackId: String, reason: Int) {
                            sendEvent(
                                "onTrackStarted", mapOf(
                                    "trackId" to trackId,
                                    "reason" to reason
                                )
                            )
                        }

                        override fun onTrackFinished(
                            trackId: String,
                            finalPosition: Double,
                            duration: Double,
                            startMs: Double
                        ) {
                            sendEvent(
                                "onTrackFinished", mapOf(
                                    "trackId" to trackId,
                                    "finalPosition" to finalPosition,
                                    "duration" to duration,
                                    "startMs" to startMs
                                )
                            )
                        }
                    })

                    audioQualityListener?.let { previous ->
                        service.removeAudioQualityEventListener(previous)
                    }
                    val qualityListener = object : OrpheusMusicService.AudioQualityEventListener {
                        override fun onAudioQualityChanged(info: AudioQualityInfo) {
                            sendEvent("onAudioQualityChanged", info.toMap())
                        }
                    }
                    audioQualityListener = qualityListener
                    service.addAudioQualityEventListener(qualityListener)

                    transitionListener?.let { service.removeTransitionEventListener(it) }
                    val onTransition: (String, Map<String, Any?>) -> Unit = { name, body ->
                        runCatching { sendEvent(name, body) }
                    }
                    transitionListener = onTransition
                    service.addTransitionEventListener(onTransition)

                    service.addLyricEventListener(object : OrpheusMusicService.LyricEventListener {
                        override fun onLyricCleared(trackId: String) {
                            sendEvent(
                                "onRequestClearLyrics", mapOf(
                                    "trackId" to trackId
                                )
                            )
                        }
                    })
                }
            }

            downloadManager = DownloadUtil.getDownloadManager(context)
            downloadManager?.addListener(downloadListener)
        }

        OnActivityEntersForeground {
            mainHandler.post {
                isAppInForeground = true
                updateProgressRunnerState()
            }
        }

        OnActivityEntersBackground {
            mainHandler.post {
                isAppInForeground = false
                preview.pause()
                mainHandler.removeCallbacks(progressSendEventRunnable)
                PlaybackCacheMetrics.flush()
            }
        }

        OnDestroy {
            mainHandler.post {
                isAppInForeground = false
                preview.release()
                mainHandler.removeCallbacks(progressSendEventRunnable)
                mainHandler.removeCallbacks(downloadProgressRunnable)
                controllerFuture?.let { MediaController.releaseFuture(it) }
                downloadManager?.removeListener(downloadListener)
                player?.removeListener(playerListener)
                audioQualityListener?.let { listener ->
                    OrpheusMusicService.instance?.removeAudioQualityEventListener(listener)
                }
                audioQualityListener = null
                transitionListener?.let { OrpheusMusicService.instance?.removeTransitionEventListener(it) }
                transitionListener = null
                PlaybackCacheMetrics.flush()
                OrpheusMusicService.removeOnServiceReadyListener { }
                player = null
                SpectrumAnalyzer.isCapturing = false
                ioScope.cancel()
                NativeLog.info(LogTags.PLAYER, "player.module.destroyed")
            }
        }

        Property("restorePlaybackPositionEnabled")
            .get { GeneralStorage.isRestoreEnabled() }
            .set { enabled: Boolean -> GeneralStorage.setRestoreEnabled(enabled) }

        Property("preferredBilibiliCdn")
            .get { GeneralStorage.getPreferredBilibiliCdn() }
            .set { preference: String -> GeneralStorage.setPreferredBilibiliCdn(preference) }

        Property("preferredAudioQuality")
            .get { GeneralStorage.getPreferredAudioQuality() }
            .set { quality: String -> GeneralStorage.setPreferredAudioQuality(quality) }

        Property("loudnessNormalizationEnabled")
            .get { GeneralStorage.isLoudnessNormalizationEnabled() }
            // 增益由音频处理器在播放线程读取开关，写入即生效
            .set { enabled: Boolean -> GeneralStorage.setLoudnessNormalizationEnabled(enabled) }

        Property("crossfadeEnabled")
            .get { GeneralStorage.isCrossfadeEnabled() }
            // 过渡控制器每次判断时读取，写入即生效
            .set { enabled: Boolean -> GeneralStorage.setCrossfadeEnabled(enabled) }

        // 过渡历史的一页（从新到旧），limit/offset 分页
        AsyncFunction("getTransitionHistory") Coroutine { limit: Int, offset: Int ->
            withServiceAndPlayerOnMainThread { service, _ -> service.transitionHistory }
                .let { history -> withContext(Dispatchers.IO) { history.json(limit, offset) } }
        }

        // 过渡历史总条数和按 outcome 的条数，调试页筛选计数用
        AsyncFunction("getTransitionCounts") Coroutine { ->
            val service = withServiceAndPlayerOnMainThread { service, _ -> service }
            withContext(Dispatchers.IO) {
                service.transitionHistory.counts() + ("modelGeneration" to service.autoMixGeneration)
            }
        }

        AsyncFunction("clearTransitionHistory") Coroutine { ->
            withServiceAndPlayerOnMainThread { service, _ -> service.transitionHistory }
                .let { history -> withContext(Dispatchers.IO) { history.clear() } }
        }

        // 最近一条过渡记录（评价弹窗用），没有时返回 null
        AsyncFunction("getLastTransitionRecord") Coroutine { ->
            withServiceAndPlayerOnMainThread { service, _ -> service.transitionHistory }
                .let { history -> withContext(Dispatchers.IO) { history.last() } }
        }

        // 分析结果磁盘缓存的统计（调试页用）
        AsyncFunction("getAnalysisStats") Coroutine { ->
            withServiceAndPlayerOnMainThread { service, _ -> service.analysisStore }
                .let { store -> withContext(Dispatchers.IO) { store.stats() } }
        }

        // 一首歌的 EffNet 结果：整首的风格前几名、听起来最像的歌（调试页用；还没听够时为空）
        AsyncFunction("getSoundProfile") Coroutine { mediaId: String, limit: Int ->
            withServiceAndPlayerOnMainThread { service, player ->
                val item = player.currentMediaItem?.takeIf { it.mediaId == mediaId && it.allowsAutoMix }
                service.analysisStore to (item?.playbackKey ?: mediaId)
            }.let { (store, key) ->
                withContext(Dispatchers.IO) {
                    mapOf(
                        "styles" to store.topStyles(key, limit).map { mapOf("label" to it.first, "score" to it.second) },
                        "similar" to store.similar(key, limit).map { mapOf("mediaId" to it.first, "score" to it.second) },
                        "full" to store.fullFeatures(key)?.let { f ->
                            mapOf(
                                "bpm" to f.bpm,
                                "beatConfidence" to f.beatConfidence,
                                "barBeats" to f.barBeats,
                                "camelot" to f.camelotNumber?.let { n -> "$n${if (f.camelotMinor == true) "A" else "B"}" },
                                "keyConfidence" to f.keyConfidence,
                                "integratedLufs" to f.integratedLufs,
                                "loudnessMedianDb" to f.loudnessMedianDb,
                                "vocalRatio" to f.vocalRatio,
                                "headAttack" to f.headShape,
                                "tailFadeMs" to f.tailFadeMs,
                            )
                        },
                    )
                }
            }
        }

        // 清空分析结果（内存和磁盘），之后的歌重新分析
        AsyncFunction("clearAnalysisCache") Coroutine { ->
            withServiceAndPlayerOnMainThread { service, _ ->
                service.clearAnalysisResults()
                service.analysisStore
            }.let { store -> withContext(Dispatchers.IO) { store.clear() } }
        }

        AsyncFunction("getTransitionInfo") Coroutine { ->
            withServiceAndPlayerOnMainThread { service, _ -> service.transitionInfo }
        }

        // 用户对这次过渡的选择：skip 这次不过渡，plain 普通淡化，auto 恢复默认。过渡已经开始时返回 false
        AsyncFunction("setTransitionChoice") Coroutine { choice: String ->
            withServiceAndPlayerOnMainThread { service, _ -> service.setTransitionChoice(choice) }
        }

        Property("crossfadeDurationMs")
            .get { GeneralStorage.getCrossfadeDurationMs() }
            .set { durationMs: Int -> GeneralStorage.setCrossfadeDurationMs(durationMs) }

        // 各过渡方式的偏好等级（-2..2）的 JSON；只影响模型最终排序
        Property("autoMixBiasJson")
            .get { GeneralStorage.getAutoMixBiasJson() }
            .set { json: String -> GeneralStorage.setAutoMixBiasJson(json) }

        // 实验：允许跳过下一首没拍子的前奏，从拍子可信处开始对拍
        Property("autoMixIntroSkipEnabled")
            .get { GeneralStorage.isAutoMixIntroSkipEnabled() }
            .set { enabled: Boolean ->
                GeneralStorage.setAutoMixIntroSkipEnabled(enabled)
                TransitionPlanner.allowIntroSkip = enabled
            }

        // 终极 opt-out：完全绕过混音器，播放回到原始管线
        Property("mixerBypassed")
            .get { GeneralStorage.isMixerBypassed() }
            .set { enabled: Boolean ->
                GeneralStorage.setMixerBypassed(enabled)
                mainHandler.post {
                    OrpheusMusicService.instance?.setMixerBypass(enabled)
                }
            }

        Property("autoplayOnStartEnabled")
            .get { GeneralStorage.isAutoplayOnStartEnabled() }
            .set { enabled: Boolean -> GeneralStorage.setAutoplayOnStartEnabled(enabled) }

        Property("isNotificationArtworkEnabled")
            .get { GeneralStorage.isNotificationArtworkEnabled() }
            .set { enabled: Boolean ->
                if (GeneralStorage.isNotificationArtworkEnabled() != enabled) {
                    GeneralStorage.setNotificationArtworkEnabled(enabled)
                    mainHandler.post {
                        OrpheusMusicService.instance?.refreshArtworkMetadata()
                    }
                }
            }

        /**
         * 续播策略：0 = 不自动续播（music），1 = 逐首断点续播（podcast）。
         * 原生持久化，供服务冷启动时无需等待 JS 即可使用。
         */
        Property("playbackResumeStrategy")
            .get { TrackResumeStorage.getStrategy() }
            .set { strategy: Int -> TrackResumeStorage.setStrategy(strategy) }

        // 功耗测量用的开关，重启 App 后生效
        Property("testForceMediaCodec")
            .get { GeneralStorage.isTestForceMediaCodec() }
            .set { enabled: Boolean -> GeneralStorage.setTestForceMediaCodec(enabled) }

        Property("isSpectrumVisualizerEnabled")
            .get { GeneralStorage.isSpectrumVisualizerEnabled() }
            .set { enabled: Boolean ->
                GeneralStorage.setSpectrumVisualizerEnabled(enabled)
                mainHandler.post {
                    updateSpectrumCapture()
                    sendEvent(
                        "onSpectrumVisualizerEnabledChanged", mapOf(
                            "enabled" to GeneralStorage.isSpectrumVisualizerEnabled()
                        )
                    )
                }
            }

        Property("isEqualizerEnabled")
            .get { GeneralStorage.isEqualizerEnabled() }

        Property("isDesktopLyricsShown")
            .get { GeneralStorage.isDesktopLyricsShown() }

        Property("isDesktopLyricsLocked")
            .get { GeneralStorage.isDesktopLyricsLocked() }
            .set { locked: Boolean ->
                GeneralStorage.setDesktopLyricsLocked(locked)
                mainHandler.post {
                    OrpheusMusicService.instance?.floatingLyricsManager?.setLocked(locked)
                }
            }

        Property("isStatusBarLyricsEnabled")
            .get { GeneralStorage.isStatusBarLyricsEnabled() }
            .set { enabled: Boolean ->
                GeneralStorage.setStatusBarLyricsEnabled(enabled)
                mainHandler.post {
                    OrpheusMusicService.instance?.statusBarLyricsManager?.enabled = enabled
                }
            }

        Property("isCarLyricsEnabled")
            .get { GeneralStorage.isCarLyricsEnabled() }
            .set { enabled: Boolean ->
                GeneralStorage.setCarLyricsEnabled(enabled)
                mainHandler.post {
                    OrpheusMusicService.instance?.setCarLyricsEnabled(enabled)
                }
            }

        Property("statusBarLyricsProvider")
            .get { GeneralStorage.getStatusBarLyricsProvider() }
            .set { provider: String ->
                // Lyricon requires API 27+; silently fall back to superlyric on older devices
                // so the persisted value always reflects what is actually used.
                val effective = if (provider == "lyricon" && Build.VERSION.SDK_INT < Build.VERSION_CODES.O_MR1) {
                    "superlyric"
                } else {
                    provider
                }
                GeneralStorage.setStatusBarLyricsProvider(effective)
                mainHandler.post {
                    GeneralStorage.setStatusBarLyricsProvider(effective)
                    val service = OrpheusMusicService.instance ?: return@post
                    service.statusBarLyricsManager.backend = service.createStatusBarBackend(effective)
                }
            }

        Property("isSuperLyricApiEnabled")
            .get { com.hchen.superlyricapi.SuperLyricTool.isEnabled }

        Property("isLyriconApiEnabled")
            .get {
                if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O_MR1) return@get false
                OrpheusMusicService.instance?.statusBarLyricsManager?.backend
                    ?.let { it is LyriconBackend && it.isAvailable }
                    ?: false
            }

        Property("isMeizuStatusBarLyricsApiEnabled")
            .get { true }


        // JS 在原生 Sentry SDK 初始化完成后调用，补写 SDK 初始化之前产生的播放器状态
        Function("syncTelemetry") {
            OrpheusTelemetry.resync()
        }

        Function("setBilibiliCookie") { cookie: String ->
            OrpheusConfig.bilibiliCookie = cookie
        }

        AsyncFunction("getPosition") Coroutine { ->
            withPlayerOnMainThread { it.currentPosition.toDouble() / 1000.0 }
        }

        AsyncFunction("getDuration") Coroutine { ->
            val d = withPlayerOnMainThread { it.playbackDurationMs }
            if (d == C.TIME_UNSET) 0.0 else d.toDouble() / 1000.0
        }

        AsyncFunction("getBuffered") Coroutine { ->
            withPlayerOnMainThread { it.bufferedPosition.toDouble() / 1000.0 }
        }

        AsyncFunction("getIsPlaying") Coroutine { ->
            withPlayerOnMainThread { it.isPlaying }
        }

        AsyncFunction("getCurrentIndex") Coroutine { ->
            withPlayerOnMainThread { it.currentMediaItemIndex }
        }

        AsyncFunction("getCurrentTrack") Coroutine { ->
            val currentItem = withPlayerOnMainThread { it.currentMediaItem } ?: return@Coroutine null

            mediaItemToTrackRecord(currentItem)
        }

        AsyncFunction("getShuffleMode") {
            // Read from persisted state (managed by ShuffleManager).
            GeneralStorage.getShuffleMode()
        }

        AsyncFunction("getIndexTrack") Coroutine { index: Int ->
            val item = withPlayerOnMainThread { currentPlayer ->
                if (index < 0 || index >= currentPlayer.mediaItemCount) {
                    return@withPlayerOnMainThread null
                }

                currentPlayer.getMediaItemAt(index)
            }
                ?: return@Coroutine null

            mediaItemToTrackRecord(item)
        }

        AsyncFunction("previewPlay") Coroutine { track: TrackRecord, requestId: String, startMs: Double, endMs: Double, loop: Boolean ->
            withContext(Dispatchers.Main.immediate) {
                val context = cachedAppContext ?: error("Orpheus application context is unavailable")
                preview.play(context, track, requestId, startMs.toLong(), endMs.toLong(), loop, isAppInForeground)
            }
        }

        AsyncFunction("previewPause") Coroutine { requestId: String ->
            withContext(Dispatchers.Main.immediate) { preview.pause(requestId) }
        }

        AsyncFunction("previewPosition") Coroutine { requestId: String ->
            withContext(Dispatchers.Main.immediate) { preview.position(requestId) }
        }

        AsyncFunction("previewRelease") Coroutine { requestId: String ->
            withContext(Dispatchers.Main.immediate) { preview.release(requestId) }
        }

        AsyncFunction("play") Coroutine { ->
            withPlayerOnMainThread { currentPlayer ->
                if (!currentPlayer.isPlaying) {
                    currentPlayer.currentMediaItem?.let { item ->
                        PlaybackTracer.onPlaybackRequested(
                            item.mediaId, item.localConfiguration?.uri?.toString(), "PLAY",
                        )
                    }
                }
                if (currentPlayer.playbackState == Player.STATE_ENDED) {
                    currentPlayer.seekTo(0)
                }
                prepareIfIdle(currentPlayer)
                currentPlayer.play()
            }
        }

        AsyncFunction("pause") Coroutine { ->
            withPlayerOnMainThread { it.pause() }
        }

        AsyncFunction("clear") Coroutine { ->
            withServiceAndPlayerOnMainThread { service, currentPlayer ->
                // 清空队列前先保存当前音频断点，逐首记录需保留
                service.saveCurrentResumeRecord()
                currentPlayer.clearMediaItems()
                GeneralStorage.saveQueue(emptyList())
                GeneralStorage.savePosition(0, 0L)
            }
        }

        AsyncFunction("skipTo") Coroutine { index: Int ->
            // 跳转到指定索引的开头
            // When shuffle is enabled, `index` is the position in the shuffle-traversal
            // order (as returned by getQueue). Convert to the physical queue index first.
            withServiceAndPlayerOnMainThread { service, currentPlayer ->
                if (service.shuffleManager.isEnabled) {
                    val order = service.shuffleManager.getTraversalOrder()
                    val physicalIndex = order?.getOrElse(index) { C.INDEX_UNSET } ?: C.INDEX_UNSET
                    if (physicalIndex != C.INDEX_UNSET) {
                        currentPlayer.seekTo(physicalIndex, C.TIME_UNSET)
                    } else {
                        return@withServiceAndPlayerOnMainThread
                    }
                } else {
                    currentPlayer.seekTo(index, C.TIME_UNSET)
                }
                prepareIfIdle(currentPlayer)
            }
        }

        AsyncFunction("skipToNext") Coroutine { ->
            withPlayerOnMainThread { currentPlayer ->
                // When in REPEAT_MODE_ONE, always allow next - wrap around if at the end
                val mediaItemCount = currentPlayer.mediaItemCount
                if (currentPlayer.repeatMode == Player.REPEAT_MODE_ONE
                    && mediaItemCount > 0
                    && !currentPlayer.hasNextMediaItem()
                ) {
                    currentPlayer.seekTo(0, C.TIME_UNSET)
                    prepareIfIdle(currentPlayer)
                    return@withPlayerOnMainThread
                }

                if (currentPlayer.hasNextMediaItem()) {
                    currentPlayer.seekToNext()
                    prepareIfIdle(currentPlayer)
                }
            }
        }

        AsyncFunction("skipToPrevious") Coroutine { ->
            withPlayerOnMainThread { currentPlayer ->
                // When in REPEAT_MODE_ONE, always allow previous - wrap around if at the beginning
                val mediaItemCount = currentPlayer.mediaItemCount
                if (currentPlayer.repeatMode == Player.REPEAT_MODE_ONE
                    && mediaItemCount > 0
                    && !currentPlayer.hasPreviousMediaItem()
                ) {
                    currentPlayer.seekTo(mediaItemCount - 1, C.TIME_UNSET)
                    prepareIfIdle(currentPlayer)
                    return@withPlayerOnMainThread
                }

                if (currentPlayer.hasPreviousMediaItem()) {
                    currentPlayer.seekToPreviousMediaItem()
                    prepareIfIdle(currentPlayer)
                }
            }
        }

        AsyncFunction("seekTo") Coroutine { seconds: Double ->
            val ms = (seconds * 1000).toLong()
            withPlayerOnMainThread { it.seekTo(it.currentMediaItem?.boundPositionMs(ms) ?: ms) }
        }

        AsyncFunction("setRepeatMode") Coroutine { mode: Int ->
            // mode: 0=OFF, 1=TRACK, 2=QUEUE
            val repeatMode = when (mode) {
                1 -> Player.REPEAT_MODE_ONE
                2 -> Player.REPEAT_MODE_ALL
                else -> Player.REPEAT_MODE_OFF
            }
            withPlayerOnMainThread { it.repeatMode = repeatMode }
        }

        AsyncFunction("setShuffleMode") Coroutine { enabled: Boolean ->
            // Delegate to the service's ShuffleManager which uses Media3's built-in
            // shuffleModeEnabled for O(1) shuffle toggle without physical queue reordering.
            withServiceOnMainThread { service ->
                if (service != null) {
                    service.applyShuffleMode(enabled)
                } else {
                    // Service not yet bound — persist the preference for restorePlayerState to pick up
                    GeneralStorage.saveShuffleMode(enabled)
                }
            }
        }

        AsyncFunction("getRepeatMode") Coroutine { ->
            withPlayerOnMainThread { it.repeatMode }
        }

        AsyncFunction("getAdjacentTracks") Coroutine { ->
            withPlayerOnMainThread { currentPlayer ->
                val mediaItemCount = currentPlayer.mediaItemCount
                val currentIdx = currentPlayer.currentMediaItemIndex

                fun resolvePrev(): TrackRecord? {
                    if (mediaItemCount == 0 || currentIdx == C.INDEX_UNSET) return null
                    if (currentPlayer.hasPreviousMediaItem()) {
                        val idx = currentPlayer.previousMediaItemIndex
                        if (idx in 0 until mediaItemCount) {
                            return mediaItemToTrackRecord(currentPlayer.getMediaItemAt(idx))
                        }
                    }
                    if (currentPlayer.repeatMode == Player.REPEAT_MODE_ONE) {
                        return mediaItemToTrackRecord(currentPlayer.getMediaItemAt(mediaItemCount - 1))
                    }
                    return null
                }

                fun resolveNext(): TrackRecord? {
                    if (mediaItemCount == 0 || currentIdx == C.INDEX_UNSET) return null
                    if (currentPlayer.hasNextMediaItem()) {
                        val idx = currentPlayer.nextMediaItemIndex
                        if (idx in 0 until mediaItemCount) {
                            return mediaItemToTrackRecord(currentPlayer.getMediaItemAt(idx))
                        }
                    }
                    if (currentPlayer.repeatMode == Player.REPEAT_MODE_ONE) {
                        return mediaItemToTrackRecord(currentPlayer.getMediaItemAt(0))
                    }
                    return null
                }

                mapOf(
                    "previous" to resolvePrev(),
                    "next" to resolveNext()
                )
            }
        }

        AsyncFunction("removeTrack") Coroutine { index: Int ->
            withServiceAndPlayerOnMainThread { service, currentPlayer ->
                if (service.shuffleManager.isEnabled) {
                    // index is the shuffle-traversal position; resolve to physical index.
                    val order = service.shuffleManager.getTraversalOrder()
                    val physicalIndex = order?.getOrElse(index) { -1 } ?: -1
                    if (physicalIndex >= 0 && physicalIndex < currentPlayer.mediaItemCount) {
                        currentPlayer.removeMediaItem(physicalIndex)
                    }
                } else {
                    if (index >= 0 && index < currentPlayer.mediaItemCount) {
                        currentPlayer.removeMediaItem(index)
                    }
                }
            }
        }

        AsyncFunction("moveTrack") Coroutine { fromIndex: Int, toIndex: Int ->
            withServiceAndPlayerOnMainThread { service, currentPlayer ->
                val count = currentPlayer.mediaItemCount
                if (fromIndex !in 0 until count || toIndex !in 0 until count || fromIndex == toIndex) {
                    return@withServiceAndPlayerOnMainThread
                }
                if (service.shuffleManager.isEnabled) {
                    service.shuffleManager.moveInTraversal(fromIndex, toIndex)
                } else {
                    currentPlayer.moveMediaItem(fromIndex, toIndex)
                }
            }
        }

        AsyncFunction("getQueue") Coroutine { ->
            getQueueItemsInPlayOrder().map(::mediaItemToTrackRecord)
        }

        // 大队列时逐个对象转换成 JS 值非常慢，直接拼接每首已有的 track_json，由 JS 侧 JSON.parse
        AsyncFunction("getQueueJsonInternal") Coroutine { ->
            val items = getQueueItemsInPlayOrder()
            buildString {
                append('[')
                items.forEachIndexed { index, item ->
                    if (index > 0) append(',')
                    append(
                        item.mediaMetadata.extras?.getString("track_json")
                            ?: json.encodeToString(mediaItemToTrackRecord(item))
                    )
                }
                append(']')
            }
        }

        AsyncFunction("getQueueSize") Coroutine { ->
            withPlayerOnMainThread { it.mediaItemCount }
        }

        AsyncFunction("reverseRemainingQueue") Coroutine { ->
            withServiceAndPlayerOnMainThread { service, currentPlayer ->
                // Shuffle traversal has its own order. The queue UI disables this action
                // while shuffle is enabled, and the native guard keeps the API safe for
                // callers outside that UI.
                if (service.shuffleManager.isEnabled) return@withServiceAndPlayerOnMainThread

                val currentIndex = currentPlayer.currentMediaItemIndex
                val lastIndex = currentPlayer.mediaItemCount - 1
                if (currentIndex == C.INDEX_UNSET || currentIndex >= lastIndex) {
                    return@withServiceAndPlayerOnMainThread
                }

                // Build the reversed pending suffix in one pass, then replace it in a
                // single playlist operation. The current item is outside that range, so
                // Media3 keeps its playback position and play state intact.
                val reversedRemaining = ArrayList<MediaItem>(lastIndex - currentIndex)
                for (index in lastIndex downTo currentIndex + 1) {
                    reversedRemaining.add(currentPlayer.getMediaItemAt(index))
                }
                currentPlayer.replaceMediaItems(
                    currentIndex + 1,
                    currentPlayer.mediaItemCount,
                    reversedRemaining
                )
            }
        }

        AsyncFunction("setSleepTimer") Coroutine { durationMs: Long ->
            withContext(Dispatchers.Main.immediate) {
                OrpheusMusicService.instance?.startSleepTimer(durationMs)
            }
        }

        AsyncFunction("setSleepTimerAfterTrack") Coroutine { durationMs: Long ->
            withContext(Dispatchers.Main.immediate) {
                OrpheusMusicService.instance?.startSleepTimer(durationMs, finishTrack = true)
            }
        }

        AsyncFunction("getSleepTimerState") Coroutine { ->
            withContext(Dispatchers.Main.immediate) { OrpheusMusicService.instance?.getSleepTimerState() }
        }

        AsyncFunction("getSleepTimerEndTime") Coroutine { ->
            withContext(Dispatchers.Main.immediate) { OrpheusMusicService.instance?.getSleepTimerRemaining() }
        }

        AsyncFunction("cancelSleepTimer") Coroutine { ->
            withContext(Dispatchers.Main.immediate) {
                OrpheusMusicService.instance?.cancelSleepTimer()
            }
        }

        AsyncFunction("addToEnd") Coroutine { tracks: List<TrackRecord>, startFromId: String?, clearQueue: Boolean? ->
            addTracksToEnd(tracks, startFromId, clearQueue)
        }

        // 与 addToEnd 相同，但曲目以 JSON 字符串传入，避免逐个对象转换参数
        AsyncFunction("addToEndJsonInternal") Coroutine { tracksJson: String, startFromId: String?, clearQueue: Boolean? ->
            addTracksToEnd(json.decodeFromString<List<TrackRecord>>(tracksJson), startFromId, clearQueue)
        }

        AsyncFunction("replaceCurrentTrack") Coroutine { track: TrackRecord ->
            withServiceAndPlayerOnMainThread { service, currentPlayer ->
                val currentMatched = service.replaceCurrentTrack(track)
                    ?: return@withServiceAndPlayerOnMainThread false
                sendEvent("onQueueChanged", emptyMap())
                if (currentMatched) sendPositionUpdate(currentPlayer)
                currentMatched
            }
        }

        AsyncFunction("playNext") Coroutine { track: TrackRecord ->
            val context = appContext.reactContext
            val mediaItem = track.toMediaItem(context)
            withServiceAndPlayerOnMainThread { service, currentPlayer ->
                val shuffleEnabled = service.shuffleManager.isEnabled

                var existingIndex = -1
                for (i in 0 until currentPlayer.mediaItemCount) {
                    if (currentPlayer.getMediaItemAt(i).mediaId == track.id) {
                        existingIndex = i
                        break
                    }
                }

                if (existingIndex != -1) {
                    if (existingIndex == currentPlayer.currentMediaItemIndex) {
                        return@withServiceAndPlayerOnMainThread
                    }
                    if (shuffleEnabled) {
                        // Remove the existing instance then re-add right after the current item.
                        // Using remove+add (rather than moveMediaItem) keeps the physical insertion
                        // index deterministic: after removing existingIndex, currentMediaItemIndex
                        // is automatically adjusted, so +1 always points to the correct next slot.
                        currentPlayer.removeMediaItem(existingIndex)
                        val insertPhysical =
                            (currentPlayer.currentMediaItemIndex + 1).coerceAtMost(currentPlayer.mediaItemCount)
                        currentPlayer.addMediaItem(insertPhysical, mediaItem)
                        service.shuffleManager.repositionAsNext(insertPhysical)
                    } else {
                        val targetIndex = currentPlayer.currentMediaItemIndex + 1
                        val safeTargetIndex = targetIndex.coerceAtMost(currentPlayer.mediaItemCount)
                        currentPlayer.moveMediaItem(existingIndex, safeTargetIndex)
                    }
                } else {
                    val targetIndex = currentPlayer.currentMediaItemIndex + 1
                    val safeTargetIndex = targetIndex.coerceAtMost(currentPlayer.mediaItemCount)
                    currentPlayer.addMediaItem(safeTargetIndex, mediaItem)
                    if (shuffleEnabled) {
                        service.shuffleManager.repositionAsNext(safeTargetIndex)
                    }
                }

                if (currentPlayer.playbackState == Player.STATE_IDLE) {
                    currentPlayer.prepare()
                }
            }
        }

        AsyncFunction("downloadTrack") { track: TrackRecord ->
            val context = appContext.reactContext ?: return@AsyncFunction
            val downloadRequest = DownloadRequest.Builder(
                track.downloadId,
                DownloadUtil.downloadRequestUriOf(track.url)
            )
                .setCustomCacheKey(DownloadUtil.downloadCacheKeyOf(track.url))
                .setData(json.encodeToString(track).toByteArray())
                .build()

            DownloadService.sendAddDownload(
                context,
                OrpheusDownloadService::class.java,
                downloadRequest,
                false
            )
        }

        AsyncFunction("multiDownload") { tracks: List<TrackRecord> ->
            val context = appContext.reactContext ?: return@AsyncFunction
            tracks.distinctBy { it.downloadId }.forEach { track ->
                val downloadRequest = DownloadRequest.Builder(
                    track.downloadId,
                    DownloadUtil.downloadRequestUriOf(track.url)
                )
                    .setCustomCacheKey(DownloadUtil.downloadCacheKeyOf(track.url))
                    .setData(json.encodeToString(track).toByteArray())
                    .build()
                DownloadService.sendAddDownload(
                    context,
                    OrpheusDownloadService::class.java,
                    downloadRequest,
                    false
                )
            }
            return@AsyncFunction
        }

        AsyncFunction("resumeDownload") { id: String ->
            val context = appContext.reactContext ?: return@AsyncFunction
            DownloadService.sendSetStopReason(
                context,
                OrpheusDownloadService::class.java,
                id,
                Download.STOP_REASON_NONE,
                false
            )
        }

        AsyncFunction("retryDownload") { track: TrackRecord ->
            val context = appContext.reactContext ?: return@AsyncFunction
            // 沿用原下载的档位，否则续传会把两档的字节拼进同一个下载缓存
            // 读索引失败时不能当成「没有旧任务」去用当前音质，直接报错，旧缓存原样留着
            val previousDownload = try {
                DownloadUtil.getDownloadManager(context).downloadIndex.getDownload(track.downloadId)
            } catch (e: IOException) {
                throw CodedException("ERR_DOWNLOAD_INDEX", "读取原下载任务失败，请稍后重试", e)
            }
            var previousRequest = previousDownload?.request
            // 升级前没下完的下载取的流和现在不一定相同（#425），已下的部分不能续，清掉从头下
            if (previousDownload != null &&
                previousRequest != null &&
                DownloadUtil.isLegacyDownloadRequest(previousRequest.uri) &&
                previousDownload.state != Download.STATE_DOWNLOADING &&
                previousDownload.state != Download.STATE_COMPLETED
            ) {
                DownloadUtil.purgeDownloadCache(context, track.url)
                previousRequest = null
            }
            val requestUri = if (previousRequest != null) {
                DownloadUtil.downloadRetryUriOf(track.url, previousRequest.uri)
            } else {
                DownloadUtil.downloadRequestUriOf(track.url)
            }
            val downloadRequest = DownloadRequest.Builder(track.downloadId, requestUri)
                .setCustomCacheKey(DownloadUtil.downloadCacheKeyOf(track.url))
                .setData(json.encodeToString(track).toByteArray())
                .build()
            DownloadService.sendAddDownload(
                context,
                OrpheusDownloadService::class.java,
                downloadRequest,
                false
            )
        }

        AsyncFunction("setDownloadMaxParallelTasks") { maxParallelTasks: Int ->
            val context = appContext.reactContext ?: return@AsyncFunction
            DownloadUtil.setMaxParallelDownloads(context, maxParallelTasks)
        }

        AsyncFunction("setAllowSimultaneousPlayback") Coroutine { enabled: Boolean ->
            withPlayerOnMainThread { player ->
                val audioAttributes = AudioAttributes.Builder()
                    .setUsage(C.USAGE_MEDIA)
                    .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
                    .build()
                player.setAudioAttributes(audioAttributes, !enabled)
            }
        }

        AsyncFunction("removeDownload") { id: String ->
            val context = appContext.reactContext ?: return@AsyncFunction
            DownloadService.sendRemoveDownload(
                context,
                OrpheusDownloadService::class.java,
                id,
                false
            )
            CoverDownloadManager.deleteCover(context, id)
        }

        AsyncFunction("removeDownloads") { ids: List<String> ->
            val context = appContext.reactContext ?: return@AsyncFunction
            for (id in ids) {
                DownloadService.sendRemoveDownload(
                    context,
                    OrpheusDownloadService::class.java,
                    id,
                    false
                )
                CoverDownloadManager.deleteCover(context, id)
            }
        }

        AsyncFunction("removeAllDownloads") {
            val context = appContext.reactContext ?: return@AsyncFunction null
            DownloadService.sendRemoveAllDownloads(
                context,
                OrpheusDownloadService::class.java,
                false
            )
            CoverDownloadManager.deleteAllCovers(context)
        }

        AsyncFunction("clearPlaybackCache") Coroutine { ->
            val context = cachedAppContext ?: error("Orpheus application context is unavailable")
            withContext(Dispatchers.IO) { DownloadCache.clearLruCache(context) }
            // 正在播放的这首和已经预加载的下一首仍在用锁定的数据源，保留它们的记录，
            // 否则切到它们时音质面板会变成「未确认」
            val keepUris = withServiceOnMainThread { service ->
                service?.activePlaybackUris() ?: emptySet()
            }
            AudioQualityStore.clearAll(keepUris = keepUris)
            DownloadUtil.clearPinnedPlaybackQualities(keep = keepUris)
        }

        AsyncFunction("getPlaybackCacheStats") Coroutine { ->
            val context = cachedAppContext ?: error("Orpheus application context is unavailable")
            withContext(Dispatchers.IO) { DownloadCache.getStats(context) }
        }

        AsyncFunction("resetPlaybackCacheStats") {
            PlaybackCacheMetrics.reset()
        }

        AsyncFunction("getDownloads") {
            val context =
                appContext.reactContext ?: return@AsyncFunction emptyList<DownloadTaskRecord>()
            val downloadManager = DownloadUtil.getDownloadManager(context)
            val downloadIndex = downloadManager.downloadIndex

            val cursor = downloadIndex.getDownloads()
            val result = ArrayList<DownloadTaskRecord>()

            try {
                while (cursor.moveToNext()) {
                    val download = cursor.download
                    result.add(getDownloadRecord(download))
                }
            } finally {
                cursor.close()
            }
            return@AsyncFunction result
        }

        AsyncFunction("getCompletedDownloadTasks") {
            val context =
                appContext.reactContext ?: return@AsyncFunction emptyList<DownloadTaskRecord>()
            val downloadIndex = DownloadUtil.getDownloadManager(context).downloadIndex
            val cursor = downloadIndex.getDownloads(Download.STATE_COMPLETED)
            val result = ArrayList<DownloadTaskRecord>()

            try {
                while (cursor.moveToNext()) {
                    result.add(getDownloadRecord(cursor.download))
                }
            } finally {
                cursor.close()
            }
            return@AsyncFunction result
        }

        AsyncFunction("getDownloadStatusByIds") { ids: List<String> ->
            val context =
                appContext.reactContext ?: return@AsyncFunction emptyMap<String, Int>()
            val downloadManager = DownloadUtil.getDownloadManager(context)
            val downloadIndex = downloadManager.downloadIndex

            val result = mutableMapOf<String, Int>()

            // getDownload 每次都是一条单独的 SQLite 查询，id 多时改为一次扫完整张下载表
            if (ids.size <= SINGLE_LOOKUP_MAX_IDS) {
                for (id in ids) {
                    val download = downloadIndex.getDownload(id)
                    if (download != null) {
                        result[id] = download.state
                    }
                }
                return@AsyncFunction result
            }

            val wanted = ids.toHashSet()
            val cursor = downloadIndex.getDownloads()
            try {
                while (cursor.moveToNext()) {
                    val download = cursor.download
                    val id = download.request.id
                    if (id in wanted) {
                        result[id] = download.state
                    }
                }
            } finally {
                cursor.close()
            }
            return@AsyncFunction result
        }

        AsyncFunction("clearUncompletedDownloadTasks") {
            val context = appContext.reactContext ?: return@AsyncFunction null
            val downloadManager = DownloadUtil.getDownloadManager(context)
            val downloadIndex = downloadManager.downloadIndex

            val cursor = downloadIndex.getDownloads(*uncompletedDownloadStates)
            try {
                while (cursor.moveToNext()) {
                    val download = cursor.download
                    DownloadService.sendRemoveDownload(
                        context,
                        OrpheusDownloadService::class.java,
                        download.request.id,
                        false
                    )
                }
            } finally {
                cursor.close()
            }
        }

        AsyncFunction("downloadMissingCovers") {
            val context =
                appContext.reactContext ?: return@AsyncFunction 0
            val downloadManager = DownloadUtil.getDownloadManager(context)
            val downloadIndex = downloadManager.downloadIndex
            val cursor = downloadIndex.getDownloads()

            // 先收集所有待下载项
            data class PendingCover(val trackId: String, val artworkUrl: String)

            val pendingList = mutableListOf<PendingCover>()

            try {
                while (cursor.moveToNext()) {
                    val download = cursor.download
                    if (download.state != Download.STATE_COMPLETED) continue
                    if (download.request.data.isEmpty()) continue

                    val trackId = download.request.id
                    if (CoverDownloadManager.getCoverFile(context, trackId) != null) continue

                    try {
                        val track = json.decodeFromString<TrackRecord>(
                            String(download.request.data)
                        )
                        val artwork = track.artwork
                        if (!artwork.isNullOrEmpty()) {
                            pendingList.add(PendingCover(trackId, artwork))
                        }
                    } catch (e: Exception) {
                        NativeLog.warning(LogTags.COVER, "cover.track.parse_failed", mapOf("track.id" to trackId), e)
                    }
                }
            } finally {
                cursor.close()
            }

            val total = pendingList.size
            if (total == 0) return@AsyncFunction 0

            // 在 IO 线程顺序下载，逐个发送进度事件
            ioScope.launch {
                pendingList.forEachIndexed { index, item ->
                    val status = try {
                        CoverDownloadManager.downloadCover(context, item.trackId, item.artworkUrl)
                        "success"
                    } catch (e: Exception) {
                        NativeLog.warning(LogTags.COVER, "cover.download.failed", mapOf("track.id" to item.trackId), e)
                        "failed"
                    }
                    sendEvent(
                        "onCoverDownloadProgress", mapOf(
                            "current" to (index + 1),
                            "total" to total,
                            "trackId" to item.trackId,
                            "status" to status
                        )
                    )
                }
            }

            return@AsyncFunction total
        }

        AsyncFunction("exportDownloads") { ids: List<String>, destinationUri: String, filenamePattern: String?, embedLyrics: Boolean, convertToLrc: Boolean, cropCoverArt: Boolean ->
            val context = appContext.reactContext ?: run {
                sendEvent(
                    "onExportProgress", mapOf(
                        "status" to "error",
                        "message" to "React context is null"
                    )
                )
                return@AsyncFunction
            }
            runExportDownloads(
                ids = ids,
                destinationUri = destinationUri,
                context = context,
                options = ExportOptions(
                    filenamePattern = filenamePattern,
                    embedLyrics = embedLyrics,
                    convertToLrc = convertToLrc,
                    cropCoverArt = cropCoverArt,
                ),
                json = json,
                ioScope = ioScope,
                sendEvent = ::sendEvent,
            )
        }

        Function("getDownloadedCoverUri") { trackId: String ->
            val context = appContext.reactContext ?: return@Function null
            val file = CoverDownloadManager.getCoverFile(context, trackId)
            file?.let { "file://${it.absolutePath}" }
        }

        AsyncFunction("getUncompletedDownloadTasks") {
            val context =
                appContext.reactContext ?: return@AsyncFunction emptyList<DownloadTaskRecord>()
            val downloadManager = DownloadUtil.getDownloadManager(context)
            val downloadIndex = downloadManager.downloadIndex

            val cursor = downloadIndex.getDownloads(*uncompletedDownloadStates)
            val result = ArrayList<DownloadTaskRecord>()

            try {
                while (cursor.moveToNext()) {
                    val download = cursor.download
                    result.add(getDownloadRecord(download))
                }
            } finally {
                cursor.close()
            }
            return@AsyncFunction result
        }

        AsyncFunction("checkOverlayPermission") {
            val context = appContext.reactContext ?: return@AsyncFunction false
            android.provider.Settings.canDrawOverlays(context)
        }

        AsyncFunction("requestOverlayPermission") Coroutine { ->
            val context = appContext.reactContext ?: return@Coroutine false
            withContext(Dispatchers.Main.immediate) {
                if (!android.provider.Settings.canDrawOverlays(context)) {
                    val intent = android.content.Intent(
                        android.provider.Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                        "package:${context.packageName}".toUri()
                    )
                    intent.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)
                    context.startActivity(intent)
                }
            }
        }

        AsyncFunction("showDesktopLyrics") Coroutine { ->
            withServiceOnMainThread { it?.floatingLyricsManager?.show() }
        }

        AsyncFunction("hideDesktopLyrics") Coroutine { ->
            withServiceOnMainThread { it?.floatingLyricsManager?.hide() }
        }

        AsyncFunction("setDesktopLyricsSuppressed") Coroutine { suppressed: Boolean ->
            withServiceOnMainThread { it?.floatingLyricsManager?.setSuppressed(suppressed) }
        }

        AsyncFunction("setLyricsInternal") Coroutine { lyricsJson: String, consumerIds: List<String> ->
            submitLyricsInternal(lyricsJson, resolveLyricsConsumers(consumerIds))
        }

        AsyncFunction("clearOverlays") Coroutine { ->
            // 无歌词时临时隐藏 overlay，但不修改 GeneralStorage（用户偏好保持 true）
            // 当再次收到歌词时，桌面歌词会按用户偏好重新 show()
            withServiceOnMainThread { service ->
                service?.lyricsManager?.clearConsumers(LyricsConsumer.all(), softHideDesktop = true)
            }
        }

        AsyncFunction("setPlaybackSpeed") Coroutine { speed: Float ->
            withServiceAndPlayerOnMainThread { service, _ -> service.setPlaybackSpeed(speed) }
        }

        AsyncFunction("selectDirectory") Coroutine { ->
            val context = appContext.reactContext ?: return@Coroutine null
            val uriString = try {
                directoryPickerLauncher.launch("")
            } catch (e: Exception) {
                NativeLog.warning(LogTags.EXPORT, "export.directory_picker.launch_failed", error = e)
                null
            }
            if (uriString != null) {
                try {
                    val treeUri = uriString.toUri()
                    context.contentResolver.takePersistableUriPermission(
                        treeUri,
                        Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION
                    )
                } catch (e: Exception) {
                    NativeLog.warning(LogTags.EXPORT, "export.directory_picker.permission_failed", error = e)
                }
            }
            uriString
        }

        AsyncFunction("isDirectoryPickerAvailable") {
            val context = appContext.reactContext ?: return@AsyncFunction false
            Intent(Intent.ACTION_OPEN_DOCUMENT_TREE).resolveActivity(context.packageManager) != null
        }

        AsyncFunction("getPlaybackSpeed") Coroutine { ->
            withPlayerOnMainThread { it.playbackParameters.speed }
        }

        AsyncFunction("getCurrentAudioQuality") Coroutine { ->
            withServiceOnMainThread { service -> service?.getCurrentAudioQuality() }
        }

        AsyncFunction("getDolbySupport") {
            expo.modules.orpheus.manager.DolbySupport.current().toMap()
        }

        AsyncFunction("reloadCurrentTrackForQualityChange") Coroutine { ->
            withServiceOnMainThread { service ->
                service?.reloadCurrentTrackForQualityChange()
                    ?: mapOf("reloaded" to false, "reason" to "no_track")
            }
        }

        Function("getLruCachedUris") { uris: List<String> ->
            try {
                DownloadUtil.filterFullyCachedForPlayback(uris)
            } catch (e: Exception) {
                NativeLog.warning(LogTags.PLAYER, "player.cache.list_failed", error = e)
                emptyList<String>()
            }
        }

        /** 音频调试页使用：返回按分组整理好的调试信息（均为可直接展示的字符串） */
        AsyncFunction("getAudioDebugInfo") Coroutine { ->
            withServiceAndPlayerOnMainThread { service, _ ->
                val exoPlayer = service.player ?: return@withServiceAndPlayerOnMainThread emptyList()
                service.audioDebugTracker?.snapshot(service, exoPlayer) ?: emptyList()
            }
        }

        Function("isSpectrumPassthrough") {
            SpectrumAnalyzer.isPassthrough
        }

        AsyncFunction("getEqualizerSettings") {
            buildEqualizerSettingsMap()
        }

        // 以下写入都只改动自己负责的字段，其余字段以原生当前状态为准，避免 JS 端的旧快照覆盖并发写入
        AsyncFunction("setEqualizerEnabled") { enabled: Boolean ->
            applyEqualizerSettings { state ->
                EqualizerUpdate(
                    enabled = enabled,
                    preampDb = state.preampDb,
                    limiterEnabled = state.limiterEnabled,
                    gainsDb = state.copyOfGains(),
                    activePresetId = GeneralStorage.getEqualizerConfig().activePresetId,
                )
            }
        }

        AsyncFunction("applyEqualizerPreset") { presetId: String, preampDb: Double, gainsDb: List<Double> ->
            applyEqualizerSettings { state ->
                EqualizerUpdate(
                    enabled = state.enabled,
                    preampDb = preampDb.toFloat(),
                    limiterEnabled = state.limiterEnabled,
                    gainsDb = toEqualizerGains(gainsDb),
                    activePresetId = presetId,
                )
            }
        }

        AsyncFunction("clearEqualizerActivePreset") { presetId: String ->
            applyEqualizerSettings { state ->
                val current = GeneralStorage.getEqualizerConfig().activePresetId
                EqualizerUpdate(
                    enabled = state.enabled,
                    preampDb = state.preampDb,
                    limiterEnabled = state.limiterEnabled,
                    gainsDb = state.copyOfGains(),
                    // 只有仍指向被删除的预设时才清掉，期间切到别的预设则保持不变
                    activePresetId = current.takeIf { it != presetId },
                )
            }
        }

        AsyncFunction("setEqualizerBandGain") { bandIndex: Int, gainDb: Double ->
            if (bandIndex !in 0 until EQ_BAND_COUNT) {
                buildEqualizerSettingsMap()
            } else {
                applyEqualizerSettings { state ->
                    val gains = state.copyOfGains()
                    val requested = sanitizeEqGain(gainDb.toFloat())
                    val unchanged = gains[bandIndex] == requested
                    gains[bandIndex] = requested
                    EqualizerUpdate(
                        enabled = state.enabled,
                        preampDb = state.preampDb,
                        limiterEnabled = state.limiterEnabled,
                        gainsDb = gains,
                        activePresetId =
                            if (unchanged) GeneralStorage.getEqualizerConfig().activePresetId else null,
                    )
                }
            }
        }

        AsyncFunction("setEqualizerPreamp") { preampDb: Double ->
            applyEqualizerSettings { state ->
                val requested = sanitizeEqGain(preampDb.toFloat())
                EqualizerUpdate(
                    enabled = state.enabled,
                    preampDb = requested,
                    limiterEnabled = state.limiterEnabled,
                    gainsDb = state.copyOfGains(),
                    activePresetId =
                        if (state.preampDb == requested) {
                            GeneralStorage.getEqualizerConfig().activePresetId
                        } else {
                            null
                        },
                )
            }
        }

        AsyncFunction("setEqualizerLimiterEnabled") { enabled: Boolean ->
            applyEqualizerSettings { state ->
                EqualizerUpdate(
                    enabled = state.enabled,
                    preampDb = state.preampDb,
                    limiterEnabled = enabled,
                    gainsDb = state.copyOfGains(),
                    activePresetId = GeneralStorage.getEqualizerConfig().activePresetId,
                )
            }
        }

        AsyncFunction("resetEqualizer") {
            applyEqualizerSettings { state ->
                EqualizerUpdate(
                    enabled = state.enabled,
                    preampDb = 0f,
                    limiterEnabled = state.limiterEnabled,
                    gainsDb = FloatArray(EQ_BAND_COUNT),
                    activePresetId = "flat",
                )
            }
        }

        AsyncFunction("getCustomEqualizerPresetsJson") {
            GeneralStorage.getCustomEqualizerPresetsJson()
        }

        AsyncFunction("setCustomEqualizerPresetsJson") { presetsJson: String ->
            synchronized(equalizerLock) {
                GeneralStorage.setCustomEqualizerPresetsJson(presetsJson)
                runCatching { sendEvent("onEqualizerChanged", buildEqualizerSettingsMap()) }
                Unit
            }
        }

        Function("updateSpectrumData") { destination: Float32Array ->
            val size = destination.length
            if (tempBuffer == null || tempBuffer!!.size != size) {
                tempBuffer = FloatArray(size)
            }
            val buffer = tempBuffer!!
            SpectrumAnalyzer.getSpectrumData(buffer)

            val byteBuffer = destination.toDirectBuffer()
            byteBuffer.order(java.nio.ByteOrder.nativeOrder())
            byteBuffer.asFloatBuffer().put(buffer)
        }

        Function("exportData") {
            val playerQueue = synchronized(equalizerLock) { GeneralStorage.exportConfig() }
            val loudness = LoudnessStorage.exportAll()
            val loudnessTruePeak = LoudnessStorage.exportTruePeaks()
            mapOf("playerQueue" to playerQueue, "loudness" to loudness, "loudnessTruePeak" to loudnessTruePeak)
        }

        @Suppress("UNCHECKED_CAST")
        Function("importData") { data: Map<String, Any> ->
            val playerQueue = (data["playerQueue"] as? Map<String, Any>) ?: emptyMap()
            val loudness = (data["loudness"] as? Map<String, Any>) ?: emptyMap()
            synchronized(equalizerLock) {
                GeneralStorage.importConfig(playerQueue)
                runCatching { sendEvent("onEqualizerChanged", buildEqualizerSettingsMap()) }
            }
            loudness.forEach { (key, value) ->
                LoudnessStorage.setLoudnessData(key, (value as Number).toDouble())
            }
            (data["loudnessTruePeak"] as? Map<String, Any>)?.forEach { (key, value) ->
                LoudnessStorage.setTruePeak(key, (value as Number).toDouble())
            }
        }
    }

    private fun getDownloadRecord(download: Download): DownloadTaskRecord {
        val trackJson = if (download.request.data.isNotEmpty()) {
            String(download.request.data)
        } else null

        val record = DownloadTaskRecord().apply {
            id = download.request.id
            state = download.state
            percentDownloaded = download.percentDownloaded
            bytesDownloaded = download.bytesDownloaded
            contentLength = download.contentLength
        }

        if (trackJson != null) {
            try {
                record.track = json.decodeFromString<TrackRecord>(trackJson)
            } catch (e: Exception) {
                NativeLog.warning(
                    LogTags.DOWNLOAD,
                    "download.track.parse_failed",
                    mapOf(
                        "download.id" to download.request.id,
                    ),
                    e,
                )
            }
        }
        return record
    }

    private fun getDownloadEventPayload(download: Download): Map<String, Any> {
        val record = getDownloadRecord(download)
        return mutableMapOf<String, Any>(
            "id" to record.id,
            "state" to record.state,
            "percentDownloaded" to record.percentDownloaded,
            "bytesDownloaded" to record.bytesDownloaded,
            "contentLength" to record.contentLength,
        ).apply {
            record.track?.let { put("track", it) }
        }
    }

    private val downloadListener = object : DownloadManager.Listener {
        override fun onDownloadChanged(
            downloadManager: DownloadManager,
            download: Download,
            finalException: Exception?
        ) {
            logDownloadChange(download, finalException)
            sendEvent("onDownloadUpdated", getDownloadEventPayload(download))
            updateDownloadProgressRunnerState()

            // 歌曲下载完成后，异步下载封面
            if (download.state == Download.STATE_COMPLETED && download.request.data.isNotEmpty()) {
                // 封面下载只需能访问文件系统的 Context，使用 OnCreate 时缓存的
                // applicationContext，避免 reactContext 为 null 时封面静默跳过。
                val context = cachedAppContext ?: appContext.reactContext ?: return
                try {
                    val track = json.decodeFromString<TrackRecord>(
                        String(download.request.data)
                    )
                    val artwork = track.artwork
                    if (!artwork.isNullOrEmpty()) {
                        ioScope.launch {
                            CoverDownloadManager.downloadCover(context, download.request.id, artwork)
                        }
                    }
                } catch (e: Exception) {
                    NativeLog.warning(
                        LogTags.COVER,
                        "cover.download.trigger_failed",
                        mapOf(
                            "download.id" to download.request.id,
                        ),
                        e,
                    )
                }
            }
        }

        override fun onDownloadRemoved(downloadManager: DownloadManager, download: Download) {
            NativeLog.info(LogTags.DOWNLOAD, "download.removed", mapOf("download.id" to download.request.id))
        }
    }

    /** 下载进度不在这里打：onDownloadChanged 只在状态变化时回调，进度由轮询发给 JS */
    private fun logDownloadChange(download: Download, finalException: Exception?) {
        val state = when (download.state) {
            Download.STATE_QUEUED -> "QUEUED"
            Download.STATE_STOPPED -> "STOPPED"
            Download.STATE_DOWNLOADING -> "DOWNLOADING"
            Download.STATE_COMPLETED -> "COMPLETED"
            Download.STATE_FAILED -> "FAILED"
            Download.STATE_REMOVING -> "REMOVING"
            Download.STATE_RESTARTING -> "RESTARTING"
            else -> download.state.toString()
        }
        if (download.state == Download.STATE_FAILED) {
            NativeLog.error(
                LogTags.DOWNLOAD,
                "download.state.failed",
                mapOf(
                    "download.id" to download.request.id,
                    "download.state" to state,
                    "download.bytes_downloaded" to download.bytesDownloaded,
                    "download.content_length_bytes" to download.contentLength,
                    "download.stop_reason" to download.stopReason,
                    "download.failure_reason" to download.failureReason,
                ),
                finalException,
            )
        } else {
            NativeLog.info(
                LogTags.DOWNLOAD,
                "download.state.changed",
                mapOf(
                    "download.id" to download.request.id,
                    "download.state" to state,
                    "download.bytes_downloaded" to download.bytesDownloaded,
                    "download.content_length_bytes" to download.contentLength,
                    "download.stop_reason" to download.stopReason,
                ),
            )
        }
    }

    private val downloadProgressRunnable = object : Runnable {
        override fun run() {
            val manager = downloadManager ?: return
            if (manager.currentDownloads.isNotEmpty()) {
                for (download in manager.currentDownloads) {
                    if (download.state == Download.STATE_DOWNLOADING) {
                        sendEvent("onDownloadUpdated", getDownloadEventPayload(download))
                    }
                }
                mainHandler.postDelayed(this, 500)
            }
        }
    }

    private fun updateDownloadProgressRunnerState() {
        mainHandler.removeCallbacks(downloadProgressRunnable)
        val manager = downloadManager ?: return

        val hasActiveDownloads =
            manager.currentDownloads.any { it.state == Download.STATE_DOWNLOADING }

        if (hasActiveDownloads) {
            mainHandler.post(downloadProgressRunnable)
        }
    }

    private fun sendPositionUpdate(p: Player) {
        val durationMs = p.playbackDurationMs
        sendEvent(
            "onPositionUpdate", mapOf(
                "position" to p.currentPosition / 1000.0,
                "duration" to if (durationMs == C.TIME_UNSET) 0.0 else durationMs / 1000.0,
                "buffered" to p.bufferedPosition / 1000.0
            )
        )
    }

    private val progressSendEventRunnable = object : Runnable {
        override fun run() {
            val p = player ?: return
            if (p.isPlaying) sendPositionUpdate(p)

            mainHandler.postDelayed(this, 200)
        }
    }

    private fun updateProgressRunnerState() {
        val p = player
        // 如果正在播放且状态是 READY，则开始轮询
        if (p != null && p.isPlaying && p.playbackState == Player.STATE_READY) {
            mainHandler.removeCallbacks(progressSendEventRunnable)
            if (isAppInForeground) {
                mainHandler.post(progressSendEventRunnable)
            }
        } else {
            mainHandler.removeCallbacks(progressSendEventRunnable)
        }
    }

    private fun mediaItemToTrackRecord(item: MediaItem): TrackRecord {
        val extras = item.mediaMetadata.extras
        val trackJson = extras?.getString("track_json")

        if (trackJson != null) {
            try {
                return json.decodeFromString(trackJson)
            } catch (e: Exception) {
                NativeLog.warning(LogTags.PLAYER, "player.track.parse_failed", mapOf("track.id" to item.mediaId), e)
            }
        }

        val track = TrackRecord()
        track.id = item.mediaId
        item.segmentDurationMs?.let {
            track.startMs = item.clippingConfiguration.startPositionMs
            track.endMs = item.clippingConfiguration.endPositionMs
            track.duration = it / 1000.0
        }
        track.url = item.localConfiguration?.uri?.toString() ?: ""
        track.title = item.mediaMetadata.title?.toString()
        track.artist = item.mediaMetadata.artist?.toString()
        track.artwork = item.mediaMetadata.artworkUri?.toString()

        return track
    }

    private fun ensurePlayer() {
        val service = OrpheusMusicService.instance
            ?: throw ControllerNotInitializedException()
        val servicePlayer = service.ensurePlayer()
        if (this.player !== servicePlayer) {
            this.player?.removeListener(playerListener)
            this.player = servicePlayer
            servicePlayer.addListener(playerListener)
        }
    }

    private fun prepareIfIdle(player: Player) {
        if (player.playbackState == Player.STATE_IDLE && player.mediaItemCount > 0) {
            player.prepare()
        }
    }

    private fun buildControllerFuture(context: Context): ListenableFuture<MediaController> {
        val sessionToken = SessionToken(
            context,
            ComponentName(context, OrpheusMusicService::class.java)
        )
        return MediaController.Builder(context, sessionToken)
            .setApplicationLooper(Looper.getMainLooper()).buildAsync()
    }

    /**
     * 连接失败的 future 会一直保持失败，之后每次调用都会被拒绝。
     * 失败时重建一次连接，让后续调用有机会恢复。
     */
    private suspend fun awaitController() {
        val future = controllerFuture ?: throw ControllerNotInitializedException()
        try {
            awaitControllerFuture(future)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            val context = cachedAppContext ?: throw e
            val retryFuture = synchronized(this) {
                val current = controllerFuture
                if (current === future) {
                    NativeLog.warning(LogTags.SERVICE, "player.controller.reconnect", emptyMap(), e)
                    MediaController.releaseFuture(future)
                    buildControllerFuture(context).also { controllerFuture = it }
                } else {
                    current ?: throw e
                }
            }
            try {
                awaitControllerFuture(retryFuture)
            } catch (retryError: Exception) {
                if (retryError !is CancellationException) notifyControllerConnectFailed(retryError)
                throw retryError
            }
        }
    }

    /** 重连也失败时播放器已不可用，只通知 JS 一次，由 JS 提示用户 */
    private fun notifyControllerConnectFailed(error: Exception) {
        if (controllerConnectFailureNotified) return
        controllerConnectFailureNotified = true
        NativeLog.error(LogTags.SERVICE, "player.controller.connect_failed", emptyMap(), error)
        sendEvent("onControllerConnectFailed", mapOf("message" to (error.message ?: error.javaClass.name)))
    }

    private suspend fun awaitControllerFuture(future: ListenableFuture<MediaController>) {
        suspendCancellableCoroutine<Unit> { continuation ->
            future.addListener({
                try {
                    future.get()
                    if (continuation.isActive) continuation.resume(Unit)
                } catch (error: Exception) {
                    if (continuation.isActive) {
                        continuation.resumeWithException(error.cause ?: error)
                    }
                }
            }, MoreExecutors.directExecutor())
        }
    }

    private suspend fun addTracksToEnd(tracks: List<TrackRecord>, startFromId: String?, clearQueue: Boolean?) {
        val context = appContext.reactContext
        val mediaItems = tracks.map { track ->
            track.toMediaItem(context)
        }
        withServiceAndPlayerOnMainThread { service, currentPlayer ->
            if (clearQueue == true) {
                // 替换队列前先保存旧音频断点
                service.saveCurrentResumeRecord()
                currentPlayer.clearMediaItems()
            }
            val initialSize = currentPlayer.mediaItemCount
            val requestedIndex = tracks.indexOfFirst { it.id == startFromId }
            // addMediaItems/seekTo/prepare 都可能触发加载，不能等 playWhenReady 回调才创建父 span。
            if (!startFromId.isNullOrEmpty() && requestedIndex != -1) {
                val item = mediaItems[requestedIndex]
                PlaybackTracer.onPlaybackRequested(
                    item.mediaId, item.localConfiguration?.uri?.toString(), "SEEK",
                )
            }
            currentPlayer.addMediaItems(mediaItems)

            if (!startFromId.isNullOrEmpty()) {
                val relativeIndex = requestedIndex

                if (relativeIndex != -1) {
                    val targetIndex = initialSize + relativeIndex

                    currentPlayer.seekTo(targetIndex, C.TIME_UNSET)
                    currentPlayer.prepare()
                    currentPlayer.play()

                    return@withServiceAndPlayerOnMainThread
                }
            }

            if (currentPlayer.playbackState == Player.STATE_IDLE) {
                currentPlayer.prepare()
            }
        }
    }

    /** 随机播放开启时按随机遍历顺序返回，让 UI 看到实际接下来会播放的顺序 */
    private suspend fun getQueueItemsInPlayOrder(): List<MediaItem> =
        withServiceAndPlayerOnMainThread { service, currentPlayer ->
            val traversal = if (service.shuffleManager.isEnabled) {
                service.shuffleManager.getTraversalOrder()
            } else {
                null
            }

            if (traversal != null) {
                traversal.map { physicalIdx -> currentPlayer.getMediaItemAt(physicalIdx) }
            } else {
                List(currentPlayer.mediaItemCount) { index -> currentPlayer.getMediaItemAt(index) }
            }
        }

    private suspend fun <T> withPlayerOnMainThread(block: (Player) -> T): T {
        awaitController()
        return withContext(Dispatchers.Main.immediate) {
            ensurePlayer()
            val currentPlayer = player ?: throw ControllerNotInitializedException()
            block(currentPlayer)
        }
    }

    private suspend fun <T> withServiceAndPlayerOnMainThread(block: (OrpheusMusicService, Player) -> T): T {
        awaitController()
        return withContext(Dispatchers.Main.immediate) {
            ensurePlayer()
            val service = OrpheusMusicService.instance ?: throw ControllerNotInitializedException()
            val currentPlayer = player ?: throw ControllerNotInitializedException()
            block(service, currentPlayer)
        }
    }

    private suspend fun <T> withServiceOnMainThread(block: (OrpheusMusicService?) -> T): T =
        withContext(Dispatchers.Main.immediate) {
            block(OrpheusMusicService.instance)
        }

    private suspend fun submitLyricsInternal(
        lyricsJson: String,
        consumers: Set<LyricsConsumer>,
    ) {
        try {
            val data = json.decodeFromString<expo.modules.orpheus.model.LyricsData>(lyricsJson)
            withServiceOnMainThread { service ->
                service?.lyricsManager?.submitLyrics(data, consumers)
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            NativeLog.error(
                LogTags.LYRICS,
                "lyrics.submit.failed",
                mapOf(
                    "lyrics.consumers" to consumers.joinToString(),
                ),
                e,
            )
        }
    }

    private fun resolveLyricsConsumers(consumerIds: List<String>): Set<LyricsConsumer> {
        if (consumerIds.isEmpty()) return LyricsConsumer.all()

        val resolved = consumerIds.mapNotNull { LyricsConsumer.fromIdentifier(it) }.toSet()
        if (resolved.isEmpty()) {
            NativeLog.warning(
                LogTags.LYRICS,
                "lyrics.consumers.empty",
                mapOf(
                    "lyrics.consumers" to consumerIds.joinToString(),
                ),
            )
        }
        return resolved
    }
}
