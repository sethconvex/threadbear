import Foundation

public enum FollowUp {
    /// Worded as the desktop app's `follow_up_message`, so an agent reads the same thing from either.
    public static func message(ticked: [String], explain: [String] = [], extra: String = "") -> String {
        let list = { (a: [String]) in a.map { "- \($0)" }.joined(separator: "\n") }
        let asks = explain.count == 1 ? "What do you mean by \"\(explain[0])\"? Please explain." : explain.isEmpty ? "" : "What do you mean by these? Please explain.\n" + list(explain)
        return [ticked.count == 1 ? ticked[0] : list(ticked), asks, extra.trimmingCharacters(in: .whitespacesAndNewlines)]
            .filter { !$0.isEmpty }.joined(separator: "\n\n")
    }

    /// Any message closes a card of questions, so the agent has to be told the ones asked about are still open.
    public static func undecided(_ explain: [String], extra: String = "") -> String {
        explain.isEmpty ? extra : message(ticked: [], explain: explain, extra: (extra.isEmpty ? "" : extra + "\n\n") + "I haven’t decided that yet. Ask me again once you’ve explained.")
    }
}
