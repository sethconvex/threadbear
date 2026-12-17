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
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        let testing = args.contains("--smoke") || args.contains("--samples")
        let store = Store(client: SignIn.client(testing: testing))
        panel = StripPanel(store: store)
        if !testing { updater = Updater(store: store) }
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
            Meeting(id: "b", title: "Planning with the docs team", start: now.addingTimeInterval(3600), end: now.addingTimeInterval(7200), colour: "#C7A6F5"),
        ]
        let words = "Grid, but keep the names under the icons."
        shot("1-waiting", dir) { $0.pose(talk: nil, meetings: meetings, first: true) }
        shot("2-confirming", dir) { $0.pose(talk: .init(threadId: "s1", phase: .confirming(words)), meetings: [meetings[1]]) }
        shot("3-listening", dir) { $0.pose(talk: .init(threadId: "s1", phase: .listening), meetings: [meetings[1]]) }
        shot("4-moved-on", dir) { $0.pose(talk: .init(threadId: "s1", phase: .failed("This thread moved on while you were answering.", words: words, canSend: true))) }
        shot("5-two-questions", dir) { $0.picked = "s2"; $0.pose(talk: nil, meetings: meetings, first: true, dayOpen: true) }
        shot("6-command", dir) { $0.picked = "s3" }
        shot("7-question", dir) { $0.picked = "s3"; $0.onlyCard("c2") }
        shot("8-long-edit", dir) { $0.picked = "s3"; $0.onlyCard("c3") }
        shot("9-long-edit-open", dir) { $0.picked = "s3"; $0.onlyCard("c3"); if let c = Samples.cards["s3"]?.open.last { $0.unfold(c) } }
        shot("10-allowing", dir) { $0.picked = "s3"; $0.pose(talk: .init(threadId: "s3", phase: .confirming("Allow"))) }
        shot("15-links", dir) { $0.picked = "s1" }
        shot("16-finished", dir) { $0.picked = "s5" }
        shot("17-finished-open", dir) { $0.picked = "s5"; $0.unfold(Samples.threads.last!) }
        startShots(dir)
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
        store.collapsed = false; store.calendarHidden = false
        pose(store)
        let r = ImageRenderer(content: StripView(store: store, calendar: store.calendar).padding(10).background(Color(white: 0.86)))
        r.scale = 2
        guard let image = r.nsImage, let tiff = image.tiffRepresentation, let png = NSBitmapImageRep(data: tiff)?.representation(using: .png, properties: [:]) else { return print("no picture: \(name)") }
        try? png.write(to: dir.appendingPathComponent(name + ".png"))
        print("\(name) \(Int(image.size.width))x\(Int(image.size.height))")
    }
}
