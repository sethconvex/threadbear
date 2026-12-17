import Foundation

public struct Reply: Equatable, Sendable {
    public struct Block: Equatable, Sendable {
        public enum Look: Equatable, Sendable { case text, heading, bullet(String), code }
        public var look: Look, text: String
    }
    public var blocks: [Block]
    public var next: [String]

    static let columns = 54
    public static let foldedRows = 9
    public static let mostRows = 36

    public init?(events: [[String: Any]]) {
        let done = events.last { $0["type"] as? String == "turn.completed" }
        let turn = done?["turnId"] as? String
        let said = events.filter { $0["type"] as? String == "assistant.text" && $0["narration"] as? Bool != true && (turn == nil || $0["turnId"] as? String == turn) }
        let pick = said.last { $0["final"] as? Bool == true }
            ?? said.last { $0["summary"] as? Bool == true && $0["givesWay"] as? Bool != true }
            ?? said.last { $0["summary"] as? Bool != true } ?? said.last
        guard let text = pick?["text"] as? String, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        blocks = Self.parse(text)
        next = (done?["next"] as? [String] ?? []).filter { !$0.isEmpty }
    }

    public static func rows(_ blocks: [Block]) -> Int {
        blocks.reduce(0) { $0 + $1.text.components(separatedBy: "\n").reduce(0) { $0 + max(1, ($1.count + columns - 1) / columns) } }
    }
    public var folds: Bool { Self.rows(blocks) > Self.foldedRows }
    public var isTooLong: Bool { Self.rows(blocks) > Self.mostRows }
    public func shown(open: Bool) -> [Block] {
        let most = open ? Self.mostRows : Self.foldedRows
        var used = 0
        let fit = blocks.prefix { used += Self.rows([$0]); return used <= most }
        return Array(fit.isEmpty ? blocks.prefix(1) : fit)
    }

    public static func parse(_ markdown: String) -> [Block] {
        var out: [Block] = [], fence: (mark: String, kind: String, lines: [String])?
        var joins = false
        func add(_ look: Block.Look, _ text: String) { if !text.isEmpty { out.append(Block(look: look, text: text)) } }
        func close(_ f: (mark: String, kind: String, lines: [String])) {
            if ["html", "mermaid"].contains(f.kind) { add(.text, "(A drawing: open the thread to see it.)") } else { add(.code, f.lines.joined(separator: "\n")) }
        }
        for raw in markdown.components(separatedBy: "\n") {
            let line = raw.trimmingCharacters(in: .whitespaces)
            if let f = fence {
                if line.hasPrefix(f.mark), line.allSatisfy({ $0 == "`" || $0 == "~" }) { close(f); fence = nil } else { fence?.lines.append(raw) }
                continue
            }
            if line.hasPrefix("```") || line.hasPrefix("~~~") {
                let mark = String(line.prefix { $0 == line.first })
                fence = (mark, line.dropFirst(mark.count).trimmingCharacters(in: .whitespaces).lowercased(), [])
                joins = false
                continue
            }
            if line.isEmpty { joins = false; continue }
            if line.count > 2, Set(line).isSubset(of: ["-", "*", "_", "|", ":", " "]), !line.contains(where: \.isLetter) { joins = false; continue }
            if let m = line.firstMatch(of: #/^#{1,6}\s+(.+)$/#) { add(.heading, String(m.1)); joins = false; continue }
            if let m = line.firstMatch(of: #/^!\[([^\]]*)\]\([^)]*\)$/#) { add(.text, "(A picture: \(m.1.isEmpty ? "open the thread to see it" : String(m.1)).)"); joins = false; continue }
            if let m = line.firstMatch(of: #/^([-*+]|\d+[.)])\s+(.+)$/#) { add(.bullet(m.1.first!.isNumber ? String(m.1) : "•"), String(m.2)); joins = true; continue }
            if line.hasPrefix("|") {
                add(.text, line.split(separator: "|").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }.joined(separator: " · ")); joins = false; continue
            }
            let words = line.hasPrefix(">") ? line.drop { $0 == ">" || $0 == " " } : Substring(line)
            if joins, let last = out.indices.last { out[last].text += " " + words } else { add(.text, String(words)); joins = true }
        }
        if let fence { close(fence) }
        return out
    }
}
