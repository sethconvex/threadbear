import AVFoundation
import Speech

/// Words as they're spoken, with the model Apple replaced SFSpeechRecognizer by. The old one starts
/// over after a pause, so its final text can be only the last sentence.
@available(macOS 26.0, *)
public final class Dictation: Sendable {
    private struct Sound: @unchecked Sendable { let buffer: AVAudioPCMBuffer }
    private let sound: AsyncStream<Sound>.Continuation
    private let heard: Task<String, Never>

    public static func transcriber(live: Bool) async -> SpeechTranscriber? {
        guard SpeechTranscriber.isAvailable else { return nil }
        var locale = await SpeechTranscriber.supportedLocale(equivalentTo: .current)
        if locale == nil { locale = await SpeechTranscriber.supportedLocale(equivalentTo: Locale(identifier: "en-US")) }
        return locale.map { SpeechTranscriber(locale: $0, transcriptionOptions: [], reportingOptions: live ? [.volatileResults, .fastResults] : [], attributeOptions: live ? [] : [.audioTimeRange]) }
    }

    /// Downloads the language model when the Mac doesn't have it yet.
    public static func prepare() async -> Bool {
        guard let t = await transcriber(live: true) else { return false }
        do { try await AssetInventory.assetInstallationRequest(supporting: [t])?.downloadAndInstall() } catch { return false }
        return true
    }

    public init(words: @escaping @Sendable (String) -> Void) {
        let (sounds, sound) = AsyncStream.makeStream(of: Sound.self)
        self.sound = sound
        let said = Said(words)
        heard = Task {
            do { try await Self.run(sounds, said) } catch {}
            return said.text
        }
    }

    public func hear(_ buffer: AVAudioPCMBuffer) { sound.yield(Sound(buffer: buffer)) }
    public func finish() async -> String { sound.finish(); return await heard.value.trimmingCharacters(in: .whitespacesAndNewlines) }
    public func cancel() { sound.finish(); heard.cancel() }

    private static func run(_ sounds: AsyncStream<Sound>, _ said: Said) async throws {
        guard let t = await transcriber(live: true), let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [t]) else { return }
        let (inputs, input) = AsyncStream.makeStream(of: AnalyzerInput.self)
        let analyzer = SpeechAnalyzer(modules: [t])
        let results = Task { for try await r in t.results { said.take(String(r.text.characters), final: r.isFinal) } }
        defer { results.cancel() }
        try await analyzer.start(inputSequence: inputs)
        var convert: AVAudioConverter?
        for await s in sounds {
            let from = s.buffer.format
            if convert?.inputFormat != from { convert = AVAudioConverter(from: from, to: format); convert?.primeMethod = .none }
            if let convert, let out = resample(s.buffer, convert) { input.yield(AnalyzerInput(buffer: out)) }
        }
        input.finish()
        if Task.isCancelled { return await analyzer.cancelAndFinishNow() }
        try await analyzer.finalizeAndFinishThroughEndOfInput()
        try await results.value
    }

    private static func resample(_ b: AVAudioPCMBuffer, _ convert: AVAudioConverter) -> AVAudioPCMBuffer? {
        let room = AVAudioFrameCount(Double(b.frameLength) * convert.outputFormat.sampleRate / b.format.sampleRate) + 64
        guard b.frameLength > 0, let out = AVAudioPCMBuffer(pcmFormat: convert.outputFormat, frameCapacity: room) else { return nil }
        nonisolated(unsafe) var given = false
        var error: NSError?
        convert.convert(to: out, error: &error) { _, status in
            if given { status.pointee = .noDataNow; return nil }
            given = true; status.pointee = .haveData
            return b
        }
        return error == nil && out.frameLength > 0 ? out : nil
    }

    private final class Said: @unchecked Sendable {
        private let lock = NSLock(), words: @Sendable (String) -> Void
        private var settled = "", guess = ""
        init(_ words: @escaping @Sendable (String) -> Void) { self.words = words }
        var text: String { lock.lock(); defer { lock.unlock() }; return settled + guess }
        func take(_ s: String, final: Bool) {
            lock.lock()
            if final { settled += s; guess = "" } else { guess = s }
            lock.unlock()
            words(text.trimmingCharacters(in: .whitespacesAndNewlines))
        }
    }
}
