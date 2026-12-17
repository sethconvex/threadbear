import StripCore
import SwiftUI

struct CallCard: View {
    @ObservedObject var store: Store
    @ObservedObject var calls: CallNotes
    @State private var sure = false

    var body: some View {
        switch calls.phase {
        case .none: EmptyView()
        case .asking(let call):
            card("phone.fill", "Take notes on this call?", call.name, Ink.teal) {
                Text(calls.hearsAll ? "It’s written down on this Mac, then a thread makes notes and starts threads for your to-dos. Nobody on the call is told."
                    : "Only your side will be heard until you allow Screen Recording. It records the call’s sound, not your screen.").small()
                Flow(spacing: 7) {
                    Word("Take notes", .main) { calls.yes() }
                    if !calls.hearsAll { Word("Allow Screen Recording", .other) { calls.allowScreen() } }
                    Word("Not this one", .other) { calls.no() }
                }
            }
        case .starting(let call): line("ellipsis", Ink.quiet, "Starting notes: \(call.name)")
        case .recording(_, let since, _) where calls.small:
            Button { calls.small = false } label: {
                HStack(spacing: 7) {
                    Image(systemName: "record.circle.fill").font(.system(size: 12, weight: .semibold)).foregroundStyle(.red)
                    Text("Taking notes").small()
                    Text(since, style: .timer).font(Ink.font(12, .semibold)).monospacedDigit().foregroundStyle(.white.opacity(0.85))
                    Image(systemName: "chevron.down").font(.system(size: 9, weight: .bold)).foregroundStyle(Ink.quiet)
                }.fixedSize().padding(.horizontal, 12).frame(height: 28).contentShape(Rectangle())
            }.buttonStyle(.plain).pill("call", radius: 14).help("Show the call")
        case .recording(let call, let since, let both):
            card("record.circle.fill", call.name, nil, .red, fold: { sure = false; calls.small = true }) {
                HStack(spacing: 6) {
                    Text("Taking notes").small()
                    Text(since, style: .timer).font(Ink.font(12, .semibold)).monospacedDigit().foregroundStyle(.white.opacity(0.85))
                    if !both { Text("· only your side").small() }
                }
                if sure { reallyDelete("Keep going") } else {
                    HStack(spacing: 14) {
                        Word("Stop and start threads", .main) { calls.stop() }
                        Quiet("Throw away") { sure = true }
                    }
                }
            }
        case .writing(let title): line("ellipsis", Ink.quiet, "Writing down “\(title)”")
        case .unsent(_, let title, let why):
            card("exclamationmark.triangle.fill", "No thread yet from “\(title)”", nil, Ink.peach) {
                Text(why).small()
                if sure { reallyDelete("Keep it") } else {
                    HStack(spacing: 14) {
                        Word("Start the thread", .main) { calls.tryAgain() }
                        Quiet("Delete the transcript") { sure = true }
                    }
                }
            }
        case .started(let title, let id):
            card("checkmark.circle.fill", "Started a thread from “\(title)”", nil, Ink.teal) {
                Text("It writes the notes and starts threads for your to-dos.").small()
                HStack(spacing: 14) {
                    if let id { Word("Open", .main) { store.open(id) } }
                    Quiet("OK") { calls.close() }
                }
            }
        case .failed(let why):
            card("exclamationmark.triangle.fill", "No notes from that call", nil, Ink.peach) {
                Text(why).small()
                Quiet("OK") { calls.close() }
            }
        }
    }

    private func reallyDelete(_ keep: String) -> some View {
        HStack(spacing: 7) {
            Word("Delete it for good", .main) { sure = false; calls.throwAway() }
            Word(keep, .other) { sure = false }
        }
    }

    private func line(_ symbol: String, _ colour: Color, _ words: String) -> some View {
        HStack(spacing: 7) {
            Image(systemName: symbol).font(.system(size: 12, weight: .semibold)).foregroundStyle(colour)
            Text(words).font(Ink.font(13, .bold)).foregroundStyle(.white).fixedSize(horizontal: false, vertical: true)
        }
        .padding(.horizontal, 12).padding(.vertical, 7).pill("call")
    }

    private func card(_ symbol: String, _ title: String, _ under: String?, _ edge: Color, fold: (() -> Void)? = nil, @ViewBuilder _ rest: () -> some View) -> some View {
        VStack(alignment: .leading, spacing: 9) {
            HStack(alignment: .firstTextBaseline, spacing: 7) {
                Image(systemName: symbol).font(.system(size: 12, weight: .semibold)).foregroundStyle(edge)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).font(Ink.font(15, .bold)).foregroundStyle(.white).fixedSize(horizontal: false, vertical: true)
                    if let under { Text(under).font(Ink.font(13, .semibold)).foregroundStyle(Ink.peach).fixedSize(horizontal: false, vertical: true) }
                }
                if let fold {
                    Spacer(minLength: 0)
                    Button(action: fold) {
                        Image(systemName: "chevron.up").font(.system(size: 10, weight: .bold)).foregroundStyle(Ink.quiet).frame(width: 26, height: 22).contentShape(Rectangle())
                    }.buttonStyle(.plain).help("Make it small").accessibilityLabel("Make it small")
                }
            }
            rest()
        }
        .padding(13).frame(width: 400, alignment: .leading)
        .pill("call", radius: 18, edge: edge, width: 2)
    }
}

private extension Text {
    func small() -> some View { font(Ink.font(12)).foregroundStyle(Ink.quiet).fixedSize(horizontal: false, vertical: true) }
}
