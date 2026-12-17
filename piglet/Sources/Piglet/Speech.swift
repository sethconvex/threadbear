import AVFoundation
@preconcurrency import Speech
import StripCore

enum CallSpeech {
    enum Failure: LocalizedError {
        case unavailable
        var errorDescription: String? { "This Mac can’t turn speech into text on its own right now. Turning on Dictation in System Settings, Keyboard may fix it." }
    }

    static func ready() async -> Bool {
        if #available(macOS 26.0, *), await transcriber() != nil { return true }
        return SFSpeechRecognizer()?.supportsOnDeviceRecognition == true
    }

    static func words(_ url: URL) async throws -> [Spoken] {
        if #available(macOS 26.0, *), let t = await transcriber() { return try await analyze(url, t) }
        return try await recognize(url)
    }

    @available(macOS 26.0, *)
    private static func transcriber() async -> SpeechTranscriber? {
        guard SpeechTranscriber.isAvailable else { return nil }
        var locale = await SpeechTranscriber.supportedLocale(equivalentTo: .current)
        if locale == nil { locale = await SpeechTranscriber.supportedLocale(equivalentTo: Locale(identifier: "en-US")) }
        return locale.map { SpeechTranscriber(locale: $0, transcriptionOptions: [], reportingOptions: [], attributeOptions: [.audioTimeRange]) }
    }

    @available(macOS 26.0, *)
    private static func analyze(_ url: URL, _ t: SpeechTranscriber) async throws -> [Spoken] {
        if let model = try await AssetInventory.assetInstallationRequest(supporting: [t]) { try await model.downloadAndInstall() }
        let file = try AVAudioFile(forReading: url)
        let heard = Task {
            var out: [Spoken] = []
            for try await r in t.results {
                for run in r.text.runs {
                    guard let range = run.audioTimeRange else { continue }
                    out.append(Spoken(start: range.start.seconds, length: range.duration.seconds, text: String(r.text[run.range].characters)))
                }
            }
            return out
        }
        do {
            let analyzer = try await SpeechAnalyzer(inputAudioFile: file, modules: [t], finishAfterFile: true)
            let out = try await heard.value
            withExtendedLifetime(analyzer) {}
            return out
        } catch { heard.cancel(); throw error }
    }

    private static func recognize(_ url: URL) async throws -> [Spoken] {
        guard let recognizer = SFSpeechRecognizer(), recognizer.isAvailable, recognizer.supportsOnDeviceRecognition else { throw Failure.unavailable }
        let req = SFSpeechURLRecognitionRequest(url: url)
        req.requiresOnDeviceRecognition = true; req.shouldReportPartialResults = false; req.addsPunctuation = true
        let found: Result<[Spoken], Error>? = await within(seconds: 75) { done in
            _ = recognizer.recognitionTask(with: req) { result, error in
                if let result, result.isFinal { done(.success(result.bestTranscription.segments.map { Spoken(start: $0.timestamp, length: $0.duration, text: $0.substring) })) }
                else if let error = error as NSError? {
                    let silent = error.domain == "kAFAssistantErrorDomain" && error.code == 1110
                    done(silent ? .success([]) : .failure(error))
                }
            }
        }
        withExtendedLifetime(recognizer) {}
        guard let found else { throw Failure.unavailable }
        return try found.get()
    }
}

func within<T: Sendable>(seconds: Double, _ work: @escaping (@escaping @Sendable (T) -> Void) -> Void) async -> T? {
    await withCheckedContinuation { (c: CheckedContinuation<T?, Never>) in
        let first = First(c)
        DispatchQueue.global().asyncAfter(deadline: .now() + seconds) { first.answer(nil) }
        work { first.answer($0) }
    }
}
private final class First<T: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var c: CheckedContinuation<T?, Never>?
    init(_ c: CheckedContinuation<T?, Never>) { self.c = c }
    func answer(_ v: T?) { lock.lock(); let was = c; c = nil; lock.unlock(); was?.resume(returning: v) }
}
