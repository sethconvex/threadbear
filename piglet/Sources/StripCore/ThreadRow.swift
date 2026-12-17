import Foundation

public struct Ask: Equatable, Sendable {
    public var action: String
    public var options: [String]
    public var suggested: Int?
    public var ticked: Bool
    public var notes: [String]
    public var links: [AskLink]

    public init(action: String, options: [String] = [], suggested: Int? = nil, ticked: Bool = false, notes: [String] = [], links: [AskLink] = []) {
        self.action = action; self.options = options; self.suggested = suggested; self.ticked = ticked; self.notes = notes; self.links = links
    }

    public func note(_ i: Int) -> String? { notes.indices.contains(i) && !notes[i].isEmpty ? notes[i] : nil }

    init?(_ json: Any) {
        guard let d = json as? [String: Any], let action = d["action"] as? String else { return nil }
        self.action = action
        options = d["options"] as? [String] ?? []
        suggested = d["suggested"] as? Int
        if let s = suggested, !options.indices.contains(s) { suggested = nil }
        ticked = d["ticked"] as? Bool ?? false
        notes = d["optionNotes"] as? [String] ?? []
        links = (d["links"] as? [[String: Any]] ?? []).compactMap {
            guard let title = $0["title"] as? String, let url = $0["url"] as? String, !title.isEmpty, !url.isEmpty else { return nil }
            return AskLink(title: title, url: url)
        }
    }
}

public struct AskLink: Equatable, Sendable {
    public enum Goes: Equatable, Sendable { case web(URL), thread(String), file(URL), threadbear }
    public var title: String, url: String

    public init(title: String, url: String) { self.title = title; self.url = url }

    public var goes: Goes {
        if url.hasPrefix("thread:") { return .thread(String(url.dropFirst(7))) }
        if url.hasPrefix("/") || url.hasPrefix("~/") { return .file(URL(fileURLWithPath: (url as NSString).expandingTildeInPath)) }
        if let u = URL(string: url), ["http", "https"].contains(u.scheme?.lowercased()), u.host?.isEmpty == false { return .web(u) }
        return .threadbear
    }
}

public struct ThreadRow: Identifiable, Equatable, Sendable {
    public enum Kind: Equatable, Sendable { case card, review, limit, ask, plain, finished }

    public var id: String
    public var title: String
    public var cwd = ""
    public var status = "idle"
    public var waitState: String?
    public var needsYou = false
    public var needs: String?
    public var asks: [Ask] = []
    public var asksSeq: Int?
    public var lastSeq = 0
    public var lastSeenSeq = 0
    public var asksAfterJobs = false
    public var pendingReviews = 0
    public var projects: [String] = []
    public var preview = ""
    public var lastActivityAt = ""
    public var snoozedUntil: String?
    public var archived = false

    public init(id: String, title: String) { self.id = id; self.title = title }

    public init?(_ json: Any) {
        guard let d = json as? [String: Any], let id = d["id"] as? String, !id.isEmpty else { return nil }
        self.id = id
        title = d["title"] as? String ?? ""
        cwd = d["cwd"] as? String ?? ""
        status = d["status"] as? String ?? ""
        waitState = d["waitState"] as? String
        needsYou = d["needsYou"] as? Bool ?? false
        needs = d["needs"] as? String
        asks = (d["asks"] as? [Any] ?? []).compactMap(Ask.init)
        asksSeq = d["asksSeq"] as? Int
        lastSeq = d["lastSeq"] as? Int ?? 0
        lastSeenSeq = d["lastSeenSeq"] as? Int ?? lastSeq
        asksAfterJobs = d["asksAfterJobs"] as? Bool ?? false
        pendingReviews = d["pendingReviews"] as? Int ?? 0
        projects = (d["projects"] as? [[String: Any]] ?? []).compactMap { $0["title"] as? String }.filter { !$0.isEmpty }
        preview = d["preview"] as? String ?? ""
        lastActivityAt = d["lastActivityAt"] as? String ?? ""
        snoozedUntil = d["snoozedUntil"] as? String
        archived = (d["archivedAt"] as? String) != nil
    }

    public var busy: Bool { ["running", "starting", "waiting"].contains(status) }
    public var openAsks: [Ask] { asks.filter { !$0.ticked } }
    public var place: String {
        projects.isEmpty ? (cwd as NSString).lastPathComponent : projects.joined(separator: ", ")
    }

    public var working: Bool {
        if archived { return false }
        if let waitState { return waitState == "working" }
        return status == "running" || status == "starting"
    }

    /// Must match `needs_you_count` in desktop/core/src/inbox.rs. Everything after
    /// `waitState` is for runners too old to send one.
    public func wantsYou(now: Date = Date()) -> Bool {
        if archived { return false }
        if let waitState { return ["card", "review", "needsYou", "limit"].contains(waitState) }
        if let until = snoozedUntil.flatMap(Self.date), until > now { return false }
        if status == "waiting" { return true }
        if busy || asksAfterJobs { return false }
        return needsYou || pendingReviews > 0 || (needs == "you" && (asks.isEmpty || !openAsks.isEmpty))
    }

    /// The runner doesn't count a finished thread with nothing to ask as wanting you, even unread.
    public var hasNews: Bool { !archived && waitState == "done" && needs == "nothing" && lastSeq > lastSeenSeq }
    public var isQuiet: Bool { !archived && waitState == "done" && !hasNews }
    public var inInbox: Bool { wantsYou() || hasNews || isQuiet }

    /// What the row says: the question, or what came of the work. The runner cuts a preview at 140
    /// characters and adds an ellipsis, and half a sentence is worse than the title.
    public var news: String? {
        kind == .ask ? question : kind == .finished && !isQuiet ? headline : nil
    }
    public var headline: String? { preview.isEmpty || preview.hasSuffix("…") || preview == title ? nil : preview }

    public var kind: Kind {
        if waitState == "done" { return .finished }
        if status == "waiting" || waitState == "card" { return .card }
        if waitState == "review" || pendingReviews > 0 { return .review }
        if waitState == "limit" { return .limit }
        if !openAsks.isEmpty { return .ask }
        return needs == "you" || status == "error" ? .plain : .finished
    }

    /// A message to a thread stopped on a card declines that card, so talking to one is refused.
    public var canTalk: Bool { kind != .card }

    public var question: String {
        switch kind {
        case .card: return "Stopped until you answer its card"
        case .review: return openAsks.first?.action ?? "Has options for you to compare"
        case .limit: return "Stopped at its usage limit"
        case .ask: return openAsks[0].action
        case .plain, .finished: return preview.isEmpty ? title : preview
        }
    }

    /// Only for a card with a single question, because any message closes the whole card.
    public var tapOptions: [String] {
        kind == .ask && asks.count == 1 ? openAsks[0].options : []
    }

    var urgency: Int { isQuiet ? 3 : kind == .card || kind == .review ? 0 : kind == .finished ? 2 : 1 }

    public static func inOrder(_ a: ThreadRow, _ b: ThreadRow) -> Bool {
        (a.urgency, b.lastActivityAt, a.id) < (b.urgency, a.lastActivityAt, b.id)
    }

    public static func date(_ s: String) -> Date? {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f.date(from: s) ?? ISO8601DateFormatter().date(from: s)
    }
}

public enum Order {
    /// With `hold` (the pointer is over the strip) rows keep their places and new ones go last.
    public static func merge(shown: [ThreadRow], target: [ThreadRow], hold: Bool) -> [ThreadRow] {
        guard hold else { return target }
        let byId = Dictionary(target.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        let kept = shown.compactMap { byId[$0.id] }
        let have = Set(kept.map(\.id))
        return kept + target.filter { !have.contains($0.id) }
    }
}

public struct Answer: Equatable, Sendable {
    public let threadId: String
    public let words: String
    public let ask: Ask?
    public let picked: [(number: Int, action: String, answer: String)]
    public let asksSeq: Int?

    public init(row: ThreadRow, words: String) {
        threadId = row.id; self.words = words; asksSeq = row.asksSeq
        ask = row.kind == .ask && row.asks.count == 1 ? row.openAsks[0] : nil
        picked = []
    }

    /// Words that answer none of the card's questions.
    public init(row: ThreadRow, aside: String) {
        threadId = row.id; words = aside; asksSeq = row.asksSeq; ask = nil; picked = []
    }

    /// `picks` are by place among all the card's questions, ticked ones too, as that is how they're numbered.
    public init(row: ThreadRow, picks: [Int: String], extra: String = "") {
        threadId = row.id; words = extra; asksSeq = row.asksSeq; ask = nil
        picked = row.asks.indices.compactMap { i in picks[i].map { (i + 1, row.asks[i].action, $0) } }
    }

    public var shown: String { (picked.map(\.answer) + (words.isEmpty ? [] : [words])).joined(separator: "\n") }
    public static func == (a: Answer, b: Answer) -> Bool {
        (a.threadId, a.words, a.ask, a.asksSeq, a.shown) == (b.threadId, b.words, b.ask, b.asksSeq, b.shown)
    }

    public enum Check: Equatable { case ok, onCard, movedOn }

    public func check(against now: ThreadRow?) -> Check {
        guard let now else { return .movedOn }
        if !now.canTalk { return .onCard }
        return now.asksSeq == asksSeq ? .ok : .movedOn
    }

    /// Worded as the desktop app's `answers_message`, so the thread shows it as an answer.
    public var params: [String: Any] {
        if !picked.isEmpty {
            let blocks = picked.map { "\($0.number). \($0.action)\n   \($0.answer)" } + (words.isEmpty ? [] : [words])
            return ["threadId": threadId, "text": blocks.joined(separator: "\n\n"), "runnerId": NSNull(),
                    "answers": picked.map { ["action": $0.action, "answer": $0.answer] }]
        }
        guard let ask else { return ["threadId": threadId, "text": words, "runnerId": NSNull()] }
        return ["threadId": threadId, "text": "\(ask.action)\n\(words)", "runnerId": NSNull(),
                "answers": [["action": ask.action, "answer": words]]]
    }
}
