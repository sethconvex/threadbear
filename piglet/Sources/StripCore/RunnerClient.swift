import CryptoKit
import Foundation

/// docs/protocol/connection.md, "Auth": both sides prove they have the key, which is never sent.
public enum Auth {
    public static func proof(key: String, role: String, runnerNonce: String, clientNonce: String, port: Int) -> String {
        let text = "threadbear-rpc-auth-v1 \(role)\n\(runnerNonce)\n\(clientNonce)\nprimary \(port)"
        return hex(HMAC<SHA256>.authenticationCode(for: Data(text.utf8), using: SymmetricKey(data: Data(key.utf8))))
    }
    static func nonce() -> String { hex(SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) }) }
    static func isNonce(_ s: String) -> Bool { s.range(of: "^[0-9a-f]{64}$", options: .regularExpression) != nil }
    static func same(_ a: String, _ b: String) -> Bool {
        let x = Array(a.utf8), y = Array(b.utf8)
        return x.count == y.count && zip(x, y).reduce(0) { $0 | ($1.0 ^ $1.1) } == 0
    }
    private static func hex<S: Sequence>(_ bytes: S) -> String where S.Element == UInt8 {
        bytes.map { String(format: "%02x", $0) }.joined()
    }
}

public enum RunnerError: LocalizedError, Equatable {
    case notConnected, noAnswer, unproven
    case refused(String)

    public var errorDescription: String? {
        switch self {
        case .notConnected: return "Threadbear isn’t connected, so nothing was sent."
        case .noAnswer: return "Threadbear didn’t say whether it arrived. Open the thread to check before sending again."
        case .refused(let why): return why
        case .unproven: return "Something else is answering on Threadbear’s port."
        }
    }
}

@MainActor
public final class RunnerClient {
    public enum State: Equatable { case connecting, connected, down(String) }

    public private(set) var state: State = .connecting { didSet { if state != oldValue { onState?(state) } } }
    public var onState: ((State) -> Void)?
    public var onNotification: ((String, [String: Any]) -> Void)?

    private let port: Int
    private let patience: Double
    private let key: () -> String?
    private let session = URLSession(configuration: .ephemeral)
    private var socket: URLSessionWebSocketTask?
    private var waiting: [Int: CheckedContinuation<[String: Any], Error>] = [:]
    private var nextId = 2
    private var loop: Task<Void, Never>?
    private var trying: Date?

    public init(port: Int, patience: Double = 15, key: @escaping () -> String?) { self.port = port; self.patience = patience; self.key = key }

    public func start() {
        guard loop == nil else { return }
        loop = Task { [weak self] in
            var wait = 1.0
            while !Task.isCancelled {
                let began = Date()
                self?.trying = began
                let why = await self?.run()
                guard let self, !Task.isCancelled else { return }
                self.drop()
                self.trying = nil
                self.state = .down(why ?? "Threadbear isn’t running")
                wait = Date().timeIntervalSince(began) > 30 ? 1 : min(wait * 1.7, 15)
                try? await Task.sleep(for: .seconds(wait))
            }
        }
    }

    /// Retries wait for a timer, which can run minutes late after sleep or on a busy Mac.
    public func hurry() {
        guard loop != nil, state != .connected, trying.map({ Date().timeIntervalSince($0) > patience + 2 }) ?? true else { return }
        stop()
        trying = Date()
        start()
    }

    private func connected(within seconds: Double) async -> Bool {
        let end = Date().addingTimeInterval(seconds)
        while state != .connected, loop != nil, Date() < end {
            hurry()
            try? await Task.sleep(for: .milliseconds(500))
        }
        return state == .connected
    }

    public func stop() { loop?.cancel(); loop = nil; drop() }

    private func drop() {
        socket?.cancel(with: .goingAway, reason: nil); socket = nil
        let left = waiting; waiting = [:]
        for c in left.values { c.resume(throwing: RunnerError.noAnswer) }
    }

    private func run() async -> String? {
        guard let key = key(), !key.isEmpty else { return "Not signed in to Threadbear" }
        let ws = session.webSocketTask(with: URL(string: "ws://127.0.0.1:\(port)/rpc")!)
        ws.maximumMessageSize = 64 * 1024 * 1024
        socket = ws
        ws.resume()
        // A port that opens and never speaks would hold this attempt forever.
        let deadline = Task { try await Task.sleep(for: .seconds(patience)); ws.cancel(with: .goingAway, reason: nil) }
        defer { deadline.cancel() }
        do {
            let hello = try await Self.read(ws)
            guard hello["method"] as? String == "auth.challenge", let p = hello["params"] as? [String: Any],
                  p["version"] as? Int == 1, let theirs = p["nonce"] as? String, Auth.isNonce(theirs)
            else { throw RunnerError.unproven }
            let ours = Auth.nonce()
            let port = self.port
            let proof = { Auth.proof(key: key, role: $0, runnerNonce: theirs, clientNonce: ours, port: port) }
            try await ws.send(.string(Self.encode(["jsonrpc": "2.0", "id": 1, "method": "auth.prove", "params": ["nonce": ours, "proof": proof("client")]])))
            let back = try await Self.read(ws)
            guard let theirProof = (back["result"] as? [String: Any])?["proof"] as? String, Auth.same(theirProof, proof("runner"))
            else { throw RunnerError.unproven }
            deadline.cancel()
            state = .connected
            while true { take(try await Self.read(ws)) }
        } catch let e as RunnerError {
            return e.errorDescription
        } catch {
            return nil
        }
    }

    private func take(_ message: [String: Any]) {
        if let id = message["id"] as? Int {
            guard let c = waiting.removeValue(forKey: id) else { return }
            if let e = message["error"] as? [String: Any] {
                c.resume(throwing: RunnerError.refused(e["message"] as? String ?? "Threadbear refused that."))
            } else {
                c.resume(returning: message["result"] as? [String: Any] ?? [:])
            }
        } else if let method = message["method"] as? String {
            onNotification?(method, message["params"] as? [String: Any] ?? [:])
        }
    }

    @discardableResult
    public func call(_ method: String, _ params: [String: Any] = [:]) async throws -> [String: Any] {
        guard await connected(within: patience * 2), let ws = socket else { throw RunnerError.notConnected }
        let id = nextId; nextId += 1
        let text = try Self.encode(["jsonrpc": "2.0", "id": id, "method": method, "params": params])
        let timeout = Task { [weak self] in
            try await Task.sleep(for: .seconds(20))
            self?.waiting.removeValue(forKey: id)?.resume(throwing: RunnerError.noAnswer)
        }
        defer { timeout.cancel() }
        return try await withCheckedThrowingContinuation { c in
            waiting[id] = c
            ws.send(.string(text)) { error in
                guard error != nil else { return }
                Task { @MainActor [weak self] in self?.waiting.removeValue(forKey: id)?.resume(throwing: RunnerError.noAnswer) }
            }
        }
    }

    private static func encode(_ o: [String: Any]) throws -> String {
        String(decoding: try JSONSerialization.data(withJSONObject: o), as: UTF8.self)
    }
    private static func read(_ ws: URLSessionWebSocketTask) async throws -> [String: Any] {
        let data: Data
        switch try await ws.receive() {
        case .string(let s): data = Data(s.utf8)
        case .data(let d): data = d
        @unknown default: data = Data()
        }
        return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
    }
}
