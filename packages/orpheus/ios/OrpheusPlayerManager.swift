import AVFoundation
import ExpoModulesCore
import MediaPlayer

protocol OrpheusPreviewSession: AnyObject {
    func pauseForInterruption()
    func stopForMainPlayback()
}

class OrpheusPlayerManager: NSObject {
    static let shared = OrpheusPlayerManager()
    
    private let player: AVPlayer
    private let queueManager = OrpheusQueueManager()

    
    var repeatMode: RepeatMode = .off
    var shuffleMode: Bool = false
    

    
    // Image Cache
    private var imageCache = NSCache<NSString, UIImage>()
    private var sleepTimer: Timer?
    private var sleepTimerEndTime: Date?
    private var finishTrackOnTimeout = false
    private var waitingForTrackEnd = false

    private var playbackSpeed: Float = 1.0
    private var nowPlayingArtworkUrl: String?
    private var nowPlayingArtwork: MPMediaItemArtwork?
    private var nowPlayingArtworkRetryDate: Date?

    /// How the current item was loaded, so a failed stream can move on. Main thread only.
    private struct StreamLoad {
        let trackId: String
        let headers: [String: String]?
        let segmentBase: BilibiliPlayUrlResponse.SegmentBase?
        /// Cleared when the track starts over, so a later failure resumes where it happened.
        var startPosition: Double?
        var mirrors: [String]
        let fallback: ((Double?) -> Void)?
        /// Fetches new links for the same stream; nil when it isn't resolved from Bilibili.
        let refresh: ((Double?) -> Void)?
        let loadedAt = Date()
        /// Held here because AVAssetResourceLoader only keeps a weak reference to its delegate.
        let playlistLoader: DashAudioPlaylistLoader?
        /// The video the stream was resolved from, so it can be fetched again in another form.
        let source: BilibiliSource?
        /// What the quality panel shows for this load. New links, a mirror and the MP4 fallback
        /// keep its quality choice; only a reload for a new choice changes it.
        let quality: AudioQualityInfo
    }
    private struct BilibiliSource {
        let bvid: String
        let cid: String
    }
    private var currentLoad: StreamLoad?
    /// A move to the MP4 started because the spectrum was turned on while an HLS item played;
    /// nil when none is running. Main thread only.
    private var tapSwitch: UUID?
    /// A new lookup of the current track after the quality choice changed; nil when none is
    /// running. Main thread only.
    private var qualitySwitch: UUID?
    /// Answers the reload that started `qualitySwitch` once its outcome is known.
    private var qualitySwitchCompletion: ((QualityReloadResult) -> Void)?
    /// Set while `qualitySwitchCompletion` waits on the entry's lookup rather than on a quality switch.
    private var reloadAwaitsLookup = false
    /// One failure can arrive as both a failed status and a failure to play to the end.
    private weak var failedItem: AVPlayerItem?

    /// Bilibili's links last two hours, and mirrors expire with them, so a stream that
    /// fails after playing this long gets new links before anything else is tried.
    private static let streamRefreshAge: TimeInterval = 10 * 60

    private var transitionTask: UIBackgroundTaskIdentifier = .invalid

    /// The track the current AVPlayerItem belongs to; nil while the queue's current entry has no
    /// item of its own yet. The player's time and duration are only attributed to the entry
    /// through this. Main thread only.
    private var loadedTrack: Track?
    private var loadedTrackId: String? { loadedTrack?.id }
    private var loadedRange: PlaybackRange? { loadedTrack?.playbackRange }
    /// Set once the loaded track's listening record is written, so it is written only once.
    private var loadedTrackFinished = false
    /// Where the current queue entry starts while it has no ready item: a restored session
    /// before its first play, or a track whose stream is still loading.
    private var pendingStartPosition: Double?
    private var lastPositionSave = Date.distantPast
    private static let positionSaveInterval: TimeInterval = 5
    /// The sleep timer stopped playback during an interruption, so its end must not restart it.
    private var stayPausedAfterInterruption = false
    /// Whether playback is meant to be running: set by play and by track changes, cleared by
    /// pause. A stream that arrives later only starts playing if this still holds.
    private var wantsPlayback = true
    private weak var preview: OrpheusPreviewSession?
    private var resumeAfterPreview = false
    private var interrupted = false
    /// The stream lookup the current entry is waiting on, or nil when none is in flight. A
    /// lookup that returns after the queue has moved on no longer matches, and is dropped.
    private var pendingLookup: UUID?

    var onPlaybackStateChanged: ((PlaybackState) -> Void)?
    var onTrackStarted: ((String, TransitionReason) -> Void)?
    var onTrackFinished: ((String, Double, Double, Double) -> Void)?
    var onPositionUpdate: ((Double, Double, Double) -> Void)?
    var onIsPlayingChanged: ((Bool) -> Void)?
    var onPlayerError: ((String) -> Void)?
    var onQueueChanged: (() -> Void)?
    var onPlaybackSpeedChanged: ((Float) -> Void)?
    var onAudioQualityChanged: ((AudioQualityInfo) -> Void)?

    override init() {
        self.player = AVPlayer()
        super.init()
        setupPlayerObservers()
        setupAudioSession()
        // The manager is created on a module queue, and commands enabled off the main
        // thread never reach the lock screen.
        DispatchQueue.main.async { [weak self] in
            self?.setupRemoteCommands()
        }
        restoreState()
    }
    
    private var timeObserverToken: Any?
    
    private func setupPlayerObservers() {
        // Status observer
        player.addObserver(self, forKeyPath: "timeControlStatus", options: [.new], context: nil)
        player.addObserver(self, forKeyPath: "currentItem.status", options: [.new], context: nil)
        
        // Periodic time observer
        let interval = CMTime(seconds: 0.5, preferredTimescale: CMTimeScale(NSEC_PER_SEC))
        timeObserverToken = player.addPeriodicTimeObserver(forInterval: interval, queue: .main) { [weak self] time in
            self?.notifyPositionUpdate()
        }
        
        // End of track observer
        NotificationCenter.default.addObserver(self, selector: #selector(playerDidFinishPlaying), name: .AVPlayerItemDidPlayToEndTime, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(playerDidFailToPlayToEnd), name: .AVPlayerItemFailedToPlayToEndTime, object: nil)
    }
    
    override func observeValue(forKeyPath keyPath: String?, of object: Any?, change: [NSKeyValueChangeKey : Any]?, context: UnsafeMutableRawPointer?) {
        if keyPath == "timeControlStatus" {
            if player.timeControlStatus == .playing {
                endTransitionTask()
            }
            notifyPlaybackState()
        } else if keyPath == "currentItem.status" {
            let status = player.currentItem?.status ?? .unknown

            if status == .failed {
                DispatchQueue.main.async { [weak self] in
                    self?.handleItemFailed()
                }
            } else if status == .readyToPlay {
                // The real duration is only known once the item is ready.
                updateNowPlayingInfo()
                DispatchQueue.main.async { [weak self] in
                    self?.reportAudioQuality()
                }
            }
        }
    }
    
    private func handleItemFailed() {
        guard let item = player.currentItem, item.status == .failed else { return }
        handleStreamFailure(of: item, message: Self.describe(item.error))
    }

    private func handleStreamFailure(of item: AVPlayerItem, message: String) {
        // Without a loaded track the queue has moved on, and the next stream is already on its way.
        guard item === player.currentItem, item !== failedItem, loadedTrackId != nil else { return }
        failedItem = item
        beginTransitionTask()

        if var load = currentLoad {
            let position = loadedPosition()
            let resumeAt = position > 0 ? position : load.startPosition
            // The failed item no longer tells where the entry is, so whatever loads it next,
            // a quality reload included, starts here.
            pendingStartPosition = resumeAt

            if let refresh = load.refresh, Date().timeIntervalSince(load.loadedAt) >= Self.streamRefreshAge {
                NSLog("[OrpheusPlayer] stream failed, fetching new links: %@", message)
                refresh(resumeAt)
                return
            }

            if !load.mirrors.isEmpty {
                let next = load.mirrors.removeFirst()
                NSLog("[OrpheusPlayer] stream failed, trying the next mirror: %@", message)
                loadAvPlayerItem(trackId: load.trackId, url: next, headers: load.headers, segmentBase: load.segmentBase, startPosition: resumeAt, mirrors: load.mirrors, fallback: load.fallback, refresh: load.refresh, source: load.source,
                                 quality: load.quality)
                return
            }

            if let fallback = load.fallback {
                NSLog("[OrpheusPlayer] audio stream failed, falling back to MP4: %@", message)
                currentLoad = nil
                fallback(resumeAt)
                return
            }
        }

        NSLog("[OrpheusPlayer] playback failed: %@", message)
        onPlayerError?(message)
        onPlaybackStateChanged?(.idle)
        onIsPlayingChanged?(false)
        endTransitionTask()
    }

    /// JS matches English phrases to pick its message, and the system's own text is localized.
    private static func describe(_ error: Error?) -> String {
        guard let error = error else { return "unknown error" }
        var current: NSError? = error as NSError
        while let nsError = current {
            if nsError.domain == NSURLErrorDomain {
                return "Unable to connect: \(nsError.localizedDescription)"
            }
            current = nsError.userInfo[NSUnderlyingErrorKey] as? NSError
        }
        return error.localizedDescription
    }

    /// While the next stream loads nothing is playing, and iOS would suspend a background app.
    private func beginTransitionTask() {
        guard transitionTask == .invalid else { return }
        transitionTask = UIApplication.shared.beginBackgroundTask(withName: "OrpheusTrackTransition") { [weak self] in
            self?.endTransitionTask()
        }
    }

    private func endTransitionTask() {
        guard Thread.isMainThread else {
            DispatchQueue.main.async { [weak self] in
                self?.endTransitionTask()
            }
            return
        }
        guard transitionTask != .invalid else { return }
        UIApplication.shared.endBackgroundTask(transitionTask)
        transitionTask = .invalid
    }

    /// Reports a stream whose links couldn't be fetched, and lets pressing play retry the failed item.
    private func failLoad(_ message: String) {
        // The previous track's item may still be loaded, and it must not play on under this one.
        if loadedTrackId == nil {
            player.replaceCurrentItem(with: nil)
        }
        onPlayerError?(message)
        onPlaybackStateChanged?(.idle)
        DispatchQueue.main.async { [weak self] in
            self?.failedItem = nil
        }
        endTransitionTask()
        // A reload that restarted this lookup has its answer now.
        answerReloadLookup((false, "failed"))
    }

    /// These notifications can arrive on any thread, and other players in the app post them too.
    @objc private func playerDidFinishPlaying(note: NSNotification) {
        guard let item = note.object as? AVPlayerItem else { return }
        DispatchQueue.main.async { [weak self] in
            guard let self, item === self.player.currentItem else { return }
            self.handleAutoAdvance()
        }
    }

    /// A failed segment request leaves the item's status as ready, so only this reports it.
    @objc private func playerDidFailToPlayToEnd(note: NSNotification) {
        guard let item = note.object as? AVPlayerItem else { return }
        let error = note.userInfo?[AVPlayerItemFailedToPlayToEndTimeErrorKey] as? Error
        DispatchQueue.main.async { [weak self] in
            self?.handleStreamFailure(of: item, message: Self.describe(error))
        }
    }

    private func handleAutoAdvance() {
        // Either the queue has moved on while a stream loads, or this queue already ended.
        guard loadedTrackId != nil, !loadedTrackFinished else { return }
        beginTransitionTask()
        finishLoadedTrack(playedToEnd: true)

        if waitingForTrackEnd {
            stopForSleepTimer()
            GeneralStorage.shared.savePosition(index: queueManager.getCurrentIndex(), positionSec: 0)
            endTransitionTask()
            return
        }

        if repeatMode == .track, let trackId = loadedTrackId {
            // As on Android, each natural loop counts as a new start of the same track.
            replayLoadedTrack(trackId)
            return
        }
        
        skipToNext(reason: .auto)
    }

    /// Starts the loaded track over from the top, as a new listen of it.
    private func replayLoadedTrack(_ trackId: String) {
        loadedTrackFinished = false
        // A failure from here on resumes where it happens, not where this item first started.
        currentLoad?.startPosition = nil
        pendingStartPosition = nil
        onTrackStarted?(trackId, .repeatMode)
        if let range = loadedRange {
            let start = CMTime(seconds: range.absolutePosition(0), preferredTimescale: 1000)
            player.seek(to: start, toleranceBefore: .zero, toleranceAfter: .zero)
            GeneralStorage.shared.savePosition(index: queueManager.getCurrentIndex(), positionSec: 0)
        } else {
            player.seek(to: .zero)
        }
        if wantsPlayback {
            player.play()
        } else {
            endTransitionTask()
        }
    }

    /// Writes the listening record of the track the player holds, before anything replaces it.
    private func finishLoadedTrack(playedToEnd: Bool = false) {
        guard let track = loadedTrack, !loadedTrackFinished else { return }
        loadedTrackFinished = true

        // A track that never got a duration never played, so it leaves no record.
        let mediaDuration = player.currentItem?.duration.finiteSeconds ?? 0
        guard mediaDuration > 0 || (loadedRange != nil && player.currentItem?.status == .readyToPlay) else { return }
        let duration = loadedRange?.duration ?? mediaDuration
        let position = playedToEnd ? duration : loadedPosition()

        if playedToEnd {
            GeneralStorage.shared.clearTrackResume(id: track.resumeKey)
        } else {
            GeneralStorage.shared.saveTrackResume(id: track.resumeKey, position: position, duration: duration)
        }
        onTrackFinished?(track.id, position, duration, track.playbackRange?.startMs ?? 0)
    }

    /// Whether the player's clock describes the current queue entry. It doesn't before the
    /// entry's own item is ready, or while the queue has moved on and a stream is loading.
    private var playerHoldsCurrentEntry: Bool {
        guard let trackId = loadedTrackId, trackId == queueManager.getCurrentTrack()?.id else { return false }
        return player.currentItem?.status == .readyToPlay
    }

    private func loadedPosition() -> Double {
        let absolute = player.currentTime().finiteSeconds
        return loadedRange?.relativePosition(absolute) ?? absolute
    }

    private func currentEntryPosition() -> Double {
        return playerHoldsCurrentEntry ? loadedPosition() : pendingStartPosition ?? 0
    }

    /// Where a stream swapped in for the current entry carries on. A failed item still tells
    /// where it stopped, as `handleStreamFailure` reads it, even before that has run.
    private func swapPosition() -> Double {
        if loadedTrackId == queueManager.getCurrentTrack()?.id, player.currentItem?.status == .failed {
            let position = loadedPosition()
            return position > 0 ? position : pendingStartPosition ?? 0
        }
        return currentEntryPosition()
    }

    private func currentEntryDuration() -> Double {
        if let range = queueManager.getCurrentTrack()?.playbackRange { return range.duration }
        if playerHoldsCurrentEntry, let duration = player.currentItem?.duration.finiteSeconds, duration > 0 {
            return duration
        }
        return queueManager.getCurrentTrack()?.duration ?? 0
    }
    
    // MARK: - Queue Management
    
    func getQueue() -> [Track] {
        return queueManager.getPlaybackQueue()
    }
    
    func getCurrentTrack() -> Track? {
        return queueManager.getCurrentTrack()
    }
    
    func getTrack(at index: Int) -> Track? {
        let queue = queueManager.getQueue()
        guard index >= 0 && index < queue.count else { return nil }
        return queue[index]
    }

    func getAdjacentTracks() -> [String: Track?] {
        let prevIdx = queueManager.getPreviousIndex(repeatMode: repeatMode)
        let nextIdx = queueManager.getNextIndex(repeatMode: repeatMode)
        let queue = queueManager.getQueue()
        return [
            "previous": prevIdx.flatMap { $0 >= 0 && $0 < queue.count ? queue[$0] : nil },
            "next": nextIdx.flatMap { $0 >= 0 && $0 < queue.count ? queue[$0] : nil },
        ]
    }
    
    func getCurrentIndex() -> Int {
        return queueManager.getCurrentIndex()
    }
    
    func setQueue(_ tracks: [Track], startIndex: Int) {
        finishLoadedTrack()
        queueManager.setQueue(tracks, startFromIndex: startIndex, inputShuffleMode: shuffleMode)
        
        let currentIndex = queueManager.getCurrentIndex()
        if currentIndex >= 0 {
             playTrack(at: currentIndex, reason: .playlistChanged)
        } else {
             stopPlayback()
             saveState()
        }
        
        onQueueChanged?()
    }
    
    func replaceCurrentTrack(_ track: Track) -> Bool {
        guard queueManager.replaceTracks(with: track) else { return false }
        guard queueManager.getCurrentTrack()?.id == track.id else {
            GeneralStorage.shared.saveQueue(queueManager.getQueue())
            onQueueChanged?()
            return false
        }
        // A restored queue without an item and a queue at its end are both silent.
        if pendingLookup == nil && (loadedTrackId == nil || loadedTrackFinished) {
            wantsPlayback = false
        }
        finishLoadedTrack()
        GeneralStorage.shared.clearTrackResume(id: track.resumeKey)
        loadCurrentEntry(reason: .playlistChanged, startPosition: 0)
        onQueueChanged?()
        notifyPositionUpdate()
        updateNowPlayingInfo()
        return true
    }

    func getQueueCount() -> Int {
        return queueManager.getQueueCount()
    }
    
    func removeTrack(at position: Int) {
        guard let index = queueManager.backingIndex(forPlaybackPosition: position) else { return }
        let wasCurrent = queueManager.removeTrack(at: index)
        
        if wasCurrent {
             finishLoadedTrack()
             if queueManager.getQueueCount() == 0 {
                  stopPlayback()
             } else {
                  // Play new current or stop if none
                  if let current = queueManager.getCurrentTrack() {

                      playTrack(at: queueManager.getCurrentIndex(), reason: .playlistChanged)
                  } else {
                      stopPlayback()
                  }
             }
        }
        
        saveState()
        onQueueChanged?()
    }

    func moveTrack(fromIndex: Int, toIndex: Int) {
        guard queueManager.moveTrack(fromIndex: fromIndex, toIndex: toIndex) else { return }
        saveState()
        onQueueChanged?()
    }
    
    func clearQueue() {
        finishLoadedTrack()
        queueManager.clear()
        stopPlayback()
        updateNowPlayingInfo()
        saveState()
        onQueueChanged?()
    }

    func reverseRemainingQueue() {
        guard queueManager.reverseRemainingQueue() else { return }
        saveState()
        onQueueChanged?()
    }
    
    private func stopPlayback() {
        resumeAfterPreview = false
        cancelSleepTimer()
        loadedTrack = nil
        pendingStartPosition = nil
        pendingLookup = nil
        tapSwitch = nil
        cancelQualitySwitch()
        player.pause()
        player.replaceCurrentItem(with: nil)
        onPlaybackStateChanged?(.idle)
        onIsPlayingChanged?(false)
        notifyPositionUpdate()
        endTransitionTask()
    }
    
    func addToNext(track: Track) {
        queueManager.insertNext(track: track)
        saveState()
        onQueueChanged?()
    }
    
    func addToEnd(tracks: [Track], startFromId: String?, clearQueue: Bool) {
        if clearQueue {
            // Logic similar to setQueue
            var startIndex = 0
            if let startId = startFromId, let index = tracks.firstIndex(where: { $0.id == startId }) {
                startIndex = index
            }
            setQueue(tracks, startIndex: startIndex)
        } else {
            // Append
            let existingCount = queueManager.getQueueCount()
            queueManager.append(tracks: tracks)
            
            // Only the tracks just added can be started from, so an older copy never matches.
            if let startId = startFromId, let offset = tracks.firstIndex(where: { $0.id == startId }) {
                playTrack(at: existingCount + offset, reason: .playlistChanged)
            }
            saveState()
            onQueueChanged?()
        }
    }
    
    func setExecuteShuffleMode(_ enabled: Bool) {
        guard shuffleMode != enabled else { return }
        shuffleMode = enabled
        queueManager.setShuffleMode(enabled)
        saveState()
        onQueueChanged?()
    }
    
    func setExecuteRepeatMode(_ mode: RepeatMode) {
        repeatMode = mode
        saveState()
    }
    
    // MARK: - Playback Control
    
    func beginPreview(_ session: OrpheusPreviewSession) {
        guard preview !== session else { return }
        if let previous = preview {
            previous.stopForMainPlayback()
        } else {
            let resume = isPlaying() || (wantsPlayback && pendingLookup != nil)
            pause()
            resumeAfterPreview = resume
        }
        preview = session
    }

    func previewOutputDisconnected(_ session: OrpheusPreviewSession) {
        guard preview === session else { return }
        resumeAfterPreview = false
        stayPausedAfterInterruption = true
        session.pauseForInterruption()
    }

    func endPreview(_ session: OrpheusPreviewSession) {
        guard preview === session else { return }
        preview = nil
        let resume = resumeAfterPreview
        resumeAfterPreview = false
        if interrupted {
            stayPausedAfterInterruption = !resume
        } else if resume {
            play()
        }
    }

    private func takeOverFromPreview() {
        preview?.stopForMainPlayback()
        preview = nil
        resumeAfterPreview = false
    }

    func play() {
        takeOverFromPreview()
        wantsPlayback = true
        let currentIndex = queueManager.getCurrentIndex()
        guard currentIndex >= 0 else { return }

        if pendingLookup != nil {
            // Its stream is on the way, and starts when it arrives.
            notifyPlaybackState()
            return
        }

        guard let trackId = loadedTrackId else {
            // Nothing is loaded for this entry: a restored session, or a stream that couldn't be fetched.
            playTrack(at: currentIndex, reason: .auto, startPosition: pendingStartPosition)
            return
        }

        guard let item = player.currentItem, player.status != .failed, item.status != .failed, item !== failedItem else {
            // The item can't play any further, so load it again and carry on from where it stopped.
            let position = loadedPosition()
            playTrack(at: currentIndex, reason: .auto, startPosition: position > 0 ? position : pendingStartPosition)
            return
        }

        if loadedTrackFinished {
            // As on Android, playing again after the queue has ended starts its last track over.
            replayLoadedTrack(trackId)
            return
        }
        player.play()
    }

    func pause() {
        resumeAfterPreview = false
        wantsPlayback = false
        player.pause()
        // The player has nothing to report while a stream is still on the way.
        if pendingLookup != nil {
            notifyPlaybackState()
        }
    }
    
    func playNext() {
        skipToNext(reason: .seek)
    }
    
    func skipToNext(reason: TransitionReason) {
        let count = queueManager.getQueueCount()
        if count == 0 { return }
        
        guard let nextIndex = queueManager.getNextIndex(repeatMode: repeatMode) else {
             // Only a track that played out ends the queue. As on Android, asking for the
             // next track on the last one changes nothing.
             guard reason == .auto else { return }
             onPlaybackStateChanged?(.ended)
             // A finished queue should start over next time, not restore to its last second.
             GeneralStorage.shared.savePosition(index: queueManager.getCurrentIndex(), positionSec: 0)
             endTransitionTask()
             return
        }
        
        playTrack(at: nextIndex, reason: reason)
    }
    
    func skipToPrevious() {
        // 跟随 Media3 逻辑（或许是行业标准？），当播放超过 3s，「上一曲」的语义变成「重新播放」
        if currentEntryPosition() > 3.0 {
            seek(to: 0)
            return
        }
        
        guard let prevIndex = queueManager.getPreviousIndex(repeatMode: repeatMode) else {
             seek(to: 0)
             return
        }
        
        playTrack(at: prevIndex, reason: .seek)
    }
    
    func seek(to requestedSeconds: Double) {
        guard requestedSeconds.isFinite, let track = queueManager.getCurrentTrack() else { return }
        let seconds = track.playbackRange?.clamp(requestedSeconds) ?? requestedSeconds
        // Without an item of its own the entry has nothing to seek, so it starts from here
        // instead: a restored session before its first play, or a stream still on the way.
        if loadedTrackId == nil || (pendingLookup != nil && loadedRange != nil) {
            pendingStartPosition = seconds
            GeneralStorage.shared.savePosition(index: queueManager.getCurrentIndex(), positionSec: seconds)
            onPositionUpdate?(seconds, track.playbackDuration, 0)
            updateNowPlayingInfo()
            return
        }

        // Moving back into a track that has played to its end makes this a new listen of it.
        if loadedTrackFinished, let trackId = loadedTrackId {
            loadedTrackFinished = false
            onTrackStarted?(trackId, .seek)
        }

        let item = player.currentItem
        let completion: (Bool) -> Void = { [weak self] finished in
            guard finished else { return }
            DispatchQueue.main.async {
                guard let self, self.player.currentItem === item else { return }
                self.savePositionState()
                self.updateNowPlayingInfo()
            }
        }
        if let range = loadedRange {
            pendingStartPosition = seconds
            currentLoad?.startPosition = seconds
            let time = CMTime(seconds: range.absolutePosition(seconds), preferredTimescale: 1000)
            player.seek(to: time, toleranceBefore: .zero, toleranceAfter: .zero, completionHandler: completion)
        } else {
            player.seek(to: CMTime(seconds: seconds, preferredTimescale: 1000), completionHandler: completion)
        }
    }
    
    // MARK: - Track Loading
    
    private func playTrack(at index: Int, reason: TransitionReason, startPosition: Double? = nil) {
        // Natural ends have already settled, and a retry stays on the same track. Neither of
        // them is a request to play, so a pause that came just before still holds.
        if reason != .auto {
            takeOverFromPreview()
            finishLoadedTrack()
            wantsPlayback = true
        }
        queueManager.skipTo(backingIndex: index)
        loadCurrentEntry(reason: reason, startPosition: startPosition)
    }

    private func loadCurrentEntry(reason: TransitionReason, startPosition: Double?) {
        loadedTrack = nil
        // Anything still being fetched belonged to the entry this one replaces.
        pendingLookup = nil
        tapSwitch = nil
        cancelQualitySwitch()

        guard let track = queueManager.getCurrentTrack() else {
            return
        }

        let startPosition = track.resumePosition(startPosition ?? GeneralStorage.shared.trackResumePosition(id: track.resumeKey))
        pendingStartPosition = startPosition
        
        onTrackStarted?(track.id, reason)
        saveState()
        
        let urlString = track.url
        let quality = GeneralStorage.shared.preferredAudioQuality
        // An open quality panel still shows the previous track. This one's quality is unknown until
        // its item is ready, and reported then; a repeat replays the same item and keeps it.
        onAudioQualityChanged?(AudioQualityInfo(preferredQuality: quality, actualKind: .unknown))

        // Check for local download first
        if let localUrl = OrpheusDownloadManager.shared.getDownloadedFileUrl(id: track.downloadKey) {
             // Use local file
             loadAvPlayerItem(trackId: track.id, url: localUrl.absoluteString, headers: nil, startPosition: startPosition,
                              quality: AudioQualityInfo(preferredQuality: quality, actualKind: .local, isFromDownloadCache: true))
             return
        }

        if urlString.starts(with: "orpheus://bilibili") {
            // The previous track must not play on, or lend its position, under this one while the
            // stream is fetched. Nothing is audible until then, so keep the app running.
            beginTransitionTask()
            player.pause()
            player.replaceCurrentItem(with: nil)
            resolveAndPlayBilibili(url: urlString, trackId: track.id, startPosition: startPosition, quality: quality)
        } else {
            loadAvPlayerItem(trackId: track.id, url: urlString, headers: nil, startPosition: startPosition,
                             quality: AudioQualityInfo(preferredQuality: quality, actualKind: .local))
        }
    }

    private func resolveAndPlayBilibili(url: String, trackId: String, startPosition: Double? = nil, quality: AudioQualityPreference) {
        guard let uri = URL(string: url),
              let components = URLComponents(url: uri, resolvingAgainstBaseURL: false) else {

            failLoad("Invalid Bilibili URL")
            return
        }
        
        let bvid = components.queryItems?.first(where: { $0.name == "bvid" })?.value
        let cid = components.queryItems?.first(where: { $0.name == "cid" })?.value
        
        guard let bvid = bvid else {

            failLoad("Missing bvid in URL")
            return
        }
        
        if let cid = cid {
            fetchBilibiliPlayUrl(bvid: bvid, cid: cid, trackId: trackId, startPosition: startPosition, quality: quality)
        } else {
            let lookup = beginLookup()
            BilibiliApi.shared.getPageList(bvid: bvid) { [weak self] result in
                DispatchQueue.main.async {
                    guard let self = self, self.pendingLookup == lookup else { return }
                    switch result {
                    case .success(let cidInt):

                        self.fetchBilibiliPlayUrl(bvid: bvid, cid: String(cidInt), trackId: trackId, startPosition: startPosition, quality: quality)
                    case .failure(let error):
                        self.pendingLookup = nil
                        self.failLoad(Self.describe(error))
                    }
                }
            }
        }
    }

    /// Marks a stream lookup for the current entry as in flight, replacing any earlier one.
    private func beginLookup() -> UUID {
        let lookup = UUID()
        let wasIdle = pendingLookup == nil
        pendingLookup = lookup
        if wasIdle {
            notifyPlaybackState()
        }
        return lookup
    }

    /// `lookupQuality` is what the stream is chosen by when it differs from `quality`, the choice
    /// the entry keeps: after a Hi-Res or Dolby stream failed, a lower one is asked for instead.
    /// Such a step-down sets `thenMp4`: when it finds nothing, the MP4 is tried before giving up.
    private func fetchBilibiliPlayUrl(bvid: String, cid: String, trackId: String, startPosition: Double? = nil, audioOnly: Bool = true,
                                      quality: AudioQualityPreference, lookupQuality: AudioQualityPreference? = nil, thenMp4: Bool = false) {
        let lookupQuality = lookupQuality ?? quality
        // The spectrum tap needs a real audio track, which an HLS asset doesn't expose.
        let forSpectrum = audioOnly && GeneralStorage.shared.isSpectrumVisualizerEnabled
        let lookup = beginLookup()
        // A step-down asked for as audio is the MP4 already while the spectrum is on.
        let mp4Next: (() -> Void)? = thenMp4 && audioOnly && !forSpectrum ? { [weak self] in
            self?.fetchBilibiliPlayUrl(bvid: bvid, cid: cid, trackId: trackId, startPosition: startPosition, audioOnly: false, quality: quality)
        } : nil
        BilibiliApi.shared.getPlayStream(bvid: bvid, cid: cid, audioOnly: audioOnly && !forSpectrum, quality: lookupQuality) { [weak self] result in
            DispatchQueue.main.async {
                guard let self = self, self.pendingLookup == lookup else { return }
                self.pendingLookup = nil
                switch result {
                case .success(let stream):
                    guard let url = stream.urls.first else {
                        if let mp4Next = mp4Next {
                            mp4Next()
                            return
                        }
                        self.failLoad("AudioStreamError: no playable stream")
                        return
                    }
                    // A seek during initial lookup or clip failover supersedes the requested position.
                    let usePending = self.loadedTrackId == nil || self.loadedRange != nil
                    let startPosition = usePending ? self.pendingStartPosition : startPosition
                    self.loadResolvedStream(stream, url: url, source: BilibiliSource(bvid: bvid, cid: cid), trackId: trackId,
                                            startPosition: startPosition, audioOnly: audioOnly, forSpectrum: forSpectrum, quality: quality,
                                            lookupQuality: lookupQuality)
                    self.answerReloadLookup((true, "reloaded"))
                case .failure(let error):
                    if let mp4Next = mp4Next {
                        NSLog("[OrpheusPlayer] the step-down lookup failed, trying the MP4: %@", Self.describe(error))
                        mp4Next()
                        return
                    }
                    self.failLoad(Self.describe(error))
                }
            }
        }
    }

    /// Plays a stream looked up for the current entry, with the MP4 and new links within reach.
    /// Both are looked up with the quality this stream was, not with the current choice.
    /// `audioOnly` is what was asked for, and `forSpectrum` that the spectrum made it the MP4.
    /// New links are asked for the same way, so they come as the MP4 only while the spectrum is on.
    /// `url` is the stream's first link, which every caller has already checked for. A quality
    /// switch hands in the asset it has already loaded for that link.
    private func loadResolvedStream(_ stream: BilibiliStream, url: String, source: BilibiliSource, trackId: String, startPosition: Double?,
                                    audioOnly: Bool, forSpectrum: Bool, quality: AudioQualityPreference,
                                    lookupQuality: AudioQualityPreference? = nil,
                                    preparedAsset: AVURLAsset? = nil, preparedLoader: DashAudioPlaylistLoader? = nil) {
        let lookupQuality = lookupQuality ?? quality
        if let measured = stream.measuredLoudness, let uri = queueManager.getCurrentTrack()?.url {
            GeneralStorage.shared.saveLoudness(uri: uri, measured: measured)
        }
        // A Dolby or Hi-Res stream this device can't play gives way to the next stream down,
        // so it doesn't drop straight to the MP4 while an AAC stream is on offer.
        let lowerQuality: AudioQualityPreference? = {
            switch stream.kind {
            case .dolby: return .hires
            case .hires: return .high
            default: return nil
            }
        }()
        // Keep the MP4 as a last resort if the audio stream can't be played.
        let fallback: ((Double?) -> Void)? = stream.segmentBase == nil ? nil : { [weak self] position in
            if let lowerQuality = lowerQuality {
                self?.fetchBilibiliPlayUrl(bvid: source.bvid, cid: source.cid, trackId: trackId, startPosition: position, audioOnly: true, quality: quality,
                                           lookupQuality: lowerQuality, thenMp4: true)
            } else {
                self?.fetchBilibiliPlayUrl(bvid: source.bvid, cid: source.cid, trackId: trackId, startPosition: position, audioOnly: false, quality: quality)
            }
        }
        let refresh: (Double?) -> Void = { [weak self] position in
            self?.fetchBilibiliPlayUrl(bvid: source.bvid, cid: source.cid, trackId: trackId, startPosition: position, audioOnly: audioOnly, quality: quality,
                                       lookupQuality: lookupQuality)
        }
        loadAvPlayerItem(trackId: trackId, url: url, headers: BilibiliApi.browserHeaders, segmentBase: stream.segmentBase, startPosition: startPosition,
                         mirrors: Array(stream.urls.dropFirst()), fallback: fallback, refresh: refresh,
                         source: source, quality: Self.qualityInfo(of: stream, preferred: quality, fallbackReason: forSpectrum ? .spectrum : nil),
                         preparedAsset: preparedAsset, preparedLoader: preparedLoader)
    }

    private static func qualityInfo(of stream: BilibiliStream, preferred: AudioQualityPreference,
                                    fallbackReason: AudioQualityFallbackReason? = nil) -> AudioQualityInfo {
        return AudioQualityInfo(preferredQuality: preferred, actualKind: stream.kind, actualStreamId: stream.streamId,
                                codecs: stream.codecs, bandwidth: stream.bandwidth, availableQualities: stream.availableQualities,
                                fallbackReason: fallbackReason)
    }

    /// Same rule as Android: only tracks louder than Bilibili's -14 LUFS target are turned down.
    private func applyLoudness() {
        let measured = queueManager.getCurrentTrack().map { GeneralStorage.shared.measuredLoudness(uri: $0.url) } ?? 0
        guard GeneralStorage.shared.isLoudnessNormalizationEnabled, measured != 0 else {
            player.volume = 1
            return
        }
        player.volume = min(1, Float(pow(10, (-14 - measured) / 20)))
    }

    func refreshLoudness() {
        DispatchQueue.main.async { [weak self] in
            self?.applyLoudness()
        }
    }

    /// The asset for a stream: a generated HLS playlist for a DASH audio file, the URL itself
    /// otherwise. AVAssetResourceLoader only keeps a weak reference to its delegate, so whoever
    /// keeps the asset keeps the loader too.
    static func makeAsset(url: URL, mediaUrl: String, headers: [String: String]?,
                                  segmentBase: BilibiliPlayUrlResponse.SegmentBase?) -> (asset: AVURLAsset, loader: DashAudioPlaylistLoader?) {
        var options: [String: Any] = [:]
        if let headers = headers {
            options["AVURLAssetHTTPHeaderFieldsKey"] = headers
        }
        guard let segmentBase = segmentBase else {
            return (AVURLAsset(url: url, options: options), nil)
        }
        let loader = DashAudioPlaylistLoader(mediaUrl: mediaUrl, segmentBase: segmentBase, headers: headers ?? [:])
        let asset = AVURLAsset(url: DashAudioPlaylistLoader.playlistUrl, options: options)
        asset.resourceLoader.setDelegate(loader, queue: loader.queue)
        return (asset, loader)
    }

    /// `preparedAsset` comes already loaded, from a move to the MP4 with its `audioMix`, or from a
    /// quality switch with the `preparedLoader` that serves its playlist.
    private func loadAvPlayerItem(trackId: String, url: String, headers: [String: String]?, segmentBase: BilibiliPlayUrlResponse.SegmentBase? = nil, startPosition: Double? = nil,
                                  mirrors: [String] = [], fallback: ((Double?) -> Void)? = nil, refresh: ((Double?) -> Void)? = nil,
                                  source: BilibiliSource? = nil, quality: AudioQualityInfo, preparedAsset: AVURLAsset? = nil,
                                  preparedLoader: DashAudioPlaylistLoader? = nil, audioMix: AVMutableAudioMix? = nil) {
        guard Thread.isMainThread else {
            DispatchQueue.main.async { [weak self] in
                self?.loadAvPlayerItem(trackId: trackId, url: url, headers: headers, segmentBase: segmentBase, startPosition: startPosition, mirrors: mirrors, fallback: fallback, refresh: refresh,
                                       source: source, quality: quality, preparedAsset: preparedAsset, preparedLoader: preparedLoader, audioMix: audioMix)
            }
            return
        }
        guard let nsUrl = URL(string: url) else {
            failLoad("Invalid stream URL")
            return
        }
        // This item replaces the one a move to the MP4 was waiting to replace.
        tapSwitch = nil

        let asset: AVURLAsset
        let playlistLoader: DashAudioPlaylistLoader?
        if let preparedAsset = preparedAsset {
            asset = preparedAsset
            playlistLoader = preparedLoader
        } else {
            (asset, playlistLoader) = Self.makeAsset(url: nsUrl, mediaUrl: url, headers: headers, segmentBase: segmentBase)
        }
        guard let track = queueManager.getCurrentTrack(), track.id == trackId else { return }
        if track.playbackRange != nil && player.rate > 0 {
            // A replacement item inherits the rate. Queue the exact seek before it can play.
            player.pause()
        }
        currentLoad = StreamLoad(trackId: trackId, headers: headers, segmentBase: segmentBase, startPosition: startPosition, mirrors: mirrors, fallback: fallback, refresh: refresh,
                                 playlistLoader: playlistLoader, source: source, quality: quality)
        loadedTrack = track
        loadedTrackFinished = false
        pendingStartPosition = startPosition

        let item = AVPlayerItem(asset: asset)
        if let range = loadedRange {
            // AVPlayer posts its normal end notification at this boundary, even in the background.
            item.forwardPlaybackEndTime = CMTime(seconds: range.endMs / 1000, preferredTimescale: 1000)
        }
        if let audioMix = audioMix {
            item.audioMix = audioMix
        } else if segmentBase == nil {
            attachSpectrumTap(to: item, asset: asset)
        }

        applyLoudness()
        player.replaceCurrentItem(with: item)
        let relative = startPosition ?? 0
        let absolute = loadedRange?.absolutePosition(relative) ?? relative
        if absolute > 0 {
            let time = CMTime(seconds: absolute, preferredTimescale: 1000)
            player.seek(to: time, toleranceBefore: .zero, toleranceAfter: .zero)
        }
        if wantsPlayback {
            player.play()
        } else {
            // Paused while the stream was on the way. Nothing will start playing to end the task.
            endTransitionTask()
        }

        // A stream asked for before the spectrum was turned on can still arrive as HLS.
        if segmentBase != nil, GeneralStorage.shared.isSpectrumVisualizerEnabled {
            startTapSwitch()
        }
    }

    /// Loading a remote asset's tracks waits on the network, so this must stay asynchronous.
    private func attachSpectrumTap(to item: AVPlayerItem, asset: AVAsset) {
        asset.loadTracks(withMediaType: .audio) { [weak item] tracks, _ in
            guard let audioMix = tracks?.first.flatMap({ Self.spectrumMix(for: $0) }) else { return }
            DispatchQueue.main.async {
                item?.audioMix = audioMix
            }
        }
    }

    private static func spectrumMix(for track: AVAssetTrack) -> AVMutableAudioMix? {
        guard let tap = AudioSpectrumAnalyzer.shared.createTap() else { return nil }
        let inputParams = AVMutableAudioMixInputParameters(track: track)
        inputParams.audioTapProcessor = tap
        let audioMix = AVMutableAudioMix()
        audioMix.inputParameters = [inputParams]
        return audioMix
    }

    // MARK: - Spectrum

    /// The spectrum reads the audio through a tap, which an HLS item can't take. Turned on while
    /// one plays, it moves the track to the MP4 instead of waiting for the next track.
    func spectrumVisualizerChanged(enabled: Bool) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            if enabled {
                self.startTapSwitch()
            } else {
                self.tapSwitch = nil
            }
        }
    }

    /// The HLS item keeps playing while the MP4 is fetched and its tracks load, so the swap only
    /// waits for the MP4 to buffer at the position playback has reached by then.
    private func startTapSwitch() {
        // A reload for a new quality choice goes first, and starts this move once it is done, loaded or not.
        guard tapSwitch == nil, qualitySwitch == nil, pendingLookup == nil, !loadedTrackFinished,
              let load = currentLoad, load.segmentBase != nil, let source = load.source,
              let trackId = loadedTrackId, trackId == load.trackId,
              let item = player.currentItem, item.status != .failed, item !== failedItem else { return }
        let token = UUID()
        tapSwitch = token
        let quality = load.quality.preferredQuality
        // Anything that replaced the HLS item meanwhile, or turned the spectrum off, ends the move.
        let stillWanted: () -> Bool = { [weak self, weak item] in
            guard let self = self, self.tapSwitch == token else { return false }
            guard let item = item, self.player.currentItem === item, self.loadedTrackId == trackId, !self.loadedTrackFinished else {
                self.tapSwitch = nil
                return false
            }
            return true
        }

        BilibiliApi.shared.getPlayStream(bvid: source.bvid, cid: source.cid, audioOnly: false) { [weak self] result in
            DispatchQueue.main.async {
                guard let self = self, stillWanted() else { return }
                guard case .success(let stream) = result, stream.segmentBase == nil,
                      let url = stream.urls.first, let nsUrl = URL(string: url) else {
                    // The spectrum then starts with the next track.
                    NSLog("[OrpheusPlayer] couldn't fetch the MP4 for the spectrum")
                    self.tapSwitch = nil
                    return
                }
                let asset = AVURLAsset(url: nsUrl, options: ["AVURLAssetHTTPHeaderFieldsKey": BilibiliApi.browserHeaders])
                asset.loadTracks(withMediaType: .audio) { [weak self] tracks, _ in
                    let audioMix = tracks?.first.flatMap { Self.spectrumMix(for: $0) }
                    DispatchQueue.main.async {
                        guard let self = self, stillWanted() else { return }
                        self.tapSwitch = nil
                        guard let audioMix = audioMix else {
                            NSLog("[OrpheusPlayer] the MP4 for the spectrum has no audio track to tap")
                            return
                        }
                        let position = self.currentEntryPosition()
                        NSLog("[OrpheusPlayer] spectrum turned on, moving to the MP4 at %.1fs", position)
                        // Nothing is audible until the MP4 has buffered, as at a failover.
                        self.beginTransitionTask()
                        // Asked for as audio, new links come as the MP4 while the spectrum stays on.
                        let refresh: (Double?) -> Void = { [weak self] position in
                            self?.fetchBilibiliPlayUrl(bvid: source.bvid, cid: source.cid, trackId: trackId, startPosition: position, audioOnly: true,
                                                       quality: quality)
                        }
                        self.loadAvPlayerItem(trackId: trackId, url: url, headers: BilibiliApi.browserHeaders, startPosition: position,
                                              mirrors: Array(stream.urls.dropFirst()), refresh: refresh, source: source,
                                              quality: Self.qualityInfo(of: stream, preferred: quality, fallbackReason: .spectrum),
                                              preparedAsset: asset, audioMix: audioMix)
                    }
                }
            }
        }
    }

    // MARK: - Audio quality

    /// What the quality panel shows for the current entry; nil without one. A stream AVPlayer
    /// hasn't accepted yet reads as unknown, so a quality it refuses is never shown as playing.
    func getCurrentAudioQuality() -> AudioQualityInfo? {
        guard let track = queueManager.getCurrentTrack() else { return nil }
        guard let load = currentLoad, load.trackId == track.id, loadedTrackId == track.id else {
            // The stream is still on its way, or never arrived.
            return AudioQualityInfo(preferredQuality: GeneralStorage.shared.preferredAudioQuality, actualKind: .unknown)
        }
        return player.currentItem?.status == .readyToPlay ? load.quality : load.quality.unconfirmed
    }

    /// Tells JS what the current item plays, once AVPlayer has accepted it.
    private func reportAudioQuality() {
        guard let item = player.currentItem, item.status == .readyToPlay, item !== failedItem,
              let load = currentLoad, load.trackId == loadedTrackId else { return }
        onAudioQualityChanged?(load.quality)
    }

    typealias QualityReloadResult = (reloaded: Bool, reason: String)

    /// Looks the current track up again with the quality choice just made. The reasons for not
    /// reloading are Android's, which JS turns into messages, plus "failed".
    /// The return value is the answer known right away. `completion` gets the final one: for a
    /// reload of the playing track that is after the new stream's lookup, so a lookup that
    /// fails or brings no links reads as "failed" instead of a reload JS waits on in vain.
    @discardableResult
    func reloadCurrentTrackForQualityChange(completion: ((QualityReloadResult) -> Void)? = nil) -> QualityReloadResult {
        let result = beginQualityReload(completion: completion)
        if result.reason != "switching" {
            completion?(result)
            return result
        }
        return (true, "reloaded")
    }

    /// "switching" means `completion` is answered later, by the quality switch.
    private func beginQualityReload(completion: ((QualityReloadResult) -> Void)?) -> QualityReloadResult {
        guard let track = queueManager.getCurrentTrack() else { return (false, "no_track") }
        guard track.url.starts(with: "orpheus://bilibili") else { return (false, "not_bilibili") }
        if OrpheusDownloadManager.shared.getDownloadedFileUrl(id: track.downloadKey) != nil {
            return (false, "downloaded")
        }
        let loadedSource = loadedTrackId == track.id && player.currentItem != nil ? currentLoad?.source : nil
        // Nothing of this track is loaded and no lookup is on its way, as in a restored session before
        // its first play or after a failed lookup. Play looks it up with the new choice, spectrum or not.
        if pendingLookup == nil, loadedSource == nil {
            return (false, "not_loaded")
        }
        // With the spectrum on, what plays is its MP4, which comes in one quality, or soon will be: a
        // lookup on its way and a move under way end there too. Only an HLS item the move couldn't
        // replace switches, and moves to the MP4 again after.
        let hlsDespiteSpectrum = pendingLookup == nil && tapSwitch == nil && currentLoad?.segmentBase != nil
        if GeneralStorage.shared.isSpectrumVisualizerEnabled, !hlsDespiteSpectrum {
            return (false, "spectrum")
        }
        let quality = GeneralStorage.shared.preferredAudioQuality
        // A lookup on its way for this entry, its first or one after a failure, is made again with the
        // new choice, and the reload is answered once that lookup lands. A quality switch still waiting
        // would land the earlier choice. The answer is set up first: an invalid URL fails at once.
        if pendingLookup != nil {
            cancelQualitySwitch()
            qualitySwitchCompletion = completion
            reloadAwaitsLookup = true
            resolveAndPlayBilibili(url: track.url, trackId: track.id, startPosition: pendingStartPosition, quality: quality)
            return (true, "switching")
        }
        // A queue that has ended replays its last item as it is, so the choice applies from the next track.
        guard !loadedTrackFinished, let source = loadedSource else { return (false, "no_track") }
        startQualitySwitch(trackId: track.id, source: source, quality: quality, completion: completion)
        return (true, "switching")
    }

    /// Drops a quality switch whose track was replaced or stopped. Its reload reads as having
    /// nothing to reload: whatever loads next looks the choice up afresh.
    private func cancelQualitySwitch() {
        qualitySwitch = nil
        finishQualitySwitch((false, "no_track"))
    }

    private func finishQualitySwitch(_ result: QualityReloadResult) {
        reloadAwaitsLookup = false
        let completion = qualitySwitchCompletion
        qualitySwitchCompletion = nil
        completion?(result)
    }

    /// Answers a reload that restarted the entry's lookup, once that lookup has loaded its stream or
    /// failed. A quality switch's own answer is left alone: lookups landing meanwhile aren't its own.
    private func answerReloadLookup(_ result: QualityReloadResult) {
        guard reloadAwaitsLookup else { return }
        finishQualitySwitch(result)
    }

    /// A move to the MP4 that the spectrum asked for during a quality reload waits for the
    /// reload's item. When the reload loads nothing, the move starts here instead.
    private func resumeSpectrumMove() {
        if GeneralStorage.shared.isSpectrumVisualizerEnabled {
            startTapSwitch()
        }
    }

    /// The track keeps playing while its new stream is looked up and the new asset loads, as with
    /// the move to the MP4. The swap happens at the position playback has reached by then.
    private func startQualitySwitch(trackId: String, source: BilibiliSource, quality: AudioQualityPreference,
                                    completion: ((QualityReloadResult) -> Void)?) {
        guard let item = player.currentItem else { return }
        // One switch at a time; an earlier one still waiting is answered as replaced.
        cancelQualitySwitch()
        let token = UUID()
        qualitySwitch = token
        qualitySwitchCompletion = completion
        // A skip or a stop cancels the switch, which answers it. A failover or the end of the track
        // replaced the item meanwhile: answered here, and the spectrum's move goes ahead.
        let stillWanted: () -> Bool = { [weak self, weak item] in
            guard let self = self, self.qualitySwitch == token else { return false }
            guard let item = item, self.player.currentItem === item, self.loadedTrackId == trackId, !self.loadedTrackFinished else {
                self.qualitySwitch = nil
                // Another track means the choice applies to whatever plays next; the same
                // one was reloaded by a failover with its old choice, so this switch failed.
                self.finishQualitySwitch(self.loadedTrackId == trackId ? (false, "failed") : (false, "no_track"))
                self.resumeSpectrumMove()
                return false
            }
            return true
        }
        let giveUp: (String) -> Void = { [weak self] reason in
            guard let self = self else { return }
            NSLog("[OrpheusPlayer] %@", reason)
            self.qualitySwitch = nil
            self.finishQualitySwitch((false, "failed"))
            self.resumeSpectrumMove()
        }
        // Asked for as audio: the spectrum is off, or on while an HLS item its move couldn't
        // replace plays. Whenever the spectrum is on, the new item then moves to the MP4.
        BilibiliApi.shared.getPlayStream(bvid: source.bvid, cid: source.cid, audioOnly: true, quality: quality) { [weak self] result in
            DispatchQueue.main.async {
                guard let self = self, stillWanted() else { return }
                let stream: BilibiliStream
                switch result {
                case .success(let found):
                    stream = found
                case .failure(let error):
                    giveUp("couldn't reload for quality \(quality.rawValue): \(Self.describe(error))")
                    return
                }
                guard let url = stream.urls.first, let nsUrl = URL(string: url) else {
                    giveUp("the stream for quality \(quality.rawValue) has no links, keeping the current one")
                    return
                }
                let (asset, loader) = Self.makeAsset(url: nsUrl, mediaUrl: url, headers: BilibiliApi.browserHeaders, segmentBase: stream.segmentBase)
                // Loading the asset fetches the playlist, or the MP4's header, while the old item plays on.
                // Whatever comes of it the swap goes ahead: a stream that then fails falls back as usual.
                asset.loadTracks(withMediaType: .audio) { _, _ in
                    DispatchQueue.main.async {
                        guard stillWanted() else { return }
                        self.qualitySwitch = nil
                        let position = self.swapPosition()
                        NSLog("[OrpheusPlayer] reloading for quality %@ at %.1fs", quality.rawValue, position)
                        // A refresh or the MP4 fallback that a failure started meanwhile must not land on top of this.
                        self.pendingLookup = nil
                        // Nothing is audible until the new stream has buffered, as at a failover.
                        self.beginTransitionTask()
                        self.loadResolvedStream(stream, url: url, source: source, trackId: trackId, startPosition: position, audioOnly: true,
                                                forSpectrum: false, quality: quality, preparedAsset: asset, preparedLoader: loader)
                        self.finishQualitySwitch((true, "reloaded"))
                    }
                }
            }
        }
    }

    // MARK: - Notification

    private func notifyPositionUpdate() {
        onPositionUpdate?(currentEntryPosition(), currentEntryDuration(), getBufferedPosition())
        
        // Update lock screen progress occasionally or on state change
        // MPNowPlayingInfoCenter handles 'elapsedPlaybackTime' automatically so we mainly update on rate/status changes.

        // Pauses and track changes save on their own; this covers a crash or kill mid-track.
        if player.timeControlStatus == .playing, Date().timeIntervalSince(lastPositionSave) >= Self.positionSaveInterval {
            savePositionState()
        }
    }
    
    private func notifyPlaybackState() {
        var state: PlaybackState = .idle
        switch player.timeControlStatus {
        case .paused:
            state = .ready

        case .waitingToPlayAtSpecifiedRate:
            state = .buffering

        case .playing:
            state = .ready

        @unknown default:
            state = .idle

        }

        // Nothing is loaded while a stream is on the way, but playback is about to start.
        if pendingLookup != nil && wantsPlayback {
            state = .buffering
        }
        
        onPlaybackStateChanged?(state)
        onIsPlayingChanged?(isPlaying())
        
        if state == .ready || state == .idle {
             savePositionState()
        }
        
        updateNowPlayingInfo()
    }
    
    // MARK: - System Integration
    
    private func setupAudioSession() {
        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.playback, mode: .default, options: [])
            try session.setActive(true)
            
            // Interruption observer
            NotificationCenter.default.addObserver(self, selector: #selector(handleInterruption), name: AVAudioSession.interruptionNotification, object: session)
        } catch {

        }
    }
    
    func setAllowSimultaneousPlayback(_ enabled: Bool) throws {
        try AVAudioSession.sharedInstance().setCategory(
            .playback,
            mode: .default,
            options: enabled ? [.mixWithOthers] : []
        )
    }

    @objc private func handleInterruption(notification: Notification) {
        guard Thread.isMainThread else {
            DispatchQueue.main.async { [weak self] in
                self?.handleInterruption(notification: notification)
            }
            return
        }
        guard let userInfo = notification.userInfo,
              let typeValue = userInfo[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: typeValue) else { return }
        
        if type == .began {
            interrupted = true
            if let preview {
                stayPausedAfterInterruption = true
                preview.pauseForInterruption()
            } else {
                stayPausedAfterInterruption = false
                pause()
            }
        } else if type == .ended {
            interrupted = false
            let options = AVAudioSession.InterruptionOptions(rawValue: userInfo[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0)
            if preview != nil {
                if !options.contains(.shouldResume) { resumeAfterPreview = false }
            } else if options.contains(.shouldResume) && !stayPausedAfterInterruption {
                play()
            }
        }
    }
    
    private func setupRemoteCommands() {
        let commandCenter = MPRemoteCommandCenter.shared()
        
        commandCenter.togglePlayPauseCommand.isEnabled = true
        commandCenter.playCommand.isEnabled = true
        commandCenter.pauseCommand.isEnabled = true
        commandCenter.nextTrackCommand.isEnabled = true
        commandCenter.previousTrackCommand.isEnabled = true
        commandCenter.changePlaybackPositionCommand.isEnabled = true
        
        commandCenter.togglePlayPauseCommand.addTarget { [weak self] event in
            guard let self = self else { return .commandFailed }
            if self.isPlaying() {
                self.pause()
            } else {
                self.play()
            }
            return .success
        }
        
        commandCenter.playCommand.addTarget { [weak self] event in
            self?.play()
            return .success
        }
        
        commandCenter.pauseCommand.addTarget { [weak self] event in
            self?.pause()
            return .success
        }
        
        commandCenter.nextTrackCommand.addTarget { [weak self] event in
            self?.playNext()
            return .success
        }
        
        commandCenter.previousTrackCommand.addTarget { [weak self] event in
            self?.skipToPrevious()
            return .success
        }
        
        commandCenter.changePlaybackPositionCommand.addTarget { [weak self] event in
            if let event = event as? MPChangePlaybackPositionCommandEvent {
                self?.seek(to: event.positionTime)
                return .success
            }
            return .commandFailed
        }
    }
    
    private func updateNowPlayingInfo() {
        guard Thread.isMainThread else {
            DispatchQueue.main.async { [weak self] in
                self?.updateNowPlayingInfo()
            }
            return
        }

        guard let track = getCurrentTrack() else {
            MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
            return
        }

        var info: [String: Any] = [
            MPMediaItemPropertyTitle: track.title ?? "Unknown Title",
            MPMediaItemPropertyArtist: track.artist ?? "Unknown Artist",
            MPNowPlayingInfoPropertyElapsedPlaybackTime: currentEntryPosition(),
            MPNowPlayingInfoPropertyPlaybackRate: player.rate,
            MPNowPlayingInfoPropertyDefaultPlaybackRate: playbackSpeed,
            MPNowPlayingInfoPropertyMediaType: MPNowPlayingInfoMediaType.audio.rawValue,
            MPNowPlayingInfoPropertyIsLiveStream: false,
            MPNowPlayingInfoPropertyPlaybackQueueIndex: queueManager.getCurrentIndex(),
            MPNowPlayingInfoPropertyPlaybackQueueCount: queueManager.getQueueCount()
        ]

        let duration = currentEntryDuration()
        if duration > 0 {
            info[MPMediaItemPropertyPlaybackDuration] = duration
        }

        if let artworkUrl = track.artwork {
            let retryDue = nowPlayingArtworkRetryDate.map { $0 <= Date() } ?? false
            if artworkUrl != nowPlayingArtworkUrl || retryDue {
                loadNowPlayingArtwork(from: artworkUrl)
            } else if let artwork = nowPlayingArtwork {
                info[MPMediaItemPropertyArtwork] = artwork
            }
        }

        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
    }

    private func loadNowPlayingArtwork(from urlString: String) {
        nowPlayingArtworkUrl = urlString
        nowPlayingArtwork = nil
        nowPlayingArtworkRetryDate = nil
        guard let url = URL(string: urlString) else { return }
        downloadImage(url: url) { [weak self] image in
            guard let self, self.nowPlayingArtworkUrl == urlString else { return }
            guard let image else {
                // Waiting keeps a URL that never decodes from costing a download per update.
                self.nowPlayingArtworkRetryDate = Date().addingTimeInterval(60)
                return
            }
            self.nowPlayingArtwork = MPMediaItemArtwork(boundsSize: image.size) { _ in image }
            self.updateNowPlayingInfo()
        }
    }

    private func downloadImage(url: URL, completion: @escaping (UIImage?) -> Void) {
        URLSession.shared.dataTask(with: url) { data, _, _ in
            let image = data.flatMap { UIImage(data: $0) }
            DispatchQueue.main.async {
                completion(image)
            }
        }.resume()
    }
    
    func skipTo(index: Int) {
        guard let backingIndex = queueManager.backingIndex(forPlaybackPosition: index) else { return }
        playTrack(at: backingIndex, reason: .seek)
    }
    
    // MARK: - Playback Attributes
    
    func setPlaybackSpeed(_ speed: Float) {
        playbackSpeed = speed
        // play() starts at defaultRate, so the speed survives pauses and track changes.
        player.defaultRate = speed
        if player.rate > 0 {
            player.rate = speed
        }
        onPlaybackSpeedChanged?(speed)
        updateNowPlayingInfo()
    }
    
    func getPlaybackSpeed() -> Float {
        return playbackSpeed
    }
    
    // MARK: - Getters
    
    func getPosition() -> Double {
        return currentEntryPosition()
    }
    
    func getBufferedPosition() -> Double {
        guard loadedTrackId != nil else { return 0 }
        let end = player.currentItem?.loadedTimeRanges.last?.timeRangeValue.end.finiteSeconds ?? 0
        return loadedRange?.relativePosition(end) ?? end
    }
    
    func getDuration() -> Double {
        return currentEntryDuration()
    }
    
    func isPlaying() -> Bool {
        return player.rate > 0 && player.error == nil
    }
    
    // MARK: - Sleep Timer
    
    func setSleepTimer(durationMs: Double, finishTrack: Bool = false) {
        cancelSleepTimer()
        guard durationMs > 0 else { return }
        
        let interval = durationMs / 1000.0
        finishTrackOnTimeout = finishTrack
        sleepTimerEndTime = Date().addingTimeInterval(interval)
        
        sleepTimer = Timer.scheduledTimer(withTimeInterval: interval, repeats: false) { [weak self] _ in
            guard let self else { return }
            self.sleepTimer = nil
            if finishTrack && self.wantsPlayback &&
                (self.pendingLookup != nil || (self.loadedTrackId != nil && !self.loadedTrackFinished)) {
                self.waitingForTrackEnd = true
                return
            }
            self.stopForSleepTimer()
        }
    }

    private func stopForSleepTimer() {
        stayPausedAfterInterruption = true
        pause()
        preview?.pauseForInterruption()
        cancelSleepTimer()
    }

    func getSleepTimerState() -> [String: Any]? {
        guard let endTime = sleepTimerEndTime else { return nil }
        return [
            "endAt": endTime.timeIntervalSince1970 * 1000.0,
            "finishTrack": finishTrackOnTimeout,
            "waiting": waitingForTrackEnd
        ]
    }
    
    func cancelSleepTimer() {
        sleepTimer?.invalidate()
        sleepTimer = nil
        sleepTimerEndTime = nil
        finishTrackOnTimeout = false
        waitingForTrackEnd = false
    }
    
    func getSleepTimerEndTime() -> Double? {
        guard let endTime = sleepTimerEndTime, endTime > Date() else { return nil }
        return endTime.timeIntervalSince1970 * 1000.0
    }
    
    // MARK: - Persistence
    
    private func saveState() {
        GeneralStorage.shared.saveQueue(queueManager.getQueue())
        
        GeneralStorage.shared.savePosition(
            index: queueManager.getCurrentIndex(),
            positionSec: currentEntryPosition()
        )
        
        GeneralStorage.shared.saveRepeatMode(repeatMode.rawValue)
        GeneralStorage.shared.saveShuffleMode(shuffleMode)
    }
    
    private func savePositionState() {
        guard playerHoldsCurrentEntry, !loadedTrackFinished, let track = loadedTrack else { return }
        lastPositionSave = Date()
        let seconds = loadedPosition()
        GeneralStorage.shared.savePosition(index: queueManager.getCurrentIndex(), positionSec: seconds)
        GeneralStorage.shared.saveTrackResume(id: track.resumeKey, position: seconds, duration: currentEntryDuration())
    }

    private func restoreState() {
        // Restore Modes
        if let mode = RepeatMode(rawValue: GeneralStorage.shared.getSavedRepeatMode()) {
            repeatMode = mode
        }
        shuffleMode = GeneralStorage.shared.getSavedShuffleMode()
        
        // Restore Queue
        let restoredQueue = GeneralStorage.shared.getSavedQueue()
        
        // Restore Index
        let savedIndex = GeneralStorage.shared.getSavedIndex()
        var savedPosition = 0.0
        if GeneralStorage.shared.isRestoreEnabled {
            savedPosition = GeneralStorage.shared.getSavedPosition()
        }
        
        if !restoredQueue.isEmpty {
             // Initialize queue manager
             queueManager.setQueue(restoredQueue, startFromIndex: savedIndex, inputShuffleMode: shuffleMode)
             
             // Now handle playback state restoration
             if savedIndex >= 0 && savedIndex < restoredQueue.count {
                 if GeneralStorage.shared.isAutoplayOnStartEnabled {
                     playTrack(at: savedIndex, reason: .playlistChanged, startPosition: savedPosition > 0 ? savedPosition : nil)
                 } else if let track = queueManager.getCurrentTrack() {
                     // No item exists until the first play, so the position waits for it. JS has
                     // no listeners this early and reads the restored state through the getters.
                     pendingStartPosition = track.resumePosition(savedPosition > 0 ? savedPosition : GeneralStorage.shared.trackResumePosition(id: track.resumeKey))
                 }
             }
        }
    }
}

private extension CMTime {
    /// Unknown times come back as NaN or infinity, which neither JS nor storage can use.
    var finiteSeconds: Double {
        let value = seconds
        return value.isFinite && value > 0 ? value : 0
    }
}
