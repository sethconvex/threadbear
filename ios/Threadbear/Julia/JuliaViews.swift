import SwiftUI

// JULIA'S THREADS IN THE INBOX (JuliaClient.swift says where they come from). A Julia heading under
// the Inbox lists every session that is waiting on him, working or has just answered, as Folio's
// agent list does; a tap opens the session with its turns, the question it is stopped on with
// Yes or its menu's options as buttons, and a box that types a reply into its terminal on the Mac.

@Observable
@MainActor
final class JuliaModel {
    private(set) var sessions: [JuliaSession] = []
    private(set) var loaded = false
    private(set) var problem: String?

    /// The sessions shown under the heading: everything that isn't idle.
    var active: [JuliaSession] { sessions.filter { $0.state != "idle" } }
    var waitingCount: Int { sessions.filter { $0.state == "waiting" }.count }

    func refresh(_ client: JuliaClient) async {
        do {
            sessions = try await client.sessions()
            problem = nil
        } catch {
            if !Task.isCancelled { problem = error.localizedDescription }
        }
        loaded = true
    }

    /// While the inbox is showing: every 15 seconds.
    func follow(_ client: JuliaClient) async {
        while !Task.isCancelled {
            await refresh(client)
            try? await Task.sleep(for: .seconds(15))
        }
    }
}

extension QuickAskSettings {
    /// Julia, when Ask points at her deployment and has its token.
    var julia: JuliaClient? {
        guard let cloud = JuliaClient.cloudURL(forAsk: baseURL), let token, !token.isEmpty else { return nil }
        return JuliaClient(cloud: cloud, token: token)
    }
}

enum JuliaState {
    static func label(_ state: String) -> String {
        switch state {
        case "waiting": "Needs you"
        case "working": "Working"
        case "answered": "Answered"
        default: "Quiet"
        }
    }
    static func color(_ state: String) -> Color {
        switch state {
        case "waiting": .orange
        case "working": .accentColor
        case "answered": .green
        default: .secondary
        }
    }
}

/// The heading and its rows, for the inbox List.
struct JuliaSection: View {
    let julia: JuliaModel
    let client: JuliaClient

    var body: some View {
        Section {
            if let problem = julia.problem, julia.sessions.isEmpty {
                Label(problem, systemImage: "exclamationmark.triangle")
                    .font(.subheadline).foregroundStyle(.secondary)
            }
            ForEach(julia.active) { s in
                NavigationLink { JuliaThreadView(client: client, session: s) } label: { JuliaRow(session: s) }
            }
            if julia.loaded, !julia.sessions.isEmpty {
                NavigationLink { JuliaListView(julia: julia, client: client) } label: {
                    Text(julia.active.isEmpty ? "Nothing going on. See all \(julia.sessions.count)" : "See all \(julia.sessions.count)")
                        .font(.subheadline).foregroundStyle(.secondary)
                }
            }
        } header: {
            SectionHeading(title: julia.waitingCount > 0 ? "Julia · \(julia.waitingCount) need you" : "Julia", icon: "brain.head.profile")
        }
    }
}

struct JuliaRow: View {
    let session: JuliaSession

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 6) {
                if session.state == "working" {
                    ProgressView().controlSize(.mini)
                } else {
                    Circle().fill(JuliaState.color(session.state)).frame(width: 7, height: 7)
                }
                Text(session.title).font(.body).lineLimit(1)
                Spacer(minLength: 4)
                Text(session.date, format: .relative(presentation: .numeric, unitsStyle: .narrow))
                    .font(.caption).foregroundStyle(.secondary)
            }
            Text(subtitle).font(.subheadline).foregroundStyle(.secondary).lineLimit(2)
        }
        .padding(.vertical, 2)
        .accessibilityElement(children: .combine)
    }

    private var subtitle: String {
        let place = [session.folder.map { ($0 as NSString).lastPathComponent }, session.machine?.name].compactMap { $0 }.joined(separator: " on ")
        let said = session.lastQuestion.trimmingCharacters(in: .whitespacesAndNewlines)
        return [JuliaState.label(session.state), place.isEmpty ? nil : place, said.isEmpty ? nil : said]
            .compactMap { $0 }.joined(separator: " · ")
    }
}

/// Every session Julia knows, idle ones too.
struct JuliaListView: View {
    let julia: JuliaModel
    let client: JuliaClient

    var body: some View {
        List(julia.sessions) { s in
            NavigationLink { JuliaThreadView(client: client, session: s) } label: { JuliaRow(session: s) }
        }
        .listStyle(.plain)
        .navigationTitle("Julia")
        .navigationBarTitleDisplayMode(.inline)
        .refreshable { await julia.refresh(client) }
    }
}

struct JuliaThreadView: View {
    let client: JuliaClient
    let session: JuliaSession
    @State private var thread: JuliaThread?
    @State private var problem: String?
    @State private var draft = ""
    @State private var sending = false
    @State private var status: String?
    /// The option (or 0 for Yes) being answered, until the next read shows the question gone.
    @State private var answering: Int?

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    header
                    if thread == nil {
                        if let problem { Label(problem, systemImage: "exclamationmark.triangle").foregroundStyle(.orange) }
                        else { ProgressView().frame(maxWidth: .infinity) }
                    }
                    ForEach((thread?.turns ?? []).filter { !$0.injected }) { JuliaTurnView(turn: $0) }
                    if let dialog = thread?.dialog, let prompt = dialog.prompt, !prompt.isEmpty {
                        asking(prompt, dialog)
                    }
                    Color.clear.frame(height: 1).id("end")
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
            }
            .onChange(of: thread?.turns.count) { withAnimation { proxy.scrollTo("end", anchor: .bottom) } }
        }
        .navigationTitle(thread?.title ?? session.title)
        .navigationBarTitleDisplayMode(.inline)
        .safeAreaInset(edge: .bottom, spacing: 0) { composer }
        .task {
            while !Task.isCancelled {
                await load()
                try? await Task.sleep(for: .seconds(4))
            }
        }
    }

    private var header: some View {
        let state = thread?.state ?? session.state
        let place = [thread?.machine?.name ?? session.machine?.name, (thread?.folder ?? session.folder).map { ($0 as NSString).lastPathComponent }]
            .compactMap { $0 }.joined(separator: " · ")
        return VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                Text(JuliaState.label(state)).font(.caption.weight(.semibold)).foregroundStyle(JuliaState.color(state))
                if !place.isEmpty { Text(place).font(.caption).foregroundStyle(.secondary) }
            }
            if let doing = thread?.doing, !doing.isEmpty {
                Label(doing, systemImage: "gearshape.2").font(.subheadline).foregroundStyle(.secondary)
            }
        }
    }

    @ViewBuilder private func asking(_ prompt: String, _ dialog: JuliaDialog) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Label("It's asking", systemImage: "hand.raised").font(.caption.weight(.semibold)).foregroundStyle(.orange)
            Text(prompt).font(.body).textSelection(.enabled)
            if let choose = dialog.choose, let options = choose.options, !options.isEmpty {
                ForEach(options, id: \.n) { o in
                    Button { Task { await answer(choose, choice: o.n, doing: "Answering “\(o.label)”") } } label: {
                        Text(answering == o.n ? "Answering…" : o.label).frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .buttonStyle(.bordered).disabled(answering != nil)
                }
            }
            if let yes = dialog.yes {
                Button { Task { await answer(yes, choice: nil, doing: "Saying yes") } } label: {
                    Text(answering == 0 ? "Saying yes…" : "Yes").frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent).disabled(answering != nil)
            }
            if dialog.choose == nil && dialog.yes == nil {
                Text("Type your answer below.").font(.footnote).foregroundStyle(.secondary)
            }
        }
        .padding(14)
        .background(Color.orange.opacity(0.08), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(Color.orange.opacity(0.4), lineWidth: 1))
    }

    private var composer: some View {
        VStack(alignment: .leading, spacing: 4) {
            if let status { Text(status).font(.caption).foregroundStyle(.secondary) }
            HStack(alignment: .bottom, spacing: 8) {
                TextField("Reply to \(thread?.title ?? session.title)", text: $draft, axis: .vertical)
                    .lineLimit(1...5)
                    .textFieldStyle(.roundedBorder)
                Button { Task { await send() } } label: {
                    Image(systemName: sending ? "ellipsis.circle" : "arrow.up.circle.fill").font(.title2)
                }
                .disabled(sending || draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                .accessibilityLabel("Send")
            }
        }
        .padding(.horizontal, 12).padding(.vertical, 8)
        .background(.bar)
    }

    private func load() async {
        do {
            let t = try await client.thread(session.sessionId)
            thread = t
            problem = t == nil ? "Julia doesn't have this conversation any more." : nil
            if t?.dialog?.prompt == nil { answering = nil }
        } catch {
            if !Task.isCancelled, thread == nil { problem = error.localizedDescription }
        }
    }

    private func send() async {
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        sending = true
        defer { sending = false }
        do {
            let r = try await client.reply(session.sessionId, text: text)
            let mac = thread?.machine?.name ?? "your Mac"
            switch r.status {
            case "sent": status = "Typed into it on \(mac)."; draft = ""
            case "held": status = "\(mac) is asleep. It's typed when it wakes."; draft = ""
            default: status = r.why ?? "Julia couldn't send that."
            }
            await load()
        } catch {
            status = error.localizedDescription
        }
    }

    private func answer(_ target: JuliaAnswerTarget, choice: Int?, doing: String) async {
        answering = choice ?? 0
        do {
            let r = try await client.answer(target, choice: choice)
            let mac = thread?.machine?.name ?? "your Mac"
            if r.id != nil {
                status = r.routed == true ? "\(doing) on \(mac)." : "\(mac) is asleep. It happens when it wakes."
            } else {
                status = "Couldn't answer: \(r.reason ?? "the Mac didn't take it")."
                answering = nil
            }
        } catch {
            status = error.localizedDescription
            answering = nil
        }
    }
}

struct JuliaTurnView: View {
    let turn: JuliaTurn

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if !turn.question.isEmpty {
                Text(turn.question)
                    .padding(.horizontal, 12).padding(.vertical, 8)
                    .background(Color.accentColor.opacity(0.12), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                    .frame(maxWidth: .infinity, alignment: .trailing)
                    .padding(.leading, 40)
            }
            if let a = turn.answer, !a.isEmpty {
                Text(LocalizedStringKey(a))
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
            } else if !turn.done {
                Label("Working on it…", systemImage: "waveform").font(.footnote).foregroundStyle(Color.accentColor)
            }
        }
    }
}
