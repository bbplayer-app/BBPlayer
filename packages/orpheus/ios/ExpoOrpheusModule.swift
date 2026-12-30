import ExpoModulesCore
import MMKV

public class ExpoOrpheusModule: Module {
    private let preview = OrpheusPreviewPlayer()

    private func setupEventListeners() {
        let manager = OrpheusPlayerManager.shared
        preview.emit = { [weak self] name, payload in
            self?.sendEvent(name, payload)
        }

        manager.onPlaybackStateChanged = { [weak self] state in
            self?.sendEvent("onPlaybackStateChanged", ["state": state.rawValue])
        }

        manager.onTrackStarted = { [weak self] trackId, reason in
            self?.sendEvent("onTrackStarted", [
                "trackId": trackId,
                "reason": reason.rawValue
            ])
        }

        manager.onPositionUpdate = { [weak self] position, duration, buffered in
            self?.sendEvent("onPositionUpdate", [
                "position": position,
                "duration": duration,
                "buffered": buffered
            ])
        }

        OrpheusDownloadManager.shared.onDownloadUpdated = { [weak self] task in
            var payload: [String: Any] = [
                "id": task.id,
                "state": task.state.rawValue,
                "percentDownloaded": task.percentDownloaded,
                "bytesDownloaded": task.bytesDownloaded,
                "contentLength": task.contentLength
            ]
            if let track = task.track {
                payload["track"] = track.dictionaryRepresentation
            }
            self?.sendEvent("onDownloadUpdated", payload)
        }

        OrpheusDownloadManager.shared.onCoverDownloadProgress = { [weak self] current, total, trackId, status in
            self?.sendEvent("onCoverDownloadProgress", [
                "current": current,
                "total": total,
                "trackId": trackId,
                "status": status
            ])
        }

        manager.onTrackFinished = { [weak self] trackId, finalPosition, duration, startMs in
            self?.sendEvent("onTrackFinished", [
                "trackId": trackId,
                "finalPosition": finalPosition,
                "startMs": startMs,
                "duration": duration
            ])
        }

        manager.onPlayerError = { [weak self] errorMsg in
            self?.sendEvent("onPlayerError", ["platform": "ios", "error": errorMsg])
        }

        manager.onIsPlayingChanged = { [weak self] isPlaying in
            if isPlaying { self?.preview.pauseForInterruption() }
            self?.sendEvent("onIsPlayingChanged", ["status": isPlaying])
        }

        manager.onQueueChanged = { [weak self] in
            self?.sendEvent("onQueueChanged", [:])
        }

        manager.onPlaybackSpeedChanged = { [weak self] speed in
            self?.sendEvent("onPlaybackSpeedChanged", ["speed": speed])
        }

        manager.onAudioQualityChanged = { [weak self] info in
            self?.sendEvent("onAudioQualityChanged", info.dictionary)
        }
    }

    public func definition() -> ModuleDefinition {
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
            "onSpectrumVisualizerEnabledChanged",
            "onHeadlessEvent",
            "onTrackStarted",
            "onTrackFinished",
            "onQueueChanged",
            "onCoverDownloadProgress",
            "onExportProgress",
            "onStatusBarLyricsStatusChanged",
            "onRequestClearLyrics",
            "onAudioQualityChanged"
        )

        OnCreate {
            MMKV.initialize(rootDir: nil)
            self.setupEventListeners()
        }

        OnAppEntersBackground { [preview] in
            preview.pauseForInterruption()
        }

        OnDestroy { [preview] in
            DispatchQueue.main.async { preview.destroy() }
        }

        // MARK: - Preferences

        Property("preferredBilibiliCdn")
            .get { GeneralStorage.shared.preferredBilibiliCdn }
            .set { GeneralStorage.shared.preferredBilibiliCdn = $0 }

        Property("preferredAudioQuality")
            .get { GeneralStorage.shared.preferredAudioQuality.rawValue }
            .set { (quality: String) in
                GeneralStorage.shared.preferredAudioQuality = AudioQualityPreference.normalize(quality)
            }

        Property("restorePlaybackPositionEnabled")
            .get { GeneralStorage.shared.isRestoreEnabled }
            .set { GeneralStorage.shared.isRestoreEnabled = $0 }

        Property("loudnessNormalizationEnabled")
            .get { GeneralStorage.shared.isLoudnessNormalizationEnabled }
            .set { (enabled: Bool) in
                GeneralStorage.shared.isLoudnessNormalizationEnabled = enabled
                OrpheusPlayerManager.shared.refreshLoudness()
            }

        Property("autoplayOnStartEnabled")
            .get { GeneralStorage.shared.isAutoplayOnStartEnabled }
            .set { GeneralStorage.shared.isAutoplayOnStartEnabled = $0 }

        // 功耗测量开关只在 Android 上有意义
        Property("testForceMediaCodec").get { false }.set { (_: Bool) in }

        Property("isSpectrumVisualizerEnabled")
            .get { GeneralStorage.shared.isSpectrumVisualizerEnabled }
            .set { (enabled: Bool) in
                GeneralStorage.shared.isSpectrumVisualizerEnabled = enabled
                OrpheusPlayerManager.shared.spectrumVisualizerChanged(enabled: enabled)
                self.sendEvent("onSpectrumVisualizerEnabledChanged", ["enabled": enabled])
            }

        Property("isNotificationArtworkEnabled")
            .get { GeneralStorage.shared.isNotificationArtworkEnabled }
            .set { GeneralStorage.shared.isNotificationArtworkEnabled = $0 }

        Property("playbackResumeStrategy")
            .get { GeneralStorage.shared.playbackResumeStrategy }
            .set { GeneralStorage.shared.playbackResumeStrategy = $0 }

        // Desktop, status bar and in-car lyrics are Android system features with no
        // iOS counterpart. Shared settings screens still read these, so they stay off.
        Property("isDesktopLyricsShown").get { false }.set { (_: Bool) in }
        Property("isDesktopLyricsLocked").get { false }.set { (_: Bool) in }
        Property("isStatusBarLyricsEnabled").get { false }.set { (_: Bool) in }
        Property("isCarLyricsEnabled").get { false }.set { (_: Bool) in }
        Property("statusBarLyricsProvider").get { "superlyric" }.set { (_: String) in }
        Property("isSuperLyricApiEnabled").get { false }
        Property("isLyriconApiEnabled").get { false }
        Property("isMeizuStatusBarLyricsApiEnabled").get { false }

    // MARK: - Getters

    // Everything touching the queue or player runs on main, alongside AVPlayer's own callbacks.

    AsyncFunction("getPosition") { () -> Double in
        return OrpheusPlayerManager.shared.getPosition()
    }.runOnQueue(.main)

    AsyncFunction("getDuration") { () -> Double in
        return OrpheusPlayerManager.shared.getDuration()
    }.runOnQueue(.main)

    AsyncFunction("getBuffered") { () -> Double in
        return OrpheusPlayerManager.shared.getBufferedPosition()
    }.runOnQueue(.main)

    AsyncFunction("getIsPlaying") { () -> Bool in
        return OrpheusPlayerManager.shared.isPlaying()
    }.runOnQueue(.main)

    AsyncFunction("getCurrentIndex") { () -> Int in
        return OrpheusPlayerManager.shared.getCurrentIndex()
    }.runOnQueue(.main)

    AsyncFunction("getCurrentTrack") { () -> Track? in
        return OrpheusPlayerManager.shared.getCurrentTrack()
    }.runOnQueue(.main)

    AsyncFunction("replaceCurrentTrack") { (track: Track) -> Bool in
        return OrpheusPlayerManager.shared.replaceCurrentTrack(track)
    }.runOnQueue(.main)

    AsyncFunction("getQueue") { () -> [Track] in
        return OrpheusPlayerManager.shared.getQueue()
    }.runOnQueue(.main)

    AsyncFunction("getQueueSize") { () -> Int in
        return OrpheusPlayerManager.shared.getQueueCount()
    }

    AsyncFunction("getIndexTrack") { (index: Int) -> Track? in
        return OrpheusPlayerManager.shared.getTrack(at: index)
    }.runOnQueue(.main)

    AsyncFunction("getPlaybackSpeed") { () -> Double in
        return Double(OrpheusPlayerManager.shared.getPlaybackSpeed())
    }.runOnQueue(.main)

    AsyncFunction("getCurrentAudioQuality") { () -> [String: Any]? in
        return OrpheusPlayerManager.shared.getCurrentAudioQuality()?.dictionary
    }.runOnQueue(.main)

    // Resolves once the new stream's lookup is done, so a failed lookup reaches JS as "failed".
    AsyncFunction("reloadCurrentTrackForQualityChange") { (promise: Promise) in
        OrpheusPlayerManager.shared.reloadCurrentTrackForQualityChange { result in
            promise.resolve(["reloaded": result.reloaded, "reason": result.reason])
        }
    }.runOnQueue(.main)

    AsyncFunction("getRepeatMode") { () -> Int in
        return OrpheusPlayerManager.shared.repeatMode.rawValue
    }.runOnQueue(.main)

    AsyncFunction("getAdjacentTracks") { () -> [String: Track?] in
        return OrpheusPlayerManager.shared.getAdjacentTracks()
    }.runOnQueue(.main)

    AsyncFunction("getShuffleMode") { () -> Bool in
        return OrpheusPlayerManager.shared.shuffleMode
    }.runOnQueue(.main)

    // MARK: - Controls

    AsyncFunction("previewPlay") { [preview] (track: Track, requestId: String, startMs: Double, endMs: Double, loop: Bool) in
        preview.play(track, id: requestId, startMs: startMs, endMs: endMs, loop: loop)
    }.runOnQueue(.main)

    AsyncFunction("previewPause") { [preview] (requestId: String) in
        preview.pause(requestId)
    }.runOnQueue(.main)

    AsyncFunction("previewPosition") { [preview] (requestId: String) -> Double in
        preview.position(requestId)
    }.runOnQueue(.main)

    AsyncFunction("previewRelease") { [preview] (requestId: String) in
        preview.release(requestId)
    }.runOnQueue(.main)

    AsyncFunction("play") {
        OrpheusPlayerManager.shared.play()
    }.runOnQueue(.main)
    AsyncFunction("pause") {
        OrpheusPlayerManager.shared.pause()
    }.runOnQueue(.main)

    AsyncFunction("skipToNext") {
        OrpheusPlayerManager.shared.playNext()
    }.runOnQueue(.main)

    AsyncFunction("skipToPrevious") {
        OrpheusPlayerManager.shared.skipToPrevious()
    }.runOnQueue(.main)

    AsyncFunction("seekTo") { (seconds: Double) in
        OrpheusPlayerManager.shared.seek(to: seconds)
    }.runOnQueue(.main)

    AsyncFunction("skipTo") { (index: Int) in
        OrpheusPlayerManager.shared.skipTo(index: index)
    }.runOnQueue(.main)

    AsyncFunction("addToEnd") { (tracks: [Track], startFromId: String?, clearQueue: Bool) in
        OrpheusPlayerManager.shared.addToEnd(tracks: tracks, startFromId: startFromId, clearQueue: clearQueue)
    }.runOnQueue(.main)

    AsyncFunction("playNext") { (track: Track) in
        OrpheusPlayerManager.shared.addToNext(track: track)
    }.runOnQueue(.main)

    AsyncFunction("removeTrack") { (index: Int) in
        OrpheusPlayerManager.shared.removeTrack(at: index)
    }.runOnQueue(.main)

    AsyncFunction("moveTrack") { (fromIndex: Int, toIndex: Int) in
        OrpheusPlayerManager.shared.moveTrack(fromIndex: fromIndex, toIndex: toIndex)
    }.runOnQueue(.main)

    AsyncFunction("clear") {
         OrpheusPlayerManager.shared.clearQueue()
    }.runOnQueue(.main)

    AsyncFunction("reverseRemainingQueue") {
        OrpheusPlayerManager.shared.reverseRemainingQueue()
    }.runOnQueue(.main)

    AsyncFunction("setPlaybackSpeed") { (speed: Double) in
        OrpheusPlayerManager.shared.setPlaybackSpeed(Float(speed))
    }.runOnQueue(.main)

    Function("setBilibiliCookie") { (cookie: String) in
        BilibiliApi.shared.setCookie(cookie)
    }

    AsyncFunction("setShuffleMode") { (enabled: Bool) in
        OrpheusPlayerManager.shared.setExecuteShuffleMode(enabled)
    }.runOnQueue(.main)

    AsyncFunction("setRepeatMode") { (mode: Int) in
        if let repeatMode = RepeatMode(rawValue: mode) {
            OrpheusPlayerManager.shared.setExecuteRepeatMode(repeatMode)
        }
    }.runOnQueue(.main)

    AsyncFunction("setSleepTimer") { (durationMs: Double) in
        OrpheusPlayerManager.shared.setSleepTimer(durationMs: durationMs)
    }.runOnQueue(.main)

    AsyncFunction("setSleepTimerAfterTrack") { (durationMs: Double) in
        OrpheusPlayerManager.shared.setSleepTimer(durationMs: durationMs, finishTrack: true)
    }.runOnQueue(.main)

    AsyncFunction("getSleepTimerState") { () -> [String: Any]? in
        return OrpheusPlayerManager.shared.getSleepTimerState()
    }.runOnQueue(.main)

    AsyncFunction("getSleepTimerEndTime") { () -> Double? in
        return OrpheusPlayerManager.shared.getSleepTimerEndTime()
    }.runOnQueue(.main)

    AsyncFunction("cancelSleepTimer") {
        OrpheusPlayerManager.shared.cancelSleepTimer()
    }.runOnQueue(.main)

    // MARK: - Downloads

    AsyncFunction("downloadTrack") { (track: Track) in
        OrpheusDownloadManager.shared.downloadTrack(track: track)
    }

    AsyncFunction("multiDownload") { (tracks: [Track]) in
        OrpheusDownloadManager.shared.multiDownload(tracks: tracks)
    }

    AsyncFunction("resumeDownload") { (id: String) in
        OrpheusDownloadManager.shared.resumeDownload(id: id)
    }

    AsyncFunction("retryDownload") { (track: Track) in
        OrpheusDownloadManager.shared.downloadTrack(track: track)
    }

    AsyncFunction("setDownloadMaxParallelTasks") { (maxParallelTasks: Int) in
        OrpheusDownloadManager.shared.setMaxParallelTasks(maxParallelTasks)
    }

    AsyncFunction("removeDownload") { (id: String) in
        OrpheusDownloadManager.shared.removeDownload(id: id)
    }

    AsyncFunction("removeDownloads") { (ids: [String]) in
        OrpheusDownloadManager.shared.removeDownloads(ids: ids)
    }

    AsyncFunction("removeAllDownloads") {
        OrpheusDownloadManager.shared.removeAllDownloads()
    }

    AsyncFunction("getDownloads") { () -> [DownloadTask] in
        return OrpheusDownloadManager.shared.getDownloads()
    }

    AsyncFunction("getCompletedDownloadTasks") { () -> [DownloadTask] in
        return OrpheusDownloadManager.shared.getCompletedTasks()
    }

    AsyncFunction("getDownloadStatusByIds") { (ids: [String]) -> [String: Int] in
        return OrpheusDownloadManager.shared.getDownloadStatusByIds(ids: ids)
    }

    AsyncFunction("clearUncompletedDownloadTasks") {
        OrpheusDownloadManager.shared.clearUncompletedTasks()
    }

    AsyncFunction("getUncompletedDownloadTasks") { () -> [DownloadTask] in
         return OrpheusDownloadManager.shared.getUncompletedTasks()
    }

    AsyncFunction("setAllowSimultaneousPlayback") { (enabled: Bool) in
        try OrpheusPlayerManager.shared.setAllowSimultaneousPlayback(enabled)
    }.runOnQueue(.main)

    // AVPlayer streams are not kept in an on-disk LRU cache on iOS.
    AsyncFunction("clearPlaybackCache") { () -> Void in }

    Function("getLruCachedUris") { (_: [String]) -> [String] in
        return []
    }

    Function("getDownloadedCoverUri") { (id: String) -> String? in
        return OrpheusDownloadManager.shared.getDownloadedCoverUri(id: id)
    }

    AsyncFunction("downloadMissingCovers") { () -> Int in
        return OrpheusDownloadManager.shared.downloadMissingCovers()
    }

    AsyncFunction("exportDownloads") { (_: [String], _: String, _: String?, _: Bool, _: Bool, _: Bool) in
        throw NSError(domain: "Orpheus", code: 1, userInfo: [NSLocalizedDescriptionKey: "Platform not supported"])
    }

    AsyncFunction("selectDirectory") { () -> String? in
        return nil
    }

    AsyncFunction("isDirectoryPickerAvailable") { () -> Bool in
        return false
    }

    Function("exportData") { () -> [String: Any] in
        return [
            "playerQueue": GeneralStorage.shared.exportConfig(),
            "loudness": GeneralStorage.shared.exportLoudness()
        ]
    }

    Function("importData") { (data: [String: Any]) in
        if let config = data["playerQueue"] as? [String: Any] {
            GeneralStorage.shared.importConfig(config)
        }
        if let loudness = data["loudness"] as? [String: Any] {
            GeneralStorage.shared.importLoudness(loudness)
        }
    }

    AsyncFunction("checkOverlayPermission") { () -> Bool in
        return false
    }

    AsyncFunction("requestOverlayPermission") {
        throw NSError(domain: "Orpheus", code: 1, userInfo: [NSLocalizedDescriptionKey: "Platform not supported"])
    }

    AsyncFunction("showDesktopLyrics") {
        throw NSError(domain: "Orpheus", code: 1, userInfo: [NSLocalizedDescriptionKey: "Platform not supported"])
    }

    AsyncFunction("hideDesktopLyrics") {
         throw NSError(domain: "Orpheus", code: 1, userInfo: [NSLocalizedDescriptionKey: "Platform not supported"])
    }

    AsyncFunction("setDesktopLyricsSuppressed") { (_: Bool) in
        throw NSError(domain: "Orpheus", code: 1, userInfo: [NSLocalizedDescriptionKey: "Platform not supported"])
    }

    AsyncFunction("clearOverlays") {
        throw NSError(domain: "Orpheus", code: 1, userInfo: [NSLocalizedDescriptionKey: "Platform not supported"])
    }

    AsyncFunction("setLyricsInternal") { (_: String, _: [String]) in
        throw NSError(domain: "Orpheus", code: 1, userInfo: [NSLocalizedDescriptionKey: "Platform not supported"])
    }

    AsyncFunction("setDesktopLyricsInternal") { (lyricsJson: String) in
        throw NSError(domain: "Orpheus", code: 1, userInfo: [NSLocalizedDescriptionKey: "Platform not supported"])
    }

    AsyncFunction("setStatusBarLyricsInternal") { (lyricsJson: String) in
        throw NSError(domain: "Orpheus", code: 1, userInfo: [NSLocalizedDescriptionKey: "Platform not supported"])
    }

    AsyncFunction("debugTriggerError") {
        throw NSError(domain: "Orpheus", code: 1, userInfo: [NSLocalizedDescriptionKey: "Platform not supported"])
    }

    // 音频调试页目前只实现了 Android
    AsyncFunction("getAudioDebugInfo") { () -> [[String: Any]] in
        return []
    }

    Function("updateSpectrumData") { (destination: Float32Array) in
        let pointer = destination.rawPointer.assumingMemoryBound(to: Float32.self)
        AudioSpectrumAnalyzer.shared.fillSpectrumData(destination: pointer, count: destination.length)
    }

    // iOS 没有杜比直通这条路径，频谱总能拿到 PCM
    Function("isSpectrumPassthrough") { () -> Bool in
      return false
    }

  }
}
