import AppKit
import StripCore

@MainActor
final class CallNotes: ObservableObject {
    enum Phase: Equatable {
        case none
        case asking(Call), starting(Call)
        case recording(Call, since: Date, both: Bool)
        case writing(String)
        case unsent(file: URL, title: String, why: String)
        case started(title: String, threadId: String?)
        case failed(String)
    }
    @Published private(set) var phase: Phase = .none
    @Published private(set) var hearsAll = ScreenAccess.granted
    @Published var small = UserDefaults.standard.bool(forKey: "callSmall") { didSet { if live { UserDefaults.standard.set(small, forKey: "callSmall") } } }
    @Published var off = UserDefaults.standard.bool(forKey: "callNotesOff") {
        didSet { if live { UserDefaults.standard.set(off, forKey: "callNotesOff") }; if off, case .asking = phase { rest() } else { listener?.recheck() } }
    }

    static let folder = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("Piglet/Calls", isDirectory: true)
    private static let unfinished = folder.appendingPathComponent("Unfinished", isDirectory: true)
    static let endsAfter = 45.0
    private static let longest = 4 * 3600.0

    var startThread: ((_ title: String, _ text: String) async throws -> String?)?
    var meetings: () -> [Meeting] = { [] }
    var recording: Bool { if case .recording = phase { return true }; return false }
    /// True for a whole call, so an update can't forget a "Not this one" halfway through it.
    var busy: Bool {
        switch phase {
        case .starting, .recording, .writing, .asking: return true
        default: return current != nil
        }
    }

    private let live: Bool
    private var listener: MicListener?
    private var recorder: CallRecorder?
    private var file: URL?
    private var current: Call?
    private var since: [Int32: Date] = [:], lastOn: [Int32: Date] = [:], active: Set<Int32> = []
    private var answered: Set<String> = []
    private var looks = 0, generation = 0
    private var quiet: Task<Void, Never>?, limit: Task<Void, Never>?, access: Task<Void, Never>?

    init(live: Bool) {
        self.live = live
        guard live else { return }
        CallRecorder.deleteAudio()
        NotificationCenter.default.addObserver(forName: NSApplication.willTerminateNotification, object: nil, queue: .main) { _ in CallRecorder.deleteAudio() }
        listener = MicListener { [weak self] apps in Task { @MainActor in self?.heard(apps) } }
        rest()
    }

    private func rest() {
        phase = .none
        guard live else { return }
        let files = (try? FileManager.default.contentsOfDirectory(at: Self.unfinished, includingPropertiesForKeys: nil)) ?? []
        if let left = files.filter({ $0.pathExtension == "txt" }).max(by: { $0.lastPathComponent < $1.lastPathComponent }), let text = try? String(contentsOf: left, encoding: .utf8) {
            phase = .unsent(file: left, title: Transcript.title(of: text), why: "This call was written down, but no thread was started from it.")
        }
        listener?.recheck()
    }

    private func heard(_ users: [Call.App]) {
        let users = users.filter { $0.pid != getpid() }
        let now = Date()
        for pid in active { lastOn[pid] = now }
        active = Set(users.map(\.pid))
        // Muting can let go of the mic, and shouldn't make it a new call to ask about.
        for pid in active where since[pid] == nil || now.timeIntervalSince(lastOn[pid] ?? now) > 120 { since[pid] = now }
        generation += 1
        guard !off || recording else { current = nil; return }
        let mine = generation
        Task {
            let found = await call(among: users)
            if generation == mine { seen(found, browser: users.contains { Call.browsers.contains($0.bundleId) }) }
        }
    }

    private func call(among users: [Call.App]) async -> Call? {
        let now = Date()
        let booked = meetings().filter { $0.link != nil && $0.start.addingTimeInterval(-600) < now && $0.end.addingTimeInterval(900) > now }.sorted { abs($0.start.timeIntervalSince(now)) < abs($1.start.timeIntervalSince(now)) }
        func title(_ app: String) -> String { (booked.first { $0.link.flatMap(Call.service) == app } ?? (app == "Slack" || app == "FaceTime" ? nil : booked.first))?.title ?? "" }
        if let u = users.first(where: { Call.apps[$0.bundleId] != nil }), let app = Call.apps[u.bundleId] {
            return Call(pid: u.pid, bundleId: u.bundleId, app: app, title: title(app), since: since[u.pid] ?? now)
        }
        for u in users where Call.browsers.contains(u.bundleId) {
            if let c = current, c.pid == u.pid { return c }
            if case .recording(let c, _, _) = phase, c.pid == u.pid { return c }
            let tab = await Scripts.tabs(u.bundleId).lazy.compactMap(Call.service).first
            if let app = tab ?? booked.lazy.compactMap({ $0.link.flatMap(Call.service) }).first {
                return Call(pid: u.pid, bundleId: u.bundleId, app: app, title: title(app), since: since[u.pid] ?? now)
            }
        }
        return nil
    }

    private func seen(_ call: Call?, browser: Bool) {
        current = call
        // The call's page may still be loading when the browser takes the mic.
        if call == nil, browser, looks < 3 {
            looks += 1
            Task { try? await Task.sleep(for: .seconds([4, 12, 30][looks - 1])); if current == nil { listener?.recheck() } }
        }
        if !browser { looks = 0 }
        switch phase {
        case .none, .started, .failed, .unsent:
            if let call, !off, !answered.contains(call.key) { ask(call) }
        case .asking(let was):
            if call?.key == was.key { break }
            if let call, !answered.contains(call.key) { ask(call) } else { rest() }
        case .recording(let was, _, _):
            if call?.pid == was.pid { quiet?.cancel(); quiet = nil } else if quiet == nil { waitForEnd(of: was) }
        case .starting, .writing: break
        }
    }

    private func ask(_ call: Call) {
        phase = .asking(call)
        access?.cancel()
        access = Task {
            while !Task.isCancelled, case .asking = phase {
                await ScreenAccess.refresh()
                if hearsAll != ScreenAccess.granted { hearsAll = ScreenAccess.granted }
                try? await Task.sleep(for: .seconds(3))
            }
        }
    }

    /// Muting, or changing microphones, looks the same as hanging up for a moment.
    private func waitForEnd(of call: Call) {
        quiet = Task {
            repeat { try? await Task.sleep(for: .seconds(Self.endsAfter)) } while !Task.isCancelled && !call.inBrowser && AudioUse.now(.output).contains { $0.pid == call.pid }
            if !Task.isCancelled { quiet = nil; stop() }
        }
    }

    func yes() {
        guard case .asking(let call) = phase else { return }
        answered.insert(call.key)
        phase = .starting(call)
        Task {
            do {
                if !Voice.ready { try await Voice.ask() }
                guard await CallSpeech.ready() else { throw CallSpeech.Failure.unavailable }
                let r = CallRecorder(call)
                recorder = r
                file = try Self.newFile(call, r.transcript.began)
                r.changed = { self.save($0) }
                let both = try await r.start(both: ScreenAccess.granted)
                phase = .recording(call, since: r.transcript.began, both: both)
                limit = Task { try? await Task.sleep(for: .seconds(Self.longest)); if !Task.isCancelled { stop() } }
                if current?.pid != call.pid { waitForEnd(of: call) }
            } catch {
                await recorder?.throwAway()
                recorder = nil; removeFile()
                phase = .failed("\(error.localizedDescription) Nothing was recorded.")
            }
        }
    }

    func no() {
        guard case .asking(let call) = phase else { return }
        answered.insert(call.key)
        rest()
    }

    func allowScreen() { ScreenAccess.ask() }

    func stop() {
        guard case .recording(let call, _, _) = phase, let r = recorder else { return }
        letGo(call)
        phase = .writing(call.name)
        Task {
            let t = await r.finish()
            guard recorder === r else { return }
            recorder = nil
            guard !t.heard.isEmpty else { removeFile(); phase = .failed("No words could be made out on that call, so no thread was started."); return }
            save(t)
            guard let file else { phase = .failed("The transcript couldn’t be saved, so no thread was started."); return }
            await send(file, call.name)
        }
    }

    func throwAway() {
        if case .recording(let call, _, _) = phase { letGo(call) }
        let r = recorder
        recorder = nil
        if case .unsent(let f, _, _) = phase { try? FileManager.default.removeItem(at: f) }
        removeFile()
        rest()
        Task { await r?.throwAway() }
    }

    private func letGo(_ call: Call) {
        quiet?.cancel(); quiet = nil; limit?.cancel(); limit = nil
        answered.formUnion([call.key, current?.key ?? call.key])
    }

    func tryAgain() {
        guard case .unsent(let f, let title, _) = phase else { return }
        Task { await send(f, title) }
    }
    func close() { rest() }

    private func send(_ from: URL, _ title: String) async {
        phase = .writing(title)
        let kept = Self.folder.appendingPathComponent(from.lastPathComponent)
        do {
            guard let startThread else { throw RunnerError.notConnected }
            try FileManager.default.moveItem(at: from, to: kept)
            file = nil
            let id = try await startThread("Call: \(title)", Transcript.request(title: title, file: kept.path))
            phase = .started(title: title, threadId: id)
            try? await Task.sleep(for: .seconds(12))
            if case .started = phase { rest() }
        } catch {
            if FileManager.default.fileExists(atPath: kept.path) { try? FileManager.default.moveItem(at: kept, to: from) }
            let unsure = if case RunnerError.noAnswer = error { "Threadbear didn’t answer, so it may or may not have started a thread. Check there first." } else { error.localizedDescription }
            phase = .unsent(file: from, title: title, why: unsure)
        }
    }

    private static func newFile(_ call: Call, _ began: Date) throws -> URL {
        try FileManager.default.createDirectory(at: unfinished, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX"); f.dateFormat = "yyyy-MM-dd HHmmss"
        let name = String(call.name.map { $0.isLetter || $0.isNumber ? $0 : " " }).split(separator: " ").joined(separator: " ").prefix(60)
        return unfinished.appendingPathComponent("\(f.string(from: began)) \(name).txt")
    }
    private func save(_ t: Transcript) {
        guard let file, !t.heard.isEmpty else { return }
        try? Data(t.text().utf8).write(to: file, options: .atomic)
        try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
    }
    private func removeFile() { if let file { try? FileManager.default.removeItem(at: file) }; file = nil }

    func showFolder() {
        try? FileManager.default.createDirectory(at: Self.folder, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        NSWorkspace.shared.open(Self.folder)
    }

    func pose(_ phase: Phase, hearsAll: Bool = true) { self.phase = phase; self.hearsAll = hearsAll }
}
