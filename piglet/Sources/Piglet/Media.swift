import AppKit
import StripCore

extension Call { static let scriptable = chromiums.union(["com.apple.Safari"]) }

/// Starts only what it paused itself.
final class Media: @unchecked Sendable {
    var hint: (@Sendable (String) -> Void)?
    private var paused: [(bundleId: String, what: [String])] = []

    private static let players = ["com.apple.Music", "com.spotify.client", "com.apple.TV"]
    private static let quickTime = "com.apple.QuickTimePlayerX"
    // A call's sound comes from a stream (srcObject). Pausing that would silence the call.
    private static let stop = "(function(){var n=0;document.querySelectorAll('video,audio').forEach(function(v){if(!v.paused&&!v.ended&&!v.muted&&!v.srcObject){v.pause();v.dataset.pigletPaused='1';n++}});return ''+n})()"
    private static let start = "(function(){document.querySelectorAll('[data-piglet-paused]').forEach(function(v){v.play();delete v.dataset.pigletPaused});return ''})()"

    func pause() { Scripts.queue.async { self.pauseNow() } }
    func resume() { Scripts.queue.async { self.resumeNow() } }

    private func pauseNow() {
        guard paused.isEmpty else { return }
        for app in AudioUse.now(.output).map(\.bundleId) {
            if Self.players.contains(app) {
                if Scripts.run(app, "if player state is playing then\npause\nreturn \"yes\"\nend if\nreturn \"\"")?.stringValue == "yes" { paused.append((app, [])) }
            } else if app == Self.quickTime {
                let names = lines(Scripts.run(app, "set out to \"\"\nrepeat with d in documents\nif playing of d then\npause d\nset out to out & (name of d) & linefeed\nend if\nend repeat\nreturn out"))
                if !names.isEmpty { paused.append((app, names)) }
            } else if Call.scriptable.contains(app) {
                let tabs = lines(Scripts.run(app, """
                set out to ""
                repeat with w in windows
                repeat with t in tabs of w
                try
                if (\(js(app, Self.stop))) is not in {"0", missing value} then set out to out & \(app == "com.apple.Safari" ? "\"tab\"" : "(id of t as text)") & linefeed
                on error why
                if why contains "turned off" or why contains "Allow JavaScript" then return "off"
                end try
                end repeat
                end repeat
                return out
                """))
                if tabs == ["off"] { tellOnce(app) } else if !tabs.isEmpty { paused.append((app, tabs)) }
            }
        }
    }

    private func resumeNow() {
        for (app, what) in paused {
            if Self.players.contains(app) { _ = Scripts.run(app, "play") }
            else if app == Self.quickTime { for name in what { _ = Scripts.run(app, "play document \(Scripts.quote(name))") } }
            else {
                let ours = app == "com.apple.Safari" ? "true" : "{\(what.map(Scripts.quote).joined(separator: ","))} contains (id of t as text)"
                _ = Scripts.run(app, "repeat with w in windows\nrepeat with t in tabs of w\ntry\nif \(ours) then \(js(app, Self.start))\nend try\nend repeat\nend repeat")
            }
        }
        paused = []
    }

    private func js(_ app: String, _ code: String) -> String {
        app == "com.apple.Safari" ? "do JavaScript \(Scripts.quote(code)) in t" : "execute t javascript \(Scripts.quote(code))"
    }
    private func lines(_ d: NSAppleEventDescriptor?) -> [String] { (d?.stringValue ?? "").split(whereSeparator: \.isNewline).map(String.init) }

    private func tellOnce(_ app: String) {
        let key = "toldJavaScriptOff \(app)"
        guard !UserDefaults.standard.bool(forKey: key) else { return }
        UserDefaults.standard.set(true, forKey: key)
        hint?(app == "com.apple.Safari" ? "To pause Safari while you talk: Safari Settings, Developer, Allow JavaScript from Apple Events."
            : "To pause videos in your browser while you talk: its View menu, Developer, Allow JavaScript from Apple Events.")
    }
}
