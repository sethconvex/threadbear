import AppKit
import EventKit
import StripCore
import UserNotifications

@MainActor
final class CalendarSource: NSObject, ObservableObject, UNUserNotificationCenterDelegate {
    enum Access { case notAsked, granted, denied }
    @Published private(set) var access: Access = .notAsked
    @Published var meetings: [Meeting] = [] { didSet { if meetings != oldValue { scheduleAlerts() } } }
    @Published private(set) var joined: Set<String> = []
    @Published private(set) var declining: Set<String> = []

    private var store = EKEventStore()
    private var timer: Timer?
    private var alerts: Set<String> = []
    private var declines: [String: Task<Void, Never>] = [:]
    private var declined: Set<String> = []
    private let live: Bool
    var say: ((String) -> Void)?

    init(live: Bool) {
        self.live = live
        super.init()
        guard live else { access = .granted; return }
        UNUserNotificationCenter.current().delegate = self
        UNUserNotificationCenter.current().setNotificationCategories([
            UNNotificationCategory(identifier: "meeting", actions: [UNNotificationAction(identifier: "join", title: "Join", options: [.foreground])], intentIdentifiers: []),
        ])
        NotificationCenter.default.addObserver(forName: .EKEventStoreChanged, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.read() }
        }
        // macOS pulls from Google on its own slow schedule, so a moved meeting would show up late.
        timer = .scheduledTimer(withTimeInterval: 120, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.store.refreshSourcesIfNecessary(); self?.read() }
        }
        read()
    }

    func connect() {
        if access == .denied {
            NSWorkspace.shared.open(URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Calendars")!)
            return
        }
        store.requestFullAccessToEvents { [weak self] granted, _ in
            Task { @MainActor in
                // A store made before access was given never sees the calendars.
                if granted { self?.store = EKEventStore() }
                self?.read()
                _ = try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound])
                self?.scheduleAlerts(again: true)
            }
        }
    }

    private func read() {
        switch EKEventStore.authorizationStatus(for: .event) {
        case .fullAccess: access = .granted
        case .notDetermined: access = .notAsked; return
        default: access = .denied; meetings = []; return
        }
        let now = Date()
        let found = store.events(matching: store.predicateForEvents(withStart: now.addingTimeInterval(-86_400), end: now.addingTimeInterval(86_400), calendars: nil))
        var seen = Set<String>()
        // A copy on a colleague’s calendar would otherwise take the place of the one just declined.
        meetings = found.filter { Self.mine($0) != nil || !declined.contains(Self.invitation($0)) }.compactMap(Self.meeting).filter { seen.insert("\($0.title)|\($0.start)").inserted }
    }

    private static func meeting(_ e: EKEvent) -> Meeting? {
        guard !e.isAllDay, e.status != .canceled, let start = e.startDate, let end = e.endDate else { return nil }
        let me = mine(e)
        if me?.participantStatus == .declined { return nil }
        let text = [e.url?.absoluteString, e.location, e.notes].compactMap { $0 }.joined(separator: " ")
        let account = [me?.url.absoluteString, e.calendar?.source?.title, e.calendar?.title].compactMap { $0 }
            .map { $0.replacingOccurrences(of: "mailto:", with: "") }
            .first { $0.range(of: #"^[^@\s]+@[^@\s]+\.[^@\s]+$"#, options: .regularExpression) != nil }
        let c = e.calendar?.color.usingColorSpace(.sRGB)
        return Meeting(id: id(e), title: e.title ?? "Untitled", start: start, end: end,
                       link: Meeting.link(in: text), account: account,
                       colour: c.map { String(format: "#%02X%02X%02X", Int($0.redComponent * 255), Int($0.greenComponent * 255), Int($0.blueComponent * 255)) },
                       canDecline: Invitation.canAnswer(e), repeats: e.hasRecurrenceRules || e.isDetached)
    }

    private static func mine(_ e: EKEvent) -> EKParticipant? { e.attendees?.first(where: \.isCurrentUser) }
    private static func id(_ e: EKEvent) -> String { "\(e.calendarItemIdentifier)@\(Int((e.startDate ?? .distantPast).timeIntervalSince1970))" }
    private static func invitation(_ e: EKEvent) -> String { "\(e.calendarItemExternalIdentifier ?? e.calendarItemIdentifier)@\(Int((e.startDate ?? .distantPast).timeIntervalSince1970))" }

    /// Two seconds to take it back, because the organizer is told.
    func decline(_ m: Meeting) {
        guard m.canDecline, declining.insert(m.id).inserted else { return }
        declines[m.id] = Task {
            try? await Task.sleep(for: .seconds(2))
            guard !Task.isCancelled else { return }
            sendDecline(m)
            declines[m.id] = nil
            declining.remove(m.id)
        }
    }

    func keep(_ m: Meeting) {
        declines.removeValue(forKey: m.id)?.cancel()
        declining.remove(m.id)
    }

    private func sendDecline(_ m: Meeting) {
        guard live else { meetings.removeAll { $0.id == m.id }; return }
        let near = store.events(matching: store.predicateForEvents(withStart: m.start.addingTimeInterval(-1), end: m.end.addingTimeInterval(1), calendars: nil))
        guard let event = near.first(where: { Self.id($0) == m.id }) else {
            say?("“\(m.title)” has moved or gone, so nothing was declined.")
            return read()
        }
        let key = Self.invitation(event)
        do {
            // One invitation can reach two of your accounts, and the organizer sees an answer from each.
            for copy in near where Self.invitation(copy) == key && Invitation.canAnswer(copy) { try Invitation.decline(copy, in: store) }
            declined.insert(key)
            say?("Declined “\(m.title)”")
        } catch {
            store.reset()
            say?("Piglet couldn’t decline that, so it’s open in Calendar.")
            Invitation.show(event.calendarItemIdentifier)
        }
        read()
    }

    func join(_ m: Meeting) {
        let hasZoom = URL(string: "zoommtg://").flatMap { NSWorkspace.shared.urlForApplication(toOpen: $0) } != nil
        guard let url = m.joinURL(hasZoom: hasZoom) else { return }
        joined.insert(m.id)
        scheduleAlerts()
        let ws = NSWorkspace.shared, chrome = ws.urlForApplication(withBundleIdentifier: "com.google.Chrome")
        guard url.scheme == "https", let account = m.account, let chrome, ws.urlForApplication(toOpen: url)?.standardizedFileURL == chrome.standardizedFileURL else { ws.open(url); return }
        Task {
            // Reading it can raise a macOS question, and Join shouldn't wait for that.
            let state: Data?? = await within(seconds: 2) { done in
                DispatchQueue.global(qos: .userInitiated).async {
                    done(try? Data(contentsOf: FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/Google/Chrome/Local State")))
                }
            }
            guard let data = state ?? nil else { say?("Chrome’s profiles couldn’t be read, so this opened in the last one used."); ws.open(url); return }
            guard let profile = Chrome.profile(for: account, in: Chrome.profiles(localState: data)) else { ws.open(url); return }
            let c = NSWorkspace.OpenConfiguration()
            c.arguments = ["--profile-directory=\(profile.folder)", url.absoluteString]
            // A Chrome that is already running ignores arguments unless it's started again; it then hands them over.
            c.createsNewApplicationInstance = true
            do { _ = try await ws.openApplication(at: chrome, configuration: c) } catch { ws.open(url) }
        }
    }

    private func scheduleAlerts(again: Bool = false) {
        guard live, access == .granted else { return }
        let center = UNUserNotificationCenter.current()
        let now = Date()
        var want: [String: (Meeting, Date, Bool)] = [:]
        for m in meetings where m.link != nil && !joined.contains(m.id) && m.start > now {
            want["\(m.id):soon"] = (m, m.start.addingTimeInterval(-60), false)
            want["\(m.id):now"] = (m, m.start, true)
        }
        let gone = alerts.subtracting(want.keys)
        center.removePendingNotificationRequests(withIdentifiers: Array(gone))
        for (id, (m, at, sound)) in want where (again || !alerts.contains(id)) && at > now {
            let content = UNMutableNotificationContent()
            content.title = m.title
            content.body = sound ? "Starting now" : "Starts in a minute"
            content.categoryIdentifier = "meeting"
            content.userInfo = ["meeting": m.id]
            if sound { content.sound = .default; content.interruptionLevel = .timeSensitive }
            center.add(UNNotificationRequest(identifier: id, content: content, trigger: UNTimeIntervalNotificationTrigger(timeInterval: max(1, at.timeIntervalSince(now)), repeats: false)))
        }
        alerts = Set(want.keys)
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        let id = response.notification.request.content.userInfo["meeting"] as? String
        guard response.actionIdentifier != UNNotificationDismissActionIdentifier else { return }
        await MainActor.run { if let m = meetings.first(where: { $0.id == id }) { join(m) } }
    }
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions { [.banner, .sound] }
}
