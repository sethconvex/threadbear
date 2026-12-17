import AVFoundation
import Speech

/// Sends the whole recording transcribed once, not the live words: the live recogniser
/// restarts after a pause and drops words when its pieces are joined.
@MainActor
final class Voice: ObservableObject {
    @Published private(set) var partial = ""

    enum Failure: LocalizedError {
        case microphone, speech, unavailable, audio(String)
        var errorDescription: String? {
            switch self {
            case .microphone: return "Allow the microphone for \(appName) in System Settings, Privacy & Security."
            case .speech: return "Allow Speech Recognition for \(appName) in System Settings, Privacy & Security."
            case .unavailable: return "This Mac can’t turn speech into text on its own in your language."
            case .audio(let why): return "The microphone didn’t start: \(why)"
            }
        }
    }

    var media: Media?
    private let engine = AVAudioEngine()
    private let recognizer = SFSpeechRecognizer(locale: .current) ?? SFSpeechRecognizer(locale: Locale(identifier: "en-US"))
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var task: SFSpeechRecognitionTask?
    private let take = Take()
    private var generation = 0
    private var finished = ""
    private var current = ""
    private var began = Date()
    private var observer: NSObjectProtocol?

    static var ready: Bool {
        AVCaptureDevice.authorizationStatus(for: .audio) == .authorized && SFSpeechRecognizer.authorizationStatus() == .authorized
    }

    static func ask() async throws {
        guard await AVCaptureDevice.requestAccess(for: .audio) else { throw Failure.microphone }
        let speech = await withCheckedContinuation { c in SFSpeechRecognizer.requestAuthorization { c.resume(returning: $0) } }
        guard speech == .authorized else { throw Failure.speech }
    }

    func begin() throws {
        guard let recognizer, recognizer.isAvailable, recognizer.supportsOnDeviceRecognition else { throw Failure.unavailable }
        generation += 1
        let mine = generation
        partial = ""; finished = ""; current = ""; began = Date()
        let req = SFSpeechAudioBufferRecognitionRequest()
        req.shouldReportPartialResults = true
        req.requiresOnDeviceRecognition = true
        req.taskHint = .dictation
        request = req
        try listen(req, recording: true)
        media?.pause()
        // A Bluetooth headset changes the input format as it switches to its mic, which silences the tap.
        observer = NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange, object: engine, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self, self.generation == mine, self.request === req else { return }
                try? self.listen(req, recording: false)
            }
        }
        task = recognizer.recognitionTask(with: req) { [weak self] result, _ in
            let text = result?.bestTranscription.formattedString ?? ""
            Task { @MainActor in
                guard let self, self.generation == mine, !text.isEmpty else { return }
                if !self.current.isEmpty, !Self.continues(self.current, text) { self.finished = Self.join(self.finished, self.current) }
                self.current = text
                self.partial = Self.join(self.finished, text)
            }
        }
    }

    private func listen(_ req: SFSpeechAudioBufferRecognitionRequest, recording: Bool) throws {
        engine.stop()
        let input = engine.inputNode
        input.removeTap(onBus: 0)
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else { throw Failure.audio("no input device") }
        let take = self.take
        if recording { take.open(format) } else { take.spoil() }
        input.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in req.append(buffer); take.write(buffer) }
        engine.prepare()
        do { try engine.start() } catch { input.removeTap(onBus: 0); throw Failure.audio(error.localizedDescription) }
    }

    func finish() async -> String {
        stopMic()
        let mine = generation
        let seconds = Date().timeIntervalSince(began)
        let url = take.close()
        defer { if let url { try? FileManager.default.removeItem(at: url) } }
        if let url, let whole = await transcribe(url, limit: min(8, 2 + seconds * 0.5)), !whole.isEmpty { return whole }
        guard generation == mine else { return "" }
        return partial.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    func cancel() {
        stopMic(); generation += 1; partial = ""
        task?.cancel(); task = nil
        if let url = take.close() { try? FileManager.default.removeItem(at: url) }
    }

    private func stopMic() {
        media?.resume()
        if let observer { NotificationCenter.default.removeObserver(observer) }
        observer = nil
        engine.inputNode.removeTap(onBus: 0)
        engine.stop()
        request?.endAudio(); request = nil
    }

    private func transcribe(_ url: URL, limit: Double) async -> String? {
        guard let recognizer else { return nil }
        let req = SFSpeechURLRecognitionRequest(url: url)
        req.shouldReportPartialResults = false
        req.requiresOnDeviceRecognition = true
        req.taskHint = .dictation
        req.addsPunctuation = true
        return await withCheckedContinuation { c in
            let once = Once(c)
            let t = recognizer.recognitionTask(with: req) { result, error in
                if let result, result.isFinal { once.resume(result.bestTranscription.formattedString) }
                else if error != nil { once.resume(nil) }
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + limit) { if once.resume(nil) { t.cancel() } }
        }
    }

    static func join(_ a: String, _ b: String) -> String { a.isEmpty ? b : a + " " + b }

    static func continues(_ was: String, _ now: String) -> Bool {
        let a = was.lowercased().split(separator: " "), b = now.lowercased().split(separator: " ")
        return zip(a, b).prefix { $0 == $1 }.count >= min(3, a.count, b.count)
    }
}

private final class Once: @unchecked Sendable {
    private let lock = NSLock()
    private var c: CheckedContinuation<String?, Never>?
    init(_ c: CheckedContinuation<String?, Never>) { self.c = c }
    @discardableResult func resume(_ s: String?) -> Bool {
        lock.lock(); let was = c; c = nil; lock.unlock()
        was?.resume(returning: s)
        return was != nil
    }
}

private final class Take: @unchecked Sendable {
    private let lock = NSLock()
    private var file: AVAudioFile?
    private var url: URL?
    private var spoiled = false

    func open(_ format: AVAudioFormat) {
        lock.lock(); defer { lock.unlock() }
        let u = FileManager.default.temporaryDirectory.appendingPathComponent("strip-take-\(UUID().uuidString).caf")
        file = try? AVAudioFile(forWriting: u, settings: format.settings, commonFormat: format.commonFormat, interleaved: format.isInterleaved)
        url = u; spoiled = file == nil
    }
    func write(_ b: AVAudioPCMBuffer) {
        lock.lock(); defer { lock.unlock() }
        guard !spoiled, let file else { return }
        do { try file.write(from: b) } catch { spoiled = true }
    }
    func spoil() { lock.lock(); spoiled = true; lock.unlock() }
    func close() -> URL? {
        lock.lock(); defer { lock.unlock() }
        file = nil
        let u = url; url = nil
        if spoiled, let u { try? FileManager.default.removeItem(at: u); return nil }
        return u
    }
}
