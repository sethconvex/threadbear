import Foundation

public struct Meeting: Identifiable, Equatable, Sendable {
    public var id: String
    public var title: String
    public var start: Date
    public var end: Date
    public var link: URL?
    public var account: String?
    public var colour: String?
    public var canDecline: Bool
    public var repeats: Bool

    public init(id: String, title: String, start: Date, end: Date, link: URL? = nil, account: String? = nil, colour: String? = nil, canDecline: Bool = false, repeats: Bool = false) {
        self.id = id; self.title = title; self.start = start; self.end = end
        self.link = link; self.account = account; self.colour = colour
        self.canDecline = canDecline; self.repeats = repeats
    }

    public func canJoin(now: Date) -> Bool {
        link != nil && now < end && start.timeIntervalSince(now) <= 5 * 60 && now.timeIntervalSince(start) < 15 * 60
    }

    public func isSoon(now: Date) -> Bool { start.timeIntervalSince(now) <= 10 * 60 && now < end }

    public static func today(_ all: [Meeting], now: Date, dayEnd: Date) -> [Meeting] {
        all.filter { $0.end > now && $0.start.addingTimeInterval(30 * 60) > now && $0.start < dayEnd }
            .sorted { ($0.start, $0.id) < ($1.start, $1.id) }
    }

    public static func clock(_ d: Date, timeZone: TimeZone = .current) -> String {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX"); f.timeZone = timeZone
        f.dateFormat = "h:mma"; f.amSymbol = "am"; f.pmSymbol = "pm"
        return f.string(from: d)
    }

    public static func away(_ seconds: TimeInterval) -> String {
        if seconds <= 0 {
            let ago = Int((-seconds / 60).rounded())
            return ago < 1 ? "now" : "started \(ago) min ago"
        }
        let mins = Int((seconds / 60).rounded(.up))
        if mins < 60 { return "in \(mins) min" }
        return "in \(mins / 60)h" + (mins % 60 > 0 ? " \(mins % 60)m" : "")
    }

    public static func link(in text: String) -> URL? {
        let pattern = #"https://([A-Za-z0-9-]+\.)*(zoom\.us|meet\.google\.com|teams\.microsoft\.com|teams\.live\.com|webex\.com|whereby\.com|around\.co|facetime\.apple\.com|chime\.aws)/[^\s<>"')]*"#
        return text.range(of: pattern, options: .regularExpression).flatMap { URL(string: String(text[$0])) }
    }

    public func joinURL(hasZoom: Bool) -> URL? {
        guard let link, let host = link.host?.lowercased() else { return nil }
        if hasZoom, host == "zoom.us" || host.hasSuffix(".zoom.us"),
           let r = link.path.range(of: #"^/(j|s|wc/join)/\d{9,12}"#, options: .regularExpression) {
            var c = URLComponents()
            c.scheme = "zoommtg"; c.host = "zoom.us"; c.path = "/join"
            let password = URLComponents(url: link, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "pwd" }?.value
            c.queryItems = [.init(name: "action", value: "join"), .init(name: "confno", value: String(link.path[r].filter(\.isNumber)))]
                + (password.map { [.init(name: "pwd", value: $0)] } ?? [])
            return c.url
        }
        if host == "meet.google.com", let account, var c = URLComponents(url: link, resolvingAgainstBaseURL: false),
           !(c.queryItems ?? []).contains(where: { $0.name == "authuser" }) {
            c.queryItems = (c.queryItems ?? []) + [.init(name: "authuser", value: account)]
            return c.url
        }
        return link
    }
}
