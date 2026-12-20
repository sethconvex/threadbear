import AppKit
import Combine
import ServiceManagement
import StripCore
import SwiftUI

/// Always the same size, because resizing a panel that hosts SwiftUI crashes.
final class StripPanel: NSPanel {
    private let store: Store
    private var shapes: [String: CGRect] = [:]
    private var press: Press?
    private var monitors: [Any] = []
    private var stops: AnyCancellable?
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
        stops = store.$typing.dropFirst().sink { [weak self] on in if !on { DispatchQueue.main.async { if self?.store.typing == false { self?.stopTyping() } } } }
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
                Task { var fine = true; if self.store.sample { fine = await self.micsStay(); fine = await self.tucksAway() && fine; fine = await self.growsInPlace() && fine; fine = await self.pullsStayQuiet() && fine; fine = await self.unsentCarriesOver() && fine; fine = await self.typingSends() && fine; fine = await self.pillStays() && fine }; exit(fine ? 0 : 1) }
            }
        }
    }

    /// Layout comes late on a busy Mac, so wait until it has stopped changing.
    private func settle() async {
        var last: [String: CGRect]?, same = 0
        for _ in 0..<60 where same < 3 {
            try? await Task.sleep(for: .milliseconds(30))
            same = shapes == last ? same + 1 : 0
            last = shapes
        }
    }

    /// Never takes the keyboard: this runs while someone is working on the Mac.
    private func typingSends() async -> Bool {
        store.picked = "s1"
        await settle()
        guard let box = shapes["type:s1"], let mic = shapes["mic:s1"] else { print("typing sends: false, no box"); return false }
        func mouse(_ type: NSEvent.EventType) -> NSEvent {
            .mouseEvent(with: type, location: NSPoint(x: box.midX, y: frame.height - box.midY), modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1)!
        }
        typing = true; store.typing = true
        NSApp.postEvent(mouse(.leftMouseUp), atStart: true)
        super.sendEvent(mouse(.leftMouseDown))
        await settle()
        func key(_ c: String, _ code: UInt16 = 0, _ flags: NSEvent.ModifierFlags = []) async {
            for type in [NSEvent.EventType.keyDown, .keyUp] {
                sendEvent(.keyEvent(with: type, location: .zero, modifierFlags: flags, timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: windowNumber, context: nil, characters: c, charactersIgnoringModifiers: c, isARepeat: false, keyCode: code)!)
            }
            try? await Task.sleep(for: .milliseconds(20))
        }
        for c in "Two" { await key(String(c)) }
        await key("\r", 36, .shift)
        for c in "lines" { await key(String(c)) }
        await settle()
        let still = shapes["mic:s1"] == mic, grew = shapes["type:s1"].map { $0.height > box.height } == true, typed = store.draft("s1")
        await key("\r", 36)
        await settle()
        let sent = store.talk?.phase == .confirming("Two\nlines")
        print("typing sends: \(sent), box grows: \(grew), mic stays: \(still)", typed.debugDescription, store.talk.map { "\($0.phase)" } ?? "nothing")
        store.undo(); store.drafts = [:]; store.picked = nil
        return sent && grew && still
    }

    private func pillStays() async -> Bool {
        var row = ThreadRow(id: "tall", title: "Many questions")
        row.waitState = "needsYou"; row.asksSeq = 1
        row.asks = [Ask(action: String(repeating: "A long question that goes on. ", count: 60), options: (1...14).map { "Answer \($0)" })]
        store.poseOnly(row)
        await settle()
        let alone = pillAtTop("tall card")
        let call = Call(pid: 1, bundleId: "us.zoom.xos", app: "Zoom", title: "Planning with the docs team", since: .now)
        store.calls.pose(.recording(call, since: .now, both: true))
        await settle()
        return pillAtTop("tall card during a call") && alone
    }

    private func growsInPlace() async -> Bool {
        store.look = .bear; store.backToList(); store.listOpen = false
        store.pop("s1"); await settle()
        let line = shapes["hit:s1"]
        snap("popped")
        store.picked = "s1"; await settle()
        snap("card")
        let card = shapes["hit:s1"], tag = shapes["tag:s1"], pill = shapes["hit:pill"]
        let stays = line != nil && card?.origin == line?.origin
        let clear = tag != nil && pill != nil && !tag!.intersects(pill!) && !tag!.intersects(card!)
        print("grows in place: \(stays && clear), line stays \(stays), name clear \(clear)", line ?? .zero, card ?? .zero, tag ?? .zero)
        store.backToList(); store.listOpen = false; await settle()
        return stays && clear
    }

    private func pullsStayQuiet() async -> Bool {
        func drawn() -> Int { store.pulls.filter { shapes["hit:" + $0.id] != nil }.count }
        let all = store.pulls.count, uncounted = store.waiting == store.needing.count + store.finished.count
        store.look = .bear; store.listOpen = true; await settle()
        let folded = drawn(), line = shapes["hit:pulls"] != nil
        store.pullsOpen = true; await settle()
        let open = drawn()
        store.setAllAside(); await settle()
        let gone = store.pulls.isEmpty && shapes["hit:pulls"] == nil
        store.takeBack(); await settle()
        let fine = all > 0 && uncounted && folded == 0 && line && open == all && gone && store.pulls.count == all
        print("pull requests stay quiet: \(fine), folded \(folded), open \(open) of \(all), all aside \(gone), back \(store.pulls.count)")
        store.listOpen = false; await settle()
        return fine
    }

    private func unsentCarriesOver() async -> Bool {
        store.drafts["s2"] = "half a thought"; store.drafts["gone"] = "for a thread that left"
        if let row = store.rows.first(where: { $0.id == "s9" }) { store.pickAsk(row.asks[0].options.first ?? "x", 0, row) }
        store.picked = "s1"
        store.pose(talk: .init(threadId: "s1", phase: .failed("It didn’t send.", words: "said out loud")))
        await settle()
        let free = store.busyWith, before = store.carried
        let next = Store(client: nil, testing: true, liveCalendar: false)
        next.look = .bear
        if let data = try? JSONEncoder().encode(before), let c = try? JSONDecoder().decode(Store.Carried.self, from: data) { next.poseCarried(c) }
        let same = next.carried == before && next.openId == "s1"
        let words = next.draft("s1") == "said out loud" && next.draft("s2") == "half a thought" && next.draft("gone") == "for a thread that left"
        let picks = next.rows.first { $0.id == "s9" }.map { !next.askPicks($0).isEmpty } == true
        store.pose(talk: .init(threadId: "s1", phase: .sending("on its way")))
        let holds = store.busyWith != nil
        store.pose(talk: .init(threadId: Store.newThread, phase: .failed("It didn’t start.", words: "a new thread")))
        let holdsNew = store.busyWith != nil
        store.pose(talk: nil)
        let fine = free == nil && same && words && picks && holds && holdsNew
        print("unsent work carries over: \(fine), held up by \(free ?? "nothing"), same \(same), words \(words), picks \(picks), waits for a send \(holds), for a new thread \(holdsNew)")
        store.poseCarried(.init(drafts: [:], picks: [:], ticks: [:], asking: [:], picked: nil, listOpen: false)); store.picked = nil
        await settle()
        return fine
    }

    private func snap(_ name: String) {
        guard let dir = ProcessInfo.processInfo.environment["PIGLET_SHOT"], let v = contentView, let rep = v.bitmapImageRepForCachingDisplay(in: v.bounds) else { return }
        v.cacheDisplay(in: v.bounds, to: rep); try? rep.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: dir + "/\(name).png"))
    }

    private func tucksAway() async -> Bool {
        func threads() -> Int { let ids = Set(store.rows.map { "hit:" + $0.id }); return shapes.keys.filter(ids.contains).count }
        await settle()
        let shut = threads()
        store.pop("s1"); await settle()
        let popped = threads()
        store.picked = "s1"; await settle()
        let card = threads()
        store.backToList(); await settle()
        let list = threads()
        store.pressPill(); await settle()
        let fine = shut == 0 && popped == 1 && card == 1 && list > 2 && threads() == 0
        print("tucks away: \(fine), shut \(shut), popped \(popped), card \(card), list \(list), shut again \(threads())")
        return fine
    }

    private func pillAtTop(_ when: String) -> Bool {
        let pill = shapes["hit:pill"], fine = pill.map { $0.minY >= 0 && $0.minY < 20 } == true
        print("pill stays put, \(when): \(fine)", pill?.origin ?? "gone")
        return fine
    }

    private func micsStay() async -> Bool {
        var still = true, presses = 0
        store.look = .bubbles
        store.collapsed = false; store.calendarHidden = false
        for open in [nil] + store.rows.map({ Optional($0.id) }) {
            store.restOpen = true; store.pillHovered = true; store.picked = open
            await settle()
            let before = shapes.filter { $0.key.hasPrefix("mic:") }
            for (mic, at) in before {
                presses += 1
                for phase in [Store.Phase.listening, .confirming("A long answer that runs over more than one line, because people talk for longer than they type.")] {
                    store.pose(talk: .init(threadId: String(mic.dropFirst(4)), phase: phase))
                    await settle()
                    if shapes[mic].map({ $0 != at }) ?? (phase == .listening) { still = false; print("moved:", mic, "open:", open ?? "none", at.origin, shapes[mic]?.origin ?? "gone") }
                }
                store.pose(talk: nil)
                await settle()
            }
        }
        store.look = .bear
        for open in [nil] + store.rows.map({ Optional($0.id) }) {
            store.listOpen = true; store.restOpen = true; store.picked = open
            await settle()
            for (mic, at) in shapes where mic.hasPrefix("mic:") {
                presses += 1
                store.pose(talk: .init(threadId: String(mic.dropFirst(4)), phase: .listening))
                await settle()
                if shapes[mic] != at { still = false; print("moved:", mic, "just the bear, open:", open ?? "none", at.origin, shapes[mic]?.origin ?? "gone") }
                store.pose(talk: nil)
                await settle()
            }
        }
        store.picked = nil; store.listOpen = false
        print("mics stay put: \(still), \(presses) presses")
        return still && presses > 0
    }

    private var typing = false
    override var canBecomeKey: Bool { typing && !hidden }
    private func startTyping() { typing = true; store.typing = true; makeKey() }
    private func stopTyping() {
        guard typing else { return }
        typing = false; store.typing = false
        makeFirstResponder(nil)
        // Only leaving the screen gives the keyboard back to the app in front.
        if isKeyWindow { orderOut(nil); orderFrontRegardless() }
    }
    override func resignKey() { super.resignKey(); if typing { typing = false; store.typing = false; makeFirstResponder(nil) } }
    override func cancelOperation(_ sender: Any?) { stopTyping() }

    /// An app with no menu bar has no Edit menu to give these their keys.
    override func performKeyEquivalent(with e: NSEvent) -> Bool {
        let edits: [String: String] = ["x": "cut:", "c": "copy:", "v": "paste:", "a": "selectAll:", "z": "undo:", "Z": "redo:"]
        if typing, e.modifierFlags.contains(.command), let name = e.charactersIgnoringModifiers.flatMap({ edits[$0] }), firstResponder?.tryToPerform(Selector(name), with: self) == true { return true }
        return super.performKeyEquivalent(with: e)
    }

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
        let over = shapes.first { $0.key.hasPrefix("hit:") && $0.key != "hit:list" && onScreen($0.value).contains(NSEvent.mouseLocation) }.map { String($0.key.dropFirst(4)) }
        if store.hovered != over { store.hovered = over }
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
        store.room = min(900, y - v.minY)
    }

    override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect { frameRect }

    override func sendEvent(_ e: NSEvent) {
        switch e.type {
        case .leftMouseDown:
            if hit("type:") != nil { startTyping() } else { stopTyping() }
            if let id = hit("mic:"), id == "mic:" + Store.newThread || hit("hit:pill") == nil { press = .mic; store.micDown(String(id.dropFirst(4))); return }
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
            case .grip: store.pressPill(); return
            case nil: break
            }
        case .rightMouseDown: menu(e); return
        case .keyDown where typing && e.keyCode == 36 && e.modifierFlags.contains(.shift):
            if firstResponder?.tryToPerform(#selector(NSResponder.insertNewlineIgnoringFieldEditor(_:)), with: self) == true { return }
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
        let looks = NSMenu()
        for look in Look.allCases {
            let i = looks.addItem(withTitle: look.name, action: #selector(setLook(_:)), keyEquivalent: "")
            i.target = self; i.representedObject = look.rawValue; i.state = store.look == look ? .on : .off
        }
        m.addItem(withTitle: "Look", action: nil, keyEquivalent: "").submenu = looks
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
    @objc private func setLook(_ i: NSMenuItem) { if let s = i.representedObject as? String, let look = Look(rawValue: s) { store.look = look } }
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
