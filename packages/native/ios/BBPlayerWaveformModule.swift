import Accelerate
import QuartzCore
import AVFoundation
import ExpoModulesCore

public final class BBPlayerWaveformModule: Module {
  private let lock = NSLock()
  private var jobs: [String: Task<[Double], Error>] = [:]

  public func definition() -> ModuleDefinition {
    Name("BBPlayerWaveform")

    Events("onWaveformProgress")

    Function("cancelExtraction") { (id: String) in
      let job = self.lock.withLock { self.jobs[id] }
      job?.cancel()
    }

    OnDestroy {
      let running = self.lock.withLock { Array(self.jobs.values) }
      for job in running { job.cancel() }
    }

    AsyncFunction("extractAsync") { (uri: String, durationMs: Double, bins: Int) async throws -> [Double] in
      try await Self.extract(uri, durationMs: durationMs, bins: bins)
    }

    AsyncFunction("extractProgressiveAsync") { (uri: String, durationMs: Double, bins: Int, id: String) async throws -> [Double] in
      let job = Task.detached(priority: .utility) { [weak self = self] in
        try await Self.extract(uri, durationMs: durationMs, bins: bins) { offset, values in
          self?.sendEvent("onWaveformProgress", ["id": id, "offset": offset, "values": values])
        }
      }
      self.lock.withLock { self.jobs[id] = job }
      defer { self.lock.withLock { self.jobs[id] = nil } }
      return try await withTaskCancellationHandler {
        try await job.value
      } onCancel: {
        job.cancel()
      }
    }
  }

  private static func extract(
    _ uri: String, durationMs: Double, bins: Int,
    progress: ((Int, [Double]) -> Void)? = nil
  ) async throws -> [Double] {
    guard durationMs.isFinite, durationMs > 0, (1...65536).contains(bins) else {
      throw CocoaError(.fileReadInvalidFileName)
    }
    let url = uri.hasPrefix("/") ? URL(fileURLWithPath: uri) : URL(string: uri)
    guard let url, url.isFileURL else { throw CocoaError(.fileReadInvalidFileName) }
    let binSeconds = durationMs / 1000 / Double(bins)
    try Task.checkCancellation()
    let asset = AVURLAsset(url: url)
    guard let track = try await asset.loadTracks(withMediaType: .audio).first else {
      throw CocoaError(.fileReadCorruptFile)
    }
    let reader = try AVAssetReader(asset: asset)
    let output = AVAssetReaderTrackOutput(track: track, outputSettings: [
      AVFormatIDKey: kAudioFormatLinearPCM,
      AVLinearPCMBitDepthKey: 16,
      AVLinearPCMIsFloatKey: false,
      AVLinearPCMIsBigEndianKey: false,
      AVLinearPCMIsNonInterleaved: false
    ])
    output.alwaysCopiesSampleData = false
    guard reader.canAdd(output) else { throw CocoaError(.fileReadUnsupportedScheme) }
    reader.add(output)
    guard reader.startReading() else { throw reader.error ?? CocoaError(.fileReadUnknown) }
    defer { reader.cancelReading() }

    var peaks = [Double](repeating: 0, count: bins)
    var samples = [Int16]()
    var floats = [Float]()
    var reported = 0
    var lastReport = CACurrentMediaTime()

    while let buffer = output.copyNextSampleBuffer() {
      try Task.checkCancellation()
      guard let description = CMSampleBufferGetFormatDescription(buffer),
            let format = CMAudioFormatDescriptionGetStreamBasicDescription(description)?.pointee,
            let block = CMSampleBufferGetDataBuffer(buffer) else {
        throw CocoaError(.fileReadCorruptFile)
      }
      let channels = Int(format.mChannelsPerFrame)
      let length = CMBlockBufferGetDataLength(block)
      guard channels > 0, length > 0, length.isMultiple(of: 2 * channels) else {
        throw CocoaError(.fileReadCorruptFile)
      }
      if samples.count < length / 2 {
        samples = [Int16](repeating: 0, count: length / 2)
        floats = [Float](repeating: 0, count: length / 2)
      }
      let status = samples.withUnsafeMutableBytes { bytes in
        CMBlockBufferCopyDataBytes(block, atOffset: 0, dataLength: length, destination: bytes.baseAddress!)
      }
      guard status == noErr else { throw CocoaError(.fileReadCorruptFile) }
      let start = CMSampleBufferGetPresentationTimeStamp(buffer).seconds
      guard start.isFinite, format.mSampleRate > 0 else { throw CocoaError(.fileReadCorruptFile) }
      // Reduce interleaved PCM in contiguous runs, including both channels and -32768.
      let frames = length / 2 / channels
      let rate = format.mSampleRate
      vDSP_vflt16(samples, 1, &floats, 1, vDSP_Length(length / 2))
      floats.withUnsafeBufferPointer { pcm in
        var frame = 0
        while frame < frames {
          let time = start + Double(frame) / rate
          if time >= durationMs / 1000 { break }
          if time < 0 {
            frame = max(frame + 1, Int(min(Double(frames), ceil(-start * rate))))
            continue
          }
          let bin = min(bins - 1, Int(time / binSeconds))
          let boundary = (Double(bin + 1) * binSeconds - start) * rate
          let end = max(frame + 1, Int(min(Double(frames), ceil(boundary))))
          var peak: Float = 0
          vDSP_maxmgv(pcm.baseAddress! + frame * channels, 1, &peak, vDSP_Length((end - frame) * channels))
          peaks[bin] = max(peaks[bin], Double(peak) / 32768)
          frame = end
        }
      }

      let now = CACurrentMediaTime()
      if let progress, now - lastReport >= (reported == 0 ? 0.08 : 0.45) {
        // Keep the last, possibly incomplete bin for the next batch.
        let end = Int(min(Double(bins), max(0, (start + Double(frames) / rate) / binSeconds)))
        if end > reported {
          try Task.checkCancellation()
          progress(reported, Array(peaks[reported..<end]))
          reported = end
          lastReport = now
        }
      }
    }
    try Task.checkCancellation()
    guard reader.status == .completed, !samples.isEmpty else {
      throw reader.error ?? CocoaError(.fileReadCorruptFile)
    }
    return peaks
  }
}
