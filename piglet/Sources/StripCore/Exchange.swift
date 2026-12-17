import Foundation

public struct Exchange: Identifiable, Equatable, Sendable {
    public var id: String
    public var seq: Int
    public var asked: [String]
    public var reply: Reply
    public var gist: String

    /// Every answer since you last spoke, and any unread before that. Threadbear marks a whole thread
    /// read while its window is in front, so its unread mark alone would miss the earlier answers.
    public static func waiting(in events: [[String: Any]], seenSeq: Int) -> [Exchange] {
        var all: [Exchange] = [], asked: [String: [String]] = [:], unanswered: [String] = [], turn: [[String: Any]] = [], spoke = 0
        for e in events {
            switch e["type"] as? String {
            case "user.message":
                guard e["origin"] as? String ?? "phone" == "phone", e["notOwner"] as? Bool != true else { continue }
                spoke = e["seq"] as? Int ?? spoke
                let words = said(e)
                if !words.isEmpty { asked[e["turnId"] as? String ?? "", default: []].append(words) }
            case "assistant.text": turn.append(e)
            case "turn.completed":
                unanswered += asked.removeValue(forKey: e["turnId"] as? String ?? "") ?? []
                if e["outcome"] as? String != "failed", let reply = Reply(events: turn + [e]) {
                    all += split(reply, asked: unanswered, seq: e["seq"] as? Int ?? all.count)
                    unanswered = []
                }
                turn = []
            default: continue
            }
        }
        let from = min(seenSeq, spoke)
        let waiting = all.filter { $0.seq > from }
        return waiting.isEmpty ? all.filter { $0.seq == all.last?.seq } : waiting
    }

    /// Agents sent several messages are told to quote each one, word for word, over its answer.
    static func split(_ reply: Reply, asked: [String], seq: Int) -> [Exchange] {
        func one(_ i: Int, _ asked: [String], _ reply: Reply) -> Exchange { Exchange(id: "\(seq).\(i)", seq: seq, asked: asked, reply: reply, gist: gist(reply)) }
        var parts: [(asked: [Int], lines: [String])] = [([], [])], fenced = false, quoting = false
        for line in reply.text.components(separatedBy: "\n") {
            if line.hasPrefix("```") || line.hasPrefix("~~~") { fenced.toggle() }
            if !fenced, line.hasPrefix(">"), let i = match(line.drop { $0 == ">" || $0 == " " }, asked) {
                if quoting { parts[parts.count - 1].asked.append(i) } else { parts.append(([i], [])) }
                quoting = true
            } else {
                if !line.trimmingCharacters(in: .whitespaces).isEmpty { quoting = false }
                parts[parts.count - 1].lines.append(line)
            }
        }
        let opening = parts.removeFirst().lines
        guard asked.count > 1, !parts.isEmpty else { return [one(0, asked, reply)] }
        parts[0].lines = opening + parts[0].lines
        let missed = asked.indices.filter { i in !parts.contains { $0.asked.contains(i) } }
        var out = missed.isEmpty ? [] : [one(0, missed.map { asked[$0] }, Reply(text: "No separate answer to this."))]
        for (n, p) in parts.enumerated() {
            let text = p.lines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
            var part = Reply(text: text.isEmpty ? "No separate answer to this." : text)
            if n == parts.count - 1 { part.next = reply.next; part.nextIsOne = reply.nextIsOne; part.nextSuggested = reply.nextSuggested }
            out.append(one(n + 1, p.asked.map { asked[$0] }, part))
        }
        return out
    }

    private static func match(_ quote: Substring, _ asked: [String]) -> Int? {
        func plain(_ s: some StringProtocol) -> String { s.lowercased().filter { $0.isLetter || $0.isNumber } }
        let q = plain(quote)
        guard !q.isEmpty else { return nil }
        return asked.firstIndex { plain($0) == q } ?? (q.count < 8 ? nil : asked.firstIndex { plain($0).contains(q) })
    }

    private static func said(_ e: [String: Any]) -> String {
        if let answers = e["answers"] as? [[String: Any]], !answers.isEmpty {
            let given = answers.compactMap { $0["answer"] as? String }, text = e["text"] as? String ?? ""
            let own = given.last.flatMap { text.range(of: $0, options: .backwards) }.map { tidy(String(text[$0.upperBound...])) } ?? ""
            return own.isEmpty ? given.joined(separator: ", ") : own
        }
        return tidy(e["text"] as? String ?? "")
    }

    private static func tidy(_ text: String) -> String {
        text.replacing(#/\[Picture \d+\]/#, with: "").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func gist(_ reply: Reply) -> String {
        firstSentence(reply.blocks.first { $0.look == .text || $0.look == .heading }?.text ?? reply.blocks[0].text)
    }

    public static func short(_ words: String) -> String { words.count > 240 ? firstSentence(words) : words }

    static func firstSentence(_ text: String) -> String {
        let line = text.components(separatedBy: "\n").first { !$0.trimmingCharacters(in: .whitespaces).isEmpty } ?? text
        var first = ""
        line.enumerateSubstrings(in: line.startIndex..., options: .bySentences) { s, _, _, stop in
            first += s ?? ""
            stop = first.count >= 20
        }
        first = first.trimmingCharacters(in: .whitespaces)
        if first.isEmpty { first = line }
        return first
    }
}
