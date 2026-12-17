import AppKit
import ServiceManagement
import StripCore
import SwiftUI

/// Always the same size, because resizing a panel that hosts SwiftUI crashes.
final class StripPanel: NSPanel {
    private let store: Store
    private var shapes: [String: CGRect] = [:]
    private var press: Press?
    private var monitors: [Any] = []
    private enum Press { case mic, grip(mouse: NSPoint, origin: NSPoint, moved: Bool) }

    init(store: Store) {
        self.store = store
        super.init(contentRect: NSRect(x: 0, y: 0, width: 440, height: 900), styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        level = .floating
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
        isOpaque = false; backgroundColor = .clear; hasShadow = false
        hidesOnDeactivate = false; isReleasedWhenClosed = false
        acceptsMouseMovedEvents = true; ignoresMouseEvents = true
        let root = StripView(store: store, calendar: store.calendar)
            .onPreferenceChange(Shapes.self) { [weak self] s in MainActor.assumeIsolated { self?.shapes = s; self?.look() } }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        let hosting = NSHostingView(rootView: root)
        hosting.sizingOptions = []
        contentView = hosting
        place()
        let moves: NSEvent.EventTypeMask = [.mouseMoved, .leftMouseDragged]
        monitors.append(NSEvent.addGlobalMonitorForEvents(matching: moves) { [weak self] _ in MainActor.assumeIsolated { self?.look() } } as Any)
        monitors.append(NSEvent.addLocalMonitorForEvents(matching: moves) { [weak self] e in MainActor.assumeIsolated { self?.look() }; return e } as Any)
        NotificationCenter.default.addObserver(forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.place() }
        }
        // A window another app has just raised can end up over a floating panel.
        NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.orderFrontRegardless() }
        }
    }

    private var hidden = false
    func smoke() {
        alphaValue = 0; hidden = true; ignoresMouseEvents = true
        Timer.scheduledTimer(withTimeInterval: 3, repeats: false) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self else { return }
                print("connection: \(self.store.connection), sample: \(self.store.sample)")
                for (id, r) in self.shapes.sorted(by: { $0.key < $1.key }) { print(id, "\(Int(r.minX)),\(Int(r.minY)) \(Int(r.width))x\(Int(r.height))") }
                guard self.shapes["grip"] != nil else { exit(1) }
                Task { let fine = self.store.sample ? await self.micsStay() : true; exit(fine ? 0 : 1) }
            }
        }
    }

    private func micsStay() async -> Bool {
        var still = true, presses = 0
        for open in [nil] + store.rows.map({ Optional($0.id) }) {
            store.restOpen = true; store.pillHovered = true; store.picked = open
            try? await Task.sleep(for: .milliseconds(150))
            let before = shapes.filter { $0.key.hasPrefix("mic:") }
            for (mic, at) in before {
                presses += 1
                for phase in [Store.Phase.listening, .confirming("A long answer that runs over more than one line, because people talk for longer than they type.")] {
                    store.pose(talk: .init(threadId: String(mic.dropFirst(4)), phase: phase))
                    try? await Task.sleep(for: .milliseconds(60))
                    if shapes[mic].map({ $0 != at }) ?? (phase == .listening) { still = false; print("moved:", mic, "open:", open ?? "none", at.origin, shapes[mic]?.origin ?? "gone") }
                }
                store.pose(talk: nil)
                try? await Task.sleep(for: .milliseconds(60))
            }
        }
        print("mics stay put: \(still), \(presses) presses")
        return still && presses > 0
    }

    override var canBecomeKey: Bool { false }

    private func onScreen(_ r: CGRect) -> NSRect { NSRect(x: frame.minX + r.minX, y: frame.maxY - r.maxY, width: r.width, height: r.height) }
    private func hit(_ prefix: String) -> String? {
        let p = NSEvent.mouseLocation
        return shapes.first { $0.key.hasPrefix(prefix) && onScreen($0.value).contains(p) }?.key
    }

    private func look() {
        guard press == nil, !hidden else { return }
        let on = hit("hit:") != nil
        if ignoresMouseEvents == on { ignoresMouseEvents = !on }
        if store.pointerInside != on { store.pointerInside = on }
        let pill = hit("hit:pill") != nil
        if store.pillHovered != pill { store.pillHovered = pill }
    }

    private func place() {
        let saved = UserDefaults.standard.string(forKey: "topLeft").map(NSPointFromString)
        // None with the lid closed.
        guard let screen = NSScreen.screens.first(where: { s in saved.map { s.frame.contains($0) } ?? false }) ?? NSScreen.main ?? NSScreen.screens.first else { return }
        let v = screen.visibleFrame
        let top = saved ?? NSPoint(x: v.minX, y: v.maxY)
        let x = min(max(top.x, v.minX), v.maxX - 200), y = min(max(top.y, v.minY + 120), v.maxY)
        setFrame(NSRect(x: x, y: y - 900, width: 440, height: 900), display: true)
    }

    override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect { frameRect }

    override func sendEvent(_ e: NSEvent) {
        switch e.type {
        case .leftMouseDown:
            if let id = hit("mic:") { press = .mic; store.micDown(String(id.dropFirst(4))); return }
            if hit("cal") != nil { if let next = store.nextMeeting { store.toggleCalendar(next) }; return }
            if hit("grip") != nil { press = .grip(mouse: NSEvent.mouseLocation, origin: frame.origin, moved: false); return }
        case .leftMouseDragged:
            switch press {
            case .mic: return
            case .grip(let mouse, let origin, let moved):
                let d = NSPoint(x: NSEvent.mouseLocation.x - mouse.x, y: NSEvent.mouseLocation.y - mouse.y)
                guard moved || hypot(d.x, d.y) > 6 else { return }
                press = .grip(mouse: mouse, origin: origin, moved: true)
                setFrameOrigin(NSPoint(x: origin.x + d.x, y: origin.y + d.y))
                return
            case nil: break
            }
        case .leftMouseUp:
            let was = press
            press = nil
            switch was {
            case .mic: store.micUp(); look(); return
            case .grip(_, _, true):
                UserDefaults.standard.set(NSStringFromPoint(NSPoint(x: frame.minX, y: frame.maxY)), forKey: "topLeft")
                place(); look(); return
            case .grip: store.collapsed.toggle(); return
            case nil: break
            }
        case .rightMouseDown: menu(e); return
        default: break
        }
        super.sendEvent(e)
    }

    private func menu(_ e: NSEvent) {
        let m = NSMenu()
        m.addItem(withTitle: "Open Threadbear", action: #selector(openApp), keyEquivalent: "").target = self
        let c = m.addItem(withTitle: "Show Calendar", action: #selector(toggleCalendar), keyEquivalent: "")
        c.target = self; c.state = store.calendarHidden ? .off : .on
        let n = m.addItem(withTitle: "Offer to Take Notes on Calls", action: #selector(toggleCalls), keyEquivalent: "")
        n.target = self; n.state = store.calls.off ? .off : .on
        let p = m.addItem(withTitle: "Pause Music and Video While I Talk", action: #selector(toggleMedia), keyEquivalent: "")
        p.target = self; p.state = store.mediaPlays ? .off : .on
        let l = m.addItem(withTitle: "Open at Login", action: #selector(toggleLogin), keyEquivalent: "")
        l.target = self; l.state = SMAppService.mainApp.status == .enabled ? .on : .off
        m.addItem(withTitle: "Show Call Transcripts", action: #selector(openCalls), keyEquivalent: "").target = self
        if Main.updater?.failed != nil { m.addItem(withTitle: "Couldn’t Update: See Why", action: #selector(openLog), keyEquivalent: "").target = self }
        m.addItem(.separator())
        m.addItem(withTitle: "Quit \(appName)", action: #selector(quit), keyEquivalent: "").target = self
        m.popUp(positioning: nil, at: NSEvent.mouseLocation, in: nil)
    }
    /// Threadbear's runner opens Piglet when it starts, unless this file says you quit it.
    static let stayShut = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/Piglet/quit")
    @objc private func quit() {
        try? FileManager.default.createDirectory(at: Self.stayShut.deletingLastPathComponent(), withIntermediateDirectories: true)
        try? Data().write(to: Self.stayShut)
        NSApp.terminate(nil)
    }
    @objc private func openLog() { NSWorkspace.shared.open(Updater.log) }
    @objc private func toggleCalls() { store.calls.off.toggle() }
    @objc private func toggleMedia() { store.mediaPlays.toggle() }
    @objc private func openCalls() { store.calls.showFolder() }
    @objc private func openApp() { store.open(nil) }
    @objc private func toggleCalendar() { store.calendarHidden.toggle() }
    @objc private func toggleLogin() {
        let s = SMAppService.mainApp
        do { if s.status == .enabled { try s.unregister() } else { try s.register() } } catch { store.say(error.localizedDescription) }
    }
}
