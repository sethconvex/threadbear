import Foundation

public struct Reply: Equatable, Sendable {
    public struct Block: Equatable, Sendable {
        public enum Look: Equatable, Sendable { case text, heading, bullet(String), code, picture(path: String) }
        public var look: Look, text: String
    }
    public var blocks: [Block]
    public var next: [String]
    public var nextIsOne = false
    public var nextSuggested: Int?
    var text: String

    init(text: String, next: [String] = []) { self.text = text; blocks = Self.parse(text); self.next = next }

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
        self.text = text
        blocks = Self.parse(text)
        next = done?["next"] as? [String] ?? []
        nextIsOne = done?["nextPick"] as? String == "one"
        nextSuggested = (done?["nextSuggested"] as? Int).flatMap { next.indices.contains($0) ? $0 : nil }
    }

    public static func rows(_ blocks: [Block]) -> Int {
        blocks.reduce(0) { total, b in
            if case .picture = b.look { return total + pictureRows }
            return total + b.text.components(separatedBy: "\n").reduce(0) { $0 + max(1, ($1.count + columns - 1) / columns) }
        }
    }
    static let pictureRows = 11
    public var folds: Bool { cut(open: false) }
    public var isTooLong: Bool { cut(open: true) }
    private func cut(open: Bool) -> Bool { shown(open: open).count < blocks.count || blocks.count == 1 && Self.rows(blocks) > (open ? Self.mostRows : Self.foldedRows + Self.pictureRows) }
    public func shown(open: Bool) -> [Block] {
        var left = open ? Self.mostRows : Self.foldedRows, free = !open
        let fit = blocks.prefix { b in
            if case .picture = b.look, free { free = false; return true }
            left -= Self.rows([b])
            return left >= 0
        }
        return Array(fit.isEmpty ? blocks.prefix(1) : fit)
    }

    static let pictureTypes: Set<String> = ["png", "jpg", "jpeg", "gif", "heic", "webp", "tiff", "bmp"]
    static func picture(_ alt: String, _ target: String) -> Block {
        var path = target.trimmingCharacters(in: CharacterSet(charactersIn: "<> "))
        if path.hasPrefix("file://"), let url = URL(string: path) { path = url.path }
        if path.hasPrefix("/"), pictureTypes.contains((path as NSString).pathExtension.lowercased()) { return Block(look: .picture(path: path), text: alt) }
        return Block(look: .text, text: "(A picture: \(alt.isEmpty ? "open the thread to see it" : alt).)")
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
            if line.wholeMatch(of: #/(!\[[^\]]*\]\((<[^>]*>|[^)]*)\)\s*)+/#) != nil {
                for m in line.matches(of: #/!\[([^\]]*)\]\((<[^>]*>|[^)]*)\)/#) { out.append(picture(String(m.1), String(m.2))) }
                joins = false; continue
            }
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
