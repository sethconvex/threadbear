import StripCore
import SwiftUI

enum Ink {
    static let ground = Color(red: 0x16 / 255, green: 0x17 / 255, blue: 0x1B / 255)
    static let orange = Color(red: 0xF0 / 255, green: 0x8A / 255, blue: 0x4B / 255)
    static let peach = Color(red: 0xF6 / 255, green: 0xA8 / 255, blue: 0x78 / 255)
    static let teal = Color(red: 0x2B / 255, green: 0xC0 / 255, blue: 0xA8 / 255)
    static let lavender = Color(red: 0xA5 / 255, green: 0xA5 / 255, blue: 0xFF / 255)
    static let blue = Color(red: 0x3B / 255, green: 0x74 / 255, blue: 0xF2 / 255)
    static let sky = Color(red: 0x5A / 255, green: 0xA9 / 255, blue: 0xFF / 255)
    static let dark = Color(red: 0.04, green: 0.06, blue: 0.1)
    static let quiet = Color.white.opacity(0.55)
    static func font(_ size: CGFloat, _ weight: Font.Weight = .medium) -> Font { .system(size: size, weight: weight, design: .rounded) }
    static func hex(_ s: String?) -> Color {
        guard let s, let v = Int(s.dropFirst(), radix: 16) else { return Color(red: 0.44, green: 0.65, blue: 0.96) }
        return Color(red: Double(v >> 16 & 255) / 255, green: Double(v >> 8 & 255) / 255, blue: Double(v & 255) / 255)
    }
    static func badge(_ name: String) -> Color {
        let hues = [0.60, 0.75, 0.93, 0.48, 0.04, 0.12]
        return Color(hue: hues[name.unicodeScalars.reduce(0) { ($0 + Int($1.value)) % hues.count }], saturation: 0.5, brightness: 0.78)
    }
}

struct Shapes: PreferenceKey {
    static let defaultValue: [String: CGRect] = [:]
    static func reduce(value: inout [String: CGRect], nextValue: () -> [String: CGRect]) { value.merge(nextValue()) { $1 } }
}
extension View {
    func shape(_ id: String) -> some View {
        background(GeometryReader { g in Color.clear.preference(key: Shapes.self, value: [id: g.frame(in: .global)]) })
    }
    func pill(_ id: String, radius: CGFloat = 15, edge: Color = .white.opacity(0.1), width: CGFloat = 1) -> some View {
        modifier(Ground(radius: radius, edge: edge, width: width)).shape("hit:" + id)
    }
}

enum Look: String, CaseIterable {
    case bear, bubbles
    var name: String {
        switch self { case .bear: return "Just the Bear"; case .bubbles: return "Bubbles" }
    }
}

private struct LookKey: EnvironmentKey { static let defaultValue = Look.bubbles }
private struct FramesKey: EnvironmentKey { static let defaultValue: [String: CGRect] = [:] }
extension EnvironmentValues {
    var look: Look { get { self[LookKey.self] } set { self[LookKey.self] = newValue } }
    var frames: [String: CGRect] { get { self[FramesKey.self] } set { self[FramesKey.self] = newValue } }
}

private struct Ground: ViewModifier {
    @Environment(\.look) private var look
    let radius: CGFloat, edge: Color, width: CGFloat
    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: radius, style: .continuous)
        content.background(shape.fill(Ink.ground).shadow(color: .black.opacity(0.35), radius: 3, y: 1))
            .overlay(shape.strokeBorder(look == .bubbles ? edge : .white.opacity(0.1), lineWidth: look == .bubbles ? width : 1))
    }
}

struct StripView: View {
    @ObservedObject var store: Store
    @ObservedObject var calendar: CalendarSource
    @State private var frames: [String: CGRect] = [:]

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            Pill(store: store)
            if store.room == nil { list } else {
                ViewThatFits(in: .vertical) { list; ScrollView(showsIndicators: false) { list } }
            }
        }
        .padding(8)
        .frame(width: 440, alignment: .leading)
        .fixedSize(horizontal: false, vertical: store.room == nil)
        .frame(maxHeight: store.room, alignment: .top)
        .environment(\.colorScheme, .dark)
        .environment(\.look, store.look)
        .environment(\.frames, frames)
        .onPreferenceChange(Shapes.self) { frames = $0 }
    }

    @ViewBuilder private var bear: some View {
        if let open = store.rows.first(where: { $0.id == store.openId }) { thread(open) }
        else if let pull = store.pulls.first(where: { $0.id == store.openPull }) { PullRows(store: store, only: pull) }
        else if store.listOpen {
            ForEach(store.shownFirst) { SlimRow(store: store, row: $0) }
            PullRows(store: store)
            if !store.rest.isEmpty {
                Quiet(store.restOpen ? "Hide earlier" : "\(store.rest.count) earlier") { store.restOpen.toggle() }.padding(.horizontal, 12).pill("more", radius: 13)
                if store.restOpen {
                    ForEach(store.rest.prefix(Store.maxRest)) { SlimRow(store: store, row: $0) }
                    if store.rest.count > Store.maxRest { Quiet("\(store.rest.count - Store.maxRest) older in Threadbear") { store.open(nil) }.padding(.horizontal, 12).pill("older", radius: 13) }
                }
            }
        } else {
            ForEach(store.whileShut) { SlimRow(store: store, row: $0) }
        }
    }

    private var list: some View {
        VStack(alignment: .leading, spacing: 5) {
            if let phase = store.newTalk { NewThreadCard(store: store, phase: phase) }
            CallCard(store: store, calls: store.calls)
            if store.startedByThread { StartedByThread() }
            if store.look == .bear {
                if store.meetingFirst { CalendarRow(store: store, calendar: calendar) }
                bear
                if !store.meetingFirst { CalendarRow(store: store, calendar: calendar) }
            } else if !store.collapsed {
                if store.meetingFirst { CalendarRow(store: store, calendar: calendar) }
                ForEach(store.shownFirst) { thread($0) }
                PullRows(store: store)
                if !store.meetingFirst { CalendarRow(store: store, calendar: calendar) }
                if !store.rest.isEmpty {
                    Button { store.restOpen.toggle() } label: {
                        HStack(spacing: 6) {
                            Text(store.restOpen ? "Earlier" : "\(store.rest.count) earlier").font(Ink.font(12, .semibold))
                            Image(systemName: store.restOpen ? "chevron.up" : "chevron.down").font(.system(size: 9, weight: .bold))
                        }.foregroundStyle(Ink.quiet).padding(.horizontal, 12).frame(height: 26).contentShape(Rectangle())
                    }.buttonStyle(.plain).pill("more", radius: 13)
                    if store.restOpen {
                        ForEach(store.rest.prefix(Store.maxRest)) { thread($0) }
                        if store.rest.count > Store.maxRest { Quiet("\(store.rest.count - Store.maxRest) older in Threadbear") { store.open(nil) }.padding(.horizontal, 12).pill("older", radius: 13) }
                    }
                }
            }
            if let flash = store.flash {
                HStack(spacing: 8) {
                    Text(flash).font(Ink.font(12, .semibold)).foregroundStyle(.white.opacity(0.85)).fixedSize(horizontal: false, vertical: true)
                    if store.undoFlash != nil { Word("Undo", .quiet) { store.takeBack() } }
                }
                .padding(.leading, 12).padding(.trailing, store.undoFlash == nil ? 12 : 4).padding(.vertical, store.undoFlash == nil ? 6 : 4).pill("flash", radius: 14)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder private func thread(_ row: ThreadRow) -> some View {
        if row.id == store.openId, row.kind == .finished { FinishedCard(store: store, row: row) }
        else if row.id == store.openId { CardView(store: store, row: row) }
        else { RowView(store: store, row: row) }
    }
}

private struct Pill: View {
    @ObservedObject var store: Store
    var body: some View {
        HStack(spacing: 8) {
            Group {
                if let bear = Bear.image { Image(nsImage: bear).resizable().interpolation(.high) } else { Image(systemName: "pawprint.fill").foregroundStyle(.white) }
            }
            .frame(width: 24, height: 24).clipShape(Circle())
            .overlay(alignment: .topTrailing) {
                if count > 0 {
                    Text("\(count)").font(Ink.font(10, .bold)).foregroundStyle(Ink.dark)
                        .padding(.horizontal, 4).frame(minWidth: 15, minHeight: 15).background(Capsule().fill(store.needing.count > 0 ? Ink.orange : Ink.sky)).offset(x: 6, y: -4)
                }
            }
            if let words { Text(words).font(Ink.font(12, .semibold)).foregroundStyle(Ink.quiet) }
            if !store.finished.isEmpty, store.look == .bubbles {
                HStack(spacing: 5) {
                    Circle().fill(Ink.sky).frame(width: 7, height: 7)
                    Text("\(store.finished.count) to read").font(Ink.font(12, .semibold)).foregroundStyle(.white.opacity(0.75))
                }
            }
            if store.working > 0, store.connection == .connected, store.look == .bubbles {
                HStack(spacing: 5) {
                    Circle().fill(Ink.teal).frame(width: 7, height: 7)
                    Text("\(store.working) working").font(Ink.font(12, .semibold)).foregroundStyle(.white.opacity(0.75))
                }
            }
            TimelineView(.periodic(from: .now, by: 20)) { _ in
                if let next = store.nextMeeting {
                    HStack(spacing: 4) {
                        Image(systemName: "calendar").font(.system(size: 10, weight: .semibold))
                        Text(Meeting.clock(next.start)).font(Ink.font(12, .semibold))
                    }
                    .foregroundStyle(Ink.quiet).frame(height: 28).contentShape(Rectangle()).shape("cal").help(next.title)
                }
            }
        }
        .padding(.leading, 4).padding(.trailing, hasMic ? 0 : 12).frame(height: 32)
        .overlay(alignment: .trailing) { if hasMic { Mic(id: Store.newThread, live: store.newTalk == .listening, size: 24).help("Hold to start a new thread").offset(x: 34) } }
        .padding(.trailing, hasMic ? 38 : 0)
        .pill("pill", radius: 16).shape("grip")
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(store.needing.count) threads need you, \(store.finished.count) to read, \(store.working) working")
        .accessibilityAction { store.pressPill() }
    }
    private var count: Int { store.look == .bear ? store.waiting : store.needing.count }
    private var hasMic: Bool {
        switch store.newTalk {
        case .listening: return true
        case nil, .failed, .sent: return store.pillHovered && store.canStart
        default: return false
        }
    }
    private var words: String? {
        if store.sample { return "Sample threads" }
        switch store.connection {
        case .down(let why): return why
        case .connecting: return "Connecting…"
        case .connected: return store.look == .bubbles && store.rows.isEmpty && store.working == 0 ? "All quiet" : nil
        }
    }
}

enum Bear {
    static let image: NSImage? = Bundle.main.url(forResource: "threadbear", withExtension: "png").flatMap(NSImage.init(contentsOf:))
        ?? ProcessInfo.processInfo.environment["STRIP_BEAR"].flatMap(NSImage.init(contentsOfFile:))
}

private struct Badge: View {
    let row: ThreadRow
    var body: some View {
        Text(row.place.prefix(1).uppercased()).font(Ink.font(11, .bold)).foregroundStyle(.white)
            .frame(width: 22, height: 22).background(Circle().fill(Ink.badge(row.place))).help(row.place)
    }
}

/// Not a gesture: SwiftUI lets go when the pointer drifts off.
private struct Mic: View {
    let id: String
    let live: Bool
    var size: CGFloat = 22
    var body: some View {
        Image(systemName: live ? "waveform" : "mic.fill").font(.system(size: size * 0.5, weight: .semibold))
            .foregroundStyle(live ? .white : Ink.peach)
            .frame(width: size, height: size).background(Circle().fill(live ? Color.red : Color.white.opacity(0.12)))
            .shape("mic:" + id).help("Hold to talk").accessibilityLabel("Hold to answer by voice")
    }
}

private struct RowView: View {
    @ObservedObject var store: Store
    let row: ThreadRow
    private var news: String? { row.news ?? store.card(row)?.headline }
    private var phase: Store.Phase? { store.talk?.threadId == row.id ? store.talk?.phase : nil }
    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            line
            if let phase { TalkLine(store: store, voice: store.voice, phase: phase).padding(.horizontal, 8).padding(.bottom, 8).frame(width: 376, alignment: .leading) }
        }
        .padding(4)
        .pill(row.id, edge: row.isQuiet ? .white.opacity(0.1) : row.kind == .finished ? Ink.sky.opacity(0.7) : Ink.orange.opacity(0.7))
    }

    private var line: some View {
        HStack(spacing: 7) {
            Button { store.picked = row.id } label: {
                HStack(spacing: 7) {
                    Badge(row: row).opacity(row.isQuiet ? 0.6 : 1)
                    VStack(alignment: .leading, spacing: 1) {
                        if news != nil { Text(store.fresh(row).count > 1 ? "\(row.title) · \(store.fresh(row).count) answers" : row.title).font(Ink.font(11, .semibold)).foregroundStyle(Ink.quiet).fixedSize(horizontal: false, vertical: true) }
                        Text(CardView.plain(news ?? row.title)).font(Ink.font(13, row.isQuiet ? .semibold : .bold)).foregroundStyle(.white.opacity(row.isQuiet ? 0.7 : 1)).fixedSize(horizontal: false, vertical: true)
                    }.multilineTextAlignment(.leading)
                }.contentShape(Rectangle())
            }.buttonStyle(.plain)
            if store.canTalk(row) { Mic(id: row.id, live: phase == .listening) }
            Dismiss(row: row) { store.dismiss(row) }
        }
    }
}

private struct Dismiss: View {
    let row: ThreadRow
    let action: () -> Void
    var body: some View { Cross(row.dismissWords, action: action) }
}

private struct Cross: View {
    let words: String, action: () -> Void
    init(_ words: String, action: @escaping () -> Void) { self.words = words; self.action = action }
    var body: some View {
        Button(action: action) {
            Image(systemName: "xmark").font(.system(size: 10, weight: .bold)).foregroundStyle(Ink.quiet).frame(width: 22, height: 22).contentShape(Rectangle())
        }.buttonStyle(.plain).help(words).accessibilityLabel(words)
    }
}

private struct StartedByThread: View {
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Open Piglet yourself, just once").font(Ink.font(14, .bold)).foregroundStyle(.white)
            Text("A thread started this copy, so Threadbear takes your answers for an agent’s. Quit it, then double-click it in Finder.").font(Ink.font(12.5)).foregroundStyle(.white.opacity(0.85)).fixedSize(horizontal: false, vertical: true)
            Word("Quit and show it in Finder", .main) {
                NSWorkspace.shared.activateFileViewerSelecting([Bundle.main.bundleURL])
                DispatchQueue.main.asyncAfter(deadline: .now() + 1) { NSApp.terminate(nil) }
            }
        }
        .padding(13).frame(width: 340, alignment: .leading).pill("reopen", radius: 18, edge: Ink.orange, width: 2)
    }
}

/// The mic and ✕ keep their places and show when the pointer is on the row.
private struct SlimLine<Mark: View>: View {
    let hovered: Bool, dot: Color?, words: String, dim: Bool, mic: String?, live: Bool, crossWords: String
    var slot = false
    let cross: () -> Void, action: () -> Void
    @ViewBuilder let mark: Mark
    var body: some View {
        HStack(spacing: 5) {
            Button(action: action) {
                HStack(spacing: 8) {
                    mark.opacity(dim ? 0.6 : 1).overlay(alignment: .topTrailing) {
                        if let dot { Circle().fill(dot).frame(width: 8, height: 8).overlay(Circle().strokeBorder(Ink.ground, lineWidth: 1.5).padding(-1.5)).offset(x: 1, y: -1) }
                    }
                    Text(words).font(Ink.font(13, .semibold)).foregroundStyle(.white.opacity(dim ? 0.65 : 1)).multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
                }.contentShape(Rectangle())
            }.buttonStyle(.plain)
            if slot { Color.clear.frame(width: 22, height: 22) } else if let mic { Mic(id: mic, live: live).opacity(hovered || live ? 1 : 0) }
            Cross(crossWords, action: cross).opacity(hovered ? 1 : 0)
        }
        .padding(.leading, 5).padding(.trailing, 4).padding(.vertical, 5)
    }
}

private struct SlimRow: View {
    @ObservedObject var store: Store
    let row: ThreadRow
    var body: some View {
        let phase = store.talk?.threadId == row.id ? store.talk?.phase : nil
        VStack(alignment: .leading, spacing: 4) {
            SlimLine(hovered: store.hovered == row.id, dot: row.dot, words: store.lineWords(row), dim: row.isQuiet,
                     mic: store.canTalk(row) ? row.id : nil, live: phase == .listening, crossWords: row.dismissWords, cross: { store.dismiss(row) }, action: { store.picked = row.id }) { Badge(row: row) }
            if phase == nil { QuickOptions(store: store, row: row).padding(.leading, 35).padding(.trailing, 10).padding(.bottom, 8) }
            if let phase { TalkLine(store: store, voice: store.voice, phase: phase).padding(.horizontal, 10).padding(.bottom, 9).frame(width: 384, alignment: .leading) }
        }
        .pill(row.id, radius: 16)
        .overlay(alignment: .topLeading) { if store.hovered == row.id { TitleTag(id: row.id, words: row.fullTitle) } }
    }
}

/// The row's own line, in the same place, so opening a row only grows it downwards.
private struct CardHead: View {
    @ObservedObject var store: Store
    let row: ThreadRow
    let canDismiss: Bool
    var body: some View {
        SlimLine(hovered: canDismiss, dot: row.dot, words: store.lineWords(row), dim: row.isQuiet, mic: nil, live: false, crossWords: row.dismissWords, slot: store.canTalk(row),
                 cross: { if canDismiss { store.dismiss(row) } }, action: { store.backToList() }) { Badge(row: row) }
    }
}

private struct CardFoot: View {
    @ObservedObject var store: Store
    let row: ThreadRow
    var body: some View {
        HStack(spacing: 14) {
            BackToList(store: store)
            Spacer(minLength: 0)
            Quiet("Open") { store.open(row.id) }
            Quiet("Archive") { store.archive(row) }
        }
    }
}

private struct QuickOptions: View {
    @ObservedObject var store: Store
    let row: ThreadRow
    var body: some View {
        if !row.tapOptions.isEmpty {
            Flow(spacing: 6) {
                ForEach(Array(row.tapOptions.enumerated()), id: \.offset) { i, option in
                    Word(CardView.plain(option), i == (row.openAsks.first?.suggested ?? 0) ? .main : .other) { store.tap(option, row) }
                        .help(row.openAsks.first?.note(i) ?? "")
                }
            }
        }
    }
}

/// Drawn over whatever is above, so the row under the pointer never moves; beside the bear when it would cover it.
private struct TitleTag: View {
    @Environment(\.frames) private var frames
    let id: String, words: String
    var body: some View {
        if let row = frames["hit:" + id], let pill = frames["hit:pill"] {
            let x = row.minY - pill.maxY < 30 ? max(35, pill.maxX - row.minX + 8) : 35
            tag.shape("tag:" + id).frame(width: max(120, 432 - row.minX - x), height: 0, alignment: .bottomLeading)
                .offset(x: x, y: -3).allowsHitTesting(false)
        }
    }
    private var tag: some View {
        Text(words).font(Ink.font(11.5, .semibold)).foregroundStyle(.white.opacity(0.8)).fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, 8).padding(.vertical, 3)
            .background(RoundedRectangle(cornerRadius: 9, style: .continuous).fill(Ink.ground).shadow(color: .black.opacity(0.4), radius: 3, y: 1))
            .overlay(RoundedRectangle(cornerRadius: 9, style: .continuous).strokeBorder(.white.opacity(0.1)))
    }
}

private struct BackToList: View {
    @ObservedObject var store: Store
    var body: some View {
        Button { store.backToList() } label: {
            HStack(spacing: 4) {
                Image(systemName: "chevron.left").font(.system(size: 9, weight: .bold))
                Text(store.waiting > 1 ? "All \(store.waiting)" : store.waiting + store.pulls.count > 1 ? "Back" : "Close").font(Ink.font(12.5, .semibold))
            }.foregroundStyle(Ink.quiet).frame(height: 24).contentShape(Rectangle())
        }.buttonStyle(.plain)
    }
}

extension Store {
    func lineWords(_ row: ThreadRow) -> String { CardView.plain(row.news ?? card(row)?.headline ?? row.title) }
}

private extension ThreadRow {
    var dot: Color? { isQuiet ? nil : kind == .finished ? Ink.sky : Ink.orange }
    var fullTitle: String { place.isEmpty || place == title ? title : "\(place) · \(title)" }
    var dismissWords: String { isQuiet ? "Take off this list" : kind == .finished ? "Mark read" : "Not now: back tomorrow at 9:00am" }
}

private struct PullRows: View {
    @ObservedObject var store: Store
    var only: PullRequest?
    var body: some View {
        if let only { if store.openPull == only.id { card(only) } else { row(only) } } else { all }
    }
    @ViewBuilder private var all: some View {
        if !store.pulls.isEmpty {
            HStack(spacing: 14) {
                Quiet(store.pullsOpen ? "Hide pull requests" : store.pulls.count == 1 ? "1 pull request" : "\(store.pulls.count) pull requests") { store.pullsOpen.toggle() }
                if store.pullsOpen { Quiet("Set all aside") { store.setAllAside() } }
            }.padding(.horizontal, 12).pill("pulls", radius: 13)
        }
        ForEach(store.pulls.filter { store.pullsOpen || store.openPull == $0.id }) { p in
            if store.openPull == p.id { card(p) } else { row(p) }
        }
    }

    private func badge(_ p: PullRequest) -> some View {
        Image(systemName: p.reviewed ? "checkmark.bubble.fill" : "arrow.triangle.pull").font(.system(size: 10, weight: .bold)).foregroundStyle(.white)
            .frame(width: 22, height: 22).background(Circle().fill(Ink.badge(p.place)))
    }

    @Environment(\.look) private var look
    @ViewBuilder private func row(_ p: PullRequest) -> some View {
        if look == .bubbles { bubble(p) } else {
            SlimLine(hovered: store.hovered == p.id, dot: nil, words: p.title, dim: false, mic: nil, live: false, crossWords: "Set aside", cross: { store.setAside(p) }, action: { store.picked = nil; store.openPull = p.id }) { badge(p) }
                .pill(p.id, radius: 16)
                .overlay(alignment: .topLeading) { if store.hovered == p.id { TitleTag(id: p.id, words: "\(p.verdict) · \(p.place)") } }
        }
    }

    private func bubble(_ p: PullRequest) -> some View {
        HStack(spacing: 7) {
            Button { store.picked = nil; store.openPull = p.id } label: {
                HStack(spacing: 7) {
                    badge(p)
                    VStack(alignment: .leading, spacing: 1) {
                        Text("\(p.verdict) · \(p.place)").font(Ink.font(11, .semibold)).foregroundStyle(Ink.quiet).fixedSize(horizontal: false, vertical: true)
                        Text(p.title).font(Ink.font(13, .bold)).foregroundStyle(.white).fixedSize(horizontal: false, vertical: true)
                    }.multilineTextAlignment(.leading)
                }.contentShape(Rectangle())
            }.buttonStyle(.plain)
            Cross("Set aside") { store.setAside(p) }
        }
        .padding(4).pill(p.id, edge: .white.opacity(0.1))
    }

    @ViewBuilder private func card(_ p: PullRequest) -> some View {
        if look == .bear {
            VStack(alignment: .leading, spacing: 2) {
                SlimLine(hovered: true, dot: nil, words: p.title, dim: false, mic: nil, live: false, crossWords: "Set aside", cross: { store.setAside(p) }, action: { store.backToList() }) { badge(p) }
                VStack(alignment: .leading, spacing: 9) {
                    actions(p)
                    HStack { BackToList(store: store); Spacer(minLength: 0) }
                }.padding(.leading, 35).padding(.trailing, 13).padding(.bottom, 12)
            }
            .frame(width: 424, alignment: .leading).pill(p.id, radius: 16)
            .overlay(alignment: .topLeading) { TitleTag(id: p.id, words: "\(p.verdict) · \(p.place)") }
        } else { bubbleCard(p) }
    }

    private func actions(_ p: PullRequest) -> some View {
        Flow(spacing: 7) {
            Word(p.reviewed ? "Have a thread say what’s left" : "Have a thread review it", .main) { store.startThread(on: p) }
            Word("Open on GitHub ↗", .link) { NSWorkspace.shared.open(p.url) }
        }
    }

    private func bubbleCard(_ p: PullRequest) -> some View {
        VStack(alignment: .leading, spacing: 9) {
            HStack(spacing: 7) {
                Button { store.openPull = nil } label: {
                    HStack(spacing: 7) { badge(p); Text("\(p.verdict) · \(p.place)").font(Ink.font(12, .semibold)).foregroundStyle(Ink.quiet) }.contentShape(Rectangle())
                }.buttonStyle(.plain)
                Spacer(minLength: 0)
                Cross("Set aside") { store.setAside(p) }
            }
            Text(p.title).font(Ink.font(15, .bold)).foregroundStyle(.white).fixedSize(horizontal: false, vertical: true)
            actions(p)
        }
        .padding(13).frame(width: 400, alignment: .leading).pill(p.id, radius: 18, edge: .white.opacity(0.25), width: 2)
    }
}

private struct CardView: View {
    @ObservedObject var store: Store
    let row: ThreadRow
    private var phase: Store.Phase? { store.talk?.threadId == row.id ? store.talk?.phase : nil }

    private var severalAsks: Bool { row.kind == .ask && row.asks.count > 1 }
    private var card: Card? { store.card(row) }
    private var answersHere: Bool {
        guard let card else { return false }
        if case .elsewhere = card.kind { return false }
        return true
    }

    private var canDismiss: Bool {
        switch phase {
        case nil, .failed: return true
        default: return false
        }
    }

    private var micWorks: Bool {
        switch phase {
        case nil, .listening, .failed, .sent: return true
        default: return false
        }
    }

    var body: some View {
        if store.look == .bear {
            VStack(alignment: .leading, spacing: 2) {
                CardHead(store: store, row: row, canDismiss: canDismiss)
                content.padding(.leading, 35).padding(.trailing, 13).padding(.bottom, 12)
            }
            .frame(width: 424, alignment: .leading)
            .pill(row.id, radius: 16)
            .overlay(alignment: .topLeading) { TitleTag(id: row.id, words: row.fullTitle) }
        } else {
            content.padding(13).frame(width: 400, alignment: .leading)
                .pill(row.id, radius: 18, edge: Ink.orange, width: 2)
        }
    }

    private var question: String { card.map { c in if case .questions = c.kind { return Self.plain(c.headline) }; return c.headline } ?? Self.plain(row.question) }

    private var content: some View {
        VStack(alignment: .leading, spacing: 9) {
            if store.look == .bubbles {
                HStack(spacing: 7) {
                    Button { store.picked = nil } label: {
                        HStack(spacing: 7) {
                            Badge(row: row)
                            Text(row.place.isEmpty || row.place == row.title ? row.title : "\(row.place) · \(row.title)")
                                .font(Ink.font(12, .semibold)).foregroundStyle(Ink.quiet).multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
                            Image(systemName: "chevron.up").font(.system(size: 9, weight: .bold)).foregroundStyle(Ink.quiet)
                            Spacer(minLength: 0)
                        }.contentShape(Rectangle())
                    }.buttonStyle(.plain).help("Fold")
                    if canDismiss {
                        Dismiss(row: row) { store.dismiss(row) }
                    }
                }
            }
            if !severalAsks {
                if store.look == .bubbles {
                    Text(question).font(Ink.font(15, .bold)).foregroundStyle(.white).lineSpacing(1).fixedSize(horizontal: false, vertical: true)
                } else if Self.plain(question) != store.lineWords(row) {
                    Text(question).font(Ink.font(13)).foregroundStyle(.white.opacity(0.9)).fixedSize(horizontal: false, vertical: true)
                }
                if row.kind != .card, let links = row.openAsks.first?.links, !links.isEmpty {
                    Flow(spacing: 7) {
                        ForEach(Array(links.enumerated()), id: \.offset) { _, link in
                            Word("\(link.title) ↗", .link) { store.follow(link, row) }.help(link.url)
                        }
                    }
                }
            }
            if let card, case .approval(let a) = card.kind { ApprovalBody(store: store, card: card, approval: a) }
            Group { if severalAsks { AskList(store: store, row: row) } else { answers } }.still(while: phase)
            let exchanges = store.fresh(row)
            if row.kind != .card, !exchanges.isEmpty {
                if store.look == .bear {
                    let shows = store.answersOpen.contains(row.id), asked = exchanges.contains { !$0.asked.isEmpty }
                    Button { if shows { store.answersOpen.remove(row.id) } else { store.answersOpen.insert(row.id) } } label: {
                        HStack(spacing: 5) {
                            Text(!asked ? "What it said" : exchanges.count == 1 ? "1 answer to what you asked" : "\(exchanges.count) answers to what you asked").font(Ink.font(12.5, .semibold))
                            Image(systemName: shows ? "chevron.up" : "chevron.down").font(.system(size: 9, weight: .bold))
                        }.foregroundStyle(Ink.sky).frame(height: 24).contentShape(Rectangle())
                    }.buttonStyle(.plain)
                    if shows { Answers(store: store, row: row, exchanges: exchanges) }
                } else {
                    Rectangle().fill(.white.opacity(0.12)).frame(height: 1)
                    Answers(store: store, row: row, exchanges: exchanges)
                }
            }
            HStack(alignment: .top, spacing: 12) {
                if store.look == .bubbles {
                    if severalAsks || !row.tapOptions.isEmpty || answersHere { Quiet("Open") { store.open(row.id) } }
                    Quiet("Archive") { store.archive(row) }
                }
                if store.canTalk(row) {
                    TypeLine(store: store, row: row).still(while: phase)
                    Mic(id: row.id, live: phase == .listening, size: 30).opacity(micWorks ? 1 : 0.3)
                } else { Spacer(minLength: 0) }
            }
            if let phase { TalkLine(store: store, voice: store.voice, phase: phase) }
            if let why = store.errors[row.id] {
                Text(why).font(Ink.font(12)).foregroundStyle(Ink.peach).fixedSize(horizontal: false, vertical: true)
            }
            if store.look == .bear { CardFoot(store: store, row: row) }
        }
    }

    @ViewBuilder private var answers: some View {
        if let card, answersHere {
            CardAnswers(store: store, row: row, card: card)
            if store.cardsBehind(row) > 0 {
                Text("\(store.cardsBehind(row)) more after this").font(Ink.font(12)).foregroundStyle(Ink.quiet)
            }
        } else if !row.tapOptions.isEmpty, let ask = row.openAsks.first, row.tapOptions.indices.contains(where: { ask.note($0) != nil }) {
            VStack(alignment: .leading, spacing: 6) {
                ForEach(Array(row.tapOptions.enumerated()), id: \.offset) { i, option in
                    Choice(option: .init(label: option, detail: ask.note(i)), picked: i == ask.suggested, asked: store.asked(row).contains(option), ask: { store.askAbout(option, row) }) { store.tap(option, row) }
                }
                askBar
            }
        } else if !row.tapOptions.isEmpty, let question = row.openAsks.first?.action {
            VStack(alignment: .leading, spacing: 9) {
            Flow(spacing: 7) {
                ForEach(Array(row.tapOptions.enumerated()), id: \.offset) { i, option in
                    Word(Self.plain(option), i == (row.openAsks.first?.suggested ?? 0) ? .main : .other) { store.tap(option, row) }
                }
                AskWhat(on: store.asked(row).contains(question)) { store.askAbout(question, row) }
            }
            askBar
            }
        } else {
            Word(row.kind == .review ? "Compare them" : row.canTalk ? "Open to reply" : "Open to answer", .main) { store.open(row.id) }
        }
    }

    @ViewBuilder private var askBar: some View {
        if !store.asked(row).isEmpty { SendBar(words: "Ask what that means") { store.sendPicks(row) } }
    }

    static func plain(_ markdown: String) -> String {
        (try? AttributedString(markdown: markdown, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))).map { String($0.characters) } ?? markdown
    }
}

/// Any message closes the whole card, so several answers go together in one.
private struct AskList: View {
    @ObservedObject var store: Store
    let row: ThreadRow
    var body: some View {
        let picks = store.askPicks(row), asked = store.asked(row), open = row.asks.indices.filter { !row.asks[$0].ticked }
        VStack(alignment: .leading, spacing: 14) {
            let i = store.askPage(row), at = open.firstIndex(of: i) ?? 0
            if open.count > 1 {
                HStack(spacing: 4) {
                    page("chevron.left", "The question before") { store.turn(row, to: open[(at + open.count - 1) % open.count]) }
                    Text("\(at + 1) of \(open.count)").font(Ink.font(12, .semibold)).foregroundStyle(Ink.quiet).monospacedDigit()
                    page("chevron.right", "The next question") { store.turn(row, to: open[(at + 1) % open.count]) }
                }.padding(.leading, -6).padding(.bottom, -8)
            }
            if row.asks.indices.contains(i) {
                let ask = row.asks[i]
                VStack(alignment: .leading, spacing: 6) {
                    let explained = ask.options.indices.contains { ask.note($0) != nil }
                    HStack(alignment: .top, spacing: 4) {
                        Text(CardView.plain(ask.action)).font(Ink.font(14, .bold)).foregroundStyle(.white).fixedSize(horizontal: false, vertical: true)
                        if !explained { AskWhat(on: asked.contains(ask.action)) { store.askAbout(ask.action, row) }.padding(.top, -3) }
                    }
                    if !ask.links.isEmpty {
                        Flow(spacing: 7) { ForEach(Array(ask.links.enumerated()), id: \.offset) { _, link in Word("\(link.title) ↗", .link) { store.follow(link, row) }.help(link.url) } }
                    }
                    ForEach(Array(ask.options.enumerated()), id: \.offset) { n, option in
                        Choice(option: .init(label: option, detail: ask.note(n)), picked: picks[i] == option, mark: .radio, suggested: n == ask.suggested,
                               asked: asked.contains("\(ask.action) \(option)"), ask: explained ? { store.askAbout("\(ask.action) \(option)", row) } : nil) { store.pickAsk(option, i, row) }
                    }
                }
            }
            if !picks.isEmpty {
                let what = picks.count < open.count ? "Send \(picks.count) of \(open.count)" : picks.count == 2 ? "Send both" : "Send all"
                SendBar(words: asked.isEmpty ? what : what + ", and ask") { store.sendPicks(row) }
            } else if !asked.isEmpty { SendBar(words: "Ask what that means") { store.sendPicks(row) }
            } else if open.contains(where: { row.asks[$0].options.isEmpty }) {
                Text("Type or hold the mic to answer").font(Ink.font(12)).foregroundStyle(Ink.quiet)
            }
        }
    }
}

private extension AskList {
    func page(_ symbol: String, _ words: String, _ action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol).font(.system(size: 10, weight: .bold)).foregroundStyle(Ink.quiet).frame(width: 24, height: 22).contentShape(Rectangle())
        }.buttonStyle(.plain).help(words).accessibilityLabel(words)
    }
}

private struct NewThreadCard: View {
    @ObservedObject var store: Store
    let phase: Store.Phase
    var body: some View {
        VStack(alignment: .leading, spacing: 9) {
            Text(title).font(Ink.font(15, .bold)).foregroundStyle(.white)
            TalkLine(store: store, voice: store.voice, phase: phase)
            if case .sent = phase, let id = store.started { Quiet("Open") { store.open(id) } }
        }
        .padding(13).frame(width: 400, alignment: .leading)
        .pill(Store.newThread, radius: 18, edge: Ink.teal, width: 2)
    }
    private var title: String {
        switch phase {
        case .sent: return "Started a new thread"
        case .failed: return "New thread not started"
        default: return "New thread"
        }
    }
}

private struct FinishedCard: View {
    @ObservedObject var store: Store
    let row: ThreadRow
    private var phase: Store.Phase? { store.talk?.threadId == row.id ? store.talk?.phase : nil }

    var body: some View {
        if store.look == .bear {
            VStack(alignment: .leading, spacing: 2) {
                CardHead(store: store, row: row, canDismiss: true)
                content.padding(.leading, 35).padding(.trailing, 13).padding(.bottom, 12)
            }
            .frame(width: 424, alignment: .leading)
            .pill(row.id, radius: 16)
            .overlay(alignment: .topLeading) { TitleTag(id: row.id, words: row.fullTitle) }
        } else {
            content.padding(13).frame(width: 400, alignment: .leading)
                .pill(row.id, radius: 18, edge: row.isQuiet ? .white.opacity(0.25) : Ink.sky, width: 2)
        }
    }

    private var content: some View {
        let exchanges = store.fresh(row)
        return VStack(alignment: .leading, spacing: 9) {
            if store.look == .bubbles {
                HStack(alignment: .top, spacing: 7) {
                Button { store.picked = nil } label: {
                    HStack(spacing: 7) {
                        Badge(row: row)
                        Text(row.place.isEmpty || row.place == row.title ? row.title : "\(row.place) · \(row.title)")
                            .font(Ink.font(12, .semibold)).foregroundStyle(Ink.quiet).multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
                    }.contentShape(Rectangle())
                }.buttonStyle(.plain).help("Fold")
                    Spacer(minLength: 0)
                    Dismiss(row: row) { store.dismiss(row) }
                }
            }
            if exchanges.isEmpty, store.look == .bubbles || CardView.plain(row.question) != store.lineWords(row) {
                Text(CardView.plain(row.question)).font(Ink.font(13)).foregroundStyle(.white.opacity(0.92)).fixedSize(horizontal: false, vertical: true)
            } else { Answers(store: store, row: row, exchanges: exchanges) }
            if let reply = exchanges.last?.reply, !reply.next.isEmpty {
                let ticked = store.ticked(row), asked = store.asked(row)
                VStack(alignment: .leading, spacing: 6) {
                    Text(reply.nextIsOne ? "Or pick one" : "Or carry on").font(Ink.font(12, .semibold)).foregroundStyle(Ink.quiet)
                    ForEach(Array(reply.next.enumerated()), id: \.offset) { i, words in
                        Choice(option: .init(label: words, detail: nil), picked: ticked.contains(words), mark: reply.nextIsOne ? .radio : .tick, suggested: reply.nextIsOne && i == reply.nextSuggested,
                               asked: asked.contains(words), ask: { store.askAbout(words, row) }) { store.tick(words, row, one: reply.nextIsOne) }
                    }
                    if !ticked.isEmpty || !asked.isEmpty {
                        SendBar(words: ticked.isEmpty ? "Ask what that means" : (ticked.count == 1 ? "Send" : "Send \(ticked.count)") + (asked.isEmpty ? "" : ", and ask")) { store.sendPicks(row) }
                    }
                }.still(while: phase)
            }
            HStack(alignment: .top, spacing: 12) {
                if store.look == .bubbles {
                    Quiet("Open") { store.open(row.id) }
                    Quiet("Archive") { store.archive(row) }
                }
                TypeLine(store: store, row: row).still(while: phase)
                Mic(id: row.id, live: phase == .listening, size: 30).opacity(micWorks ? 1 : 0.3)
            }
            if let phase { TalkLine(store: store, voice: store.voice, phase: phase) }
            if let why = store.errors[row.id] { Text(why).font(Ink.font(12)).foregroundStyle(Ink.peach).fixedSize(horizontal: false, vertical: true) }
            if store.look == .bear { CardFoot(store: store, row: row) }
        }
    }

    private var micWorks: Bool {
        switch phase {
        case nil, .listening, .failed, .sent: return true
        default: return false
        }
    }
}

private struct Answers: View {
    @ObservedObject var store: Store
    let row: ThreadRow
    let exchanges: [Exchange]

    var body: some View {
        let read = store.alreadyRead(row), showRead = store.readOpen.contains(row.id)
        VStack(alignment: .leading, spacing: 10) {
            if !read.isEmpty {
                Quiet(showRead ? "Hide what you’ve read" : "Show \(read.count) you’ve read") { if showRead { store.readOpen.remove(row.id) } else { store.readOpen.insert(row.id) } }
            }
            ForEach((showRead ? read : []) + exchanges) { e in
                let open = store.isOpen(e, row)
                VStack(alignment: .leading, spacing: 5) {
                    Button { store.toggle(e, row) } label: {
                        HStack(alignment: .firstTextBaseline, spacing: 6) {
                            VStack(alignment: .leading, spacing: 2) {
                                let few = open ? e.asked : Array(e.asked.prefix(2))
                                ForEach(Array(few.enumerated()), id: \.offset) { _, words in
                                    Text("You: \(Exchange.short(words))").font(Ink.font(12, .semibold)).foregroundStyle(Ink.sky).fixedSize(horizontal: false, vertical: true)
                                }
                                if few.count < e.asked.count { Text("and \(e.asked.count - few.count) more message\(e.asked.count - few.count == 1 ? "" : "s")").font(Ink.font(12)).foregroundStyle(Ink.quiet) }
                                if open, e.asked.isEmpty, exchanges.count > 1 { Text("Afterwards").font(Ink.font(12, .semibold)).foregroundStyle(Ink.quiet) }
                                if !open { Text(CardView.plain(exchanges.count == 1 ? row.headline ?? e.gist : e.gist)).font(Ink.font(13, .bold)).foregroundStyle(.white).fixedSize(horizontal: false, vertical: true) }
                            }.multilineTextAlignment(.leading)
                            Spacer(minLength: 0)
                            if exchanges.count > 1 || row.kind != .finished { Image(systemName: open ? "chevron.up" : "chevron.down").font(.system(size: 9, weight: .bold)).foregroundStyle(Ink.quiet) }
                        }.contentShape(Rectangle())
                    }.buttonStyle(.plain).allowsHitTesting(exchanges.count > 1 || row.kind != .finished)
                    if open { answer(e.reply) }
                }
            }
        }
    }

    @ViewBuilder private func answer(_ reply: Reply) -> some View {
        let open = store.isUnfolded(row), blocks = reply.shown(open: open)
        VStack(alignment: .leading, spacing: 6) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { _, b in block(b) }
        }
        .lineLimit(open ? Reply.mostRows : Reply.foldedRows + 3)
        .tint(Ink.sky)
        .environment(\.openURL, OpenURLAction { url in store.follow(AskLink(title: "", url: url.absoluteString.removingPercentEncoding ?? url.absoluteString), row); return .handled })
        if open ? reply.isTooLong : reply.folds {
            Quiet(open ? "Open to read the rest" : "Show more") { if open { store.open(row.id) } else { store.unfold(row) } }
        }
    }

    @ViewBuilder private func block(_ b: Reply.Block) -> some View {
        switch b.look {
        case .text: words(b.text)
        case .heading: words(b.text).fontWeight(.bold)
        case .bullet(let mark):
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(verbatim: mark).font(Ink.font(13)).foregroundStyle(Ink.quiet)
                words(b.text)
            }
        case .picture(let path): ReplyPicture(path: path, caption: CardView.plain(b.text)).id(path)
        case .code:
            Text(verbatim: b.text).font(.system(size: 11, design: .monospaced)).foregroundStyle(.white.opacity(0.92)).fixedSize(horizontal: false, vertical: true)
                .padding(8).frame(maxWidth: .infinity, alignment: .leading).background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Color.white.opacity(0.07)))
        }
    }

    private func words(_ markdown: String) -> some View {
        Text((try? AttributedString(markdown: markdown, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(markdown))
            .font(Ink.font(13)).foregroundStyle(.white.opacity(0.92)).fixedSize(horizontal: false, vertical: true)
    }
}

private struct ApprovalBody: View {
    @ObservedObject var store: Store
    let card: Card
    let approval: Approval
    var body: some View {
        let open = !approval.folds || store.unfolded.contains(card.id)
        ForEach(Array(approval.why.enumerated()), id: \.offset) { _, why in
            Text(verbatim: why).font(Ink.font(12)).foregroundStyle(Ink.quiet).fixedSize(horizontal: false, vertical: true)
        }
        VStack(alignment: .leading, spacing: 2) {
            ForEach(Array((open && !approval.tooLong ? approval.lines : approval.folds ? approval.folded : approval.lines).enumerated()), id: \.offset) { _, line in
                Text(verbatim: line.text.isEmpty ? " " : line.text).font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(Self.colour(line.look)).fixedSize(horizontal: false, vertical: true)
            }
            if approval.tooLong {
                Text("Too long to show here. Open it to read the rest and allow it.").font(Ink.font(12)).foregroundStyle(Ink.peach).padding(.top, 4)
            }
        }
        .padding(9).frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 9, style: .continuous).fill(Color.white.opacity(0.07)))
    }
    private static func colour(_ look: Approval.Line.Look) -> Color {
        switch look {
        case .plain: return .white.opacity(0.92)
        case .added: return Color(red: 0.55, green: 0.88, blue: 0.62)
        case .removed: return Color(red: 1, green: 0.6, blue: 0.58)
        case .label: return Ink.quiet
        }
    }
}

private struct CardAnswers: View {
    @ObservedObject var store: Store
    let row: ThreadRow
    let card: Card

    var body: some View {
        switch card.kind {
        case .approval(let a):
            Flow(spacing: 7) {
                if a.tooLong {
                    Word("Open to read it all", .main) { store.open(row.id) }
                } else if a.folds, !store.unfolded.contains(card.id) {
                    Word("Show all of it", .main) { store.unfold(card) }
                } else {
                    if a.options.contains("allow") { Word("Allow", .main) { store.decide("allow", "Allow", card, row) } }
                    if a.options.contains("allowAlways") { Word("Always allow", .other) { store.decide("allowAlways", "Always allow this in this thread", card, row) }.help("This, and anything like it, for the rest of this thread") }
                }
                if a.options.contains("deny") { Word("Deny", .other) { store.decide("deny", "Deny", card, row) } }
            }
        case .questions(let questions):
            let one = questions.count == 1 && !questions[0].multi
            VStack(alignment: .leading, spacing: 12) {
                ForEach(Array(questions.enumerated()), id: \.offset) { i, q in
                    VStack(alignment: .leading, spacing: 6) {
                        if questions.count > 1 { Text(CardView.plain(q.question)).font(Ink.font(13, .bold)).foregroundStyle(.white).fixedSize(horizontal: false, vertical: true) }
                        ForEach(Array(q.options.enumerated()), id: \.offset) { _, o in
                            Choice(option: o, picked: store.picks[card.id]?[i]?.contains(o.label) == true, mark: q.multi ? .tick : one ? .none : .radio) {
                                if one { store.reply(questions, [0: [o.label]], card, row) } else { store.pick(o.label, i, of: card, multi: q.multi) }
                            }
                        }
                    }
                }
                if !one, let picks = store.picks[card.id], questions.indices.allSatisfy({ picks[$0]?.isEmpty == false }) {
                    Word("Send answer", .main) { store.reply(questions, picks, card, row) }
                }
            }
        case .elsewhere: EmptyView()
        }
    }
}

private extension View {
    /// Dimmed, not removed, while you answer: what's above a mic mustn't move it from under the pointer.
    func still(while phase: Store.Phase?) -> some View {
        let idle: Bool = switch phase { case nil, .failed, .sent: true; default: false }
        return opacity(idle ? 1 : 0.35).allowsHitTesting(idle)
    }
}

private struct Choice: View {
    enum Mark { case none, tick, radio }
    let option: Question.Option, picked: Bool
    var mark = Mark.none, suggested = false, asked = false, ask: (() -> Void)?
    let action: () -> Void

    var body: some View {
        let lit = picked && mark == .none
        HStack(alignment: .top, spacing: 0) {
            Button(action: action) {
                HStack(alignment: .top, spacing: 8) {
                    if mark != .none {
                        Image(systemName: picked ? (mark == .radio ? "largecircle.fill.circle" : "checkmark.circle.fill") : "circle")
                            .font(.system(size: 14, weight: .semibold)).foregroundStyle(picked ? Ink.lavender : Ink.quiet).frame(height: 17)
                    }
                    VStack(alignment: .leading, spacing: 1) {
                        Text(CardView.plain(option.label)).font(Ink.font(13, .bold)).foregroundStyle(lit ? Ink.dark : .white)
                        if let detail = option.detail { Text(CardView.plain(detail)).font(Ink.font(12)).foregroundStyle(lit ? Ink.dark.opacity(0.75) : Ink.quiet) }
                        if suggested { Text("★ Recommended").font(Ink.font(11, .semibold)).foregroundStyle(Ink.lavender) }
                    }
                    .multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
                }
                .padding(.leading, 11).padding(.trailing, ask == nil ? 11 : 4).padding(.vertical, 6).frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }.buttonStyle(.plain)
            if let ask { AskWhat(on: asked, dark: lit, action: ask).padding(.top, 3).padding(.trailing, 5) }
        }
        .background(RoundedRectangle(cornerRadius: 11, style: .continuous).fill(lit ? Ink.lavender : .white.opacity(0.12)))
    }
}

private struct AskWhat: View {
    let on: Bool
    var dark = false
    let action: () -> Void
    var body: some View {
        Button(action: action) {
            Image(systemName: on ? "questionmark.circle.fill" : "questionmark.circle").font(.system(size: 14, weight: .semibold))
                .foregroundStyle(dark ? Ink.dark.opacity(on ? 1 : 0.55) : on ? Ink.sky : Ink.quiet).frame(width: 24, height: 24).contentShape(Rectangle())
        }.buttonStyle(.plain).help("Ask what this means").accessibilityLabel("Ask what this means")
    }
}

/// Says what goes when you press it.
private struct SendBar: View {
    let words: String, action: () -> Void
    var body: some View {
        HStack(spacing: 9) {
            Word(words, .main, action: action)
            Text("or add something below").font(Ink.font(12)).foregroundStyle(Ink.quiet)
        }
    }
}

private struct TypeLine: View {
    @ObservedObject var store: Store
    let row: ThreadRow
    @FocusState private var focused: Bool
    var body: some View {
        TextField("", text: Binding { store.draft(row.id) } set: { store.drafts[row.id] = $0 }, prompt: Text("Type a reply").foregroundColor(Ink.quiet), axis: .vertical)
            .textFieldStyle(.plain).font(Ink.font(13)).foregroundStyle(.white).tint(Ink.lavender).lineLimit(1...8).focused($focused)
            .onKeyPress(.return) { store.sendDraft(row); return .handled }
            .padding(.horizontal, 10).padding(.vertical, 7).frame(maxWidth: .infinity, minHeight: 30, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: 15, style: .continuous).fill(.white.opacity(focused ? 0.16 : 0.09)))
            .shape("type:" + row.id)
            .onChange(of: store.typing) { _, on in if !on { focused = false } }
            .accessibilityLabel("Type a reply to \(row.title)")
    }
}

private struct TalkLine: View {
    @ObservedObject var store: Store
    @ObservedObject var voice: Voice
    let phase: Store.Phase
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            switch phase {
            case .listening: line("waveform", .red, voice.partial.isEmpty ? "Listening. Let go to send." : voice.partial)
            case .transcribing: line("ellipsis", Ink.quiet, voice.partial.isEmpty ? "Writing it down…" : voice.partial)
            case .confirming(let w): 
                line("paperplane.fill", Ink.lavender, w)
                HStack(spacing: 9) {
                    Word("Undo", .other) { store.undo() }
                    Text("Sending in a moment").font(Ink.font(12)).foregroundStyle(Ink.quiet)
                }
            case .sending(let w): line("paperplane.fill", Ink.quiet, w)
            case .sent(let w): line("checkmark.circle.fill", Ink.teal, w)
            case .failed(let why, let words, let canSend):
                if let words { line("quote.opening", Ink.quiet, words) }
                line("exclamationmark.triangle.fill", Ink.peach, why)
                HStack(spacing: 7) {
                    if canSend { Word("Send anyway", .main) { store.sendAnyway() } }
                    Word(words == nil ? "OK" : "Drop it", .other) { store.undo() }
                }
            }
        }
    }
    private func line(_ symbol: String, _ colour: Color, _ words: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 7) {
            Image(systemName: symbol).font(.system(size: 12, weight: .semibold)).foregroundStyle(colour)
            Text(words).font(Ink.font(13)).foregroundStyle(.white.opacity(0.9)).fixedSize(horizontal: false, vertical: true)
        }
    }
}

private struct CalendarRow: View {
    @ObservedObject var store: Store
    @ObservedObject var calendar: CalendarSource

    var body: some View {
        if store.calendarHidden { EmptyView() } else if calendar.access == .granted {
            TimelineView(.periodic(from: .now, by: 20)) { context in
                let day = store.meetings(context.date)
                if let next = day.first, store.showsCalendar(next, now: context.date) { row(next, rest: Array(day.dropFirst()), now: context.date) }
            }
        } else {
            HStack(spacing: 7) {
                icon
                Text("Show your next meeting here").font(Ink.font(13, .bold)).foregroundStyle(.white)
                Word(calendar.access == .denied ? "Open Settings" : "Connect", .join) { calendar.connect() }
                Word("Hide", .quiet) { store.calendarHidden = true }
            }
            .padding(4).pill("calendar")
        }
    }

    private var icon: some View {
        Image(systemName: "calendar").font(.system(size: 11, weight: .semibold)).foregroundStyle(.white)
            .frame(width: 22, height: 22).background(Circle().fill(Color.white.opacity(0.14)))
    }

    private func row(_ m: Meeting, rest: [Meeting], now: Date) -> some View {
        let joins = m.canJoin(now: now)
        let alarm = joins && !calendar.joined.contains(m.id)
        let opens = !rest.isEmpty || m.canDecline
        return VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 7) {
                icon
                RoundedRectangle(cornerRadius: 2).fill(Ink.hex(m.colour)).frame(width: 3, height: 16)
                Text(Meeting.clock(m.start)).font(Ink.font(14, .heavy)).foregroundStyle(.white).fixedSize()
                Text("(\(Meeting.away(m.start.timeIntervalSince(now))))").font(Ink.font(12)).foregroundStyle(Ink.quiet).fixedSize()
                Text(m.title).font(Ink.font(13, .bold)).foregroundStyle(Ink.peach).fixedSize(horizontal: false, vertical: true)
                if joins { Word("Join", .join) { calendar.join(m) } }
                if opens {
                    Button { store.dayOpen.toggle() } label: {
                        Image(systemName: store.dayOpen ? "chevron.up" : "chevron.down").font(.system(size: 10, weight: .bold)).foregroundStyle(Ink.quiet).frame(width: 22, height: 22).contentShape(Rectangle())
                    }.buttonStyle(.plain).help("The rest of today")
                }
                Cross("Not going: take it off Piglet") { store.drop(m) }
            }
            if calendar.declining.contains(m.id), !store.dayOpen { undo(m).padding(.leading, 39).padding(.bottom, 4) }
            if store.dayOpen, opens {
                VStack(alignment: .leading, spacing: 6) {
                    if calendar.declining.contains(m.id) { undo(m) } else if m.canDecline {
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            Text("Until \(Meeting.clock(m.end))").font(Ink.font(12, .semibold)).monospacedDigit().foregroundStyle(Ink.quiet)
                            Word("Decline", .quiet) { calendar.decline(m) }
                        }
                    }
                    ForEach(rest) { e in
                        if calendar.declining.contains(e.id) { undo(e) } else {
                            HStack(alignment: .firstTextBaseline, spacing: 8) {
                                Text(Meeting.clock(e.start)).font(Ink.font(12, .semibold)).monospacedDigit().foregroundStyle(Ink.quiet).frame(width: 58, alignment: .leading)
                                Text(e.title).font(Ink.font(12.5, .semibold)).foregroundStyle(.white.opacity(0.85)).fixedSize(horizontal: false, vertical: true)
                                if e.canDecline { Word("Decline", .quiet) { calendar.decline(e) } }
                            }
                        }
                    }
                }
                .padding(.leading, 39).padding(.top, 2).padding(.bottom, 7)
            }
        }
        .padding(.leading, 4).padding(.trailing, 4).padding(.vertical, 4)
        .pill("calendar", edge: alarm ? Ink.orange : .white.opacity(0.1), width: alarm ? 2 : 1)
    }

    private func undo(_ m: Meeting) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text("Declining \(m.repeats ? "just this " : "")“\(m.title)”").font(Ink.font(12.5, .semibold)).foregroundStyle(Ink.peach).fixedSize(horizontal: false, vertical: true)
            Word("Undo", .other) { calendar.keep(m) }
        }
    }
}

struct Word: View {
    enum Look { case main, other, join, quiet, link }
    let text: String, look: Look, action: () -> Void
    init(_ text: String, _ look: Look, action: @escaping () -> Void) { self.text = text; self.look = look; self.action = action }
    var body: some View {
        Button(action: action) {
            Text(text).font(Ink.font(12.5, .bold)).multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
                .foregroundStyle(look == .main || look == .join ? Ink.dark : .white.opacity(look == .quiet ? 0.6 : 0.9))
                .padding(.horizontal, 12).padding(.vertical, look == .join || look == .quiet ? 3 : 6)
                .background(RoundedRectangle(cornerRadius: 14, style: .continuous).fill(look == .main ? Ink.lavender : look == .join ? Ink.teal : look == .link ? Ink.blue : .white.opacity(look == .quiet ? 0.07 : 0.14)))
                .contentShape(Rectangle())
        }.buttonStyle(.plain)
    }
}

struct Quiet: View {
    let text: String, action: () -> Void
    init(_ text: String, action: @escaping () -> Void) { self.text = text; self.action = action }
    var body: some View {
        Button(action: action) { Text(text).font(Ink.font(12.5, .semibold)).foregroundStyle(Ink.quiet).frame(height: 24).contentShape(Rectangle()) }.buttonStyle(.plain)
    }
}

struct Flow: Layout {
    var spacing: CGFloat
    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize { place(proposal.width ?? 374, subviews).size }
    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        for (view, f) in zip(subviews, place(bounds.width, subviews).frames) {
            view.place(at: CGPoint(x: bounds.minX + f.minX, y: bounds.minY + f.minY), proposal: ProposedViewSize(f.size))
        }
    }
    private func place(_ width: CGFloat, _ views: Subviews) -> (size: CGSize, frames: [CGRect]) {
        var frames: [CGRect] = [], x: CGFloat = 0, y: CGFloat = 0, line: CGFloat = 0, widest: CGFloat = 0
        for v in views {
            var s = v.sizeThatFits(.unspecified)
            if s.width > width { s = v.sizeThatFits(ProposedViewSize(width: width, height: nil)) }
            if x > 0, x + s.width > width { x = 0; y += line + spacing; line = 0 }
            frames.append(CGRect(origin: CGPoint(x: x, y: y), size: s))
            x += s.width + spacing; line = max(line, s.height); widest = max(widest, x - spacing)
        }
        return (CGSize(width: widest, height: y + line), frames)
    }
}
