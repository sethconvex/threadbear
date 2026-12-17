import Foundation

public struct Card: Equatable, Identifiable, Sendable {
    public enum Kind: Equatable, Sendable {
        case approval(Approval)
        case questions([Question])
        case elsewhere(String)
    }
    public var id: String
    public var kind: Kind

    public init(id: String, kind: Kind) { self.id = id; self.kind = kind }

    public init?(event e: [String: Any]) {
        guard let id = e["approvalId"] as? String, !id.isEmpty else { return nil }
        self.id = id
        switch e["type"] as? String {
        case "approval.requested":
            switch e["name"] as? String {
            case "ExitPlanMode": kind = .elsewhere("Has a plan for you to read")
            case "threadbear.start_thread": kind = .elsewhere("Another computer wants to start a thread here")
            default: kind = .approval(Approval(event: e))
            }
        case "question.requested":
            let raw = e["questions"] as? [Any] ?? []
            let questions = raw.compactMap(Question.init)
            kind = questions.isEmpty || questions.count != raw.count ? .elsewhere("Has a question for you") : .questions(questions)
        case "secret.requested":
            kind = .elsewhere("Needs a secret: \(Shown.plainly(e["label"] as? String ?? "open it to see which"))")
        default: return nil
        }
    }

    public var headline: String {
        switch kind {
        case .approval(let a): return a.title
        case .questions(let q): return q.count == 1 ? q[0].question : "\(q.count) questions for you"
        case .elsewhere(let words): return words
        }
    }

    /// Words said aloud can only answer a lone question: with several, there's no telling which they're for.
    public var takesWords: Bool {
        if case .questions(let q) = kind { return q.count == 1 }
        return false
    }
}

public struct Question: Equatable, Sendable {
    public struct Option: Equatable, Sendable {
        public var label: String; public var detail: String?
        public init(label: String, detail: String?) { self.label = label; self.detail = detail }
    }
    public var question: String
    public var multi: Bool
    public var options: [Option]

    public init(_ question: String, options: [(String, String?)] = [], multi: Bool = false) {
        self.question = question; self.multi = multi; self.options = options.map { Option(label: $0.0, detail: $0.1) }
    }

    init?(_ json: Any) {
        guard let d = json as? [String: Any], let q = d["question"] as? String, !q.isEmpty else { return nil }
        question = q
        multi = d["multiSelect"] as? Bool ?? false
        options = (d["options"] as? [Any] ?? []).compactMap {
            if let label = $0 as? String { return Option(label: label, detail: nil) }
            guard let o = $0 as? [String: Any], let label = (o["label"] ?? o["value"]) as? String, !label.isEmpty else { return nil }
            return Option(label: label, detail: (o["description"] as? String).flatMap { $0.isEmpty ? nil : $0 })
        }
    }
}

/// Allow allows every argument, so `lines` holds all of them and Allow is only offered once
/// they are all on screen.
public struct Approval: Equatable, Sendable {
    public struct Line: Equatable, Sendable {
        public enum Look: Equatable, Sendable { case plain, added, removed, label }
        public var text: String, look: Look
    }
    public var title: String
    public var why: [String] = []
    public var lines: [Line] = []
    public var options: Set<String>

    public static let foldedRows = 10
    public static let mostRows = 34
    static let columns = 50

    public static func rows(_ lines: [Line]) -> Int { lines.reduce(0) { $0 + max(1, ($1.text.count + columns - 1) / columns) } }
    public var folds: Bool { Self.rows(lines) > Self.foldedRows }
    public var tooLong: Bool { Self.rows(lines) > Self.mostRows }
    public var folded: [Line] {
        var used = 0
        return Array(lines.prefix { used += Self.rows([$0]); return used <= Self.foldedRows })
    }

    init(event e: [String: Any]) {
        let name = e["name"] as? String ?? "Tool"
        let said = (e["title"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let input = e["input"] as? [String: Any] ?? [:]
        let known = Set(e["options"] as? [String] ?? []).intersection(["allow", "allowAlways", "deny"])
        options = known.isEmpty ? ["allow", "deny"] : known

        let mcp = name.hasPrefix("mcp__")
        let path = mcp ? nil : ["file_path", "notebook_path", "path"].lazy.compactMap { input[$0] as? String }.first { !$0.isEmpty }
        let file = path.map { Shown.plainly(($0 as NSString).lastPathComponent) } ?? "this file"
        switch name {
        case "Bash": title = "Run this command?"
        case "Edit", "MultiEdit", "NotebookEdit": title = "Edit \(file)?"
        case "Write": title = "Write \(file)?"
        case "WebFetch": title = "Fetch this page?"
        case "WebSearch": title = "Search the web?"
        default:
            let parts = name.split(separator: "_")
            title = "Use \(Shown.plainly(mcp && parts.count >= 3 ? parts[1...].joined(separator: " ") : name))?"
        }

        let ours = name.hasPrefix("mcp__threadbear__")
        if !said.isEmpty, ours || !options.contains("allow") { why.append(Shown.plainly(said)) }
        if !ours, let reason = (e["reason"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !reason.isEmpty, reason != said { why.append(Shown.plainly(reason)) }

        var rest = input
        if let command = input["command"] as? String {
            add(command, .plain)
            rest["command"] = nil
        } else if let path {
            lines.append(Line(text: Shown.plainly(path), look: .label))
            for key in ["file_path", "notebook_path", "path"] where input[key] as? String == path { rest[key] = nil }
            change(&rest)
            if let edits = input["edits"] as? [[String: Any]] {
                rest["edits"] = nil
                for (i, edit) in edits.enumerated() {
                    lines.append(Line(text: "Edit \(i + 1)", look: .label))
                    var left = edit
                    change(&left)
                    fields(left)
                }
            }
        }
        fields(rest)
        if lines.isEmpty { add(said.isEmpty ? name : said, .plain) }
    }

    private mutating func add(_ text: String, _ look: Line.Look) {
        let mark = look == .added ? "+ " : look == .removed ? "- " : ""
        lines += Shown.exactly(text).components(separatedBy: "\n").map { Line(text: mark + $0, look: look) }
    }

    private mutating func change(_ d: inout [String: Any]) {
        let old = d["old_string"] as? String, new = d["new_string"] as? String, content = d["content"] as? String
        if let old { add(old, .removed); d["old_string"] = nil }
        if let new { add(new, .added); d["new_string"] = nil }
        if let content { add(content, .added); d["content"] = nil }
    }

    private mutating func fields(_ d: [String: Any]) {
        for key in d.keys.sorted() {
            guard let value = d[key], !(value is NSNull) else { continue }
            let text = value as? String ?? (try? JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed, .sortedKeys, .withoutEscapingSlashes])).map { String(decoding: $0, as: UTF8.self) } ?? "\(value)"
            add("\(key): \(text)", .plain)
        }
    }
}

/// Must match `shown` and `shown_exactly` in desktop/core/src/reducer/card_text.rs: a character
/// that hides or reorders text could make a harmful command look harmless.
public enum Shown {
    public static func plainly(_ text: String) -> String {
        var out = ""
        for s in text.unicodeScalars {
            if hides(s) { out += "⟨U+" + String(format: "%04X", s.value) + "⟩" } else { out.unicodeScalars.append(s) }
        }
        return out
    }

    public static func exactly(_ text: String) -> String {
        plainly(text).components(separatedBy: "\n").map { line in
            var kept = Substring(line)
            while kept.last == " " { kept.removeLast() }
            return kept.replacingOccurrences(of: "\t", with: "⇥   ") + String(repeating: "·", count: line.count - kept.count)
        }.joined(separator: "\n")
    }

    private static func hides(_ s: Unicode.Scalar) -> Bool {
        if s == "\n" || s == "\t" || s == " " { return false }
        if s.properties.isDefaultIgnorableCodePoint || s.value == 0x2800 { return true }
        switch s.properties.generalCategory {
        case .control, .format, .spaceSeparator, .lineSeparator, .paragraphSeparator, .unassigned, .privateUse: return true
        default: break
        }
        return [0x0590...0x08FF, 0xFB1D...0xFDFF, 0xFE70...0xFEFF, 0x10800...0x10FFF, 0x1E800...0x1EFFF].contains { $0.contains(s.value) }
    }
}

public struct CardLog: Equatable, Sendable {
    public private(set) var open: [Card] = []
    public private(set) var lastSeq = 0
    private var done: Set<String> = []

    public init(open: [Card] = []) { self.open = open }

    public mutating func take(_ events: [[String: Any]]) {
        for e in events {
            if let seq = e["seq"] as? Int { lastSeq = max(lastSeq, seq) }
            if e["type"] as? String == "approval.resolved", let id = e["approvalId"] as? String { close(id) }
            guard let card = Card(event: e), !done.contains(card.id) else { continue }
            if let i = open.firstIndex(where: { $0.id == card.id }) { open[i] = card } else { open.append(card) }
        }
    }

    public mutating func close(_ id: String) { done.insert(id); open.removeAll { $0.id == id } }
}

public struct CardReply: Equatable, Sendable {
    public let threadId: String, cardId: String, decision: String, words: String
    public let answers: [String: String]

    public init(threadId: String, cardId: String, decision: String, words: String) {
        self.threadId = threadId; self.cardId = cardId; self.decision = decision; self.words = words; answers = [:]
    }

    public init(threadId: String, cardId: String, questions: [Question], picks: [Int: [String]]) {
        self.threadId = threadId; self.cardId = cardId; decision = "answered"
        let said = questions.indices.compactMap { i in picks[i].flatMap { $0.isEmpty ? nil : (questions[i].question, $0.joined(separator: ", ")) } }
        answers = Dictionary(said, uniquingKeysWith: { $1 })
        words = said.map(\.1).joined(separator: "; ")
    }

    public var params: [String: Any] {
        var p: [String: Any] = ["threadId": threadId, "approvalId": cardId, "decision": decision]
        if decision == "answered" { p["answers"] = answers; p["message"] = words }
        return p
    }
}
