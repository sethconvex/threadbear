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
    @Published var picked: String? { didSet { if picked != oldValue { if let oldValue { left(oldValue) }; if picked != nil { openPull = nil }; fetchReplies() } } }
    @Published var drafts: [String: String] = [:]
    @Published var typing = false { didSet { if typing != oldValue, !typing { refresh() } } }
    @Published var restOpen = false { didSet { fetchReplies() } }
    @Published private(set) var undoFlash: (() -> Void)?
    @Published var pillHovered = false
    @Published private(set) var started: String?
    @Published var meetingFirst = false
    @Published var dayOpen = false
    @Published private var closedFor: String?
    @Published var calendarOpen = false
    @Published var look = Look(rawValue: UserDefaults.standard.string(forKey: "look") ?? "") ?? .bear { didSet { if !sample { UserDefaults.standard.set(look.rawValue, forKey: "look") } } }
    @Published var hovered: String?
    @Published var listOpen = false { didSet { if !listOpen { restOpen = false; pullsOpen = false } } }
    @Published var answersOpen: Set<String> = []
    @Published private var popped: [String] = []
    var waiting: Int { needing.count + finished.count }
    var whileShut: [ThreadRow] { rows.filter { popped.contains($0.id) || $0.id == talk?.threadId } }
    func pressPill() {
        guard look == .bear else { return collapsed.toggle() }
        let open = listOpen || openId != nil || openPull != nil
        picked = nil; openPull = nil; popped = []
        listOpen = !open
    }
    func backToList() { picked = nil; openPull = nil; listOpen = waiting + pulls.count > 1 }
    func pop(_ id: String) {
        guard !listOpen, openId == nil, openPull == nil, !popped.contains(id) else { return }
        popped.append(id)
        Task {
            try? await Task.sleep(for: .seconds(6))
            while pointerInside { try? await Task.sleep(for: .seconds(1)) }
            popped.removeAll { $0 == id }
        }
    }
    @Published private var meetingsAside = Set(UserDefaults.standard.stringArray(forKey: "meetingsAside") ?? []) { didSet { if !sample { UserDefaults.standard.set(Array(meetingsAside), forKey: "meetingsAside") } } }
    @Published private(set) var pulls: [PullRequest] = []
    @Published var openPull: String?
    @Published var pullsOpen = false
    @Published var readOpen: Set<String> = []
    private var readTo = UserDefaults.standard.dictionary(forKey: "readTo") as? [String: Int] ?? [:] { didSet { if !sample { UserDefaults.standard.set(readTo, forKey: "readTo") } } }
    private var pullsAside = UserDefaults.standard.dictionary(forKey: "pullsAside") as? [String: String] ?? [:] { didSet { if !sample { UserDefaults.standard.set(pullsAside, forKey: "pullsAside") } } }
    private var pullsRead = Date.distantPast
    /// Threadbear takes what a process started by a thread says as that thread's words, not yours.
    @Published var startedByThread = false
    @Published var mediaPlays = UserDefaults.standard.bool(forKey: "mediaPlays") { didSet { if !sample { UserDefaults.standard.set(mediaPlays, forKey: "mediaPlays"); setMedia() } } }
    @Published var collapsed = UserDefaults.standard.bool(forKey: "collapsed") { didSet { if collapsed { picked = nil }; if !sample { UserDefaults.standard.set(collapsed, forKey: "collapsed") } } }
    @Published var calendarHidden = UserDefaults.standard.bool(forKey: "calendarHidden") { didSet { if !sample { UserDefaults.standard.set(calendarHidden, forKey: "calendarHidden") } } }
    var pointerInside = false { didSet { if pointerInside != oldValue { if pointerInside { client?.hurry() } else { refresh() } } } }

    /// What a restart would cut off. Anything merely unsent goes along in `carried`, or one forgotten draft would hold up every update.
    var busyWith: String? {
        switch talk?.phase {
        case .listening, .transcribing, .confirming, .sending: return "a message on its way"
        case .failed(_, .some, _) where failedWords == nil: return "a message that didn’t send"
        default: break
        }
        if calls.busy { return "a call" }
        if !calendar.declining.isEmpty { return "an invitation being declined" }
        if undoFlash != nil { return "something you can still undo" }
        if typing, Self.since(.keyDown) < 30 { return "typing" }
        if pointerInside, Self.since(.mouseMoved) < 30 { return "the pointer" }
        return nil
    }
    private static func since(_ event: CGEventType) -> Double { CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: event) }

    struct Carried: Codable, Equatable {
        var drafts: [String: String], picks: [String: [Int: [String]]], ticks: [String: [String]], asking: [String: [String]]
        var picked: String?, listOpen: Bool
    }
    private var reopen: Carried?
    /// A failed message as a draft for its thread. Nil when it can't be one: a new thread has no box, and picks are in the words already.
    private var failedWords: (id: String, words: String)? {
        guard let talk, talk.threadId != Self.newThread, case .failed(_, let words?, _) = talk.phase,
              let row = rows.first(where: { $0.id == talk.threadId }), canTalk(row), askPicks(row).isEmpty, !hasMarks(row) else { return nil }
        return (talk.threadId, words)
    }
    var carried: Carried {
        var kept = drafts.filter { !draft($0.key).isEmpty }
        if let f = failedWords { kept[f.id] = f.words.contains(draft(f.id)) ? f.words : withDraft(f.words, f.id) }
        return Carried(drafts: kept, picks: picks, ticks: ticks, asking: asking, picked: openId, listOpen: listOpen)
    }
    func take(_ c: Carried) {
        drafts = c.drafts; picks = c.picks; ticks = c.ticks; asking = c.asking
        reopen = c
    }
    private func reopenCarried() {
        guard let c = reopen else { return }
        reopen = nil
        listOpen = c.listOpen && !rows.isEmpty
        if let id = c.picked, rows.contains(where: { $0.id == id }) { picked = id }
    }
    func handOver() { UserDefaults.standard.set(try? JSONEncoder().encode(carried), forKey: "carried") }
    private func takeOver() {
        guard let data = UserDefaults.standard.data(forKey: "carried") else { return }
        UserDefaults.standard.removeObject(forKey: "carried")
        if let c = try? JSONDecoder().decode(Carried.self, from: data) { take(c) }
    }

    let voice = Voice()
    let calendar: CalendarSource
    let calls: CallNotes
    let sample: Bool

    private var threads: [String: ThreadRow] = [:]
    private var answered: Set<String> = []
    private var client: RunnerClient?
    private var heldSince = Date.distantPast
    private enum Outgoing { case message(Answer), card(CardReply), thread(String, careful: Bool) }
    private var outgoing: Outgoing?
    private var asked: Answer?
    private var askedCard: Card?
    @Published private var cards: [String: CardLog] = [:]
    @Published private(set) var picks: [String: [Int: [String]]] = [:]
    @Published private(set) var unfolded: Set<String> = []
    @Published private(set) var answers: [String: [Exchange]] = [:]
    @Published private var openAnswer: [String: String?] = [:]
    private var replyAsked: [String: Int] = [:]
    private var fetching: Set<String> = []
    private var stale: Set<String> = []
    private var pending: Task<Void, Never>?
    private var clock: Timer?

    static let maxRows = 6, maxRest = 8
    static let newThread = "new"
    var newTalk: Phase? { talk?.threadId == Self.newThread ? talk?.phase : nil }
    var canStart: Bool { connection == .connected }
    var needing: [ThreadRow] { rows.filter { $0.kind != .finished } }
    var finished: [ThreadRow] { rows.filter { $0.kind == .finished && !$0.isQuiet } }
    var rest: [ThreadRow] { let first = Set(shownFirst.map(\.id)); return rows.filter { !first.contains($0.id) } }
    var shown: [ThreadRow] { shownFirst + (restOpen ? rest.prefix(Self.maxRest) : []) }
    var shownFirst: [ThreadRow] {
        let first = needing.prefix(Self.maxRows)
        return Array(first + finished.prefix(min(Self.maxRows - first.count, 4)))
    }
    var openId: String? { (look == .bear ? rows : shown).contains { $0.id == picked } ? picked : nil }
    /// How tall the strip can be where it is. A taller one scrolls under the pill, which has to stay reachable to fold it.
    @Published var room: CGFloat?

    init(client: RunnerClient?, testing: Bool = false, liveCalendar: Bool = true) {
        self.client = client
        sample = client == nil
        calendar = CalendarSource(live: liveCalendar)
        calls = CallNotes(live: client != nil && !testing)
        if !sample, !testing { setMedia(); startedByThread = ProcessInfo.processInfo.environment["THREADBEAR_THREAD_ID"]?.isEmpty == false }
        if !sample, !testing { takeOver() }
        calendar.say = { [weak self] in self?.say($0) }
        calls.meetings = { [weak calendar] in calendar?.meetings ?? [] }
        calls.startThread = { [weak self] title, text in
            guard let client = self?.client, self?.connection == .connected else { throw RunnerError.notConnected }
            // Other people's words are in the transcript, so its thread mustn't start on Full access.
            return (try await client.call("threads.create", ["title": title, "text": text, "permissionMode": "auto"])["thread"] as? [String: Any])?["id"] as? String
        }
        if let client {
            client.onState = { [weak self] s in self?.connection = s; if s == .connected { self?.load() } }
            client.onNotification = { [weak self] in self?.hear($0, $1) }
            client.start()
            NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.didWakeNotification, object: nil, queue: .main) { [weak client] _ in MainActor.assumeIsolated { client?.hurry() } }
        } else {
            connection = .connected
            threads = Dictionary(uniqueKeysWithValues: Samples.threads.map { ($0.id, $0) })
            cards = Samples.cards
            answers = Samples.answers
            pulls = Samples.pulls
            refresh()
        }
        clock = .scheduledTimer(withTimeInterval: 15, repeats: true) { [weak self] _ in MainActor.assumeIsolated { self?.refresh(); self?.fetchCards(); self?.fetchPulls() } }
    }

    private func setMedia() {
        voice.media = mediaPlays ? nil : Media()
        voice.media?.hint = { [weak self] words in Task { @MainActor in self?.say(words) } }
    }

    private func load() {
        Task {
            do {
                try await client?.call("hello", ["client": "piglet", "version": "0.1"])
                let list = try await client?.call("threads.list", ["include": ["inbox"]])["threads"] as? [Any] ?? []
                threads = Dictionary(list.compactMap(ThreadRow.init).map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
                refresh()
                reopenCarried()
                fetchCards()
                fetchPulls()
            } catch { connection = .down(error.localizedDescription) }
        }
    }

    private func hear(_ method: String, _ params: [String: Any]) {
        switch method {
        case "thread.updated":
            guard let t = params["thread"], let row = ThreadRow(t) else { return }
            let isNew = row.wantsYou() && threads[row.id]?.wantsYou() != true
            threads[row.id] = row
            if row.kind == .card { fetch(row.id) } else { cards[row.id] = nil }
            if !row.wantsYou(), !row.hasNews { answered.remove(row.id); errors[row.id] = nil }
            if isNew, row.kind != .finished, !answered.contains(row.id) { if look == .bear { refresh(); pop(row.id) } else if collapsed { collapsed = false } }
        case "thread.deleted":
            if let id = params["threadId"] as? String { threads[id] = nil; cards[id] = nil; answers[id] = nil; openAnswer[id] = nil; replyAsked[id] = nil }
        default: return
        }
        refresh()
    }

    func card(_ row: ThreadRow) -> Card? { row.kind == .card ? cards[row.id]?.open.first : nil }
    func cardsBehind(_ row: ThreadRow) -> Int { row.kind == .card ? max(0, (cards[row.id]?.open.count ?? 0) - 1) : 0 }
    func canTalk(_ row: ThreadRow) -> Bool { row.canTalk || card(row)?.takesWords == true }

    private func fetchReplies() {
        guard let client, connection == .connected else { return }
        for row in shown + rows.filter({ r in r.id == openId && !shown.contains { $0.id == r.id } }) where (row.kind == .finished && !row.isQuiet || row.id == openId) && row.kind != .card && replyAsked[row.id] != row.lastSeq {
            replyAsked[row.id] = row.lastSeq
            Task {
                do {
                    let events = try await client.call("threads.events", ["threadId": row.id, "limit": 600])["events"] as? [[String: Any]] ?? []
                    if replyAsked[row.id] == row.lastSeq { answers[row.id] = Exchange.waiting(in: events, seenSeq: row.lastSeenSeq) }
                } catch {
                    try? await Task.sleep(for: .seconds(15))
                    if replyAsked[row.id] == row.lastSeq { replyAsked[row.id] = nil }
                }
            }
        }
    }

    func dismiss(_ row: ThreadRow) { row.isQuiet ? drop(row) : row.kind == .finished ? gotIt(row) : later(row) }

    private var dropped = UserDefaults.standard.dictionary(forKey: "dropped") as? [String: Int] ?? [:] { didSet { if !sample { UserDefaults.standard.set(dropped, forKey: "dropped") } } }
    private func drop(_ row: ThreadRow) {
        if talk?.threadId == row.id { pending?.cancel(); voice.cancel(); talk = nil }
        if picked == row.id { picked = nil }
        dropped[row.id] = row.lastSeq
        rows.removeAll { $0.id == row.id }
        say("Off this list until it has something new") { [weak self] in self?.dropped[row.id] = nil; self?.refresh() }
    }

    func fresh(_ row: ThreadRow) -> [Exchange] {
        let all = answers[row.id] ?? [], new = all.filter { $0.seq > readTo[row.id] ?? 0 }
        return new.isEmpty ? all.filter { $0.seq == all.last?.seq } : new
    }
    func alreadyRead(_ row: ThreadRow) -> [Exchange] { let new = Set(fresh(row).map(\.id)); return (answers[row.id] ?? []).filter { !new.contains($0.id) } }

    private func markRead(_ id: String) { if let last = answers[id]?.last?.seq, last > readTo[id] ?? 0 { readTo[id] = last } }

    private func left(_ id: String) {
        guard !sample, let row = threads[id], row.kind == .finished, answers[id]?.isEmpty == false else { return }
        markRead(id)
        guard !row.isQuiet, let client else { return }
        Task { try? await client.call("threads.markSeen", ["threadId": id, "seq": row.lastSeq]) }
    }

    private func fetchPulls() {
        guard let client, connection == .connected, Date().timeIntervalSince(pullsRead) > 180 else { return }
        pullsRead = Date()
        Task {
            guard let answer = try? await client.call("github.reviewRequests") else { return }
            let settings = try? Data(contentsOf: RunnerHome().folder.appendingPathComponent("desktop-settings.json"))
            pulls = PullRequest.list(answer).filter { !$0.isAside(pullsAside, appSettings: settings, now: Date()) }
        }
    }
    func setAside(_ p: PullRequest) {
        pullsAside[p.id] = p.stamp
        let was = pulls
        pulls.removeAll { $0.id == p.id }
        say(p.reviewed ? "Back if it’s reviewed again" : "Back if you’re asked again") { [weak self] in self?.pullsAside[p.id] = nil; self?.pulls = was }
    }
    func setAllAside() {
        let was = pulls, before = pullsAside
        for p in was { pullsAside[p.id] = p.stamp }
        pulls = []; pullsOpen = false
        say("Each comes back if there’s a new request or review") { [weak self] in self?.pullsAside = before; self?.pulls = was }
        refresh()
    }
    func startThread(on p: PullRequest) {
        openPull = nil
        // Its words are someone else's, so its thread mustn't start on Full access.
        confirm(.thread(p.request, careful: true), p.reviewed ? "See what’s left on “\(p.title)”" : "Review “\(p.title)”", Self.newThread)
    }

    func meetings(_ now: Date) -> [Meeting] {
        Meeting.today(calendar.meetings, now: now, dayEnd: Calendar.current.startOfDay(for: now).addingTimeInterval(86_400)).filter { !meetingsAside.contains($0.id) }
    }
    var nextMeeting: Meeting? { calendarHidden || calendar.access != .granted ? nil : meetings(Date()).first }
    func poseRead(_ id: String, upTo seq: Int) { readTo[id] = seq }
    func showsCalendar(_ next: Meeting, now: Date) -> Bool { calendarOpen || next.isSoon(now: now) && closedFor != next.id }
    func closeCalendar(_ next: Meeting) { calendarOpen = false; dayOpen = false; closedFor = next.id }
    func drop(_ m: Meeting) {
        meetingsAside = meetingsAside.filter { id in calendar.meetings.contains { $0.id == id } }.union([m.id])
        say("Off Piglet. It’s still in your calendar.") { [weak self] in self?.meetingsAside.remove(m.id) }
    }
    func toggleCalendar(_ next: Meeting) { if showsCalendar(next, now: Date()) { closeCalendar(next) } else { calendarOpen = true } }

    func isOpen(_ e: Exchange, _ row: ThreadRow) -> Bool {
        if let chosen = openAnswer[row.id] { return chosen == e.id }
        return row.kind == .finished && e.id == fresh(row).last?.id
    }
    func toggle(_ e: Exchange, _ row: ThreadRow) { openAnswer[row.id] = .some(isOpen(e, row) ? nil : e.id) }

    private func gotIt(_ row: ThreadRow) {
        if talk?.threadId == row.id { pending?.cancel(); voice.cancel(); talk = nil }
        markRead(row.id)
        hide(row.id); refresh()
        guard let client else { return }
        Task {
            do { try await client.call("threads.markSeen", ["threadId": row.id, "seq": row.lastSeq]) }
            catch { answered.remove(row.id); errors[row.id] = error.localizedDescription; refresh() }
        }
    }

    private func fetchCards() { for t in threads.values where t.kind == .card && t.wantsYou() { fetch(t.id) } }

    private func fetch(_ id: String) {
        guard let client, connection == .connected else { return }
        guard fetching.insert(id).inserted else { stale.insert(id); return }
        Task {
            defer {
                fetching.remove(id)
                if stale.remove(id) != nil, threads[id]?.kind == .card { fetch(id) }
            }
            do {
                var log = cards[id] ?? CardLog()
                let size = 2000
                if log.lastSeq == 0 {
                    var found: [[String: Any]] = [], before: Int?
                    for _ in 0..<5 {
                        var params: [String: Any] = ["threadId": id, "limit": size]
                        if let before { params["beforeSeq"] = before }
                        let page = try await client.call("threads.events", params)["events"] as? [[String: Any]] ?? []
                        found = page + found
                        var seen = CardLog()
                        seen.take(found)
                        guard seen.open.isEmpty, page.count == size, let first = page.first?["seq"] as? Int, first > 1 else { break }
                        before = first
                    }
                    log.take(found)
                } else {
                    while true {
                        let page = try await client.call("threads.events", ["threadId": id, "afterSeq": log.lastSeq, "limit": size])["events"] as? [[String: Any]] ?? []
                        log.take(page)
                        if page.count < size { break }
                    }
                }
                if threads[id]?.kind == .card, cards[id] != log { cards[id] = log }
            } catch {}
        }
    }

    func pick(_ option: String, _ i: Int, of card: Card, multi: Bool) {
        var now = picks[card.id]?[i] ?? []
        if let at = now.firstIndex(of: option) { now.remove(at: at) } else { now = multi ? now + [option] : [option] }
        picks[card.id, default: [:]][i] = now
    }
    func unfold(_ card: Card) { unfolded.insert(card.id) }
    func unfold(_ row: ThreadRow) { unfolded.insert("\(row.id) \(row.lastSeq)") }
    func isUnfolded(_ row: ThreadRow) -> Bool { unfolded.contains("\(row.id) \(row.lastSeq)") }

    func decide(_ decision: String, _ words: String, _ card: Card, _ row: ThreadRow) {
        confirm(.card(CardReply(threadId: row.id, cardId: card.id, decision: decision, words: words)), words, row.id)
    }
    func reply(_ questions: [Question], _ picks: [Int: [String]], _ card: Card, _ row: ThreadRow) {
        let r = CardReply(threadId: row.id, cardId: card.id, questions: questions, picks: picks)
        confirm(.card(r), r.words, row.id)
    }

    private var openedThere: [String: (seq: Int, until: Date)] = [:]
    /// Opened in Threadbear, so it's in front of you there. Back if it still wants you later, in case you were called away.
    private func putAside(_ row: ThreadRow) {
        openedThere[row.id] = (row.lastSeq, Date().addingTimeInterval(30 * 60))
        if talk?.threadId != row.id { rows.removeAll { $0.id == row.id } }
        if picked == row.id { picked = nil }
    }
    private func isOpenThere(_ row: ThreadRow) -> Bool { openedThere[row.id].map { row.lastSeq <= $0.seq && (row.isQuiet || Date() < $0.until) } ?? false }

    func refresh() {
        let target = threads.values.filter { $0.id == talk?.threadId || ($0.inInbox && !answered.contains($0.id) && !isOpenThere($0) && !($0.isQuiet && $0.lastSeq <= dropped[$0.id] ?? -1)) }.sorted(by: ThreadRow.inOrder)
        let next = Order.merge(shown: rows, target: target, hold: pointerInside || typing || talk != nil)
        if next != rows { rows = next }
        if let picked, !rows.contains(where: { $0.id == picked }) { self.picked = nil }
        if listOpen, rows.isEmpty, pulls.isEmpty { listOpen = false }
        fetchReplies()
        let busy = threads.values.filter(\.working).count
        if busy != working { working = busy }
        if !pointerInside, !typing, talk == nil {
            let soon = meetings(Date()).contains { $0.canJoin(now: Date()) && !calendar.joined.contains($0.id) }
            if soon != meetingFirst { meetingFirst = soon }
        }
    }

    func micDown(_ id: String) {
        let row = rows.first { $0.id == id }
        guard id == Self.newThread ? canStart : row.map(canTalk) == true else { return }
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
                catch { if row == nil { say(error.localizedDescription) } else { errors[id] = error.localizedDescription } }
            }
            return
        }
        asked = row.map { Answer(row: $0, words: "") }
        askedCard = row.flatMap(card)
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
            guard talk?.phase == .transcribing else { return }
            if words.isEmpty { talk?.phase = .failed("Didn’t catch that. Nothing was sent."); return }
            if t.threadId == Self.newThread { return confirm(.thread(words, careful: false), words, t.threadId) }
            guard let row = rows.first(where: { $0.id == t.threadId }) else { talk?.phase = .failed("That thread is gone. Nothing was sent.", words: words); return }
            let all = withDraft(words, row.id)
            if let askedCard, case .questions(let q) = askedCard.kind { return reply(q, [0: [all]], askedCard, row) }
            var from = row
            from.asksSeq = asked?.asksSeq
            let answer = answer(from, all)
            confirm(.message(answer), answer.shown, row.id)
        }
    }

    func draft(_ id: String) -> String { (drafts[id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines) }
    private func withDraft(_ words: String, _ id: String) -> String { [draft(id), words].filter { !$0.isEmpty }.joined(separator: "\n\n") }
    func sendDraft(_ row: ThreadRow) {
        let words = draft(row.id)
        guard !words.isEmpty, canTalk(row) else { return }
        switch talk?.phase {
        case nil, .failed, .sent: break
        default: return
        }
        typing = false
        if let card = card(row), case .questions(let q) = card.kind { return reply(q, [0: [words]], card, row) }
        let answer = answer(row, words)
        confirm(.message(answer), answer.shown, row.id)
    }

    @Published private var askPages: [String: Int] = [:]
    func askPage(_ row: ThreadRow) -> Int {
        let open = row.asks.indices.filter { !row.asks[$0].ticked }
        return askPages[askKey(row)].flatMap { open.contains($0) ? $0 : nil } ?? open.first ?? 0
    }
    func turn(_ row: ThreadRow, to i: Int) { askPages[askKey(row)] = i }
    private func askKey(_ row: ThreadRow) -> String { "asks \(row.id) \(row.asksSeq ?? 0)" }
    func askPicks(_ row: ThreadRow) -> [Int: String] { row.kind == .ask ? (picks[askKey(row)] ?? [:]).compactMapValues(\.first) : [:] }
    func pickAsk(_ option: String, _ i: Int, _ row: ThreadRow) {
        picks[askKey(row), default: [:]][i] = askPicks(row)[i] == option ? [] : [option]
        let picked = askPicks(row), open = row.asks.indices.filter { !row.asks[$0].ticked }
        if picked[i] != nil, let next = (open.filter { $0 > i } + open.filter { $0 < i }).first(where: { picked[$0] == nil }) { askPages[askKey(row)] = next }
    }
    func sendPicks(_ row: ThreadRow) {
        let answer = answer(row, draft(row.id))
        confirm(.message(answer), answer.shown, row.id)
    }

    @Published private var ticks: [String: [String]] = [:]
    @Published private var asking: [String: [String]] = [:]
    private func markKey(_ row: ThreadRow) -> String { "\(row.id) \(row.asksSeq ?? 0) \(row.kind == .finished ? answers[row.id]?.last?.seq ?? 0 : 0)" }
    private func hasMarks(_ row: ThreadRow) -> Bool { !ticked(row).isEmpty || !asked(row).isEmpty }
    func ticked(_ row: ThreadRow) -> [String] { ticks[markKey(row)] ?? [] }
    func asked(_ row: ThreadRow) -> [String] { asking[markKey(row)] ?? [] }
    func tick(_ words: String, _ row: ThreadRow, one: Bool) {
        let now = ticked(row)
        ticks[markKey(row)] = now.contains(words) ? now.filter { $0 != words } : one ? [words] : now + [words]
    }
    func askAbout(_ words: String, _ row: ThreadRow) {
        let now = asked(row)
        asking[markKey(row)] = now.contains(words) ? now.filter { $0 != words } : now + [words]
    }

    private func answer(_ row: ThreadRow, _ words: String) -> Answer {
        if row.kind == .finished {
            let order = answers[row.id]?.last?.reply.next ?? [], ticked = ticked(row), asked = asked(row)
            return Answer(row: row, aside: FollowUp.message(ticked: order.filter(ticked.contains), explain: order.filter(asked.contains), extra: words))
        }
        let picks = askPicks(row), asked = asked(row)
        if !picks.isEmpty { return Answer(row: row, picks: picks, extra: FollowUp.undecided(asked, extra: words)) }
        return asked.isEmpty ? Answer(row: row, words: words) : Answer(row: row, aside: FollowUp.undecided(asked, extra: words))
    }

    func tap(_ option: String, _ row: ThreadRow) {
        let words = draft(row.id).isEmpty ? option : "\(option)\n\n\(draft(row.id))"
        confirm(.message(Answer(row: row, words: words)), words, row.id)
    }

    /// Two seconds to take it back, because the strip floats over everything and a stray click
    /// could otherwise approve something for good.
    private func confirm(_ out: Outgoing, _ words: String, _ threadId: String) {
        guard talk == nil || talk?.threadId == threadId else { return }
        outgoing = out
        talk = Talk(threadId: threadId, phase: .confirming(words))
        pending?.cancel()
        pending = Task {
            try? await Task.sleep(for: .seconds(2))
            if !Task.isCancelled { await send(out, checked: true) }
        }
    }

    func undo() { pending?.cancel(); voice.cancel(); talk = nil; refresh() }
    func sendAnyway() { if let out = outgoing { pending = Task { await send(out, checked: false) } } }

    private func send(_ out: Outgoing, checked: Bool) async {
        switch out {
        case .message(let a): await send(a, checked: checked)
        case .card(let r): await send(r)
        case .thread(let words, let careful): await start(words, careful: careful)
        }
    }

    private func start(_ words: String, careful: Bool) async {
        talk?.phase = .sending(words)
        do {
            if sample { try await Task.sleep(for: .seconds(0.4)) } else {
                guard let client else { throw RunnerError.notConnected }
                started = (try await client.call("threads.create", ["text": words].merging(careful ? ["permissionMode": "auto"] : [:]) { $1 })["thread"] as? [String: Any])?["id"] as? String
            }
            talk?.phase = .sent(words)
            try? await Task.sleep(for: .seconds(5))
            if case .sent = newTalk { talk = nil; started = nil; refresh() }
        } catch RunnerError.noAnswer {
            talk?.phase = .failed("Threadbear didn’t answer, so it may or may not have started. Check there before trying again.", words: words, canSend: true)
        } catch {
            talk?.phase = .failed(error.localizedDescription, words: words, canSend: true)
        }
    }

    private func send(_ r: CardReply) async {
        guard threads[r.threadId]?.kind == .card, cards[r.threadId]?.open.contains(where: { $0.id == r.cardId }) == true else {
            talk?.phase = .failed("That card is already closed. Nothing was sent.", words: r.words)
            return
        }
        talk?.phase = .sending(r.words)
        do {
            if sample { try await Task.sleep(for: .seconds(0.4)) } else {
                guard let client else { throw RunnerError.notConnected }
                try await client.call("approvals.respond", r.params)
            }
            talk?.phase = .sent(r.words)
            drafts[r.threadId] = nil
            try? await Task.sleep(for: .seconds(1.2))
            cards[r.threadId]?.close(r.cardId)
            picks[r.cardId] = nil
            unfolded.remove(r.cardId)
            if sample, cards[r.threadId]?.open.isEmpty == true { threads[r.threadId]?.status = "running"; threads[r.threadId]?.waitState = "working" }
            if talk?.threadId == r.threadId, case .sent = talk?.phase { talk = nil }
            refresh()
        } catch {
            talk?.phase = .failed(error.localizedDescription, words: r.words, canSend: true)
        }
    }

    private func send(_ a: Answer, checked: Bool) async {
        let now = threads[a.threadId]
        switch a.check(against: now) {
        case .onCard:
            talk?.phase = .failed("It’s stopped on a card now, and a message would turn that card down. Open it to answer.", words: a.shown)
            return
        case .movedOn where checked:
            talk?.phase = .failed("This thread moved on while you were answering.", words: a.shown, canSend: true)
            return
        default: break
        }
        talk?.phase = .sending(a.shown)
        do {
            if sample { try await Task.sleep(for: .seconds(0.4)) } else {
                guard let client else { throw RunnerError.notConnected }
                try await client.call("threads.send", a.params)
            }
            talk?.phase = .sent(a.shown)
            drafts[a.threadId] = nil
            if let row = threads[a.threadId] { ticks[markKey(row)] = nil; asking[markKey(row)] = nil }
            markRead(a.threadId)
            hide(a.threadId)
            try? await Task.sleep(for: .seconds(1.6))
            if talk?.threadId == a.threadId, case .sent = talk?.phase { talk = nil; refresh() }
        } catch {
            talk?.phase = .failed(error.localizedDescription, words: a.shown, canSend: true)
        }
    }

    private func hide(_ id: String) {
        answered.insert(id)
        guard !sample else { return }
        // If the thread never reports starting, show it again rather than losing it.
        Task { try? await Task.sleep(for: .seconds(60)); answered.remove(id); refresh() }
    }

    private func later(_ row: ThreadRow) {
        let morning = Calendar.current.date(bySettingHour: 9, minute: 0, second: 0, of: Date().addingTimeInterval(86_400))!
        change(row, ["snoozedUntil": ISO8601DateFormatter().string(from: morning)], said: "Back tomorrow at 9:00am")
    }
    func archive(_ row: ThreadRow) { change(row, ["archived": true], said: "Archived “\(row.title)”") }

    private func change(_ row: ThreadRow, _ fields: [String: Any], said: String) {
        if talk?.threadId == row.id { pending?.cancel(); voice.cancel(); talk = nil }
        hide(row.id); refresh()
        say(said) { [weak self] in
            self?.answered.remove(row.id); self?.refresh()
            guard let client = self?.client else { return }
            Task { do { try await client.call("threads.update", fields.mapValues { $0 is Bool ? false : NSNull() as Any }.merging(["threadId": row.id]) { $1 }) } catch { self?.say(error.localizedDescription) } }
        }
        guard let client else { return }
        Task {
            do { try await client.call("threads.update", fields.merging(["threadId": row.id]) { $1 }) }
            catch { answered.remove(row.id); errors[row.id] = error.localizedDescription; flash = nil; refresh() }
        }
    }

    func follow(_ link: AskLink, _ row: ThreadRow) {
        switch link.goes {
        case .web(let url): NSWorkspace.shared.open(url)
        case .thread(let id): open(id)
        // Shown in Finder, not opened: an agent chose the file, and opening one can run it.
        case .file(let url) where FileManager.default.fileExists(atPath: url.path): NSWorkspace.shared.activateFileViewerSelecting([url])
        case .file, .threadbear: open(row.id)
        }
    }

    func open(_ id: String?) {
        if let id, let row = threads[id] { putAside(row) }
        if let id, !sample, let url = URL(string: "threadbear://thread/\(id)") { NSWorkspace.shared.open(url); return }
        guard let app = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.mikerosoft.threadbear.desktop") else { return }
        NSWorkspace.shared.openApplication(at: app, configuration: .init())
    }

    func say(_ words: String, undo: (() -> Void)? = nil) {
        flash = words; undoFlash = undo
        Task { try? await Task.sleep(for: .seconds(undo == nil ? 4 : 8)); if flash == words { flash = nil; undoFlash = nil } }
    }
    func takeBack() { let undo = undoFlash; flash = nil; undoFlash = nil; undo?() }

    func onlyCard(_ id: String) { for c in cards["s3"]?.open ?? [] where c.id != id { cards["s3"]?.close(c.id) } }
    func poseCarried(_ c: Carried) { take(c); reopenCarried() }
    func poseOnly(_ row: ThreadRow) { threads = [row.id: row]; rows = []; talk = nil; refresh(); picked = row.id }
    func poseReply(_ id: String, _ text: String) { answers[id] = Exchange.waiting(in: [["type": "assistant.text", "text": text], ["type": "turn.completed", "seq": 1]], seenSeq: 0) }
    func pose(talk: Talk?, meetings: [Meeting] = [], first: Bool = false, dayOpen: Bool = false) {
        self.talk = talk; calendar.meetings = meetings; meetingFirst = first; self.dayOpen = dayOpen; calendarOpen = dayOpen
    }
}

enum Samples {
    static var pulls: [PullRequest] {
        PullRequest.list(["requests": [["url": "https://github.com/sample/uploader/pull/7", "repo": "uploader", "title": "Retry uploads five times", "author": "robin", "requestedAt": "2026-12-16T00:00:00Z"]],
                          "reviewed": [["url": "https://github.com/sample/site/pull/9", "repo": "site", "title": "Shorter share links", "verdict": "approved", "by": ["ash"], "reviewedAt": "2026-12-15T00:00:00Z"]]])
    }
    static var answers: [String: [Exchange]] {
        let text = "The uploader now tries **five times** before it gives up, and [the tests pass](https://example.com/run).\n\n- **Retries:** it waits a little longer each time.\n- **Not tested:** a connection that drops halfway through a large file.\n- **Where it is:** on main, not deployed.\n\nThe old limit of three came from a setting nobody had changed since the first version. I left the setting in place so you can lower it again.\n\nDeploying takes about five minutes."
        func ask(_ seq: Int, _ turn: String, _ words: String) -> [String: Any] { ["type": "user.message", "seq": seq, "turnId": turn, "text": words] }
        func said(_ seq: Int, _ turn: String, _ words: String, _ next: [String] = []) -> [[String: Any]] {
            [["type": "assistant.text", "text": words, "turnId": turn], ["type": "turn.completed", "seq": seq, "turnId": turn, "next": next]]
        }
        let one = [ask(1, "u", "Why does the uploader give up?")] + said(3, "u", text, ["Deploy the uploader fix to production", "Test a connection that drops halfway"])
        let three = [ask(1, "a", "How many people signed up this week?"), ask(2, "b", "Where did they come from?"), ask(3, "c", "Is the docs page slow?")]
            + said(5, "a", "**412 people** signed up, against 309 last week. The busiest day was Tuesday.")
            + said(7, "b", "Most came from the docs page (58%), then search (27%). The rest followed links from other sites.")
            + said(9, "c", "It loads in **1.9 seconds**, and most of that is one large picture at the top. Shrinking it would save about a second.", ["Shrink the picture at the top of the docs page", "Send the numbers to the team", "Add a canonical URL"])
        let words = ["should the share page show people who viewed it?", "and make the link shorter", "like six letters", "does it work on a phone?"]
        let lots = words.enumerated().map { ask($0.offset + 1, "d", $0.element) } + said(9, "d", "> should the share page show people who viewed it?\nIt can, but names make people shy about opening it. I'd show a count.\n\n> and make the link shorter\n> like six letters\nLinks are now **six letters**, and old ones still work.\n\n> does it work on a phone?\nYes. I checked it at phone width, and the Copy button stays in reach.")
        return ["s9": Exchange.waiting(in: lots, seenSeq: 0), "s5": Exchange.waiting(in: one, seenSeq: 0), "s7": Exchange.waiting(in: three, seenSeq: 9)]
    }
    static var cards: [String: CardLog] {
        let command: [String: Any] = ["type": "approval.requested", "approvalId": "c1", "name": "Bash", "title": "Run a command", "reason": "This deletes files outside the project folder.",
                                      "input": ["command": "rm -rf ~/Library/Caches/sample-uploader\nnpm run upload -- --retries 5"], "options": ["allow", "allowAlways", "deny"]]
        let question: [String: Any] = ["type": "question.requested", "approvalId": "c2", "questions": [["question": "How should a failed upload behave?", "multiSelect": false, "options": [
            ["label": "Retry quietly", "description": "Tries five times before it says anything"], ["label": "Ask first", "description": "Shows a Retry button straight away"]]]]]
        let edit: [String: Any] = ["type": "approval.requested", "approvalId": "c3", "name": "Edit", "title": "Edit a file", "options": ["allow", "deny"],
                                   "input": ["file_path": "/sample/retry.ts", "old_string": "const tries = 3;", "new_string": "const tries = 5;\nconst wait = 200;\n" + (1...12).map { "steps.push(\($0));" }.joined(separator: "\n")]]
        var log = CardLog()
        log.take([command, question, edit])
        return ["s3": log]
    }
    static var threads: [ThreadRow] {
        func make(_ id: String, _ title: String, _ project: String, _ status: String, asks: [Ask], _ at: String) -> ThreadRow {
            var t = ThreadRow(id: id, title: title)
            t.projects = [project]; t.status = status; t.asks = asks; t.asksSeq = 1; t.lastActivityAt = at
            t.waitState = status == "running" ? "working" : status == "waiting" ? "card" : "needsYou"
            return t
        }
        func done(_ id: String, _ title: String, _ project: String, _ said: String, unread: Bool, _ at: String) -> ThreadRow {
            var t = make(id, title, project, "idle", asks: [], at)
            t.waitState = "done"; t.needs = "nothing"; t.preview = said; t.lastSeq = 2; t.lastSeenSeq = unread ? 1 : 2
            return t
        }
        return [
            make("s1", "Share sheet layout", "Sample project", "idle", asks: [Ask(action: "Which share sheet layout should I land?", options: ["Grid", "List", "Cards"], suggested: 0, notes: ["Shows six at once", "Keeps long names readable", ""], links: [AskLink(title: "See the mockups", url: "https://example.com/mockups")])], "5"),
            make("s2", "Ship the beta", "Sample app", "idle", asks: [Ask(action: "Who gets the beta first?"), Ask(action: "Send it today?", options: ["Yes", "No"])], "4"),
            make("s3", "Upload retries", "Sample uploader", "waiting", asks: [], "3"),
            make("s4", "Release notes", "Sample site", "running", asks: [], "2"),
            make("s9", "Share page", "Sample site", "idle", asks: [
                Ask(action: "Should the share page show who viewed it?", options: ["Yes, show names", "Only a count"], suggested: 1, notes: ["Everyone with the link sees them", "Nobody is named"]),
                Ask(action: "Put it live today?", options: ["Yes", "Wait"], suggested: 0)], "2"),
            make("s5", "Uploader gives up too early", "Sample uploader", "idle", asks: [], "1"),
            done("s7", "Weekly numbers", "Sample site", "Sign-ups were up by a third, mostly from the docs page", unread: true, "0"),
            done("s6", "Rename the settings page", "Sample app", "The page is now called Preferences", unread: false, "0"),
            done("s8", "Faster image loading", "Sample site", "Images load in half the time", unread: false, "0"),
        ]
    }
}
