package expo.modules.orpheus.service

import expo.modules.bbplayernative.telemetry.NativeLog

import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.os.Handler
import android.os.SystemClock
import androidx.annotation.OptIn
import androidx.core.net.toUri
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.Format
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.Player
import androidx.media3.common.Timeline
import androidx.media3.common.util.UnstableApi
import androidx.media3.decoder.ffmpeg.FfmpegAudioRenderer
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.DefaultRenderersFactory
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.Renderer
import androidx.media3.exoplayer.audio.AudioRendererEventListener
import androidx.media3.exoplayer.audio.AudioOutputProvider
import androidx.media3.exoplayer.audio.AudioSink
import androidx.media3.exoplayer.audio.OrpheusDefaultAudioSink
import androidx.media3.exoplayer.mediacodec.MediaCodecSelector
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.exoplayer.source.MediaSource
import androidx.media3.exoplayer.source.WrappingMediaSource
import androidx.media3.session.CommandButton
import androidx.media3.session.DefaultMediaNotificationProvider
import androidx.media3.session.MediaLibraryService
import androidx.media3.session.MediaSession
import androidx.media3.session.SessionCommand
import androidx.media3.session.SessionResult
import com.google.common.collect.ImmutableList
import com.google.common.util.concurrent.Futures
import com.google.common.util.concurrent.ListenableFuture
import expo.modules.orpheus.PreviewPlayer
import expo.modules.orpheus.R
import expo.modules.orpheus.manager.AudioDebugTracker
import expo.modules.orpheus.manager.AudioQualityInfo
import expo.modules.orpheus.manager.AudioQualityStore
import expo.modules.orpheus.manager.DolbySupport
import expo.modules.orpheus.manager.DownloadQualityStore
import expo.modules.orpheus.manager.EqualizerAudioProcessor
import expo.modules.orpheus.manager.EqualizerConfigHolder
import expo.modules.orpheus.manager.FloatingLyricsManager
import expo.modules.orpheus.manager.LyricsConsumer
import expo.modules.orpheus.manager.LyriconBackend
import expo.modules.orpheus.manager.MeizuStatusBarLyricsBackend
import expo.modules.orpheus.manager.FfmpegFirstMediaCodecAudioRenderer
import expo.modules.orpheus.manager.LoudnessStreamTracker
import expo.modules.orpheus.manager.LoudnessTrackingRenderer
import expo.modules.orpheus.manager.PcmProcessingAudioSink
import expo.modules.orpheus.manager.SpectrumCaptureAudioSink
import expo.modules.orpheus.manager.SpeedAudioProcessorChain
import expo.modules.orpheus.manager.StatusBarLyricsManager
import expo.modules.orpheus.manager.SuperLyricBackend
import expo.modules.orpheus.manager.UnifiedLyricsManager
import expo.modules.orpheus.mixer.OrpheusMixer
import expo.modules.orpheus.mixer.AnalysisOutputProvider
import expo.modules.orpheus.mixer.PcmConsumer
import expo.modules.orpheus.model.LyricsData
import expo.modules.orpheus.model.LyricsLine
import expo.modules.orpheus.model.TrackRecord
import expo.modules.orpheus.telemetry.LogTags
import expo.modules.orpheus.telemetry.OrpheusTelemetry
import expo.modules.orpheus.telemetry.PlaybackTracer
import expo.modules.orpheus.util.CustomCommands
import expo.modules.orpheus.util.DownloadUtil
import expo.modules.orpheus.util.GeneralStorage
import expo.modules.orpheus.util.GlideBitmapLoader
import expo.modules.orpheus.util.LoudnessStorage
import expo.modules.orpheus.util.SleepTimeController
import expo.modules.orpheus.util.TrackResumeStorage
import expo.modules.orpheus.util.boundPositionMs
import expo.modules.orpheus.util.isSegment
import expo.modules.orpheus.util.playbackKey
import expo.modules.orpheus.util.segmentDurationMs
import expo.modules.orpheus.util.toMediaItem
import kotlinx.serialization.decodeFromString
import kotlinx.serialization.json.Json
import java.util.concurrent.CopyOnWriteArrayList

class OrpheusMusicService : MediaLibraryService() {

    var player: ExoPlayer? = null

    /** 音频调试页的数据来源，随 player 一起重建 */
    var audioDebugTracker: AudioDebugTracker? = null
        private set
    private var mediaSession: MediaLibrarySession? = null

    @Volatile
    private var sleepTimerManager: SleepTimeController? = null
    private val loudnessTracker = LoudnessStreamTracker()

    /** 主播放器和 crossfade 辅助播放器共用的混音器，随 player 一起重建 */
    private var mixer: OrpheusMixer? = null
    private var crossfadeController: CrossfadeController? = null
    private val positionEstimator = PositionEstimator()

    lateinit var floatingLyricsManager: FloatingLyricsManager
    lateinit var statusBarLyricsManager: StatusBarLyricsManager
    private val serviceHandler = android.os.Handler(android.os.Looper.getMainLooper())

    private var lastTrackFinishedAt: Long = 0

    /**
     * 队列最后一首自然播完（STATE_ENDED）时已经补发过 onTrackFinished 的音频。
     * 之后切走它时不能再发一次，否则会多出一条播放记录；重新开始播放时清空
     */
    private var finishedAtQueueEndKey: String? = null
    private val durationCache = mutableMapOf<String, Long>()
    lateinit var shuffleManager: ShuffleManager
    lateinit var lyricsManager: UnifiedLyricsManager
    private var currentPlaybackKey: String? = null
    var replacingTracks = false
        private set
    private val json = Json { ignoreUnknownKeys = true }

    private val lyricsUpdateRunnable = object : Runnable {
        override fun run() {
            player?.let { p ->
                if (p.isPlaying) {
                    val positionMs = samplePositionMs()
                    val seconds = positionMs / 1000.0
                    lyricsManager.updateTime(seconds)
                }
            }
            // 没有任何歌词输出（桌面/状态栏/车机）时降频，减少后台唤醒；
            // 仍保留低频轮询，这样任一输出被打开后 1 秒内就会恢复正常刷新
            val interval = if (lyricsManager.hasActiveConsumers()) 200L else 1000L
            serviceHandler.postDelayed(this, interval)
        }
    }

    /**
     * 平滑后的播放位置。ExoPlayer 的 currentPosition 是台阶式刷新的（本机约 280ms 一级），
     * 逐字歌词这类需要亚 200ms 精度的消费方要用这个，而不是直接读 currentPosition。
     * 只能在主线程调用（ExoPlayer 绑定在主线程 Looper 上）。
     */
    fun samplePositionMs(): Long {
        val p = player ?: return 0
        val position = positionEstimator.sample(
            rawMs = p.currentPosition,
            playing = p.isPlaying,
            speed = p.playbackParameters.speed,
            mediaIndex = p.currentMediaItemIndex,
        )
        return p.currentMediaItem?.boundPositionMs(position) ?: position
    }

    /** 读取并清除「发生过 seek / 切歌」的标记 */
    fun consumePositionSeek(): Boolean = positionEstimator.consumeSeek()

    /**
     * 播放中每 5 秒保存一次逐首断点。突然终止时依靠最近一次周期保存恢复。
     */
    private val resumeSaveRunnable = object : Runnable {
        override fun run() {
            saveCurrentResumeRecord()
            serviceHandler.postDelayed(this, RESUME_SAVE_INTERVAL_MS)
        }
    }

    companion object {
        private const val RESUME_SAVE_INTERVAL_MS = 5000L
        private const val STREAM_MISMATCH_RECOVERY_COOLDOWN_MS = 60_000L

        /** 分析播放器缓冲比分析窗口多留的余量 */
        private const val ANALYSIS_BUFFER_MARGIN_MS = 15_000

        /** 关掉后每个 sink 各自用一个 AudioTrack，和接入混音器之前完全一样，出问题时用来对比 */
        private const val USE_MIXER = true

        private val MUSIC_AUDIO_ATTRIBUTES = AudioAttributes.Builder()
            .setUsage(C.USAGE_MEDIA)
            .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
            .build()

        private inline fun <reified T : Throwable> Throwable.hasCause(): Boolean =
            generateSequence(this) { it.cause }.take(16).any { it is T }

        var instance: OrpheusMusicService? = null
            private set(value) {
                field = value
                if (value != null) {
                    listeners.forEach { it(value) }
                }
            }

        private val listeners = CopyOnWriteArrayList<(OrpheusMusicService) -> Unit>()

        fun addOnServiceReadyListener(listener: (OrpheusMusicService) -> Unit) {
            instance?.let { listener(it) }
            listeners.add(listener)
        }

        fun removeOnServiceReadyListener(listener: (OrpheusMusicService) -> Unit) {
            listeners.remove(listener)
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        super.onStartCommand(intent, flags, startId)
        return START_STICKY
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        val player = mediaSession?.player
        if (player == null || !player.playWhenReady || player.mediaItemCount == 0) {
            NativeLog.info(LogTags.SERVICE, "player.service.task_removed")
            stopSelf()
        }
        super.onTaskRemoved(rootIntent)
    }

    override fun onUpdateNotification(session: MediaSession, startInForegroundRequired: Boolean) {
        super.onUpdateNotification(session, true)
    }

    /** Update presentation metadata without changing the source, position, or saved track artwork. */
    fun refreshArtworkMetadata() {
        val p = player ?: return
        for (index in 0 until p.mediaItemCount) {
            val item = p.getMediaItemAt(index)
            val trackJson = item.mediaMetadata.extras?.getString("track_json") ?: continue
            val track = try {
                json.decodeFromString<TrackRecord>(trackJson)
            } catch (e: Exception) {
                NativeLog.warning(LogTags.SERVICE, "cover.track.parse_failed", mapOf("track.id" to item.mediaId), e)
                continue
            }
            val artworkUri = track.toMediaItem(this).mediaMetadata.artworkUri
            if (item.mediaMetadata.artworkUri == artworkUri && item.mediaMetadata.artworkData == null) continue
            val metadata = item.mediaMetadata.buildUpon()
                .setArtworkUri(artworkUri)
                .setArtworkData(null)
                .build()
            p.replaceMediaItem(index, item.buildUpon().setMediaMetadata(metadata).build())
        }
    }

    @OptIn(UnstableApi::class)
    override fun onCreate() {
        super.onCreate()
        instance = this
        NativeLog.info(LogTags.SERVICE, "player.service.created")

        GeneralStorage.initialize(this)
        TransitionPlanner.allowIntroSkip = GeneralStorage.isAutoMixIntroSkipEnabled()
        GeneralStorage.restoreEqualizerConfigToHolder()
        AudioQualityStore.init(applicationContext)
        DownloadQualityStore.init(applicationContext)
        DolbySupport.init(applicationContext)
        LoudnessStorage.initialize(this)
        TrackResumeStorage.initialize(this)

        setMediaNotificationProvider(ForegroundSafeNotificationProvider(object : DefaultMediaNotificationProvider(this) {
            override fun getMediaButtons(
                session: MediaSession,
                playerCommands: Player.Commands,
                customLayout: ImmutableList<CommandButton>,
                showPlaying: Boolean
            ): ImmutableList<CommandButton> {
                val builder = ImmutableList.builder<CommandButton>()
                val player = session.player

                // Previous
                builder.add(
                    CommandButton.Builder(CommandButton.ICON_UNDEFINED)
                        .setPlayerCommand(Player.COMMAND_SEEK_TO_PREVIOUS)
                        .setCustomIconResId(R.drawable.outline_skip_previous_24)
                        .setDisplayName("Previous")
                        .setEnabled(playerCommands.contains(Player.COMMAND_SEEK_TO_PREVIOUS))
                        .build()
                )

                // Play/Pause
                if (showPlaying) {
                    builder.add(
                        CommandButton.Builder(CommandButton.ICON_UNDEFINED)
                            .setPlayerCommand(Player.COMMAND_PLAY_PAUSE)
                            .setCustomIconResId(R.drawable.outline_pause_24)
                            .setDisplayName("Pause")
                            .setEnabled(playerCommands.contains(Player.COMMAND_PLAY_PAUSE))
                            .build()
                    )
                } else {
                    builder.add(
                        CommandButton.Builder(CommandButton.ICON_UNDEFINED)
                            .setPlayerCommand(Player.COMMAND_PLAY_PAUSE)
                            .setCustomIconResId(R.drawable.outline_play_arrow_24)
                            .setDisplayName("Play")
                            .setEnabled(playerCommands.contains(Player.COMMAND_PLAY_PAUSE))
                            .build()
                    )
                }

                // Next
                builder.add(
                    CommandButton.Builder(CommandButton.ICON_UNDEFINED)
                        .setPlayerCommand(Player.COMMAND_SEEK_TO_NEXT)
                        .setCustomIconResId(R.drawable.outline_skip_next_24)
                        .setDisplayName("Next")
                        .setEnabled(playerCommands.contains(Player.COMMAND_SEEK_TO_NEXT))
                        .build()
                )

                // Repeat Mode Toggle
                val repeatIcon = when (player.repeatMode) {
                    Player.REPEAT_MODE_ONE -> R.drawable.outline_repeat_one_24
                    Player.REPEAT_MODE_ALL -> R.drawable.outline_repeat_24
                    else -> R.drawable.outline_repeat_off_24
                }

                builder.add(
                    CommandButton.Builder(CommandButton.ICON_UNDEFINED)
                        .setSessionCommand(
                            SessionCommand(
                                CustomCommands.CMD_TOGGLE_REPEAT_MODE,
                                Bundle.EMPTY
                            )
                        )
                        .setCustomIconResId(repeatIcon)
                        .setDisplayName("Repeat Mode")
                        .setEnabled(true)
                        .build()
                )

                return builder.build()
            }
        }))

        initializePlayer()
    }

    /**
     * 创建/重建 ExoPlayer、MediaSession 及相关组件。
     * 可多次调用，每次调用前应确保旧 player 已释放或为 null。
     */
    @OptIn(UnstableApi::class)
    private fun initializePlayer() {
        // Route file/content URIs to the platform reader, leaving orpheus:// and HTTP
        // to the existing resolver and shared download cache.
        val dataSourceFactory = androidx.media3.datasource.DefaultDataSource.Factory(
            this, DownloadUtil.getPlayerDataSourceFactory(this)
        )

        val sources = DefaultMediaSourceFactory(this).setDataSourceFactory(dataSourceFactory)
        // Media3 1.9 的 ProgressiveMediaSource 只比较 URI 等字段，整曲改成同 URL
        // 的片段时会误走元数据更新，必须让播放器重新创建带裁剪的源。
        val mediaSourceFactory = object : MediaSource.Factory by sources {
            override fun createMediaSource(mediaItem: MediaItem): MediaSource =
                object : WrappingMediaSource(sources.createMediaSource(mediaItem)) {
                    override fun canUpdateMediaItem(newItem: MediaItem): Boolean =
                        mediaItem.clippingConfiguration == newItem.clippingConfiguration &&
                            super.canUpdateMediaItem(newItem)
                }
        }

        // 功耗测量用的开关，只在创建播放器时读取
        val testForceMediaCodec = GeneralStorage.isTestForceMediaCodec()
        NativeLog.info(
            LogTags.SERVICE,
            "player.initialize.started",
            mapOf(
                "audio.ffmpeg_available" to androidx.media3.decoder.ffmpeg.FfmpegLibrary.isAvailable(),
                "audio.force_media_codec" to testForceMediaCodec,
            ),
        )
        OrpheusTelemetry.update(
            "ffmpegAvailable" to androidx.media3.decoder.ffmpeg.FfmpegLibrary.isAvailable(),
            "testForceMediaCodec" to testForceMediaCodec.takeIf { it },
        )

        // 所有 sink 的 PCM 都混到同一个 AudioTrack（见 OrpheusMixer），crossfade 时辅助播放器也混进来
        val mixer = if (USE_MIXER) OrpheusMixer(this) else null
        mixer?.bypass = GeneralStorage.isMixerBypassed()
        this.mixer = mixer
        val renderersFactory = buildRenderersFactory(
            mixer?.let { m -> { m.createDeckProvider(OrpheusMixer.DeckRole.MAIN) } },
            loudnessTracker,
            testForceMediaCodec,
            captureSpectrum = true,
            fullTrackTap = true,
        )

        player = ExoPlayer.Builder(this, renderersFactory)
            // 按渲染器实际需要安排 doSomeWork，而不是固定每 10ms 唤醒一次
            .experimentalSetDynamicSchedulingEnabled(true)
            .setMediaSourceFactory(mediaSourceFactory)
            .setAudioAttributes(MUSIC_AUDIO_ATTRIBUTES, true)
            .setHandleAudioBecomingNoisy(true)
            .build()

        audioDebugTracker = AudioDebugTracker().also { tracker ->
            tracker.onAudioFormatChangedListener = ::onAudioFormatChanged
            player?.addAnalyticsListener(tracker)
        }

        shuffleManager = ShuffleManager { player }

        floatingLyricsManager = FloatingLyricsManager(this, player)
        floatingLyricsManager.onClearLyricsRequested = { trackId ->
            lyricEventListeners.forEach { it.onLyricCleared(trackId) }
            sendRequestClearLyricsEvent(trackId)
        }
        if (GeneralStorage.isDesktopLyricsShown()) {
            serviceHandler.post { floatingLyricsManager.show() }
        }

        statusBarLyricsManager = StatusBarLyricsManager(this)
        statusBarLyricsManager.backend = createStatusBarBackend(GeneralStorage.getStatusBarLyricsProvider())
        statusBarLyricsManager.enabled = GeneralStorage.isStatusBarLyricsEnabled()
        lyricsManager = UnifiedLyricsManager(
            floatingLyricsManager = floatingLyricsManager,
            statusBarLyricsManager = statusBarLyricsManager,
            currentPlaybackSeconds = { player?.let { samplePositionMs() / 1000.0 } },
            onCarLyricsChanged = ::updateCurrentMetadata,
        )

        setupListeners()
        AudioQualityStore.removeListener(audioQualityStoreListener)
        AudioQualityStore.addListener(audioQualityStoreListener)

        var launchIntent = packageManager.getLaunchIntentForPackage(packageName)

        if (launchIntent == null) {
            launchIntent = Intent().apply {
                setClassName(packageName, "$packageName.MainActivity")
            }
        }

        launchIntent.apply {
            action = Intent.ACTION_VIEW
            data = "orpheus://player".toUri()
            addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        }

        val contentIntent = launchIntent.let {
            PendingIntent.getActivity(
                this,
                0,
                it,
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
            )
        }

        mediaSession = MediaLibrarySession.Builder(this, player!!, callback)
            .setId("OrpheusSession")
            .setSessionActivity(contentIntent)
            .setBitmapLoader(GlideBitmapLoader(this))
            .build()

        restorePlayerState(GeneralStorage.isRestoreEnabled())
        sleepTimerManager = SleepTimeController(
            player!!,
            onExpired = { PreviewPlayer.onSleepTimerExpired() },
            onWaitForTrackEnd = { crossfadeController?.onSleepTimerExpired() }
        )

        crossfadeController?.release()
        crossfadeController = mixer?.let { m ->
            CrossfadeController(
                mainPlayer = player!!,
                mixer = m,
                auxPlayerFactory = { buildAuxPlayer(m, dataSourceFactory, testForceMediaCodec) },
                analyzer = TransitionAnalyzer(
                    playerFactory = { consumer -> buildAnalysisPlayer(consumer, dataSourceFactory, testForceMediaCodec) },
                    modelLoader = { BeatModel.load(this) },
                    vocalLoader = { VocalModel.load(this) },
                    store = analysisStore,
                ).also { transitionAnalyzer = it },
                sleepTimerStopAt = { sleepTimerManager?.getStopTimeMs() },
                onEvent = { name, body -> transitionEventListeners.forEach { it(name, body) } },
                history = transitionHistory,
                autoMix = autoMixScorer,
            )
        }
    }

    /** 学习型 AutoMix 模型，加载失败时为 null，过渡继续走旧规则 */
    private val autoMixScorer: AutoMixScorer? by lazy { AutoMixModel.load(this) }
    internal val autoMixGeneration: Int? get() = autoMixScorer?.generation

    /** 过渡计划的变化（主线程回调），事件名见 [CrossfadeController] */
    private val transitionEventListeners = CopyOnWriteArrayList<(String, Map<String, Any?>) -> Unit>()

    fun addTransitionEventListener(listener: (String, Map<String, Any?>) -> Unit) {
        transitionEventListeners.add(listener)
    }

    fun removeTransitionEventListener(listener: (String, Map<String, Any?>) -> Unit) {
        transitionEventListeners.remove(listener)
    }

    /** 过渡历史（调试页用） */
    val transitionHistory by lazy { TransitionHistory(applicationContext) }

    private var analysisStoreInstance: AnalysisStore? = null

    /** 分析结果的磁盘缓存 */
    val analysisStore: AnalysisStore
        get() = analysisStoreInstance ?: AnalysisStore(applicationContext).also { analysisStoreInstance = it }

    private var transitionAnalyzer: TransitionAnalyzer? = null

    private var fullTrackAnalyzerInstance: FullTrackAnalyzer? = null

    /** 正常播放时顺带做的全曲分析（见 [FullTrackAnalyzer]） */
    @OptIn(UnstableApi::class)
    private val fullTrackAnalyzer: FullTrackAnalyzer
        get() = fullTrackAnalyzerInstance ?: FullTrackAnalyzer(
                analysisStore,
                effnetLoader = { VocalModel.load(this, threads = 1) },
                beatLoader = { BeatModel.load(this, threads = 1) },
            ).also { fullTrackAnalyzerInstance = it }

    /** 清掉内存里的分析结果（主线程）；磁盘那份另外调 [AnalysisStore.clear] */
    fun clearAnalysisResults() {
        transitionAnalyzer?.clearResults()
    }

    val transitionInfo: Map<String, Any?>
        get() = crossfadeController?.transitionInfo ?: mapOf("phase" to "idle")

    fun setTransitionChoice(choice: String): Boolean = crossfadeController?.setUserChoice(choice) ?: false

    /**
     * 终极 opt-out：开启后主 deck 直接拿系统 AudioTrack，不再经混音器逐帧混音，智能过渡同时停止。
     * 混音器只在 sink 重建音频输出时才会被绕过，所以这里 seek 到当前位置逼它重建一次。
     */
    fun setMixerBypass(enabled: Boolean) {
        serviceHandler.post {
            val m = mixer ?: return@post
            if (m.bypass == enabled) return@post
            m.bypass = enabled
            if (enabled) crossfadeController?.onMixerBypassed()
            NativeLog.info(LogTags.AUDIO, "mixer.opt_out", mapOf("mixer.bypassed" to enabled))
            val p = player
            if (p != null && p.playbackState != Player.STATE_IDLE) p.seekTo(p.currentPosition)
        }
    }

    /**
     * crossfade 时放上一首尾巴的播放器：同样的数据源和音频处理，PCM 进混音器的辅助 deck。
     * 不抢音频焦点、不响应耳机拔出（这些都跟着主播放器走），音频会话和主播放器相同，才能混进同一个 AudioTrack。
     */
    @OptIn(UnstableApi::class)
    private fun buildAuxPlayer(
        mixer: OrpheusMixer,
        dataSourceFactory: androidx.media3.datasource.DataSource.Factory,
        testForceMediaCodec: Boolean,
    ): ExoPlayer {
        val renderersFactory = buildRenderersFactory(
            { mixer.createDeckProvider(OrpheusMixer.DeckRole.AUX) },
            LoudnessStreamTracker(),
            testForceMediaCodec,
            captureSpectrum = false,
            fullTrackTap = true,
        )
        return ExoPlayer.Builder(this, renderersFactory)
            .experimentalSetDynamicSchedulingEnabled(true)
            .setMediaSourceFactory(DefaultMediaSourceFactory(this).setDataSourceFactory(dataSourceFactory))
            .setAudioAttributes(MUSIC_AUDIO_ATTRIBUTES, false)
            .setHandleAudioBecomingNoisy(false)
            .build()
    }

    /**
     * 智能过渡分析上一首结尾、下一首开头用的播放器：同样的解码和音频处理，但输出不出声，
     * 数据收下就算播完（见 AnalysisOutputProvider），所以以解码的速度跑完要分析的那一段。
     */
    @OptIn(UnstableApi::class)
    private fun buildAnalysisPlayer(
        consumer: PcmConsumer,
        dataSourceFactory: androidx.media3.datasource.DataSource.Factory,
        testForceMediaCodec: Boolean,
    ): ExoPlayer {
        val renderersFactory = buildRenderersFactory(
            { AnalysisOutputProvider(this, consumer) },
            LoudnessStreamTracker(),
            testForceMediaCodec,
            captureSpectrum = false,
            cleanPcm = true,
        )
        // 分析播放器一直停在缓冲状态、播放位置不动，解码过的样本也就一直留在缓冲里不释放。默认的缓冲按字节封顶
        // （音频约 13MB），Hi-Res FLAC 这种 2Mbps 以上的流装不下整段结尾窗口，加载停下后只能等超时。
        // 改成按时长保证缓冲，覆盖整段分析窗口
        val windowMs = (TransitionAnalyzer.TAIL_WINDOW_US / 1000).toInt() + ANALYSIS_BUFFER_MARGIN_MS
        val loadControl = DefaultLoadControl.Builder()
            .setBufferDurationsMs(windowMs, windowMs, 2_500, 2_500)
            .setPrioritizeTimeOverSizeThresholds(true)
            .build()
        return ExoPlayer.Builder(this, renderersFactory)
            .setMediaSourceFactory(DefaultMediaSourceFactory(this).setDataSourceFactory(dataSourceFactory))
            .setLoadControl(loadControl)
            .setAudioAttributes(MUSIC_AUDIO_ATTRIBUTES, false)
            .setHandleAudioBecomingNoisy(false)
            .build()
    }

    /**
     * 播放器的渲染器工厂。主播放器和 crossfade 的辅助播放器用同一套解码和音频处理，
     * 只是混音器里的角色不同，辅助播放器也不需要频谱。
     */
    @OptIn(UnstableApi::class)
    private fun buildRenderersFactory(
        /** 每个 sink 的 AudioOutputProvider，null 时用 sink 默认的 AudioTrack */
        outputProviderFactory: (() -> AudioOutputProvider)?,
        loudnessTracker: LoudnessStreamTracker,
        testForceMediaCodec: Boolean,
        captureSpectrum: Boolean,
        /** 不做响度增益、均衡器和限制器（分析用） */
        cleanPcm: Boolean = false,
        /** 处理之前的 PCM 抄给全曲分析 */
        fullTrackTap: Boolean = false,
    ): DefaultRenderersFactory =
        object : DefaultRenderersFactory(this) {
            private var enableFloatOutput = false
            private var enableAudioOutputPlaybackParams = false

            override fun buildAudioSink(
                context: Context,
                enableFloatOutput: Boolean,
                enableAudioOutputPlaybackParams: Boolean
            ): AudioSink? {
                this.enableFloatOutput = enableFloatOutput
                this.enableAudioOutputPlaybackParams = enableAudioOutputPlaybackParams
                // 响度均衡和均衡器在 PcmProcessingAudioSink 里用浮点做，交给里面的 sink 的也是浮点，所以这里要开
                // float 输出，否则会被转回 16 位。原版 DefaultAudioSink 开 float 输出后不做倍速，所以用打过补丁的
                // OrpheusDefaultAudioSink，处理器链里只放做倍速的 Sonic（见 SpeedAudioProcessorChain）
                val builder = OrpheusDefaultAudioSink.Builder(context)
                    .setEnableFloatOutput(true)
                    .setEnableAudioOutputPlaybackParameters(enableAudioOutputPlaybackParams)
                    .setAudioProcessorChain(SpeedAudioProcessorChain())
                if (outputProviderFactory != null) {
                    builder.setAudioOutputProvider(outputProviderFactory())
                }
                val audioSink = builder.build()
                val pcmSink = PcmProcessingAudioSink(
                    audioSink,
                    loudnessTracker,
                    EqualizerAudioProcessor(EqualizerConfigHolder),
                    clean = cleanPcm,
                    // 每个 sink 一个 tap：MediaCodec 和 FFmpeg 渲染器各有自己的 sink
                    tap = if (fullTrackTap) fullTrackAnalyzer.newTap(loudnessTracker) else null,
                )
                // 包一层，让频谱可以直接拿到播放器自己的 PCM
                return if (captureSpectrum) SpectrumCaptureAudioSink(pcmSink) else pcmSink
            }

            override fun buildAudioRenderers(
                context: Context,
                extensionRendererMode: Int,
                mediaCodecSelector: MediaCodecSelector,
                enableDecoderFallback: Boolean,
                audioSink: AudioSink,
                eventHandler: Handler,
                eventListener: AudioRendererEventListener,
                out: ArrayList<Renderer>
            ) {
                // 常见格式由 FFmpeg 在进程内解码，见 FfmpegFirstMediaCodecAudioRenderer
                // 包一层是为了知道每个流属于哪首歌，响度均衡按歌切换增益
                out.add(
                    LoudnessTrackingRenderer(
                        FfmpegFirstMediaCodecAudioRenderer(
                            context,
                            getCodecAdapterFactory(),
                            mediaCodecSelector,
                            enableDecoderFallback,
                            eventHandler,
                            eventListener,
                            audioSink,
                            preferFfmpeg = !testForceMediaCodec,
                        ),
                        loudnessTracker,
                    )
                )
                if (testForceMediaCodec) return
                // FFmpeg 渲染器要用单独的 sink：sink 只保存一个 listener，共用的话后构造的 FFmpeg 渲染器
                // 会顶掉 MediaCodec 渲染器的，MediaCodec 渲染器就收不到 sink 的回调。
                // 两个渲染器同一时间只会启用一个，所以也只会有一个 AudioTrack
                val ffmpegAudioSink = buildAudioSink(context, enableFloatOutput, enableAudioOutputPlaybackParams)!!
                out.add(
                    LoudnessTrackingRenderer(
                        FfmpegAudioRenderer(eventHandler, eventListener, ffmpegAudioSink),
                        loudnessTracker,
                    )
                )
            }
        }.experimentalSetMediaCodecAsyncCryptoFlagEnabled(false)

    /**
     * 检查 player 是否存在，不存在则重建。
     * 供外部（如 ExpoOrpheusModule）调用。
     */
    @OptIn(UnstableApi::class)
    fun ensurePlayer(): ExoPlayer {
        if (player == null) {
            NativeLog.warning(LogTags.SERVICE, "player.initialize.recovering")
            initializePlayer()
        }
        return player!!
    }

    interface AudioQualityEventListener {
        fun onAudioQualityChanged(info: AudioQualityInfo)
    }

    private val audioQualityEventListeners = CopyOnWriteArrayList<AudioQualityEventListener>()

    fun addAudioQualityEventListener(listener: AudioQualityEventListener) {
        audioQualityEventListeners.add(listener)
    }

    fun removeAudioQualityEventListener(listener: AudioQualityEventListener) {
        audioQualityEventListeners.remove(listener)
    }

    private val audioQualityStoreListener: (String, AudioQualityInfo) -> Unit = { uri, info ->
        serviceHandler.post {
            val currentUri = player?.currentMediaItem?.localConfiguration?.uri?.toString()
            if (currentUri == uri && info.preferredQuality == playbackQualityOf(uri)) {
                broadcastAudioQuality(info)
            }
        }
    }

    private fun broadcastAudioQuality(info: AudioQualityInfo) {
        NativeLog.info(
            LogTags.AUDIO,
            "audio.quality.broadcast",
            mapOf(
                "audio.preferred_quality" to info.preferredQuality,
                "audio.actual_kind" to info.actualKind,
                "audio.actual_stream_id" to info.actualStreamId,
                "audio.is_fallback" to info.isFallback,
                "audio.listener_count" to audioQualityEventListeners.size,
            ),
        )
        audioQualityEventListeners.forEach { listener -> listener.onAudioQualityChanged(info) }
    }

    /** 当前播放这首歌实际请求的音质：数据源打开时锁定的那一档，还没打开过则是全局设置 */
    private fun playbackQualityOf(uriString: String): String =
        AudioQualityStore.normalizePreference(
            DownloadUtil.pinnedPlaybackQualityOf(uriString) ?: GeneralStorage.getPreferredAudioQuality()
        )

    /**
     * 解码器拿到新格式，说明这首歌（或切换音质后重新加载的数据）已经开始播放。
     * 命中缓存时不会重新解析 playurl，store 不会再发事件，这里补发一次当前的音质信息，
     * 否则前端切换音质后会一直等不到结果
     */
    private fun onAudioFormatChanged(@Suppress("UNUSED_PARAMETER") format: Format) {
        serviceHandler.post {
            val uri = player?.currentMediaItem?.localConfiguration?.uri ?: return@post
            if (!DownloadUtil.isBilibiliUri(uri)) return@post
            broadcastAudioQuality(currentAudioQualityInfo(uri))
        }
    }

    private fun currentAudioQualityInfo(uri: android.net.Uri): AudioQualityInfo {
        val uriString = uri.toString()
        if (!DownloadUtil.isBilibiliUri(uri)) {
            val preferred = AudioQualityStore.normalizePreference(GeneralStorage.getPreferredAudioQuality())
            return AudioQualityInfo(preferred, AudioQualityStore.KIND_LOCAL, null, null, null, null, false, false)
        }
        // 以这次播放打开数据源时的选择为准：起播后才下载完的歌这次仍在线播放
        val fromDownload = DownloadUtil.pinnedPlaybackSourceIsDownloadOf(uriString)
            ?: DownloadUtil.isFullyCachedInDownloadCache(this, uriString)
        if (fromDownload) {
            // 下载时记下的实际音轨；升级前下好的没有记录，只能从解码格式认出 Hi-Res / 杜比
            DownloadQualityStore.get(DownloadUtil.downloadCacheKeyOf(uriString))?.let { return it }
            val preferred = AudioQualityStore.normalizePreference(GeneralStorage.getPreferredAudioQuality())
            // 下载的歌不受偏好影响，谈不上降级
            inferPlaybackQuality(uri, preferred)?.let { return it.copy(isFallback = false, isFromDownloadCache = true) }
            // AAC 的三档从格式上分不出来，只带上编码，界面显示「已下载 · AAC」
            val codecs = currentInputFormatOf(uri)?.let { it.codecs?.takeIf(String::isNotBlank) ?: it.sampleMimeType }
            return AudioQualityInfo(preferred, AudioQualityStore.KIND_LOCAL, null, codecs, null, null, false, true)
        }
        val preferred = playbackQualityOf(uriString)
        AudioQualityStore.get(uriString, preferred)?.let { return it }
        return inferPlaybackQuality(uri, preferred)
            ?: AudioQualityInfo(preferred, AudioQualityStore.KIND_UNKNOWN, null, null, null, null, false, false)
    }

    private fun currentInputFormatOf(uri: android.net.Uri): Format? {
        val item = player?.currentMediaItem ?: return null
        if (item.localConfiguration?.uri?.toString() != uri.toString()) return null
        // player.audioFormat 在切歌后、新格式到达前仍是上一首的，只认确实属于这首歌的格式
        return audioDebugTracker?.inputFormatOf(item.mediaId)
    }

    private fun inferPlaybackQuality(uri: android.net.Uri, preferredQuality: String): AudioQualityInfo? {
        val format = currentInputFormatOf(uri) ?: return null
        val bitrate = if (format.bitrate > 0) format.bitrate else format.averageBitrate
        return AudioQualityStore.inferFromAudioFormat(preferredQuality, format.sampleMimeType, format.codecs, bitrate)
    }

    fun getCurrentAudioQuality(): Map<String, Any?>? {
        val item = player?.currentMediaItem ?: return null
        val uri = item.localConfiguration?.uri ?: return null
        return currentAudioQualityInfo(uri).toMap()
    }

    /** 正在播放和预加载的下一首的 URI，播放器还持有它们的数据源 */
    fun activePlaybackUris(): Set<String> {
        val player = player ?: return emptySet()
        val next = player.nextMediaItemIndex
        return setOfNotNull(
            player.currentMediaItem?.localConfiguration?.uri?.toString(),
            next.takeIf { it != C.INDEX_UNSET }
                ?.let { player.getMediaItemAt(it).localConfiguration?.uri?.toString() },
        )
    }

    /** 每首歌最近一次因流对不上而自动重载的时间，防止缓存以外的原因导致反复重载 */
    private val streamMismatchRecoveredAt = HashMap<String, Long>()

    /**
     * 这个播放错误会不会被自动恢复：续读时取到的流和已缓存的不一致，重试几次仍然如此，
     * 说明这首歌现在只能拿到另一条流，此时清掉它的播放缓存，从原位置用新的流重新加载
     */
    fun isRecoverableCacheError(error: androidx.media3.common.PlaybackException): Boolean {
        if (!error.hasCause<DownloadUtil.StreamMismatchException>()) return false
        val uri = player?.currentMediaItem?.localConfiguration?.uri?.toString() ?: return false
        return canRecoverFromStreamMismatch(uri)
    }

    /** 只处理在线播放的 B 站音轨：播放下载文件时不会重新取流 */
    private fun canRecoverFromStreamMismatch(uriString: String): Boolean {
        val uri = uriString.toUri()
        if (uri.scheme != "orpheus" || uri.host != "bilibili") return false
        if (DownloadUtil.pinnedPlaybackSourceIsDownloadOf(uriString) == true) return false
        val last = streamMismatchRecoveredAt[uriString] ?: return true
        return SystemClock.elapsedRealtime() - last > STREAM_MISMATCH_RECOVERY_COOLDOWN_MS
    }

    /** null 表示队列中无匹配项，false 表示仅更新了非当前项。 */
    @OptIn(UnstableApi::class)
    fun replaceCurrentTrack(track: TrackRecord): Boolean? {
        val p = player ?: return null
        val matches = (0 until p.mediaItemCount).filter { p.getMediaItemAt(it).mediaId == track.id }
        if (matches.isEmpty()) return null

        val item = track.toMediaItem(this)
        val current = p.currentMediaItemIndex
        val resetCurrent = current in matches
        val order = if (p.shuffleModeEnabled) p.shuffleOrder else null
        if (resetCurrent) {
            // 元数据更新不一定会发生 discontinuity，先用旧项结算这一轮。
            val previous = p.getMediaItemAt(current)
            if (previous.playbackKey != finishedAtQueueEndKey && p.duration > 0) {
                sendTrackFinishedEvent(previous, p.currentPosition, p.duration)
            }
            // 队尾 ENDED 时 playWhenReady 仍可能为 true，编辑后保持停止。
            if (p.playbackState == Player.STATE_ENDED) p.pause()
        }
        replacingTracks = true
        try {
            for (index in matches) p.replaceMediaItem(index, item)
            if (resetCurrent) {
                finishedAtQueueEndKey = null
                currentPlaybackKey = item.playbackKey
                positionEstimator.invalidate()
                p.seekTo(current, 0L)
                TrackResumeStorage.clear(item.playbackKey)
                GeneralStorage.savePosition(current, 0L)
                if (p.playbackState == Player.STATE_IDLE) p.prepare()
            }
            // 替换底层源会让 Media3 重新随机插入该项，恢复原来的遍历顺序。
            if (order != null && p.shuffleOrder !== order) p.shuffleOrder = order
        } finally {
            replacingTracks = false
            saveCurrentQueue()
        }
        return resetCurrent
    }

    /** 清掉当前曲目的播放缓存并从原位置重新加载 */
    private fun recoverFromStreamMismatch(uriString: String, error: Throwable) {
        val player = player ?: return
        if (player.currentMediaItem?.localConfiguration?.uri?.toString() != uriString) return
        if (!canRecoverFromStreamMismatch(uriString)) return
        streamMismatchRecoveredAt[uriString] = SystemClock.elapsedRealtime()
        // 先停掉播放器，释放还持有这个缓存 key 的数据源，再删缓存
        val index = player.currentMediaItemIndex
        val position = player.currentPosition.coerceAtLeast(0L)
        val wasPlaying = player.playWhenReady
        audioDebugTracker?.invalidateInputFormat()
        player.stop()
        val cacheKey = DownloadUtil.purgePlaybackCache(this, uriString)
        NativeLog.warning(
            LogTags.STREAM,
            "stream.cache.mismatch_purged",
            mapOf("stream.cache_key" to cacheKey),
            error,
        )
        player.seekTo(index, position)
        player.prepare()
        if (wasPlaying) player.play()
    }

    @OptIn(UnstableApi::class)
    fun reloadCurrentTrackForQualityChange(): Map<String, Any> {
        val player = player ?: return mapOf("reloaded" to false, "reason" to "no_track")
        val item = player.currentMediaItem ?: return mapOf("reloaded" to false, "reason" to "no_track")
        val uri = item.localConfiguration?.uri ?: return mapOf("reloaded" to false, "reason" to "not_bilibili")
        val uriString = uri.toString()
        if (uri.scheme != "orpheus" || uri.host != "bilibili") {
            return mapOf("reloaded" to false, "reason" to "not_bilibili")
        }
        if (DownloadUtil.isFullyCachedInDownloadCache(this, uriString)) {
            return mapOf("reloaded" to false, "reason" to "downloaded")
        }
        val index = player.currentMediaItemIndex
        val position = player.currentPosition.coerceAtLeast(0L)
        val wasPlaying = player.playWhenReady
        val preferredQuality = AudioQualityStore.normalizePreference(GeneralStorage.getPreferredAudioQuality())
        // stop 会释放所有 MediaPeriod（包括已经预加载的下一首），重新 prepare 时
        // 每首歌都会新建数据源并锁定新的音质；不同音质的 LRU 缓存 key 不同，互不干扰
        // 重新加载后格式回调到达前，tracker 里还是上次加载的格式，不能拿来推断这次的音质
        audioDebugTracker?.invalidateInputFormat()
        player.stop()
        player.seekTo(index, position)
        player.prepare()
        if (wasPlaying) player.play()
        NativeLog.info(
            LogTags.AUDIO,
            "audio.quality.reload",
            mapOf(
                "audio.preferred_quality" to preferredQuality,
                "audio.reload_media_index" to index,
                "audio.reload_position_ms" to position,
                "audio.reload_was_playing" to wasPlaying,
            ),
        )
        OrpheusTelemetry.update("audioQualityReload" to preferredQuality)
        return mapOf("reloaded" to true, "reason" to "reloaded")
    }


    override fun onGetSession(controllerInfo: MediaSession.ControllerInfo): MediaLibrarySession? {
        val session = mediaSession
        if (session == null) {
            // 返回 null 会让控制端收到 "Session rejected the connection request."，记下来便于排查
            NativeLog.warning(
                LogTags.SERVICE,
                "player.service.session_unavailable",
                mapOf("controller.package" to controllerInfo.packageName),
            )
        }
        return session
    }

    override fun onDestroy() {
        NativeLog.info(LogTags.SERVICE, "player.service.destroyed")
        PlaybackTracer.onServiceDestroyed()
        serviceHandler.removeCallbacks(lyricsUpdateRunnable)
        serviceHandler.removeCallbacks(resumeSaveRunnable)
        saveCurrentResumeRecord()
        floatingLyricsManager.hide()
        statusBarLyricsManager.destroy()
        AudioQualityStore.removeListener(audioQualityStoreListener)
        audioDebugTracker?.onAudioFormatChangedListener = null
        instance = null
        sleepTimerManager?.cancel()
        sleepTimerManager = null

        crossfadeController?.release()
        crossfadeController = null
        transitionAnalyzer = null
        // 先把没存的中间结果交给库，再关库
        fullTrackAnalyzerInstance?.release()
        fullTrackAnalyzerInstance = null
        analysisStoreInstance?.close()
        analysisStoreInstance = null
        mediaSession?.run {
            player.release()
            release()
            mediaSession = null
        }
        this.player = null
        mixer = null
        super.onDestroy()
    }

    /**
     * Enable or disable shuffle mode. Delegates to ShuffleManager which uses
     * Media3's built-in shuffleModeEnabled flag for zero-cost queue traversal.
     */
    fun applyShuffleMode(enabled: Boolean) {
        shuffleManager.setShuffleEnabled(enabled)
    }

    fun startSleepTimer(durationMs: Long, finishTrack: Boolean = false) {
        NativeLog.info(LogTags.SERVICE, "player.sleep_timer.started", mapOf("player.duration_ms" to durationMs))
        sleepTimerManager?.start(durationMs, finishTrack)
    }

    fun cancelSleepTimer() {
        NativeLog.info(LogTags.SERVICE, "player.sleep_timer.canceled")
        sleepTimerManager?.cancel()
    }

    fun getSleepTimerState() = sleepTimerManager?.state()

    fun getSleepTimerRemaining(): Long? {
        return sleepTimerManager?.getStopTimeMs()?.takeIf { it > System.currentTimeMillis() }
    }

    var callback: MediaLibrarySession.Callback = @UnstableApi
    object : MediaLibrarySession.Callback {

        @OptIn(UnstableApi::class)
        override fun onConnect(
            session: MediaSession,
            controller: MediaSession.ControllerInfo
        ): MediaSession.ConnectionResult {
            val sessionCommands = MediaSession.ConnectionResult.DEFAULT_SESSION_COMMANDS.buildUpon()
                .add(SessionCommand(CustomCommands.CMD_TOGGLE_REPEAT_MODE, Bundle.EMPTY))
                .build()

            return MediaSession.ConnectionResult.AcceptedResultBuilder(session)
                .setAvailableSessionCommands(sessionCommands)
                .build()
        }

        @OptIn(UnstableApi::class)
        override fun onCustomCommand(
            session: MediaSession,
            controller: MediaSession.ControllerInfo,
            customCommand: SessionCommand,
            args: Bundle
        ): ListenableFuture<SessionResult> {
            if (customCommand.customAction == CustomCommands.CMD_TOGGLE_REPEAT_MODE) {
                val player = session.player
                val newMode = when (player.repeatMode) {
                    Player.REPEAT_MODE_OFF -> Player.REPEAT_MODE_ALL
                    Player.REPEAT_MODE_ALL -> Player.REPEAT_MODE_ONE
                    Player.REPEAT_MODE_ONE -> Player.REPEAT_MODE_OFF
                    else -> Player.REPEAT_MODE_OFF
                }
                player.repeatMode = newMode
                return Futures.immediateFuture(SessionResult(SessionResult.RESULT_SUCCESS))
            }
            return super.onCustomCommand(session, controller, customCommand, args)
        }

        override fun onPlaybackResumption(
            mediaSession: MediaSession,
            controller: MediaSession.ControllerInfo,
            isPlayback: Boolean
        ): ListenableFuture<MediaSession.MediaItemsWithStartPosition> {
            return Futures.immediateFuture(
                MediaSession.MediaItemsWithStartPosition(
                    emptyList(), // 没有媒体项
                    C.INDEX_UNSET, // 索引未定
                    C.TIME_UNSET   // 进度未定
                )
            )
        }
    }

    @OptIn(UnstableApi::class)
    private fun restorePlayerState(restorePosition: Boolean) {
        val player = player ?: return

        val restoredItems = GeneralStorage.restoreQueue(this)

        if (restoredItems.isNotEmpty()) {
            val savedIndex = GeneralStorage.getSavedIndex()
            val savedPosition = GeneralStorage.getSavedPosition()
            val savedShuffleMode = GeneralStorage.getShuffleMode()
            val savedRepeatMode = GeneralStorage.getRepeatMode()
            NativeLog.info(
                LogTags.SERVICE,
                "player.queue.restored",
                mapOf(
                    "player.queue_size" to restoredItems.size,
                    "player.queue_index" to savedIndex,
                    "player.restore_position" to restorePosition,
                    "player.shuffle_enabled" to savedShuffleMode,
                    "player.repeat_mode" to savedRepeatMode,
                ),
            )

            // 起播位置优先级：会话恢复位置 > podcast 逐首断点 > 从头开始
            val startPositionMs = when {
                restorePosition -> savedPosition
                TrackResumeStorage.getStrategy() == TrackResumeStorage.STRATEGY_PODCAST -> {
                    restoredItems.getOrNull(savedIndex)
                        ?.let { TrackResumeStorage.get(it.playbackKey) }
                        ?.let { (it.position * 1000).toLong() } ?: 0L
                }
                else -> 0L
            }

            val index = savedIndex.takeIf { it in restoredItems.indices } ?: 0
            val item = restoredItems[index]
            val position = when {
                index != savedIndex -> 0L
                startPositionMs >= (item.segmentDurationMs ?: Long.MAX_VALUE) -> 0L
                else -> item.boundPositionMs(startPositionMs)
            }
            // 一次性设置队列和起播点，避免切歌回调中的播客断点覆盖会话位置。
            currentPlaybackKey = item.playbackKey
            player.setMediaItems(restoredItems, index, position)

            // Restore shuffle state without re-shuffling the saved queue order
            shuffleManager.restoreShuffleEnabled(savedShuffleMode)
            player.repeatMode = savedRepeatMode

            player.playWhenReady = GeneralStorage.isAutoplayOnStartEnabled()
            player.prepare()

            // 软件冷启动时，恢复的歌曲并不会触发 onMediaTransition 事件，我们需要手动补发一个
            if (player.currentMediaItem != null) {
                sendTrackStartEvent(
                    player.currentMediaItem,
                    Player.MEDIA_ITEM_TRANSITION_REASON_PLAYLIST_CHANGED
                )
            }
        }
    }

    interface TrackEventListener {
        fun onTrackStarted(trackId: String, reason: Int)
        fun onTrackFinished(trackId: String, finalPosition: Double, duration: Double, startMs: Double)
    }

    interface LyricEventListener {
        fun onLyricCleared(trackId: String)
    }

    private val trackEventListeners = CopyOnWriteArrayList<TrackEventListener>()
    private val lyricEventListeners = CopyOnWriteArrayList<LyricEventListener>()

    fun addTrackEventListener(listener: TrackEventListener) {
        trackEventListeners.add(listener)
    }

    fun removeTrackEventListener(listener: TrackEventListener) {
        trackEventListeners.remove(listener)
    }

    fun addLyricEventListener(listener: LyricEventListener) {
        lyricEventListeners.add(listener)
    }

    fun removeLyricEventListener(listener: LyricEventListener) {
        lyricEventListeners.remove(listener)
    }

    @OptIn(UnstableApi::class)
    private fun sendTrackStartEvent(mediaItem: androidx.media3.common.MediaItem?, reason: Int) {
        if (mediaItem == null) return

        // Notify local listeners
        trackEventListeners.forEach { it.onTrackStarted(mediaItem.mediaId, reason) }

        try {
            val intent = Intent(this, OrpheusHeadlessTaskService::class.java)
            intent.putExtra("eventName", "onTrackStarted")
            intent.putExtra("trackId", mediaItem.mediaId)
            intent.putExtra("reason", reason)
            startService(intent)
        } catch (e: Exception) {
            // 后台启动服务受限等情况，JS 侧会漏掉这次事件
            NativeLog.warning(LogTags.SERVICE, "player.headless.start_failed", error = e)
        }
    }

    /**
     * 队列最后一首播完时不会有 onPositionDiscontinuity，onTrackFinished 只能在 STATE_ENDED 里补发，
     * 否则 JS 侧收不到，这一首就不会写进播放记录。iOS 在播完时就会发
     */
    private fun sendQueueEndTrackFinished() {
        val player = player ?: return
        val item = player.currentMediaItem ?: return
        if (item.playbackKey == finishedAtQueueEndKey) return
        val duration = resolveDurationMs(item) ?: return
        finishedAtQueueEndKey = item.playbackKey
        sendTrackFinishedEvent(item, player.currentPosition, duration)
    }

    private fun sendTrackFinishedEvent(item: MediaItem, positionMs: Long, durationMs: Long) {
        // 切歌或编辑区间后，当前项可能已有不同的起点，必须使用刚结束的播放项。
        val trackId = item.mediaId
        val startMs = item.clippingConfiguration.startPositionMs.toDouble()
        val finalPosition = item.boundPositionMs(positionMs) / 1000.0
        val duration = durationMs / 1000.0
        trackEventListeners.forEach { it.onTrackFinished(trackId, finalPosition, duration, startMs) }

        try {
            val intent = Intent(this, OrpheusHeadlessTaskService::class.java)
            intent.putExtra("eventName", "onTrackFinished")
            intent.putExtra("trackId", trackId)
            intent.putExtra("finalPosition", finalPosition)
            intent.putExtra("duration", duration)
            intent.putExtra("startMs", startMs)
            startService(intent)
        } catch (e: Exception) {
            // 后台启动服务受限等情况，JS 侧会漏掉这次事件
            NativeLog.warning(LogTags.SERVICE, "player.headless.start_failed", error = e)
        }
    }

    private fun sendTrackPausedEvent() {
        try {
            val intent = Intent(this, OrpheusHeadlessTaskService::class.java)
            intent.putExtra("eventName", "onTrackPaused")
            startService(intent)
        } catch (e: Exception) {
            // 后台启动服务受限等情况，JS 侧会漏掉这次事件
            NativeLog.warning(LogTags.SERVICE, "player.headless.start_failed", error = e)
        }
    }

    private fun sendTrackResumedEvent() {
        try {
            val intent = Intent(this, OrpheusHeadlessTaskService::class.java)
            intent.putExtra("eventName", "onTrackResumed")
            startService(intent)
        } catch (e: Exception) {
            // 后台启动服务受限等情况，JS 侧会漏掉这次事件
            NativeLog.warning(LogTags.SERVICE, "player.headless.start_failed", error = e)
        }
    }

    private fun sendRequestClearLyricsEvent(trackId: String) {
        try {
            val intent = Intent(this, OrpheusHeadlessTaskService::class.java)
            intent.putExtra("eventName", "onRequestClearLyrics")
            intent.putExtra("trackId", trackId)
            startService(intent)
        } catch (e: Exception) {
            // 后台启动服务受限等情况，JS 侧会漏掉这次事件
            NativeLog.warning(LogTags.SERVICE, "player.headless.start_failed", error = e)
        }
    }

    private fun setupListeners() {
        player?.addListener(object : Player.Listener {
            override fun onPlaybackParametersChanged(playbackParameters: androidx.media3.common.PlaybackParameters) {
                NativeLog.info(
                    LogTags.SERVICE,
                    "player.parameters.changed",
                    mapOf(
                        "player.speed" to playbackParameters.speed,
                        "player.pitch" to playbackParameters.pitch,
                    ),
                )
                OrpheusTelemetry.update("speed" to playbackParameters.speed.takeIf { it != 1f })
            }

            override fun onIsPlayingChanged(isPlaying: Boolean) {
                if (isPlaying) finishedAtQueueEndKey = null
                val suppressionReason = player?.playbackSuppressionReason
                val fields = mapOf(
                    "player.is_playing" to isPlaying,
                    "player.state_code" to player?.playbackState,
                    "player.suppression_reason" to suppressionReason,
                )
                // 每次 seek、缓冲都会触发，只有被系统压制（如失去音频焦点）才上报
                if (suppressionReason != null && suppressionReason != Player.PLAYBACK_SUPPRESSION_REASON_NONE) {
                    NativeLog.info(LogTags.SERVICE, "player.playing.changed", fields)
                } else {
                    NativeLog.debug(LogTags.SERVICE, "player.playing.changed", fields)
                }
                PlaybackTracer.onIsPlayingChanged(isPlaying)
                lyricsManager.setPlaybackState(isPlaying)
                if (isPlaying) {
                    serviceHandler.removeCallbacks(lyricsUpdateRunnable)
                    serviceHandler.post(lyricsUpdateRunnable)
                    serviceHandler.removeCallbacks(resumeSaveRunnable)
                    serviceHandler.post(resumeSaveRunnable)
                    sendTrackResumedEvent()
                } else {
                    serviceHandler.removeCallbacks(lyricsUpdateRunnable)
                    serviceHandler.removeCallbacks(resumeSaveRunnable)
                    saveCurrentResumeRecord()
                    sendTrackPausedEvent()
                }
            }

            @OptIn(UnstableApi::class)
            override fun onMediaItemTransition(
                mediaItem: androidx.media3.common.MediaItem?,
                rawReason: Int
            ) {
                positionEstimator.invalidate()
                // crossfade 是主播放器在过渡开始时跳到下一首，对用户来说就是自然切歌
                val reason = if (crossfadeController?.isSeekingForCrossfade == true) {
                    Player.MEDIA_ITEM_TRANSITION_REASON_AUTO
                } else {
                    rawReason
                }
                // 锁定的档位只对还活着的数据源（正在播的和预加载的下一首）有意义，
                // 其余的下次播放会按那时的默认音质重新锁定
                DownloadUtil.clearPinnedPlaybackQualities(keep = activePlaybackUris())
                val mediaId = mediaItem?.mediaId
                val reasonStr = when (reason) {
                    Player.MEDIA_ITEM_TRANSITION_REASON_AUTO -> "AUTO"
                    Player.MEDIA_ITEM_TRANSITION_REASON_SEEK -> "SEEK"
                    Player.MEDIA_ITEM_TRANSITION_REASON_PLAYLIST_CHANGED -> "PLAYLIST_CHANGED"
                    Player.MEDIA_ITEM_TRANSITION_REASON_REPEAT -> "REPEAT"
                    else -> "UNKNOWN($reason)"
                }
                NativeLog.info(
                    LogTags.SERVICE,
                    "player.media.transitioned",
                    mapOf(
                        "track.id" to mediaId,
                        "player.transition_reason" to reasonStr,
                    ),
                )

                // If the same track is still current (e.g. an item was added/removed elsewhere
                // in the queue causing a PLAYLIST_CHANGED transition with the same media ID),
                // we should NOT reset lyrics or notify JS as it causes a UI flash and audio stutter.
                if (reason != Player.MEDIA_ITEM_TRANSITION_REASON_REPEAT && mediaItem?.playbackKey == currentPlaybackKey) {
                    NativeLog.debug(LogTags.SERVICE, "player.media.transition_ignored", mapOf("track.id" to mediaId))
                    saveCurrentQueue()
                    return
                }
                currentPlaybackKey = mediaItem?.playbackKey
                mediaItem?.localConfiguration?.uri?.let { uri ->
                    broadcastAudioQuality(currentAudioQualityInfo(uri))
                }
                OrpheusTelemetry.onMediaItemChanged(mediaId, mediaItem?.localConfiguration?.uri?.toString())
                // 单曲循环回到开头不算一次起播
                if (reason != Player.MEDIA_ITEM_TRANSITION_REASON_REPEAT) {
                    PlaybackTracer.onMediaItemTransition(
                        mediaId,
                        mediaItem?.localConfiguration?.uri?.toString(),
                        reasonStr,
                        player?.playWhenReady == true,
                        player?.isPlaying == true,
                    )
                }

                // 自然循环到同一音频：清除该音频断点，从头播放
                if (reason == Player.MEDIA_ITEM_TRANSITION_REASON_REPEAT) {
                    mediaItem?.let { TrackResumeStorage.clear(it.playbackKey) }
                } else if (!replacingTracks) {
                    applyTrackResume(mediaItem)
                }
                if (!replacingTracks && mediaItem != null) {
                    player?.let { GeneralStorage.savePosition(it.currentMediaItemIndex, it.currentPosition) }
                }

                sendTrackStartEvent(mediaItem, reason)

                lyricsManager.clearConsumers(LyricsConsumer.all())
                lyricsManager.setPlaybackState(player?.isPlaying == true)
                floatingLyricsManager.syncTrackInfo()

                saveCurrentQueue()
            }

            override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) {
                val item = player?.currentMediaItem
                PlaybackTracer.onPlayWhenReadyChanged(
                    playWhenReady,
                    player?.isPlaying == true,
                    item?.mediaId,
                    item?.localConfiguration?.uri?.toString(),
                )
            }

            override fun onPlayerError(error: androidx.media3.common.PlaybackException) {
                // 能自动恢复的不算失败：起播事务留着，等恢复后的播放结果来结束
                if (!isRecoverableCacheError(error)) {
                    PlaybackTracer.onPlayerError(error.errorCodeName, error)
                    return
                }
                // 放到下一轮再处理，其他监听（ExpoOrpheusModule）还要用重载前的状态判断要不要报给 JS
                val uri = player?.currentMediaItem?.localConfiguration?.uri?.toString()
                if (uri != null) serviceHandler.post { recoverFromStreamMismatch(uri, error) }
            }

            override fun onTimelineChanged(timeline: Timeline, reason: Int) {
                DownloadUtil.clearPinnedPlaybackQualities(keep = activePlaybackUris())
                // 超大队列是 OOM 的嫌疑之一：队列整体序列化成 JSON 存取，所以要在保存之前记下
                player?.let { OrpheusTelemetry.update("queueSize" to it.mediaItemCount) }
                saveCurrentQueue()
                val player = player ?: return
                val currentItem = player.currentMediaItem ?: return
                val duration = player.duration
                if (duration != C.TIME_UNSET && duration > 0) {
                    durationCache[currentItem.playbackKey] = duration
                }
            }

            @OptIn(UnstableApi::class)
            override fun onPositionDiscontinuity(
                oldPosition: Player.PositionInfo,
                newPosition: Player.PositionInfo,
                reason: Int
            ) {
                // 渲染器内部的 position 重置（underflow、输出重建等）音频本身是连续的，不要打断歌词时钟
                if (reason != Player.DISCONTINUITY_REASON_INTERNAL) {
                    positionEstimator.invalidate()
                }
                val isAutoTransition = reason == Player.DISCONTINUITY_REASON_AUTO_TRANSITION ||
                    crossfadeController?.isSeekingForCrossfade == true
                val isIndexChanged = oldPosition.mediaItemIndex != newPosition.mediaItemIndex
                val trackChanged = oldPosition.mediaItem?.playbackKey != newPosition.mediaItem?.playbackKey
                val lastMediaItem = oldPosition.mediaItem ?: return
                val currentTime = System.currentTimeMillis()

                val oldDuration = durationCache[lastMediaItem.playbackKey] ?: lastMediaItem.segmentDurationMs
                if (trackChanged) {
                    // 离开当前音频：使用离开时的位置补存旧音频，绝不能把新音频的位置写给旧音频
                    if (isAutoTransition) {
                        // 自然播放完毕：清除断点
                        TrackResumeStorage.clear(lastMediaItem.playbackKey)
                    } else {
                        saveResumeRecordFor(
                            lastMediaItem.playbackKey,
                            oldPosition.positionMs,
                            oldDuration
                        )
                    }
                } else if (reason == Player.DISCONTINUITY_REASON_SEEK ||
                    reason == Player.DISCONTINUITY_REASON_SEEK_ADJUSTMENT
                ) {
                    // 同一音频内手动跳转：登记一次新位置
                    saveCurrentResumeRecord()
                }

                if (!replacingTracks && (isAutoTransition || isIndexChanged)) {
                    if (!lastMediaItem.isSegment && currentTime - lastTrackFinishedAt < 200) return
                    // 播完队列最后一首时已经发过，这里切走它不再重复发
                    if (lastMediaItem.playbackKey == finishedAtQueueEndKey) {
                        finishedAtQueueEndKey = null
                        return
                    }
                    val duration = oldDuration ?: return
                    lastTrackFinishedAt = currentTime

                    sendTrackFinishedEvent(lastMediaItem, oldPosition.positionMs, duration)
                }
            }

            override fun onPlaybackStateChanged(playbackState: Int) {
                val stateName = when (playbackState) {
                    Player.STATE_IDLE -> "IDLE"
                    Player.STATE_BUFFERING -> "BUFFERING"
                    Player.STATE_READY -> "READY"
                    Player.STATE_ENDED -> "ENDED"
                    else -> playbackState.toString()
                }
                val fields = mapOf(
                    "player.state" to stateName,
                    "track.id" to player?.currentMediaItem?.mediaId,
                    "player.position_ms" to player?.currentPosition,
                )
                // BUFFERING/READY 每次 seek、切歌都会来回切换，只上报播完和停止
                if (playbackState == Player.STATE_ENDED || playbackState == Player.STATE_IDLE) {
                    NativeLog.info(LogTags.SERVICE, "player.state.changed", fields)
                } else {
                    NativeLog.debug(LogTags.SERVICE, "player.state.changed", fields)
                }
                if (playbackState == Player.STATE_ENDED) {
                    // 队列最后一首自然播放完毕：清除断点
                    serviceHandler.removeCallbacks(resumeSaveRunnable)
                    player?.currentMediaItem?.let { TrackResumeStorage.clear(it.playbackKey) }
                    sendQueueEndTrackFinished()
                } else if (playbackState == Player.STATE_IDLE) {
                    serviceHandler.removeCallbacks(resumeSaveRunnable)
                }
            }
        })
    }

    private fun saveCurrentQueue() {
        if (replacingTracks) return
        val player = player ?: return
        val queue = List(player.mediaItemCount) { i -> player.getMediaItemAt(i) }
        if (queue.isNotEmpty()) {
            GeneralStorage.saveQueue(queue)
        }
    }

    /**
     * 保存当前音频的断点。仅在位置有效时写入，避免把初始 0 覆盖到已有记录上。
     */
    fun saveCurrentResumeRecord() {
        val player = player ?: return
        val item = player.currentMediaItem ?: return
        if (replacingTracks) return
        if (player.playbackState != Player.STATE_IDLE) {
            GeneralStorage.savePosition(player.currentMediaItemIndex, item.boundPositionMs(player.currentPosition))
        }
        if (player.playbackState == Player.STATE_ENDED) return
        val durationMs = resolveDurationMs(item) ?: return
        TrackResumeStorage.save(item.playbackKey, player.currentPosition / 1000.0, durationMs / 1000.0)
    }

    private fun saveResumeRecordFor(playbackKey: String, positionMs: Long, durationMs: Long?) {
        if (durationMs == null || durationMs <= 0) return
        TrackResumeStorage.save(playbackKey, positionMs / 1000.0, durationMs / 1000.0)
    }

    private fun resolveDurationMs(item: MediaItem): Long? {
        val current = player?.duration ?: C.TIME_UNSET
        if (current != C.TIME_UNSET && current > 0) return current
        val cached = durationCache[item.playbackKey] ?: item.segmentDurationMs
        return if (cached != null && cached > 0) cached else null
    }

    /**
     * 进入新音频时按续播策略应用断点。同一音频的队列/元数据变化不会走到这里。
     */
    @OptIn(UnstableApi::class)
    private fun applyTrackResume(mediaItem: MediaItem?) {
        val player = player ?: return
        if (mediaItem == null) return
        if (TrackResumeStorage.getStrategy() != TrackResumeStorage.STRATEGY_PODCAST) return
        val record = TrackResumeStorage.get(mediaItem.playbackKey) ?: return
        val targetMs = (record.position * 1000).toLong()
        if (targetMs <= 0) return
        player.seekTo(mediaItem.boundPositionMs(targetMs))
    }


    fun createStatusBarBackend(provider: String): expo.modules.orpheus.manager.StatusBarLyricsBackend {
        return when {
            provider == "lyricon" && android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.O_MR1 -> {
                LyriconBackend(this)
            }
            provider == "meizu" -> {
                MeizuStatusBarLyricsBackend(this)
            }
            else -> {
                SuperLyricBackend(this)
            }
        }
    }

    fun setCarLyricsEnabled(enabled: Boolean) {
        lyricsManager.setCarLyricsEnabled(enabled)
    }

    fun setCarLyrics(lyrics: List<LyricsLine>, offset: Double = 0.0) {
        lyricsManager.submitLyrics(
            LyricsData(lyrics = lyrics, offset = offset),
            setOf(LyricsConsumer.CAR),
        )
    }

    fun clearCarLyrics() {
        lyricsManager.clearConsumers(setOf(LyricsConsumer.CAR))
    }

    private fun updateCurrentMetadata(currentLyric: String?) {
        val player = player ?: return
        val currentIndex = player.currentMediaItemIndex
        if (currentIndex == C.INDEX_UNSET || currentIndex >= player.mediaItemCount) return

        val currentItem = player.getMediaItemAt(currentIndex)
        val updatedMetadata = buildPlaybackMetadata(currentItem, currentLyric)
        if (currentItem.mediaMetadata == updatedMetadata) return

        val updatedItem = currentItem.buildUpon()
            .setMediaMetadata(updatedMetadata)
            .build()

        // Lyric-only metadata refresh should not trigger extra queue persistence.
        player.replaceMediaItem(currentIndex, updatedItem)
    }

    private fun buildPlaybackMetadata(item: MediaItem, currentLyric: String?): MediaMetadata {
        val originalTrack = extractTrackRecord(item)
        val baseTitle = originalTrack?.title ?: item.mediaMetadata.title?.toString().orEmpty()
        val baseArtist = originalTrack?.artist ?: item.mediaMetadata.artist?.toString().orEmpty()
        val displayArtist = listOf(baseTitle, baseArtist)
            .filter { it.isNotBlank() }
            .joinToString(" - ")

        return MediaMetadata.Builder()
            .setTitle(currentLyric?.takeIf { it.isNotBlank() } ?: baseTitle)
            .setArtist(
                if (currentLyric.isNullOrBlank()) {
                    baseArtist
                } else {
                    displayArtist
                }
            )
            .setArtworkUri(item.mediaMetadata.artworkUri)
            .setExtras(item.mediaMetadata.extras)
            .build()
    }

    private fun extractTrackRecord(item: MediaItem): TrackRecord? {
        val trackJson = item.mediaMetadata.extras?.getString("track_json") ?: return null
        return try {
            json.decodeFromString<TrackRecord>(trackJson)
        } catch (_: Exception) {
            null
        }
    }

    /** 只能在主线程调用 */
    fun setPlaybackSpeed(speed: Float) {
        player?.setPlaybackSpeed(speed)
    }
}
