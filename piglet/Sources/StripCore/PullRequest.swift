import Foundation

public struct PullRequest: Identifiable, Equatable, Sendable {
    public var url: URL, title: String, place: String
    /// When it was asked for or reviewed, as GitHub writes it. Set aside under this, so a new request shows again.
    public var stamp: String
    public var reviewed: Bool
    public var verdict: String

    /// The key the Threadbear app keeps its own archived ones under.
    public var id: String { (reviewed ? "reviewed:" : "request:") + url.absoluteString }

    public static func list(_ answer: [String: Any]) -> [PullRequest] {
        func all(_ key: String, _ reviewed: Bool) -> [PullRequest] {
            (answer[key] as? [[String: Any]] ?? []).compactMap { d in
                guard let s = d["url"] as? String, let url = URL(string: s), url.scheme == "https", url.host == "github.com",
                      let repo = d["repo"] as? String, d["draft"] as? Bool != true else { return nil }
                let by = (d["by"] as? [String] ?? []).joined(separator: ", "), author = d["author"] as? String ?? ""
                let words: [String: String] = ["changes": "Changes asked for", "approved": "Approved", "commented": "Comments"]
                let verdict = reviewed ? (words[d["verdict"] as? String ?? ""] ?? "Reviewed") + (by.isEmpty ? "" : " by \(by)") : author.isEmpty ? "Review wanted" : "\(author) wants your review"
                let title = d["title"] as? String ?? ""
                return PullRequest(url: url, title: title.isEmpty ? "A pull request in \(repo)" : title, place: repo,
                                   stamp: d[reviewed ? "reviewedAt" : "requestedAt"] as? String ?? "", reviewed: reviewed, verdict: verdict)
            }
        }
        return (all("requests", false) + all("reviewed", true)).sorted { ($1.stamp, $0.id) < ($0.stamp, $1.id) }
    }

    public func isAside(_ stamps: [String: String], appSettings: Data?, now: Date) -> Bool {
        if stamps[id] == stamp { return true }
        guard let appSettings, let json = try? JSONSerialization.jsonObject(with: appSettings) as? [String: Any],
              let kept = (json["reviewHidden"] as? [String: [String: Any]])?[id] else { return false }
        if let until = kept["untilMs"] as? Double { return until > now.timeIntervalSince1970 * 1000 }
        return kept["stamp"] as? String == stamp
    }

    public var request: String {
        reviewed
            ? "My pull request \(url.absoluteString) has been reviewed (\(verdict)). Read the reviews, the comments and its CI, then tell me what each reviewer asked for and what is left before it can merge. Don't push, merge, close or comment on it yourself."
            : "Review this pull request: \(url.absoluteString)\n\nRead it with `gh pr view` and `gh pr diff`, without running its code, and tell me whether to merge it, with anything to ask the author. Don't merge, close, approve or comment on it yourself."
    }
}
