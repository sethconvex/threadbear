import AppKit

@MainActor
final class Updater {
    static let log = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Logs/Piglet-update.log")
    private(set) var failed: String?
    private let repo: String, script: String
    private var current: String
    private var ready: String?
    private var busy = false
    private var waitingFor: String?
    private let store: Store
    private var timers: [Timer] = []

    init?(store: Store, info: [String: Any] = Bundle.main.infoDictionary ?? [:]) {
        guard let repo = info["PigletRepo"] as? String, let tree = info["PigletTree"] as? String, !repo.isEmpty, !tree.isEmpty,
              let script = Bundle.main.path(forResource: "update", ofType: "sh") else { return nil }
        self.repo = repo; self.script = script; current = tree; self.store = store
        let last = UserDefaults.standard.string(forKey: "tree")
        if let last, last != tree { store.say("Piglet updated itself") }
        UserDefaults.standard.set(tree, forKey: "tree")
        timers = [
            .scheduledTimer(withTimeInterval: 60, repeats: true) { [weak self] _ in MainActor.assumeIsolated { self?.check() } },
            .scheduledTimer(withTimeInterval: 2, repeats: true) { [weak self] _ in MainActor.assumeIsolated { self?.switchIfIdle() } },
        ]
        check()
    }

    private func check() {
        guard !busy else { return }
        busy = true
        Task {
            defer { busy = false }
            let (code, out) = await Self.run("/usr/bin/git", ["-C", repo, "rev-parse", "--verify", "main:piglet"])
            let tree = out.trimmingCharacters(in: .whitespacesAndNewlines)
            guard code == 0, !tree.isEmpty else { return }
            if tree == current { ready = nil; failed = nil; return }
            guard tree != ready, tree != failed else { return }
            ready = nil
            let (built, words) = await Self.run("/bin/bash", [script, "--stage", repo])
            try? words.write(to: Self.log, atomically: true, encoding: .utf8)
            if built == 0 { ready = tree; failed = nil } else { failed = tree; store.say("Piglet couldn’t update. Right-click it for why.") }
        }
    }

    private func switchIfIdle() {
        guard let ready, !busy else { return }
        let reason = store.busyWith
        if reason != waitingFor { waitingFor = reason; note(reason.map { "\(ready.prefix(9)) is ready, waiting for \($0)" } ?? "\(ready.prefix(9)) is ready, nothing in the way") }
        guard reason == nil else { return }
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/bin/bash")
        p.arguments = [script, "--swap", "\(ProcessInfo.processInfo.processIdentifier)"]
        p.standardInput = FileHandle.nullDevice; p.standardOutput = FileHandle.nullDevice; p.standardError = FileHandle.nullDevice
        guard (try? p.run()) != nil else { return }
        self.ready = nil
        store.handOver()
        NSApp.terminate(nil)
    }

    private func note(_ words: String) {
        guard let file = try? FileHandle(forWritingTo: Self.log) else { return }
        defer { try? file.close() }
        _ = try? file.seekToEnd()
        try? file.write(contentsOf: Data("\(Date().formatted(.iso8601)) \(words)\n".utf8))
    }

    private nonisolated static func run(_ tool: String, _ args: [String]) async -> (Int32, String) {
        await withCheckedContinuation { done in
            DispatchQueue.global(qos: .utility).async {
                let p = Process(), pipe = Pipe()
                p.executableURL = URL(fileURLWithPath: tool); p.arguments = args
                p.standardInput = FileHandle.nullDevice; p.standardOutput = pipe; p.standardError = pipe
                p.qualityOfService = .utility
                do { try p.run() } catch { return done.resume(returning: (-1, error.localizedDescription)) }
                let data = pipe.fileHandleForReading.readDataToEndOfFile()
                p.waitUntilExit()
                done.resume(returning: (p.terminationStatus, String(decoding: data, as: UTF8.self)))
            }
        }
    }
}
