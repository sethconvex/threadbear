import AppKit
import EventKit

/// EventKit’s public API can read the answer to an invitation but not change it. Calendar uses
/// `participationStatus`, which isn’t in the headers, so each use checks it is still there.
enum Invitation {
    private static let key = "participationStatus"
    struct Refused: Error {}

    static func canAnswer(_ e: EKEvent) -> Bool {
        guard let me = e.attendees?.first(where: \.isCurrentUser), me.participantStatus != .declined else { return false }
        return e.organizer?.isCurrentUser != true && e.calendar?.allowsContentModifications == true
    }

    static func decline(_ e: EKEvent, in store: EKEventStore) throws {
        guard e.responds(to: NSSelectorFromString("setParticipationStatus:")), e.responds(to: NSSelectorFromString(key)) else { throw Refused() }
        e.setValue(EKParticipantStatus.declined.rawValue, forKey: key)
        guard e.attendees?.first(where: \.isCurrentUser)?.participantStatus == .declined else { throw Refused() }
        try store.save(e, span: .thisEvent, commit: true)
    }

    static func show(_ id: String) {
        let id = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? ""
        if let url = URL(string: "ical://ekevent/\(id)?method=show&options=more") { NSWorkspace.shared.open(url) }
    }
}
