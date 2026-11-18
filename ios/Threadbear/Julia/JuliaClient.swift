import Foundation

// JULIA ON THE PHONE. Julia (Prefrontal) watches the agent sessions on Seth's Macs and knows which
// are working, which have answered and which are stopped on a question. This reads them straight
// from Julia's own Convex deployment, with the same surface token that Settings > Ask already holds
// when Ask points at Julia (a `<name>.convex.site` address): queries go to `<name>.convex.cloud`
// through Convex's HTTP API. Nothing goes through Threadbear's backend.

struct JuliaMachine: Decodable, Hashable {
    let machineId: String
    let name: String
    let status: String
}

struct JuliaSession: Decodable, Identifiable, Hashable {
    let sessionId: String
    let title: String
    let lastQuestion: String
    let at: Double
    let state: String
    let source: String
    let folder: String?
    let machine: JuliaMachine?
    var id: String { sessionId }
    var date: Date { Date(timeIntervalSince1970: at / 1000) }
}

struct JuliaTurn: Decodable, Identifiable, Hashable {
    let key: String
    let question: String
    let injected: Bool
    let answer: String?
    let done: Bool
    var id: String { key }
}

struct JuliaOption: Decodable, Hashable { let n: Int; let label: String }

/// A Yes or a menu pick is typed on the Mac the dialog names, bound to the digest of the question
/// that was on screen, so it can't land on a different question.
struct JuliaAnswerTarget: Decodable, Hashable {
    let handle: String
    let digest: String
    let harness: String
    let machineId: String
    let options: [JuliaOption]?
}

struct JuliaDialog: Decodable, Hashable {
    let reportId: String
    let prompt: String?
    let yes: JuliaAnswerTarget?
    let choose: JuliaAnswerTarget?
}

struct JuliaThread: Decodable, Hashable {
    let sessionId: String
    let title: String
    let source: String
    let folder: String?
    let state: String
    let at: Double
    let machine: JuliaMachine?
    let reachable: Bool?
    let doing: String?
    let dialog: JuliaDialog?
    let turns: [JuliaTurn]
}

struct JuliaReplyResult: Decodable { let status: String; let why: String? }
struct JuliaEnqueueResult: Decodable { let id: String?; let routed: Bool?; let reason: String? }

enum JuliaError: LocalizedError {
    case server(String), badResponse
    var errorDescription: String? {
        switch self {
        case .server(let m): m
        case .badResponse: "Julia sent back something unexpected."
        }
    }
}

struct JuliaClient {
    let cloud: URL
    let token: String

    /// Ask's address when it is a Julia deployment (`https://<name>.convex.site`) → its API
    /// (`https://<name>.convex.cloud`). Any other Ask server isn't Julia: nil.
    static func cloudURL(forAsk site: URL?) -> URL? {
        guard let site, let host = site.host, host.hasSuffix(".convex.site") else { return nil }
        var c = URLComponents()
        c.scheme = "https"
        c.host = String(host.dropLast(".convex.site".count)) + ".convex.cloud"
        return c.url
    }

    private static let session: URLSession = {
        let config = URLSessionConfiguration.default
        config.timeoutIntervalForRequest = 20
        return URLSession(configuration: config)
    }()

    private func call<T: Decodable>(_ kind: String, _ path: String, _ args: [String: Any]) async throws -> T {
        var request = URLRequest(url: cloud.appending(path: "api/\(kind)"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        var all = args
        all["token"] = token
        request.httpBody = try JSONSerialization.data(withJSONObject: ["path": path, "args": all, "format": "json"])
        let (data, _) = try await Self.session.data(for: request)
        guard let body = try JSONSerialization.jsonObject(with: data) as? [String: Any] else { throw JuliaError.badResponse }
        guard body["status"] as? String == "success" else {
            throw JuliaError.server((body["errorMessage"] as? String) ?? "Julia couldn't do that.")
        }
        let value = try JSONSerialization.data(withJSONObject: body["value"] ?? NSNull(), options: .fragmentsAllowed)
        return try JSONDecoder().decode(T.self, from: value)
    }

    func sessions() async throws -> [JuliaSession] {
        try await call("query", "conversations:list", [:])
    }

    func thread(_ sessionId: String) async throws -> JuliaThread? {
        try await call("query", "conversations:thread", ["sessionId": sessionId, "limit": 20])
    }

    func reply(_ sessionId: String, text: String) async throws -> JuliaReplyResult {
        try await call("mutation", "conversations:reply", ["sessionId": sessionId, "text": text])
    }

    /// Yes (no choice) or a menu option (its number), as the Mac's `approve` command.
    func answer(_ target: JuliaAnswerTarget, choice: Int?) async throws -> JuliaEnqueueResult {
        var args: [String: Any] = ["handle": target.handle, "digest": target.digest, "harness": target.harness, "glow": "orange"]
        if let choice { args["choice"] = String(choice) }
        return try await call("mutation", "prefrontal:enqueue", ["machineId": target.machineId, "kind": "approve", "args": args])
    }
}
