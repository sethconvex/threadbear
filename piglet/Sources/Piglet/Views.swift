import StripCore
import SwiftUI

enum Ink {
    static let ground = Color(red: 0x16 / 255, green: 0x17 / 255, blue: 0x1B / 255)
    static let orange = Color(red: 0xF0 / 255, green: 0x8A / 255, blue: 0x4B / 255)
    static let peach = Color(red: 0xF6 / 255, green: 0xA8 / 255, blue: 0x78 / 255)
    static let teal = Color(red: 0x2B / 255, green: 0xC0 / 255, blue: 0xA8 / 255)
    static let lavender = Color(red: 0xA5 / 255, green: 0xA5 / 255, blue: 0xFF / 255)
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
        background(GeometryReader { g in Color.clear.preference(key: Shapes.self, value: [id: g.frame(in: .named("strip"))]) })
    }
    func pill(_ id: String, radius: CGFloat = 15, edge: Color = .white.opacity(0.1), width: CGFloat = 1) -> some View {
        background(RoundedRectangle(cornerRadius: radius, style: .continuous).fill(Ink.ground).shadow(color: .black.opacity(0.35), radius: 3, y: 1))
            .overlay(RoundedRectangle(cornerRadius: radius, style: .continuous).strokeBorder(edge, lineWidth: width))
            .shape("hit:" + id)
    }
}

struct StripView: View {
    @ObservedObject var store: Store
    @ObservedObject var calendar: CalendarSource

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            Pill(store: store)
            if !store.collapsed {
                if store.meetingFirst { CalendarRow(store: store, calendar: calendar) }
                ForEach(store.shown) { row in
                    if row.id == store.openId { CardView(store: store, row: row) } else { RowView(store: store, row: row) }
                }
                if store.hiddenCount > 0 {
                    Button { store.open(nil) } label: { Text("\(store.hiddenCount) more in Threadbear").font(Ink.font(12, .semibold)).foregroundStyle(Ink.quiet).padding(.horizontal, 12).frame(height: 26) }
                        .buttonStyle(.plain).pill("more", radius: 13)
                }
                if !store.meetingFirst { CalendarRow(store: store, calendar: calendar) }
            }
            if let flash = store.flash {
                Text(flash).font(Ink.font(12, .semibold)).foregroundStyle(.white.opacity(0.85))
                    .padding(.horizontal, 12).padding(.vertical, 6).pill("flash", radius: 13)
            }
        }
        .padding(8)
        .frame(width: 440, alignment: .leading)
        .fixedSize()
        .coordinateSpace(name: "strip")
        .environment(\.colorScheme, .dark)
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
                if !store.rows.isEmpty {
                    Text("\(store.rows.count)").font(Ink.font(10, .bold)).foregroundStyle(Ink.dark)
                        .padding(.horizontal, 4).frame(minWidth: 15, minHeight: 15).background(Capsule().fill(Ink.orange)).offset(x: 6, y: -4)
                }
            }
            if let words { Text(words).font(Ink.font(12, .semibold)).foregroundStyle(Ink.quiet) }
            if store.working > 0, store.connection == .connected {
                HStack(spacing: 5) {
                    Circle().fill(Ink.teal).frame(width: 7, height: 7)
                    Text("\(store.working) working").font(Ink.font(12, .semibold)).foregroundStyle(.white.opacity(0.75))
                }
            }
        }
        .padding(.leading, 4).padding(.trailing, 12).frame(height: 32)
        .pill("pill", radius: 16).shape("grip")
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(store.rows.count) threads need you, \(store.working) working")
        .accessibilityAction { store.collapsed.toggle() }
    }
    private var words: String? {
        if store.sample { return "Sample threads" }
        switch store.connection {
        case .down(let why): return why
        case .connecting: return "Connecting…"
        case .connected: return store.rows.isEmpty && store.working == 0 ? "All quiet" : nil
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
    var body: some View {
        HStack(spacing: 7) {
            Badge(row: row)
            Button { store.picked = row.id } label: {
                Text(row.title).font(Ink.font(13, .bold)).foregroundStyle(.white).multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
            }.buttonStyle(.plain)
            if row.canTalk { Mic(id: row.id, live: false) } else { Word("Open", .quiet) { store.open(row.id) } }
        }
        .padding(.leading, 4).padding(.trailing, 4).padding(.vertical, 4).pill(row.id)
    }
}

private struct CardView: View {
    @ObservedObject var store: Store
    let row: ThreadRow
    private var phase: Store.Phase? { store.talk?.threadId == row.id ? store.talk?.phase : nil }

    private var micWorks: Bool {
        switch phase {
        case nil, .listening, .failed, .sent: return true
        default: return false
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 9) {
            HStack(spacing: 7) {
                Badge(row: row)
                Text(row.place.isEmpty || row.place == row.title ? row.title : "\(row.place) · \(row.title)")
                    .font(Ink.font(12, .semibold)).foregroundStyle(Ink.quiet).fixedSize(horizontal: false, vertical: true)
            }
            Text(Self.plain(row.question)).font(Ink.font(15, .bold)).foregroundStyle(.white)
                .lineSpacing(1).fixedSize(horizontal: false, vertical: true)
            if row.openAsks.count > 1 {
                Text("And \(row.openAsks.count - 1) more question\(row.openAsks.count > 2 ? "s" : "")").font(Ink.font(12)).foregroundStyle(Ink.quiet)
            }
            if let phase { TalkLine(store: store, voice: store.voice, phase: phase) } else { answers }
            if let why = store.errors[row.id] {
                Text(why).font(Ink.font(12)).foregroundStyle(Ink.peach).fixedSize(horizontal: false, vertical: true)
            }
            HStack(spacing: 16) {
                if phase != nil || !row.tapOptions.isEmpty { Quiet("Open") { store.open(row.id) } }
                Quiet("Later") { store.later(row) }
                Quiet("Archive") { store.archive(row) }
                Spacer(minLength: 0)
                if row.canTalk, micWorks { Mic(id: row.id, live: phase == .listening, size: 30) }
            }
        }
        .padding(13).frame(width: 400, alignment: .leading)
        .pill(row.id, radius: 18, edge: Ink.orange, width: 2)
    }

    @ViewBuilder private var answers: some View {
        if !row.tapOptions.isEmpty {
            Flow(spacing: 7) {
                ForEach(Array(row.tapOptions.enumerated()), id: \.offset) { i, option in
                    Word(Self.plain(option), i == (row.openAsks.first?.suggested ?? 0) ? .main : .other) { store.tap(option, row) }
                }
            }
        } else {
            Word(row.kind == .review ? "Compare them" : row.canTalk ? "Open to reply" : "Open to answer", .main) { store.open(row.id) }
        }
    }

    static func plain(_ markdown: String) -> String {
        (try? AttributedString(markdown: markdown, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))).map { String($0.characters) } ?? markdown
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
                let day = Meeting.today(calendar.meetings, now: context.date, dayEnd: Calendar.current.startOfDay(for: context.date).addingTimeInterval(86_400))
                if let next = day.first { row(next, rest: Array(day.dropFirst()), now: context.date) }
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
        return VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 7) {
                icon
                RoundedRectangle(cornerRadius: 2).fill(Ink.hex(m.colour)).frame(width: 3, height: 16)
                Text(Meeting.clock(m.start)).font(Ink.font(14, .heavy)).foregroundStyle(.white).fixedSize()
                Text("(\(Meeting.away(m.start.timeIntervalSince(now))))").font(Ink.font(12)).foregroundStyle(Ink.quiet).fixedSize()
                Text(m.title).font(Ink.font(13, .bold)).foregroundStyle(Ink.peach).fixedSize(horizontal: false, vertical: true)
                if joins { Word("Join", .join) { calendar.join(m) } }
                if !rest.isEmpty {
                    Button { store.dayOpen.toggle() } label: {
                        Image(systemName: store.dayOpen ? "chevron.up" : "chevron.down").font(.system(size: 10, weight: .bold)).foregroundStyle(Ink.quiet).frame(width: 22, height: 22).contentShape(Rectangle())
                    }.buttonStyle(.plain).help("The rest of today")
                }
            }
            if store.dayOpen {
                VStack(alignment: .leading, spacing: 6) { ForEach(rest) { e in
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text(Meeting.clock(e.start)).font(Ink.font(12, .semibold)).monospacedDigit().foregroundStyle(Ink.quiet).frame(width: 58, alignment: .leading)
                        Text(e.title).font(Ink.font(12.5, .semibold)).foregroundStyle(.white.opacity(0.85)).fixedSize(horizontal: false, vertical: true)
                    }
                } }
                .padding(.leading, 39).padding(.top, 2).padding(.bottom, 7)
            }
        }
        .padding(.leading, 4).padding(.trailing, joins || !rest.isEmpty ? 4 : 12).padding(.vertical, 4)
        .pill("calendar", edge: alarm ? Ink.orange : .white.opacity(0.1), width: alarm ? 2 : 1)
    }
}

private struct Word: View {
    enum Look { case main, other, join, quiet }
    let text: String, look: Look, action: () -> Void
    init(_ text: String, _ look: Look, action: @escaping () -> Void) { self.text = text; self.look = look; self.action = action }
    var body: some View {
        Button(action: action) {
            Text(text).font(Ink.font(12.5, .bold)).multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
                .foregroundStyle(look == .main || look == .join ? Ink.dark : .white.opacity(look == .quiet ? 0.6 : 0.9))
                .padding(.horizontal, 12).padding(.vertical, look == .main || look == .other ? 6 : 3)
                .background(RoundedRectangle(cornerRadius: 14, style: .continuous).fill(look == .main ? Ink.lavender : look == .join ? Ink.teal : .white.opacity(look == .quiet ? 0.07 : 0.14)))
                .contentShape(Rectangle())
        }.buttonStyle(.plain)
    }
}

private struct Quiet: View {
    let text: String, action: () -> Void
    init(_ text: String, action: @escaping () -> Void) { self.text = text; self.action = action }
    var body: some View {
        Button(action: action) { Text(text).font(Ink.font(12.5, .semibold)).foregroundStyle(Ink.quiet).frame(height: 24).contentShape(Rectangle()) }.buttonStyle(.plain)
    }
}

private struct Flow: Layout {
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
