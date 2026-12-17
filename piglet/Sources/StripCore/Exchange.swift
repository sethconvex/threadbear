import Foundation

public struct Exchange: Identifiable, Equatable, Sendable {
    public var id: Int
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
                    all.append(Exchange(id: e["seq"] as? Int ?? all.count, asked: unanswered, reply: reply, gist: gist(reply)))
                    unanswered = []
                }
                turn = []
            default: continue
            }
        }
        let from = min(seenSeq, spoke)
        let waiting = all.filter { $0.id > from }
        return waiting.isEmpty ? all.suffix(1) : waiting
    }

    private static func said(_ e: [String: Any]) -> String {
        if let answers = e["answers"] as? [[String: Any]], !answers.isEmpty {
            return answers.compactMap { $0["answer"] as? String }.joined(separator: ", ")
        }
        let words = (e["text"] as? String ?? "").replacing(#/\[Picture \d+\]/#, with: "").trimmingCharacters(in: .whitespacesAndNewlines)
        return words.count > 240 ? firstSentence(words) : words
    }

    private static func gist(_ reply: Reply) -> String {
        firstSentence(reply.blocks.first { $0.look == .text || $0.look == .heading }?.text ?? reply.blocks[0].text)
    }

    static func firstSentence(_ text: String) -> String {
        let line = text.components(separatedBy: "\n").first { !$0.trimmingCharacters(in: .whitespaces).isEmpty } ?? text
        var first = line
        line.enumerateSubstrings(in: line.startIndex..., options: .bySentences) { s, _, _, stop in
            if let s { first = s.trimmingCharacters(in: .whitespaces) }
            stop = true
        }
        return first
    }
}
