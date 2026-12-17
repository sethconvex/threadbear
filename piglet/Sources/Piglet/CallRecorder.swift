import AVFoundation
import ScreenCaptureKit
import StripCore

/// macOS caches its answer for as long as an app runs, so a permission given since the start is only seen by trying.
enum ScreenAccess {
    nonisolated(unsafe) private static var found = false
    static var granted: Bool { CGPreflightScreenCaptureAccess() || found }

    static func ask() {
        UserDefaults.standard.set(true, forKey: "askedScreen")
        if !CGRequestScreenCaptureAccess() { NSWorkspace.shared.open(URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture")!) }
    }
    /// Only after `ask`, because trying is what raises macOS's question.
    @MainActor static func refresh() async {
        guard !granted, UserDefaults.standard.bool(forKey: "askedScreen") else { return }
        if (try? await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)) != nil { found = true }
    }
}

/// Half-minute files, so no recording of a whole call is ever on disk.
@MainActor
final class CallRecorder {
    nonisolated static let folder = FileManager.default.temporaryDirectory.appendingPathComponent("piglet-call-audio", isDirectory: true)
    nonisolated static func deleteAudio() { try? FileManager.default.removeItem(at: folder) }

    private(set) var transcript: Transcript
    var changed: ((Transcript) -> Void)?
    private let engine = AVAudioEngine()
    private var observer: NSObjectProtocol?
    private var mine: AudioFiles?, theirs: AudioFiles?, sound: AppSound?
    private var queue: Task<Void, Never>?
    private var lost = 0
    private var thrownAway = false

    init(_ call: Call) { transcript = Transcript(call: call, began: Date()) }

    func start(both: Bool) async throws -> Bool {
        Self.deleteAudio()
        try FileManager.default.createDirectory(at: Self.folder, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let mine = AudioFiles { [weak self] url, at in Task { @MainActor in self?.take(url, at, .me) } }
        self.mine = mine
        try listen(mine)
        observer = NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange, object: engine, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { do { try self?.listen(mine) } catch { self?.note("my side after the microphone changed") } }
        }
        guard both else { note("everyone else’s side, because Screen Recording isn’t allowed for \(appName)"); return false }
        let theirs = AudioFiles { [weak self] url, at in Task { @MainActor in self?.take(url, at, .them) } }
        let sound = AppSound(write: { theirs.write($0) }, stopped: { [weak self] why in Task { @MainActor in self?.note("everyone else’s side after it stopped (\(why))") } })
        do { try await sound.start(transcript.call) } catch {
            note("everyone else’s side (\(error.localizedDescription))")
            return false
        }
        self.theirs = theirs; self.sound = sound
        return true
    }

    private func note(_ what: String) { if !transcript.missing.contains(what) { transcript.missing.append(what); changed?(transcript) } }

    private func listen(_ files: AudioFiles) throws {
        engine.stop()
        let input = engine.inputNode
        input.removeTap(onBus: 0)
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else { throw Voice.Failure.audio("no input device") }
        input.installTap(onBus: 0, bufferSize: 4096, format: format) { buffer, _ in files.write(buffer) }
        engine.prepare()
        do { try engine.start() } catch { input.removeTap(onBus: 0); throw Voice.Failure.audio(error.localizedDescription) }
    }

    private func take(_ url: URL, _ at: Date, _ side: Transcript.Side) {
        let before = queue
        queue = Task {
            await before?.value
            defer { try? FileManager.default.removeItem(at: url) }
            guard !thrownAway else { return }
            var words = try? await CallSpeech.words(url)
            if words == nil { words = try? await CallSpeech.words(url) }
            guard !thrownAway else { return }
            if let words { transcript.add(words, from: at, side) } else {
                lost += 1
                transcript.missing.removeAll { $0.hasPrefix("about ") }
                transcript.missing.append("about \(max(1, lost / 2)) min that couldn’t be turned into words")
            }
            changed?(transcript)
        }
    }

    private func stopListening() async {
        if let observer { NotificationCenter.default.removeObserver(observer) }
        observer = nil
        engine.inputNode.removeTap(onBus: 0); engine.stop()
        await sound?.stop()
        mine?.close(); theirs?.close()
    }

    func finish() async -> Transcript {
        await stopListening()
        await Task.yield()
        try? await Task.sleep(for: .milliseconds(200))
        while let last = queue { await last.value; if queue == last { break } }
        Self.deleteAudio()
        return transcript
    }

    func throwAway() async {
        thrownAway = true
        changed = nil
        await stopListening()
        await queue?.value
        Self.deleteAudio()
    }
}

private final class AudioFiles: @unchecked Sendable {
    private let done: (URL, Date) -> Void
    private let lock = NSLock()
    private var file: AVAudioFile?, url: URL?, frames = 0.0, format: AVAudioFormat?, began = Date(), closed = false

    init(done: @escaping (URL, Date) -> Void) { self.done = done }

    func write(_ b: AVAudioPCMBuffer) {
        lock.lock(); defer { lock.unlock() }
        guard !closed, b.frameLength > 0 else { return }
        if file != nil, b.format != format { next() }
        if file == nil {
            let u = CallRecorder.folder.appendingPathComponent(UUID().uuidString + ".caf")
            guard let f = try? AVAudioFile(forWriting: u, settings: b.format.settings, commonFormat: b.format.commonFormat, interleaved: b.format.isInterleaved) else { return }
            file = f; url = u; frames = 0; format = b.format; began = Date()
        }
        do { try file?.write(from: b); frames += Double(b.frameLength) } catch { return next() }
        if frames >= 30 * b.format.sampleRate { next() }
    }
    func close() { lock.lock(); next(); closed = true; lock.unlock() }
    private func next() {
        guard let u = url else { return }
        file = nil; url = nil
        done(u, began)
    }
}

/// The sound of the call's app and nothing else. The stream's picture is 2 by 2 pixels and is never read.
private final class AppSound: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
    struct NotThere: LocalizedError { var errorDescription: String? { "its sound can’t be recorded" } }
    private let write: (AVAudioPCMBuffer) -> Void, stopped: (String) -> Void
    private var stream: SCStream?
    private let queue = DispatchQueue(label: "piglet.call-sound", qos: .userInitiated)

    init(write: @escaping (AVAudioPCMBuffer) -> Void, stopped: @escaping (String) -> Void) { self.write = write; self.stopped = stopped }

    func start(_ call: Call) async throws {
        let all = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
        let apps = all.applications.filter { $0.processID == call.pid || $0.bundleIdentifier == call.bundleId || $0.bundleIdentifier.hasPrefix(call.bundleId + ".") }
        guard let display = all.displays.first, !apps.isEmpty else { throw NotThere() }
        let c = SCStreamConfiguration()
        c.capturesAudio = true; c.excludesCurrentProcessAudio = true
        c.sampleRate = 48_000; c.channelCount = 1
        c.width = 2; c.height = 2; c.minimumFrameInterval = CMTime(value: 1, timescale: 1); c.showsCursor = false
        let s = SCStream(filter: SCContentFilter(display: display, including: apps, exceptingWindows: []), configuration: c, delegate: self)
        try s.addStreamOutput(self, type: .audio, sampleHandlerQueue: queue)
        try await s.startCapture()
        stream = s
    }
    func stop() async {
        let s = stream
        stream = nil
        try? await s?.stopCapture()
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .audio, sample.isValid, let about = sample.formatDescription?.audioStreamBasicDescription else { return }
        var description = about
        guard let format = AVAudioFormat(streamDescription: &description), let b = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(sample.numSamples)) else { return }
        b.frameLength = AVAudioFrameCount(sample.numSamples)
        if CMSampleBufferCopyPCMDataIntoAudioBufferList(sample, at: 0, frameCount: Int32(sample.numSamples), into: b.mutableAudioBufferList) == noErr { write(b) }
    }
    func stream(_ stream: SCStream, didStopWithError error: Error) { if self.stream != nil { stopped(error.localizedDescription) } }
}
