import SwiftUI
import ThreadbearKit

/// Inbox shortcuts open the existing sheets or push Settings. None stays
/// selected. New sits raised in the middle (Mike picked B, review 5c1119ad,
/// 19 Dec 2026): with Tasks on it's a menu of New thread and New task.
struct InboxActionBar: View {
    @Environment(AppModel.self) private var model
    let settings: () -> Void
    let tasks: () -> Void
    let projects: () -> Void
    let newThread: () -> Void
    let newTask: () -> Void

    var body: some View {
        let tasked = model.runners.filter { $0.taskWorkspace == true }
        let hasTasks = !tasked.isEmpty
        // Open tasks overdue, due today or urgent (API 148) on the runner the
        // Tasks sheet opens on (ProjectSheet.swift): the main Mac, else the first.
        let shown = tasked.first { $0.main == true } ?? tasked.first
        let pressing = shown?.taskBadge?.count ?? 0
        let late = shown?.taskBadge?.tone == "red"
        HStack(spacing: 0) {
            HStack(spacing: 0) {
                shortcut("Settings", symbol: "gearshape", action: settings)
                if hasTasks {
                    shortcut("Tasks", symbol: "checklist", count: pressing, late: late, action: tasks)
                        .accessibilityHint("Your tasks, without starting a thread")
                }
            }
            .frame(maxWidth: .infinity)
            NewButton(hasTasks: hasTasks, newThread: newThread, newTask: newTask)
                .padding(.horizontal, 6)
            HStack(spacing: 0) {
                if model.hasProjectTasks {
                    shortcut("Projects", symbol: "square.stack", action: projects)
                        .accessibilityHint("Each project's State and tasks")
                }
            }
            .frame(maxWidth: .infinity)
        }
        .frame(maxWidth: 380)
        .padding(5)
        .modifier(InboxBarBackground())
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
    }

    private func shortcut(_ title: String, symbol: String, count: Int = 0, late: Bool = false, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            VStack(spacing: 3) {
                Image(systemName: symbol)
                    .font(.title2)
                    .frame(height: 26)
                    .overlay(alignment: .topTrailing) {
                        // The Tasks count: red when a task is overdue, else amber.
                        if count > 0 {
                            Text(count > 99 ? "99+" : "\(count)")
                                .font(.caption2.weight(.semibold))
                                .monospacedDigit()
                                .foregroundStyle(late ? Color.white : Color.black)
                                .padding(.horizontal, 5)
                                .frame(minWidth: 18, minHeight: 18)
                                .background(late ? Color.red : Color.orange, in: Capsule())
                                .offset(x: 10, y: -6)
                                .accessibilityHidden(true)
                        }
                    }
                Text(title)
                    .font(.caption2.weight(.medium))
                    .lineLimit(1)
                    .minimumScaleFactor(0.75)
            }
            .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
            .frame(maxWidth: .infinity, minHeight: 52)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(title)
        .accessibilityValue(count > 0 ? "\(count) overdue, due today or urgent" : "")
        .accessibilityShowsLargeContentViewer { Label(title, systemImage: symbol) }
    }
}

private struct InboxBarBackground: ViewModifier {
    @ViewBuilder func body(content: Content) -> some View {
        if #available(iOS 26, *) {
            content.glassEffect(.regular, in: Capsule())
        } else {
            content
                .background(.regularMaterial, in: Capsule())
                .shadow(color: .black.opacity(0.14), radius: 10, y: 3)
        }
    }
}

/// A fixed field above the list so pulling down still reveals the bear.
/// Keep Cancel available after dismissing the keyboard with a query.
struct InboxSearchField: View {
    @Binding var query: String
    @FocusState.Binding var focused: Bool

    var body: some View {
        HStack(spacing: 8) {
            HStack(spacing: 8) {
                Image(systemName: "magnifyingglass")
                    .accessibilityHidden(true)
                TextField("Search", text: $query)
                    .focused($focused)
                    .accessibilityAddTraits(.isSearchField)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .submitLabel(.search)
                    .onSubmit { focused = false }
                if !query.isEmpty {
                    Button {
                        query = ""
                        focused = true
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .foregroundStyle(.secondary)
                            .frame(width: 44, height: 44)
                            .contentShape(Rectangle())
                    }
                    .accessibilityLabel("Clear search")
                }
            }
            .padding(.leading, 16)
            .padding(.trailing, query.isEmpty ? 16 : 0)
            .frame(minHeight: 48)
            .contentShape(Capsule())
            .onTapGesture { focused = true }
            .modifier(InboxBarBackground())
            if focused || !query.isEmpty {
                Button {
                    focused = false
                    query = ""
                } label: {
                    Image(systemName: "xmark")
                        .frame(width: 48, height: 48)
                        .contentShape(Circle())
                }
                .accessibilityLabel("Cancel search")
                .modifier(InboxBarBackground())
            }
        }
        .buttonStyle(.plain)
        .padding(.horizontal, 20)
        .padding(.vertical, 6)
    }
}

/// The big New in the middle of the bar, standing up out of it. A menu of New
/// thread and New task when this Mac has Tasks on, else New thread at once.
private struct NewButton: View {
    let hasTasks: Bool
    let newThread: () -> Void
    let newTask: () -> Void

    var body: some View {
        Group {
            if hasTasks {
                Menu {
                    Button("New thread", systemImage: "square.and.pencil", action: newThread)
                    Button("New task", systemImage: "checklist", action: newTask)
                } label: { face }
                .menuOrder(.fixed)
                .accessibilityHint("Start a thread or save a task")
            } else {
                Button(action: newThread) { face }
                    .accessibilityHint("Start a thread")
            }
        }
        .buttonStyle(.plain)
        .accessibilityLabel("New")
        .accessibilityShowsLargeContentViewer { Label("New", systemImage: "plus") }
    }

    private var face: some View {
        VStack(spacing: 0) {
            Image(systemName: "plus")
                .font(.system(size: 24, weight: .semibold))
            Text("New")
                .font(.caption.weight(.bold))
        }
        .foregroundStyle(.white)
        .frame(width: 68, height: 68)
        .background(Color.accentColor, in: Circle())
        .overlay(Circle().strokeBorder(Color(.systemBackground), lineWidth: 4))
        .shadow(color: Color.accentColor.opacity(0.45), radius: 10, y: 4)
        .dynamicTypeSize(...DynamicTypeSize.xxLarge)
        // Stands up out of the bar, which keeps its own height.
        .padding(.vertical, -14)
        .offset(y: -12)
        .contentShape(Circle())
    }
}
