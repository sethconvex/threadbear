import Foundation

public enum Chrome {
    public struct Profile: Equatable, Sendable {
        public let folder: String, account: String
        public init(folder: String, account: String) { self.folder = folder; self.account = account }
    }

    public static func profiles(localState: Data) -> [Profile] {
        guard let json = try? JSONSerialization.jsonObject(with: localState) as? [String: Any],
              let cache = (json["profile"] as? [String: Any])?["info_cache"] as? [String: [String: Any]] else { return [] }
        return cache.compactMap { folder, about in
            guard !folder.isEmpty, !folder.contains("/"), !folder.contains(".."), let account = about["user_name"] as? String, account.contains("@") else { return nil }
            return Profile(folder: folder, account: account.lowercased())
        }.sorted { $0.folder < $1.folder }
    }

    public static func profile(for account: String, in all: [Profile]) -> Profile? {
        let account = account.lowercased()
        if let same = all.first(where: { $0.account == account }) { return same }
        let domain = account.drop { $0 != "@" }
        let near = all.filter { $0.account.hasSuffix(domain) }
        return domain.count > 1 && near.count == 1 ? near[0] : nil
    }
}
