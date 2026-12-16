import AppKit
import StripCore
import SwiftUI

@MainActor
final class Store: ObservableObject {
    enum Phase: Equatable {
        case listening, transcribing
        case confirming(String)
        case sending(String), sent(String)
        case failed(String, words: String? = nil, canSend: Bool = false)
    }
    struct Talk: Equatable { var threadId: String; var phase: Phase }

    @Published private(set) var rows: [ThreadRow] = []
    @Published private(set) var working = 0
    @Published private(set) var connection: RunnerClient.State = .connecting
    @Published private(set) var talk: Talk?
    @Published private(set) var errors: [String: String] = [:]
    @Published private(set) var flash: String?
    @Published var picked: String?
    @Published var meetingFirst = false
    @Published var dayOpen = false
    @Published var collapsed = UserDefaults.standard.bool(forKey: "collapsed") { didSet { UserDefaults.standard.set(collapsed, forKey: "collapsed") } }
    @Published var calendarHidden = UserDefaults.standard.bool(forKey: "calendarHidden") { didSet { UserDefaults.standard.set(calendarHidden, forKey: "calendarHidden") } }
    var pointerInside = false { didSet { if pointerInside != oldValue, !pointerInside { refresh() } } }

    let voice = Voice()
    let calendar: CalendarSource
    let sample: Bool

    private var threads: [String: ThreadRow] = [:]
    private var answered: Set<String> = []
    private var client: RunnerClient?
    private var heldSince = Date.distantPast
    private var answer: Answer?
    private var pending: Task<Void, Never>?
    private var clock: Timer?

    static let maxRows = 6
    var shown: [ThreadRow] { Array(rows.prefix(Self.maxRows)) }
    var hiddenCount: Int { max(0, rows.count - Self.maxRows) }
    var openId: String? { talk?.threadId ?? (shown.contains { $0.id == picked } ? picked : shown.first?.id) }

    init(client: RunnerClient?, liveCalendar: Bool = true) {
        self.client = client
        sample = client == nil
        calendar = CalendarSource(live: liveCalendar)
        if let client {
            client.onState = { [weak self] s in self?.connection = s; if s == .connected { self?.load() } }
            client.onNotification = { [weak self] in self?.hear($0, $1) }
            client.start()
        } else {
            connection = .connected
            threads = Dictionary(uniqueKeysWithValues: Samples.threads.map { ($0.id, $0) })
            refresh()
        }
        clock = .scheduledTimer(withTimeInterval: 15, repeats: true) { [weak self] _ in MainActor.assumeIsolated { self?.refresh() } }
    }

    private func load() {
        Task {
            do {
                try await client?.call("hello", ["client": "piglet", "version": "0.1"])
                let list = try await client?.call("threads.list", ["include": ["inbox"]])["threads"] as? [Any] ?? []
                threads = Dictionary(list.compactMap(ThreadRow.init).map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
                refresh()
            } catch { connection = .down(error.localizedDescription) }
        }
    }

    private func hear(_ method: String, _ params: [String: Any]) {
        switch method {
        case "thread.updated":
            guard let t = params["thread"], let row = ThreadRow(t) else { return }
            let isNew = row.wantsYou() && threads[row.id]?.wantsYou() != true
            threads[row.id] = row
            if !row.wantsYou() { answered.remove(row.id); errors[row.id] = nil }
            if isNew, !answered.contains(row.id), collapsed { collapsed = false }
        case "thread.deleted":
            if let id = params["threadId"] as? String { threads[id] = nil }
        default: return
        }
        refresh()
    }

    func refresh() {
        let target = threads.values.filter { $0.id == talk?.threadId || ($0.wantsYou() && !answered.contains($0.id)) }.sorted(by: ThreadRow.inOrder)
        let next = Order.merge(shown: rows, target: target, hold: pointerInside || talk != nil)
        if next != rows { rows = next }
        let busy = threads.values.filter(\.working).count
        if busy != working { working = busy }
        if !pointerInside, talk == nil {
            let soon = calendar.meetings.contains { $0.canJoin(now: Date()) && !calendar.joined.contains($0.id) }
            if soon != meetingFirst { meetingFirst = soon }
        }
    }

    func micDown(_ id: String) {
        guard let row = rows.first(where: { $0.id == id }), row.canTalk else { return }
        switch talk?.phase {
        case nil, .failed, .sent: break
        default: return
        }
        pending?.cancel()
        errors[id] = nil
        heldSince = Date()
        guard Voice.ready else {
            Task {
                do { try await Voice.ask(); say("Ready. Hold the mic and talk.") }
                catch { errors[id] = error.localizedDescription }
            }
            return
        }
        answer = Answer(row: row, words: "")
        talk = Talk(threadId: id, phase: .listening)
        do { try voice.begin() } catch { voice.cancel(); talk = Talk(threadId: id, phase: .failed(error.localizedDescription)) }
    }

    func micUp() {
        guard let t = talk, t.phase == .listening else { return }
        if Date().timeIntervalSince(heldSince) < 0.35 {
            voice.cancel(); talk = nil
            say("Keep holding the mic while you talk.")
            return refresh()
        }
        talk?.phase = .transcribing
        Task {
            let words = await voice.finish()
            guard talk?.phase == .transcribing, let row = rows.first(where: { $0.id == t.threadId }) else { return }
            if words.isEmpty { talk?.phase = .failed("Didn’t catch that. Nothing was sent."); return }
            confirm(words, for: row, asked: answer)
        }
    }

    func tap(_ option: String, _ row: ThreadRow) {
        guard talk == nil || talk?.threadId == row.id else { return }
        confirm(option, for: row, asked: nil)
    }

    /// Two seconds to take it back, because the strip floats over everything and a stray click
    /// could otherwise approve something for good.
    private func confirm(_ words: String, for row: ThreadRow, asked: Answer?) {
        var from = row
        if let asked { from.asksSeq = asked.asksSeq }
        let a = Answer(row: from, words: words)
        answer = a
        talk = Talk(threadId: row.id, phase: .confirming(words))
        pending?.cancel()
        pending = Task {
            try? await Task.sleep(for: .seconds(2))
            if !Task.isCancelled { await send(a, checked: true) }
        }
    }

    func undo() { pending?.cancel(); voice.cancel(); talk = nil; refresh() }
    func sendAnyway() { if let a = answer { pending = Task { await send(a, checked: false) } } }

    private func send(_ a: Answer, checked: Bool) async {
        let now = threads[a.threadId]
        switch a.check(against: now) {
        case .onCard:
            talk?.phase = .failed("It’s stopped on a card now, and a message would turn that card down. Open it to answer.", words: a.words)
            return
        case .movedOn where checked:
            talk?.phase = .failed("This thread moved on while you were answering.", words: a.words, canSend: true)
            return
        default: break
        }
        talk?.phase = .sending(a.words)
        do {
            if sample { try await Task.sleep(for: .seconds(0.4)) } else {
                guard let client else { throw RunnerError.notConnected }
                try await client.call("threads.send", a.params)
            }
            talk?.phase = .sent(a.words)
            hide(a.threadId)
            try? await Task.sleep(for: .seconds(1.6))
            if talk?.threadId == a.threadId, case .sent = talk?.phase { talk = nil; refresh() }
        } catch {
            talk?.phase = .failed(error.localizedDescription, words: a.words, canSend: true)
        }
    }

    private func hide(_ id: String) {
        answered.insert(id)
        guard !sample else { return }
        // If the thread never reports starting, show it again rather than losing it.
        Task { try? await Task.sleep(for: .seconds(60)); answered.remove(id); refresh() }
    }

    func later(_ row: ThreadRow) {
        let morning = Calendar.current.date(bySettingHour: 9, minute: 0, second: 0, of: Date().addingTimeInterval(86_400))!
        change(row, ["snoozedUntil": ISO8601DateFormatter().string(from: morning)], said: "Back tomorrow at 9:00am")
    }
    func archive(_ row: ThreadRow) { change(row, ["archived": true], said: "Archived “\(row.title)”") }

    private func change(_ row: ThreadRow, _ fields: [String: Any], said: String) {
        if talk?.threadId == row.id { pending?.cancel(); voice.cancel(); talk = nil }
        hide(row.id); refresh(); say(said)
        guard let client else { return }
        Task {
            do { try await client.call("threads.update", fields.merging(["threadId": row.id]) { $1 }) }
            catch { answered.remove(row.id); errors[row.id] = error.localizedDescription; flash = nil; refresh() }
        }
    }

    func open(_ id: String?) {
        if let id, !sample, let url = URL(string: "threadbear://thread/\(id)") { NSWorkspace.shared.open(url); return }
        guard let app = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.mikerosoft.threadbear.desktop") else { return }
        NSWorkspace.shared.openApplication(at: app, configuration: .init())
    }

    func say(_ words: String) {
        flash = words
        Task { try? await Task.sleep(for: .seconds(4)); if flash == words { flash = nil } }
    }

    func pose(talk: Talk?, meetings: [Meeting] = [], first: Bool = false, dayOpen: Bool = false) {
        self.talk = talk; calendar.meetings = meetings; meetingFirst = first; self.dayOpen = dayOpen
    }
}

enum Samples {
    static var threads: [ThreadRow] {
        func make(_ id: String, _ title: String, _ project: String, _ status: String, asks: [Ask], _ at: String) -> ThreadRow {
            var t = ThreadRow(id: id, title: title)
            t.projects = [project]; t.status = status; t.asks = asks; t.asksSeq = 1; t.lastActivityAt = at
            t.waitState = status == "running" ? "working" : status == "waiting" ? "card" : "needsYou"
            return t
        }
        return [
            make("s1", "Share sheet layout", "Sample project", "idle", asks: [Ask(action: "Which share sheet layout should I land?", options: ["Grid", "List", "Cards"], suggested: 0)], "5"),
            make("s2", "Ship the beta", "Sample app", "idle", asks: [Ask(action: "Who gets the beta first?"), Ask(action: "Send it today?", options: ["Yes", "No"])], "4"),
            make("s3", "Upload retries", "Sample uploader", "waiting", asks: [], "3"),
            make("s4", "Release notes", "Sample site", "running", asks: [], "2"),
        ]
    }
}
