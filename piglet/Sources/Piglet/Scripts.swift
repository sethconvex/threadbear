import AppKit
import StripCore

/// AppleScript to other apps. A script runs only once you've allowed that app: macOS's question
/// comes from a thread of its own, because a script left waiting on it would hold up everything here.
enum Scripts {
    static let queue = DispatchQueue(label: "piglet.scripts", qos: .userInitiated)
    private static let asking = DispatchQueue(label: "piglet.scripts.asking")
    private static let lock = NSLock()
    nonisolated(unsafe) private static var asked: Set<String> = []

    static func running(_ bundleId: String) -> Bool { !NSRunningApplication.runningApplications(withBundleIdentifier: bundleId).isEmpty }

    static func allowed(_ bundleId: String) -> Bool {
        guard running(bundleId), let status = permission(bundleId, ask: false) else { return false }
        if status == OSStatus(errAEEventWouldRequireUserConsent) {
            lock.lock(); let first = asked.insert(bundleId).inserted; lock.unlock()
            if first { asking.async { _ = permission(bundleId, ask: true) } }
        }
        return status == noErr
    }
    private static func permission(_ bundleId: String, ask: Bool) -> OSStatus? {
        let target = NSAppleEventDescriptor(bundleIdentifier: bundleId)
        return target.aeDesc.map { AEDeterminePermissionToAutomateTarget($0, typeWildCard, typeWildCard, ask) }
    }

    static func run(_ bundleId: String, _ body: String) -> NSAppleEventDescriptor? {
        dispatchPrecondition(condition: .onQueue(queue))
        guard allowed(bundleId) else { return nil }
        var error: NSDictionary?
        let out = NSAppleScript(source: "with timeout of 4 seconds\ntell application id \"\(bundleId)\"\n\(body)\nend tell\nend timeout")?.executeAndReturnError(&error)
        return error == nil ? out : nil
    }

    static func quote(_ s: String) -> String { "\"" + s.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"") + "\"" }

    static func tabs(_ bundleId: String) async -> [URL] {
        guard Call.scriptable.contains(bundleId) else { return [] }
        return await withCheckedContinuation { done in
            queue.async {
                func flat(_ d: NSAppleEventDescriptor) -> [String] {
                    d.numberOfItems > 0 ? (1...d.numberOfItems).flatMap { d.atIndex($0).map(flat) ?? [] } : [d.stringValue].compactMap { $0 }
                }
                done.resume(returning: (run(bundleId, "get URL of every tab of every window").map(flat) ?? []).compactMap(URL.init(string:)))
            }
        }
    }
}
