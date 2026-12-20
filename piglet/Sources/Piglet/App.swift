import AppKit
import StripCore
import SwiftUI

let appName = Bundle.main.object(forInfoDictionaryKey: "CFBundleName") as? String ?? "Piglet"

@main
@MainActor
enum Main {
    static var panel: StripPanel?
    static var updater: Updater?

    static func main() {
        let args = CommandLine.arguments
        if let i = args.firstIndex(of: "--pictures"), args.indices.contains(i + 1) { return Pictures.write(to: URL(fileURLWithPath: args[i + 1])) }
        if let i = args.firstIndex(of: "--hear"), args.indices.contains(i + 1) {
            Task {
                do { for l in Transcript.lines(try await CallSpeech.words(URL(fileURLWithPath: args[i + 1])), from: Date(timeIntervalSince1970: 0), .them) { print(Int(l.at.timeIntervalSince1970), l.text) }; exit(0) }
                catch { print(error.localizedDescription); exit(1) }
            }
            return RunLoop.main.run()
        }
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        let testing = args.contains("--smoke") || args.contains("--samples")
        let store = Store(client: SignIn.client(testing: testing), testing: testing, liveCalendar: !args.contains("--smoke"))
        panel = StripPanel(store: store)
        if !testing { try? FileManager.default.removeItem(at: StripPanel.stayShut); updater = Updater(store: store) }
        if args.contains("--smoke") { panel?.smoke() }
        panel?.orderFrontRegardless()
        app.run()
    }
}

enum SignIn {
    /// Not THREADBEAR_HOME for tests: inside a Threadbear thread it is already the real folder.
    @MainActor static func client(testing: Bool) -> RunnerClient? {
        guard testing else {
            let home = RunnerHome()
            return RunnerClient(port: home.port, key: home.key)
        }
        guard let folder = ProcessInfo.processInfo.environment["PIGLET_TEST_HOME"], !folder.isEmpty else { return nil }
        let home = RunnerHome(folder: URL(fileURLWithPath: folder))
        return RunnerClient(port: home.port, key: home.key)
    }
}

@MainActor
enum Pictures {
    static func write(to dir: URL) {
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let now = Date()
        let meetings = [
            Meeting(id: "a", title: "Design review", start: now.addingTimeInterval(-60), end: now.addingTimeInterval(1800), link: URL(string: "https://meet.google.com/abc"), colour: "#6FA6F5"),
            Meeting(id: "b", title: "Planning with the docs team", start: now.addingTimeInterval(3600), end: now.addingTimeInterval(7200), colour: "#C7A6F5", canDecline: true),
            Meeting(id: "c", title: "Weekly check-in", start: now.addingTimeInterval(7200), end: now.addingTimeInterval(9000), colour: "#6FA6F5", canDecline: true, repeats: true),
        ]
        let words = "Grid, but keep the names under the icons."
        shot("1-waiting", dir) { $0.pose(talk: nil, meetings: meetings, first: true) }
        shot("2-confirming", dir) { $0.pose(talk: .init(threadId: "s1", phase: .confirming(words)), meetings: [meetings[1]]) }
        shot("3-listening", dir) { $0.pose(talk: .init(threadId: "s1", phase: .listening), meetings: [meetings[1]]) }
        shot("4-moved-on", dir) { $0.pose(talk: .init(threadId: "s1", phase: .failed("This thread moved on while you were answering.", words: words, canSend: true))) }
        shot("5-two-questions", dir) { $0.picked = "s2"; $0.pose(talk: nil, meetings: meetings, first: true, dayOpen: true) }
        shot("25-decline", dir) { $0.pose(talk: nil, meetings: Array(meetings.dropFirst()), first: true, dayOpen: true) }
        shot("26-declining", dir) { $0.pose(talk: nil, meetings: Array(meetings.dropFirst()), first: true, dayOpen: true); $0.calendar.decline(meetings[2]) }
        shot("27-dismissed", dir) { s in s.dismiss(s.rows.first { $0.id == "s3" }!) }
        shot("28-earlier", dir) { $0.restOpen = true; $0.pose(talk: nil, meetings: [meetings[1]]) }
        shot("30-answers", dir) { $0.picked = "s7" }
        shot("31-several-asks", dir) { $0.picked = "s9" }
        shot("32-several-picked", dir) { $0.picked = "s9"; let r = Samples.threads.first { $0.id == "s9" }!; $0.pickAsk("Only a count", 0, r); $0.pickAsk("Yes", 1, r) }
        shot("35-read", dir) { $0.poseRead("s7", upTo: Samples.answers["s7"]![1].seq); $0.picked = "s7" }
        shot("33-pull", dir) { $0.openPull = Samples.pulls[0].id; $0.pose(talk: nil, meetings: [meetings[1]]) }
        shot("34-started-by-thread", dir) { $0.startedByThread = true }
        shot("36-row-listening", dir) { $0.restOpen = true; $0.pose(talk: .init(threadId: "s5", phase: .listening)) }
        shot("37-row-confirming", dir) { $0.restOpen = true; $0.pose(talk: .init(threadId: "s5", phase: .confirming("Write a brief note for the team. But don’t send it yet. Ask me first."))) }
        shot("bear-1-rest", dir) { $0.look = .bear; $0.pose(talk: nil, meetings: [meetings[1]]) }
        shot("bear-2-popped", dir) { $0.look = .bear; $0.pop("s1"); $0.pose(talk: nil, meetings: [meetings[1]]) }
        shot("bear-2-popped-hover", dir) { $0.look = .bear; $0.pop("s1"); $0.hovered = "s1"; $0.pose(talk: nil, meetings: [meetings[1]]) }
        shot("bear-3-list", dir) { $0.look = .bear; $0.listOpen = true; $0.hovered = "s1"; $0.pose(talk: nil, meetings: [meetings[1]]) }
        for id in ["s1", "s9", "s7", "s3"] { shot("bear-4-card-\(id)", dir) { $0.look = .bear; $0.picked = id; $0.pose(talk: nil, meetings: [meetings[1]]) } }
        shot("bear-6-pulls", dir) { $0.look = .bear; $0.listOpen = true; $0.pullsOpen = true; $0.pose(talk: nil, meetings: [meetings[1]]) }
        shot("bear-5-pull", dir) { $0.look = .bear; $0.openPull = Samples.pulls[0].id; $0.pose(talk: nil, meetings: [meetings[1]]) }
        shot("38-carry-on", dir) { s in s.picked = "s7"; let r = s.rows.first { $0.id == "s7" }!, next = s.answers["s7"]!.last!.reply.next; s.tick(next[0], r, one: false); s.tick(next[1], r, one: false); s.askAbout(next[2], r) }
        shot("39-ask-about", dir) { s in s.picked = "s1"; s.askAbout("Cards", s.rows.first { $0.id == "s1" }!) }
        shot("40-several-ask-about", dir) { s in s.picked = "s9"; let r = s.rows.first { $0.id == "s9" }!; s.pickAsk("Only a count", 0, r); s.askAbout(r.asks[1].action, r) }
        shot("29-earlier-read", dir) { $0.restOpen = true; $0.picked = "s6" }
        shot("6-command", dir) { $0.picked = "s3" }
        shot("7-question", dir) { $0.picked = "s3"; $0.onlyCard("c2") }
        shot("8-long-edit", dir) { $0.picked = "s3"; $0.onlyCard("c3") }
        shot("9-long-edit-open", dir) { $0.picked = "s3"; $0.onlyCard("c3"); if let c = Samples.cards["s3"]?.open.last { $0.unfold(c) } }
        shot("10-allowing", dir) { $0.picked = "s3"; $0.pose(talk: .init(threadId: "s3", phase: .confirming("Allow"))) }
        shot("15-links", dir) { $0.picked = "s1" }
        shot("16-finished", dir) { $0.picked = "s5" }
        shot("17-finished-open", dir) { $0.picked = "s5"; $0.unfold(Samples.threads.first { $0.id == "s5" }!) }
        startShots(dir)
        callShots(dir)
        let picture = dir.appendingPathComponent("17-finished-open.png").path
        ReplyPicture.load(picture)
        shot("24-picture", dir) { $0.picked = "s5"; $0.poseReply("s5", "The uploader card now folds long replies.\n\n![How a long reply looks now](\(picture))\n\nIt isn’t deployed yet.") }
    }

    private static func callShots(_ dir: URL) {
        let now = Date(), call = Call(pid: 1, bundleId: "us.zoom.xos", app: "Zoom", title: "Planning with the docs team", since: now)
        shot("18-call", dir) { $0.collapsed = true; $0.calls.pose(.asking(call)) }
        shot("19-call-one-side", dir) { $0.collapsed = true; $0.calls.pose(.asking(call), hearsAll: false) }
        shot("20-call-recording", dir) { $0.collapsed = true; $0.calls.pose(.recording(call, since: now.addingTimeInterval(-754), both: true)) }
        shot("41-call-small", dir) { $0.calls.pose(.recording(call, since: now.addingTimeInterval(-754), both: true)); $0.calls.small = true }
        shot("21-call-writing", dir) { $0.collapsed = true; $0.calls.pose(.writing(call.name)) }
        shot("22-call-started", dir) { $0.collapsed = true; $0.calls.pose(.started(title: call.name, threadId: "x")) }
        shot("23-call-unsent", dir) { $0.collapsed = true; $0.calls.pose(.unsent(file: dir, title: call.name, why: "Piglet closed before it could start a thread from this call.")) }
    }

    private static func startShots(_ dir: URL) {
        let words = "Look at why the sample uploader gives up after three tries, and fix it."
        shot("11-pill-hover", dir) { $0.collapsed = true; $0.pillHovered = true }
        shot("12-new-listening", dir) { $0.collapsed = true; $0.pose(talk: .init(threadId: Store.newThread, phase: .listening)) }
        shot("13-new-confirming", dir) { $0.collapsed = true; $0.pose(talk: .init(threadId: Store.newThread, phase: .confirming(words))) }
        shot("14-new-started", dir) { $0.collapsed = true; $0.pose(talk: .init(threadId: Store.newThread, phase: .sent(words))) }
    }

    private static func shot(_ name: String, _ dir: URL, _ pose: (Store) -> Void) {
        let store = Store(client: nil, liveCalendar: false)
        store.look = .bubbles; store.collapsed = false; store.calendarHidden = false
        pose(store)
        let r = ImageRenderer(content: StripView(store: store, calendar: store.calendar).padding(10).background(Color(white: 0.86)))
        r.scale = 2
        guard let image = r.nsImage, let tiff = image.tiffRepresentation, let png = NSBitmapImageRep(data: tiff)?.representation(using: .png, properties: [:]) else { return print("no picture: \(name)") }
        try? png.write(to: dir.appendingPathComponent(name + ".png"))
        print("\(name) \(Int(image.size.width))x\(Int(image.size.height))")
    }
}
