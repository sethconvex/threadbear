public struct Dismissed: Equatable, Sendable {
    public private(set) var marks: [String: String]
    public init(_ marks: [String: String] = [:]) { self.marks = marks }
    public var isEmpty: Bool { marks.isEmpty }

    private static func mark(_ row: ThreadRow, _ cardId: String?) -> String {
        if row.kind == .card, let cardId { return "card \(cardId)" }
        if row.kind == .ask, let seq = row.asksSeq { return "asks \(seq)" }
        return "seq \(row.lastSeq)"
    }

    public mutating func add(_ row: ThreadRow, cardId: String?) { marks[row.id] = Self.mark(row, cardId) }
    public mutating func forget(_ id: String) { marks[id] = nil }
    public mutating func clear() { marks = [:] }

    /// `cardId` is nil until the thread's events are read, so a dismissed card stays hidden until then.
    public func hides(_ row: ThreadRow, cardId: String?) -> Bool {
        guard let was = marks[row.id] else { return false }
        if row.kind == .card, cardId == nil, was.hasPrefix("card ") { return true }
        return was == Self.mark(row, cardId) || was == Self.mark(row, nil)
    }
}
