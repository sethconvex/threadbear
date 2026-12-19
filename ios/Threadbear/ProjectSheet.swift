import SwiftUI
import ThreadbearKit

// A project's State and its tasks and open questions (docs/protocol/projects.md,
// "Tasks"), as the Mac's project page groups them. The phone has no side rail,
// so this is a sheet: from the project in a thread's title, or Projects in the
// bar at the bottom of the Inbox.

extension AppModel {
    var hasProjectTasks: Bool { isFake || (apiVersion ?? 0) >= BackendCompatibility.projectTasksAPIVersion }

    /// What a task's thread is doing, from the rows this phone has.
    func taskThreadLive(_ threadId: String) -> TaskThreadLive? {
        guard let t = (inbox + hibernating + den).first(where: { $0.threadId == threadId }) else { return nil }
        if t.needsYou { return .needsYou }
        return t.isBusy ? .running : nil
    }

    /// The projects to list under Projects: live ones, by name.
    var projectList: [PhoneProject] {
        projects.values.filter { $0.archived != true }.sorted { $0.title.localizedCaseInsensitiveCompare($1.title) == .orderedAscending }
    }
}

/// Which project's sheet is open.
struct ProjectTarget: Identifiable, Hashable {
    var runnerId: String
    var projectId: String
    var id: String { "\(runnerId)/\(projectId)" }
}

struct ProjectSheet: View {
    let target: ProjectTarget
    /// Opens a task's thread; the sheet closes first.
    var openThread: @MainActor (String) -> Void

    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var tasks: [PhoneTask] = []
    @State private var state = ""
    @State private var loaded = false
    /// Ticks sent and not yet in the live list: task id to the state shown.
    @State private var ticking: [String: Bool] = [:]
    @State private var open: Set<TaskStatus> = []

    private var project: PhoneProject? { model.project(target.projectId, runnerId: target.runnerId) ?? model.project(target.projectId, runnerId: "") }

    private var shown: [PhoneTask] {
        tasks.map { t in
            guard let done = ticking[t.id] else { return t }
            var t = t
            t.state = done ? .done : (t.state == .done ? .todo : t.state)
            return t
        }
    }

    var body: some View {
        NavigationStack {
            List {
                if !state.isEmpty {
                    Text(state)
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .listRowSeparator(.hidden)
                }
                let groups = ProjectTasks.grouped(shown, thread: model.taskThreadLive)
                if loaded && groups.isEmpty {
                    Text("No tasks yet.")
                        .foregroundStyle(.secondary)
                        .listRowSeparator(.hidden)
                }
                ForEach(groups, id: \.0) { status, rows in
                    Section {
                        if !status.folded || open.contains(status) {
                            ForEach(rows) { row($0).listRowSeparator(.hidden) }
                        }
                    } header: {
                        heading(status, count: rows.count)
                    }
                }
            }
            .listStyle(.plain)
            .listSectionSpacing(0)
            .environment(\.defaultMinListRowHeight, 36)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .principal) {
                    HStack(spacing: 6) {
                        ProjectIconView(project: project, title: project?.title, size: 22)
                        Text(project?.title ?? "Project").font(.headline).lineLimit(1)
                    }
                    .accessibilityElement(children: .combine)
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") { dismiss() }
                }
            }
            .overlay { if !loaded { ProgressView() } }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .task(id: target) { await follow() }
    }

    private func heading(_ status: TaskStatus, count: Int) -> some View {
        Button {
            if status.folded { if open.contains(status) { open.remove(status) } else { open.insert(status) } }
        } label: {
            HStack(spacing: 4) {
                Text(status.heading)
                if status.folded {
                    Text("· \(count)")
                    Image(systemName: open.contains(status) ? "chevron.down" : "chevron.right").font(.caption2)
                }
                Spacer()
            }
            .font(.footnote.weight(.semibold))
            .foregroundStyle(.secondary)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!status.folded)
        .accessibilityHint(status.folded ? (open.contains(status) ? "Hides these tasks" : "Shows these tasks") : "")
    }

    private func row(_ row: TaskRow) -> some View {
        let t = row.task
        let closed = t.isClosed
        return HStack(spacing: 10) {
            Button { Task { await tick(t) } } label: { circle(row) }
                .buttonStyle(.plain)
                .disabled(ticking[t.id] != nil)
                .accessibilityLabel(closed ? "Open \(t.title) again" : "Tick off \(t.title)")
            Button {
                guard let id = t.threadIds.last else { return }
                dismiss()
                openThread(id)
            } label: {
                HStack(spacing: 6) {
                    Text(t.title)
                        .strikethrough(closed)
                        .foregroundStyle(closed ? .secondary : .primary)
                        .multilineTextAlignment(.leading)
                    Text("#\(t.number)").font(.caption).foregroundStyle(.tertiary)
                    Spacer(minLength: 4)
                    if let tag = t.ownerLabel {
                        Text(tag).font(.caption).foregroundStyle(row.status == .needsYou && t.owner?.kind == "you" ? Look.needsYou : .secondary)
                    }
                    if !t.threadIds.isEmpty {
                        Image(systemName: "chevron.right").font(.caption2).foregroundStyle(.tertiary)
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(t.threadIds.isEmpty)
            .accessibilityHint(t.threadIds.isEmpty ? "" : "Opens its thread")
        }
        .padding(.leading, CGFloat(row.depth) * 22)
        .font(.subheadline)
    }

    @ViewBuilder private func circle(_ row: TaskRow) -> some View {
        let t = row.task
        ZStack {
            if t.isClosed {
                Image(systemName: t.state == .dropped ? "xmark.circle" : "checkmark.circle.fill")
                    .foregroundStyle(.secondary)
            } else if t.type == .question {
                Image(systemName: "questionmark.circle").foregroundStyle(Look.needsYou)
            } else if row.status == .doing {
                Image(systemName: "circle.lefthalf.filled").foregroundStyle(.blue)
            } else if row.status == .waiting {
                Image(systemName: "circle.dashed").foregroundStyle(.yellow)
            } else {
                Image(systemName: "circle").foregroundStyle(.secondary)
            }
        }
        .font(.title3)
        .frame(width: 26, height: 26)
        .contentShape(Rectangle())
    }

    private func follow() async {
        guard let backend = model.backend else { return }
        async let detail: Void = {
            do {
                for try await d in backend.projectDetail(runnerId: target.runnerId, projectId: target.projectId) {
                    state = d?.state ?? ""
                }
            } catch {}
        }()
        do {
            for try await list in backend.projectTasks(runnerId: target.runnerId, projectId: target.projectId) {
                tasks = list
                loaded = true
                // A tick the list now shows is done with.
                ticking = ticking.filter { id, done in list.first { $0.id == id }.map { ($0.state == .done) != done } ?? false }
            }
        } catch {
            loaded = true
            model.report(error)
        }
        _ = await detail
    }

    /// Shown at once; put back with the reason if Convex refuses it.
    private func tick(_ t: PhoneTask) async {
        guard let backend = model.backend, ticking[t.id] == nil else { return }
        let done = !t.isClosed
        ticking[t.id] = done
        do {
            if try await backend.setTaskState(runnerId: target.runnerId, taskId: t.id, rev: t.rev, done: done) == nil {
                ticking[t.id] = nil
                model.report(TransportError.server("That task changed on another device. Here's how it is now."))
            }
        } catch {
            ticking[t.id] = nil
            model.report(error)
        }
    }
}

/// Every live project, each opening its sheet. For a project with no thread
/// in the Inbox.
struct ProjectsList: View {
    var openThread: @MainActor (String) -> Void
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var shown: ProjectTarget?

    var body: some View {
        NavigationStack {
            List(model.projectList) { p in
                Button {
                    shown = ProjectTarget(runnerId: p.runnerId ?? "", projectId: p.id)
                } label: {
                    HStack(spacing: 10) {
                        ProjectIconView(project: p, title: p.title, size: 28)
                        Text(p.title).foregroundStyle(.primary)
                        Spacer()
                        Image(systemName: "chevron.right").font(.caption2).foregroundStyle(.tertiary)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityHint("Shows its State and tasks")
            }
            .listStyle(.plain)
            .navigationTitle("Projects")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) { Button("Done") { dismiss() } }
            }
            .sheet(item: $shown) { target in
                ProjectSheet(target: target) { id in
                    dismiss()
                    openThread(id)
                }
            }
        }
    }
}

// Capture goes directly to Convex. A sleeping runner can still own the task.
// The list is the Mac's Tasks page's (ThreadbearKit's TaskView): newest added
// first, sorted, grouped and narrowed from the one menu in the toolbar, the
// choices kept between launches.
struct TaskWorkspaceSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var selection = ""
    @State private var tasks: [PhoneTask]?
    @State private var newTaskShown = false
    @State private var note = ""
    @State private var unfolded: Set<String> = []
    @AppStorage("taskSort") private var sort = TaskSort.added
    @AppStorage("taskGroup") private var group = TaskGroup.none
    @AppStorage("taskShowClosed") private var showClosed = false
    @AppStorage("taskSubtaskRows") private var subtaskRows = false
    @AppStorage("taskAgentAdded") private var agentAdded = true

    private var runners: [PhoneRunner] { model.runners.filter { $0.taskWorkspace == true } }
    private var runner: PhoneRunner? {
        runners.first { $0.id == selection } ?? runners.first { $0.main == true } ?? runners.first
    }
    private var show: TaskShow { TaskShow(closed: showClosed, subtaskRows: subtaskRows, agentAdded: agentAdded) }
    private var changed: Bool { sort != .added || group != .none || show != TaskShow() }

    var body: some View {
        NavigationStack {
            TimelineView(.periodic(from: .now, by: 30)) { clock in
                List {
                    if let runner {
                        capture(runner, now: clock.date)
                        if let tasks {
                            list(tasks, runner: runner.id, now: clock.date)
                        } else { ProgressView() }
                    } else { Text("Tasks are off.") }
                }
            }
            .navigationTitle("Tasks")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) { viewMenu }
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
            }
            .sheet(isPresented: $newTaskShown) { NewTaskSheet(runnerId: runner?.id) }
            .task(id: runner?.id) {
                tasks = nil
                note = ""
                guard let id = runner?.id, let backend = model.backend else { return }
                do {
                    for try await list in backend.allTasks(runnerId: id) {
                        guard !Task.isCancelled else { return }
                        tasks = list
                    }
                } catch {
                    guard !Task.isCancelled else { return }
                    note = error.localizedDescription
                    tasks = []
                }
            }
        }
    }

    /// Sort, group and which tasks show, in one menu; filled while it's off
    /// the defaults.
    private var viewMenu: some View {
        Menu {
            Picker("Sort by", selection: $sort) {
                ForEach(TaskSort.allCases, id: \.self) { Label($0.title, systemImage: $0.symbol).tag($0) }
            }
            .pickerStyle(.menu)
            Picker("Group by", selection: $group) {
                ForEach(TaskGroup.allCases, id: \.self) { Label($0.title, systemImage: $0.symbol).tag($0) }
            }
            .pickerStyle(.menu)
            Section("Show") {
                Toggle("Done and dropped", isOn: $showClosed)
                Toggle("Subtasks as their own rows", isOn: $subtaskRows)
                Toggle("Tasks agents added", isOn: $agentAdded)
            }
        } label: {
            Image(systemName: changed ? "line.3.horizontal.decrease.circle.fill" : "line.3.horizontal.decrease.circle")
        }
        .accessibilityLabel("Sort and group tasks")
    }

    @ViewBuilder private func capture(_ runner: PhoneRunner, now: Date) -> some View {
        Section {
            if runners.count > 1 {
                Picker("Mac", selection: Binding(get: { runner.id }, set: { selection = $0 })) {
                    ForEach(runners) { Text($0.name).tag($0.id) }
                }
            }
            Button { newTaskShown = true } label: {
                HStack(spacing: 10) {
                    Image(systemName: "plus.circle.fill").font(.title3)
                    Text("New task").foregroundStyle(.secondary)
                    Spacer()
                    Image(systemName: "mic").foregroundStyle(.secondary)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("New task")
            .accessibilityHint("Type or dictate it; the rest is filled in for you")
        } footer: {
            if !note.isEmpty { Text(note) }
            else if !runner.isOnline(at: now) { Text("\(runner.name) offline · You can still save tasks") }
            else if let tasks {
                let c = TaskView.counts(pairs(tasks), now: now)
                Text(["\(c.open) open", c.needsYou > 0 ? "\(c.needsYou) \(c.needsYou == 1 ? "needs" : "need") you" : nil,
                      c.addedThisWeek > 0 ? "\(c.addedThisWeek) added this week" : nil].compactMap { $0 }.joined(separator: " · "))
            }
        }
    }

    private func pairs(_ tasks: [PhoneTask]) -> [TaskView.Pair] {
        tasks.map { ($0, ProjectTasks.status($0, thread: model.taskThreadLive)) }
    }

    @ViewBuilder private func list(_ tasks: [PhoneTask], runner: String, now: Date) -> some View {
        let all = pairs(tasks)
        let lines = TaskView.lines(all, all: all, show: show, sort: sort)
        // A project with no runner on it (an older backend's) still names its tasks.
        let names = model.projectList.filter { $0.runnerId == runner || $0.runnerId == nil }.map { (id: $0.id, title: $0.title) }
        ForEach(TaskView.sections(lines, group: group, projects: names)) { section in
            Section {
                ForEach(TaskView.rows(section.lines, all: all, unfolded: unfolded, show: show, now: now)) { row in
                    switch row {
                    case let .task(line, depth, open, quiet):
                        taskRow(line, depth: depth, open: open, runner: runner, now: now, names: names)
                            .opacity(quiet ? 0.55 : 1)
                    case let .quiet(parent, count, depth, open):
                        Button { flip(TaskView.quietKey(parent.id)) } label: {
                            HStack(spacing: 8) {
                                Image(systemName: open ? "chevron.down" : "chevron.right").font(.caption2)
                                Text("\(count) quiet for over two weeks")
                            }
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                        }
                        .padding(.leading, CGFloat(depth) * 18)
                        .opacity(0.55)
                        .accessibilityLabel("\(open ? "Hide" : "Show") \(count) quiet \(count == 1 ? "subtask" : "subtasks") of \(parent.title)")
                    }
                }
            } header: {
                if !section.title.isEmpty { Text(section.title) }
            }
        }
        let hidden = show.closed ? 0 : all.filter { $0.status == .done || $0.status == .dropped }.count
        if hidden > 0 {
            Button("\(hidden) done or dropped") { showClosed = true }
                .font(.footnote)
                .accessibilityHint("Shows done and dropped tasks")
        }
        if tasks.isEmpty { Text("No tasks yet").foregroundStyle(.secondary) }
    }

    private func flip(_ key: String) {
        if unfolded.remove(key) == nil { unfolded.insert(key) }
    }

    @ViewBuilder private func taskRow(_ line: TaskLine, depth: Int, open: Bool?, runner: String, now: Date, names: [(id: String, title: String)]) -> some View {
        let t = line.task
        HStack(spacing: 8) {
            if let open {
                Button { flip(t.id) } label: {
                    Image(systemName: open ? "chevron.down" : "chevron.right")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.secondary)
                        .frame(width: 16, height: 28)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.borderless)
                .tint(.secondary)
                .accessibilityLabel("\(open ? "Hide" : "Show") subtasks of \(t.title)")
            } else {
                Color.clear.frame(width: 16, height: 1)
            }
            NavigationLink {
                TaskActivityView(runner: runner, task: t)
            } label: {
                HStack(spacing: 8) {
                    StatusMark(status: line.status, task: t)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(t.title)
                            .foregroundStyle(t.isClosed ? .secondary : .primary)
                            .strikethrough(t.isClosed && depth > 0)
                        let second = secondary(line, depth: depth, names: names)
                        if !second.isEmpty {
                            Text(second).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                        }
                    }
                    Spacer(minLength: 4)
                    if let sub = line.subtasks {
                        Label("\(sub.done) of \(sub.total)", systemImage: "arrow.turn.down.right")
                            .labelStyle(.titleAndIcon)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .accessibilityLabel("\(sub.done) of \(sub.total) subtasks done")
                    }
                    Text(TaskView.when(t, sort: sort, now: now))
                        .font(.caption)
                        .foregroundStyle(.tertiary)
                        .monospacedDigit()
                }
            }
        }
        .padding(.leading, CGFloat(depth) * 18)
        .font(.subheadline)
    }

    /// Under the title: its projects and status (or, under its parent, where
    /// it stands and why it was added).
    private func secondary(_ line: TaskLine, depth: Int, names: [(id: String, title: String)]) -> String {
        let t = line.task
        let note = t.details?.split(separator: "\n").first.map { $0.trimmingCharacters(in: .whitespaces) }
        var parts: [String] = []
        if depth > 0 {
            parts.append(TaskView.heading(t, line.status))
            if let note, !note.isEmpty {
                let why = note.hasPrefix("Why:") ? String(note.dropFirst(4)).trimmingCharacters(in: .whitespaces) : note
                parts.append(t.by != nil && t.by != "you" ? "Why: \(why)" : why)
            }
        } else {
            let projects = TaskView.memberships(t).map { id in names.first { $0.id == id }?.title ?? "Archived project" }
            parts.append(projects.isEmpty ? "No project" : projects.joined(separator: ", "))
            if group != .status { parts.append(TaskView.heading(t, line.status)) }
            if let tags = t.tags, !tags.isEmpty { parts.append(tags.joined(separator: ", ")) }
        }
        return parts.joined(separator: " · ")
    }
}

/// A task's status as a small mark, as the project sheet and the Mac draw it.
private struct StatusMark: View {
    let status: TaskStatus
    let task: PhoneTask

    var body: some View {
        Group {
            if task.isClosed {
                Image(systemName: task.state == .dropped ? "xmark.circle" : "checkmark.circle.fill").foregroundStyle(.secondary)
            } else if task.type == .question {
                Image(systemName: "questionmark.circle").foregroundStyle(Look.needsYou)
            } else if status == .needsYou {
                Image(systemName: "circle.fill").foregroundStyle(Look.needsYou)
            } else if status == .doing {
                Image(systemName: "circle.lefthalf.filled").foregroundStyle(.blue)
            } else if status == .waiting {
                Image(systemName: "circle.dashed").foregroundStyle(.yellow)
            } else {
                Image(systemName: "circle").foregroundStyle(.secondary)
            }
        }
        .font(.body)
        .accessibilityHidden(true)
    }
}

private struct TaskActivityView: View {
    @Environment(AppModel.self) private var model
    let runner: String
    let task: PhoneTask
    @State private var page: PhoneActivityPage?
    @State private var comment = ""
    @State private var saving = false
    @State private var failure: String?

    var body: some View {
        List {
            Text(task.title).font(.headline)
            Section("Comment") {
                TextField("Add a comment", text: $comment, axis: .vertical).disabled(saving)
                Button { Task { await post() } } label: {
                    if saving { ProgressView() } else { Text("Post comment") }
                }
                .disabled(saving || comment.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || comment.utf16.count > 2000)
                if comment.utf16.count > 2000 { Text("Keep the comment to 2,000 characters or fewer.") }
                if let failure { Text(failure).foregroundStyle(.red) }
            }
            Section("Recent activity") {
                if let page {
                    if page.items.isEmpty { Text("No activity yet") }
                    ForEach(page.items.reversed()) { item in
                        VStack(alignment: .leading) {
                            let date = try? Date(item.createdAt, strategy: .iso8601.time(includingFractionalSeconds: true))
                            Text(item.by.capitalized + " · " + (date?.formatted() ?? item.createdAt))
                                .font(.caption).foregroundStyle(.secondary)
                            Text(item.body).font(item.kind == "comment" ? .body : .callout)
                        }
                    }
                } else if failure == nil { ProgressView() }
            }
        }
        .navigationTitle("Task")
        .task(id: task.id) {
            guard let backend = model.backend else { return }
            do {
                for try await list in backend.taskActivity(runnerId: runner, taskId: task.id) { page = list }
            } catch { failure = error.localizedDescription }
        }
    }

    private func post() async {
        guard let backend = model.backend, !saving else { return }
        saving = true
        defer { saving = false }
        do {
            try await backend.commentTask(runnerId: runner, taskId: task.id, body: comment)
            comment = ""
            failure = nil
        } catch { failure = error.localizedDescription }
    }
}
