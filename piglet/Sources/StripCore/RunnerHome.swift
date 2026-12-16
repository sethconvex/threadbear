import Foundation

public struct RunnerHome {
    public let folder: URL

    public init(folder: URL) { self.folder = folder }

    public init(environment: [String: String] = ProcessInfo.processInfo.environment) {
        if let home = environment["THREADBEAR_HOME"], !home.isEmpty {
            folder = URL(fileURLWithPath: (home as NSString).expandingTildeInPath)
        } else {
            folder = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/Threadbear")
        }
    }

    public var port: Int {
        let data = try? Data(contentsOf: folder.appendingPathComponent("runner.json"))
        let json = data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
        return (json?["port"] as? Int).flatMap { (1...65535).contains($0) ? $0 : nil } ?? 8797
    }

    /// Read afresh on every connection, because reinstalling the runner makes a new one.
    public func key() -> String? {
        (try? String(contentsOf: folder.appendingPathComponent("secrets/runner-token"), encoding: .utf8))?
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }
}
