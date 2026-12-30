import AVFoundation
import UIKit

/// All mutations run on main. A source lookup outlives individual scrubs, but
/// each seek and its end observer belong to exactly one playback request.
final class OrpheusPreviewPlayer: OrpheusPreviewSession {
    private final class Source {
        let track: Track
        var loader: DashAudioPlaylistLoader?
        var retry: (() -> Void)?

        init(_ track: Track) {
            self.track = track
        }
    }

    private struct Request {
        let id: String
        let range: PlaybackRange
        let loop: Bool
    }

    var emit: ((String, [String: Any]) -> Void)?
    private var source: Source?
    private var request: Request?
    private var player: AVPlayer?
    private var statusObserver: NSKeyValueObservation?
    private var playbackObserver: NSKeyValueObservation?
    private var failureObserver: NSObjectProtocol?
    private var endObserver: NSObjectProtocol?
    private var timeObserver: Any?
    private var state = ""
    private var seeking = false
    private var positioned = false
    private var active: Bool { state == "buffering" || state == "playing" }
    private var routeObserver: NSObjectProtocol?

    init() {
        routeObserver = NotificationCenter.default.addObserver(
            forName: AVAudioSession.routeChangeNotification,
            object: AVAudioSession.sharedInstance(),
            queue: .main
        ) { [weak self] notification in
            guard let self, self.request != nil,
                  let reason = notification.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt,
                  reason == AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue else { return }
            OrpheusPlayerManager.shared.previewOutputDisconnected(self)
        }
    }

    deinit {
        if let routeObserver { NotificationCenter.default.removeObserver(routeObserver) }
    }

    func play(_ track: Track, id: String, startMs: Double, endMs: Double, loop: Bool) {
        cancelPlayback()
        let range = PlaybackRange(startMs: startMs, endMs: endMs)
        request = Request(id: id, range: range, loop: loop)
        positioned = false
        state = ""
        guard startMs >= 0, endMs.isFinite, endMs > startMs else {
            fail("Invalid preview range")
            return
        }
        guard UIApplication.shared.applicationState != .background else {
            setState("paused")
            return
        }
        OrpheusPlayerManager.shared.beginPreview(self)
        setState("buffering")
        if source?.track.id == track.id, source?.track.url == track.url,
           player?.status != .failed, player?.currentItem?.status != .failed {
            seekWhenReady()
            return
        }
        clearSource()
        let source = Source(track)
        self.source = source
        resolve(source)
    }

    func position(_ id: String) -> Double {
        guard let request, request.id == id else { return -1 }
        let range = request.range
        guard positioned, let seconds = player?.currentTime().seconds, seconds.isFinite else {
            return range.startMs
        }
        return min(range.endMs, max(range.startMs, seconds * 1000))
    }

    func pause(_ id: String) {
        guard request?.id == id, active else { return }
        cancelPlayback()
        setState("paused")
    }

    func pauseForInterruption() {
        if let request { pause(request.id) }
    }

    func release(_ id: String) {
        guard request?.id == id else { return }
        destroy()
    }

    func destroy() {
        guard request != nil else { return }
        clearSource()
        request = nil
        state = ""
        OrpheusPlayerManager.shared.endPreview(self)
    }

    func stopForMainPlayback() {
        pauseForInterruption()
        clearSource()
        request = nil
        state = ""
    }

    private func cancelPlayback() {
        if let endObserver { NotificationCenter.default.removeObserver(endObserver) }
        endObserver = nil
        if let timeObserver { player?.removeTimeObserver(timeObserver) }
        timeObserver = nil
        playbackObserver = nil
        player?.pause()
        player?.currentItem?.cancelPendingSeeks()
        seeking = false
    }

    private func clearSource() {
        clearItem()
        source = nil
    }

    private func clearItem() {
        cancelPlayback()
        statusObserver = nil
        if let failureObserver { NotificationCenter.default.removeObserver(failureObserver) }
        failureObserver = nil
        player?.replaceCurrentItem(with: nil)
        player = nil
        source?.loader = nil
        positioned = false
    }

    private func setState(_ value: String) {
        guard let request, state != value else { return }
        state = value
        emit?("onPreviewStateChanged", ["requestId": request.id, "state": value])
    }

    private func fail(_ message: String) {
        guard let request else { return }
        clearSource()
        guard state != "paused" else { return }
        setState("paused")
        emit?("onPreviewError", ["requestId": request.id, "message": message])
    }

    private func resolve(_ source: Source) {
        let track = source.track
        if let local = OrpheusDownloadManager.shared.getDownloadedFileUrl(id: track.downloadKey) {
            install(local.absoluteString)
            return
        }
        guard track.url.hasPrefix("orpheus://bilibili") else {
            install(track.url)
            return
        }
        let query = URLComponents(string: track.url)?.queryItems
        guard let bvid = query?.first(where: { $0.name == "bvid" })?.value else {
            fail("Missing bvid in URL")
            return
        }
        if let cid = query?.first(where: { $0.name == "cid" })?.value {
            fetch(source, bvid: bvid, cid: cid)
            return
        }
        BilibiliApi.shared.getPageList(bvid: bvid) { [weak self, weak source] result in
            DispatchQueue.main.async {
                guard let self, let source, self.source === source else { return }
                switch result {
                case .success(let cid): self.fetch(source, bvid: bvid, cid: String(cid))
                case .failure(let error): self.fail(error.localizedDescription)
                }
            }
        }
    }

    private func fetch(_ source: Source, bvid: String, cid: String, audioOnly: Bool = true) {
        let quality = GeneralStorage.shared.preferredAudioQuality
        BilibiliApi.shared.getPlayStream(bvid: bvid, cid: cid, audioOnly: audioOnly, quality: quality) { [weak self, weak source] result in
            DispatchQueue.main.async {
                guard let self, let source, self.source === source else { return }
                switch result {
                case .success(let stream):
                    if audioOnly && stream.segmentBase != nil {
                        source.retry = { [weak self, weak source] in
                            guard let source else { return }
                            self?.fetch(source, bvid: bvid, cid: cid, audioOnly: false)
                        }
                    }
                    self.tryStream(stream, urls: stream.urls[...])
                case .failure(let error): self.fail(error.localizedDescription)
                }
            }
        }
    }

    private func tryStream(_ stream: BilibiliStream, urls: ArraySlice<String>) {
        guard let url = urls.first else {
            retryOrFail("No playable preview stream")
            return
        }
        if urls.count > 1 {
            let fallback = source?.retry
            source?.retry = { [weak self] in
                self?.source?.retry = fallback
                self?.tryStream(stream, urls: urls.dropFirst())
            }
        }
        install(url, headers: BilibiliApi.browserHeaders, segmentBase: stream.segmentBase)
    }

    private func retryOrFail(_ message: String) {
        guard let retry = source?.retry, active else {
            fail(message)
            return
        }
        clearItem()
        source?.retry = nil
        setState("buffering")
        retry()
    }

    private func install(_ url: String, headers: [String: String]? = nil,
                         segmentBase: BilibiliPlayUrlResponse.SegmentBase? = nil) {
        guard let mediaURL = URL(string: url) else {
            retryOrFail("Invalid preview URL")
            return
        }
        let (asset, loader) = OrpheusPlayerManager.makeAsset(url: mediaURL, mediaUrl: url, headers: headers, segmentBase: segmentBase)
        source?.loader = loader
        let item = AVPlayerItem(asset: asset)
        item.preferredForwardBufferDuration = 10
        statusObserver = item.observe(\.status, options: [.initial, .new]) { [weak self] item, _ in
            DispatchQueue.main.async {
                guard let self, item === self.player?.currentItem else { return }
                if item.status == .failed {
                    self.retryOrFail(item.error?.localizedDescription ?? "Preview load failed")
                } else {
                    self.seekWhenReady()
                }
            }
        }
        failureObserver = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemFailedToPlayToEndTime, object: item, queue: .main
        ) { [weak self, weak item] note in
            guard let self, let item, item === self.player?.currentItem else { return }
            let error = note.userInfo?[AVPlayerItemFailedToPlayToEndTimeErrorKey] as? Error
            self.retryOrFail(error?.localizedDescription ?? "Preview playback failed")
        }
        player = AVPlayer(playerItem: item)
    }

    private func seekWhenReady() {
        guard active, !seeking, playbackObserver == nil, let request, let player,
              let item = player.currentItem, item.status == .readyToPlay else { return }
        seeking = true
        positioned = false
        let range = request.range
        item.forwardPlaybackEndTime = CMTime(seconds: range.endMs / 1000, preferredTimescale: 1000)
        let start = CMTime(seconds: range.startMs / 1000, preferredTimescale: 1000)
        player.seek(to: start, toleranceBefore: .zero, toleranceAfter: .zero) { [weak self, weak item] finished in
            DispatchQueue.main.async {
                guard let self, let item, item === self.player?.currentItem,
                      self.request?.id == request.id, self.active, self.seeking else { return }
                self.seeking = false
                guard finished else {
                    self.retryOrFail("Preview seek interrupted")
                    return
                }
                self.positioned = true
                self.start(request, item: item)
            }
        }
    }

    private func start(_ request: Request, item: AVPlayerItem) {
        guard let player else { return }
        endObserver = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemDidPlayToEndTime, object: item, queue: .main
        ) { [weak self, weak item] _ in
            guard let self, let item, item === self.player?.currentItem,
                  self.request?.id == request.id, self.active, !self.seeking else { return }
            self.cancelPlayback()
            if request.loop && self.position(request.id) > request.range.startMs {
                self.seekWhenReady()
            } else {
                self.sendPosition(request.id)
                self.setState("ended")
            }
        }
        playbackObserver = player.observe(\.timeControlStatus, options: [.new]) { [weak self] player, _ in
            DispatchQueue.main.async {
                guard let self, self.player === player, self.request?.id == request.id,
                      self.active, !self.seeking else { return }
                switch player.timeControlStatus {
                case .playing: self.setState("playing")
                case .waitingToPlayAtSpecifiedRate: self.setState("buffering")
                default: break
                }
            }
        }
        timeObserver = player.addPeriodicTimeObserver(forInterval: CMTime(value: 1, timescale: 8), queue: .main) { [weak self] _ in
            self?.sendPosition(request.id)
        }
        player.play()
    }

    private func sendPosition(_ id: String) {
        guard request?.id == id, active, !seeking else { return }
        emit?("onPreviewPositionChanged", ["requestId": id, "positionMs": position(id)])
    }
}
