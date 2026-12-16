//! The Tasks experiment. All views share the project drawer and its revisioned writes.
use crate::app::Threadbear;
use crate::highlights::{tipped, tipped_as};
use crate::project_tasks::{status_icon, TaskMenuAction};
use crate::sidebar::{MenuAction, MenuRow};
use crate::style::{self, px};
use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::component::{h_flex, v_flex, ActiveTheme as _, Sizable as _, WindowExt as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use serde_json::{json, Map};
use std::collections::BTreeSet;
use threadbear_core::inbox::{ago, parse_ms};
use threadbear_core::project_tasks::{ProjectTask, Status};

#[derive(Clone, Debug, Default, PartialEq, Eq)]
enum Filter {
    #[default]
    All,
    NeedsYou,
    Next,
    Backlog,
    Unfiled,
    Project(String),
    Tag(String),
}

impl Workspace {
    pub(crate) fn matches(&self, task: &ProjectTask, status: Status) -> bool {
        self.filter.matches(task, status)
    }
}

impl Filter {
    fn matches(&self, task: &ProjectTask, status: Status) -> bool {
        match self {
            Self::All => true,
            Self::NeedsYou => status == Status::NeedsYou,
            Self::Next => task.workspace_group(status) == "Up next",
            Self::Backlog => task.workspace_group(status) == "Backlog",
            Self::Unfiled => task.memberships().is_empty(),
            Self::Project(id) => task.memberships().contains(id),
            Self::Tag(tag) => task.tags.contains(tag),
        }
    }

    fn label(&self, app: &Threadbear) -> String {
        match self {
            Self::All => "All tasks",
            Self::NeedsYou => "Needs you",
            Self::Next => "Up next",
            Self::Backlog => "Backlog",
            Self::Unfiled => "No project",
            Self::Project(id) => app.project(id).map_or(id.as_str(), |p| &p.title),
            Self::Tag(tag) => tag,
        }
        .to_owned()
    }
}

#[derive(Clone, Copy, Default, PartialEq, Eq)]
enum View {
    #[default]
    List,
    Board,
    Changes,
}

#[derive(Default)]
pub(crate) struct Workspace {
    filter: Filter,
    projects_folded: bool,
    view: View,
    quick: Option<Entity<TaskCapture>>,
    tags: Option<(String, Vec<String>, Entity<InputState>, Subscription)>,
    pub(crate) seen: BTreeSet<String>,
    pub(crate) dismissing: BTreeSet<String>,
    collapsed: BTreeSet<&'static str>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ProjectSort {
    #[default]
    ProjectOrder,
    Updated,
    Open,
    Name,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ProjectFilter {
    #[default]
    All,
    HasTasks,
    Open,
    NeedsYou,
}

#[derive(Default)]
struct ProjectStats {
    total: usize,
    open: usize,
    needs_you: bool,
    latest: Option<i64>,
}

impl ProjectStats {
    fn matches(&self, filter: ProjectFilter) -> bool {
        match filter {
            ProjectFilter::All => true,
            ProjectFilter::HasTasks => self.total > 0,
            ProjectFilter::Open => self.open > 0,
            ProjectFilter::NeedsYou => self.needs_you,
        }
    }
}

impl Threadbear {
    fn task_project_rows(&self) -> Vec<(String, usize)> {
        // Count every membership once, including secondary projects. Keep
        // the current selection accessible even if its last task was closed.
        let mut stats = std::collections::HashMap::new();
        for task in self.tasks.by_project.values().flatten() {
            let needs_you = self.task_status(task) == Status::NeedsYou;
            let updated = task.updated_at.as_deref().and_then(parse_ms);
            for id in task.memberships() {
                let s = stats.entry(id).or_insert_with(ProjectStats::default);
                s.total += 1;
                s.open += usize::from(!task.state.closed());
                s.needs_you |= needs_you;
                s.latest = s.latest.max(updated);
            }
        }
        let filter = self.settings.saved.task_project_filter.unwrap_or_default();
        let sort = self.settings.saved.task_project_sort.unwrap_or_default();
        let empty = ProjectStats::default();
        let mut projects: Vec<_> = self
            .projects
            .list
            .iter()
            .filter(|p| !p.archived)
            .filter_map(|p| {
                let s = stats.get(&p.id).unwrap_or(&empty);
                let selected =
                    matches!(&self.tasks.page.filter, Filter::Project(id) if id == &p.id);
                (selected || s.matches(filter)).then(|| (p.id.clone(), p.title.to_lowercase(), s))
            })
            .collect();
        if sort != ProjectSort::ProjectOrder {
            projects.sort_by(|(_, a, x), (_, b, y)| {
                match sort {
                    ProjectSort::Open => y.open.cmp(&x.open),
                    ProjectSort::Updated => y.latest.cmp(&x.latest),
                    _ => std::cmp::Ordering::Equal,
                }
                .then_with(|| a.cmp(b))
            });
        }
        projects
            .into_iter()
            .map(|(id, _, s)| (id, s.total))
            .collect()
    }

    fn task_project_sort_menu(&self) -> Vec<MenuRow> {
        let selected = self.settings.saved.task_project_sort.unwrap_or_default();
        let mut rows = vec![MenuRow::heading("Sort projects by")];
        for (sort, label, icon) in [
            (ProjectSort::ProjectOrder, "Project order", "folder"),
            (ProjectSort::Updated, "Recent task activity", "clock"),
            (ProjectSort::Open, "Most open tasks", "checklist"),
            (ProjectSort::Name, "Name", "textformat"),
        ] {
            rows.push(
                MenuRow::item(
                    label,
                    icon,
                    MenuAction::ProjectTask(TaskMenuAction::SortProjects(sort)),
                )
                .checked(sort == selected),
            );
        }
        rows
    }

    fn task_project_filter_menu(&self) -> Vec<MenuRow> {
        let selected = self.settings.saved.task_project_filter.unwrap_or_default();
        let mut rows = vec![MenuRow::heading("Show projects")];
        for (filter, label, icon) in [
            (ProjectFilter::All, "All projects", "folder"),
            (ProjectFilter::HasTasks, "With tasks", "checklist"),
            (ProjectFilter::Open, "With open tasks", "circle"),
            (
                ProjectFilter::NeedsYou,
                "With tasks needing you",
                "questionmark.circle",
            ),
        ] {
            rows.push(
                MenuRow::item(
                    label,
                    icon,
                    MenuAction::ProjectTask(TaskMenuAction::FilterProjects(filter)),
                )
                .checked(filter == selected),
            );
        }
        rows
    }

    fn task_project_heading(&mut self, count: usize, cx: &mut Context<Self>) -> AnyElement {
        let p = crate::sidebar::palette(cx);
        let actions = h_flex()
            .flex_none()
            .items_start()
            .gap(px(6.))
            .child(self.render_inbox_menu_button(
                "task-project-filter",
                "line.3.horizontal.decrease",
                "Filter projects in Tasks".into(),
                self.settings.saved.task_project_filter.unwrap_or_default() != ProjectFilter::All,
                Default::default(),
                Self::task_project_filter_menu,
                &p,
                cx,
            ))
            .child(self.render_inbox_menu_button(
                "task-project-sort",
                "arrow.up.arrow.down",
                "Sort projects in Tasks".into(),
                self.settings.saved.task_project_sort.unwrap_or_default()
                    != ProjectSort::ProjectOrder,
                Default::default(),
                Self::task_project_sort_menu,
                &p,
                cx,
            ));
        self.section_heading(
            "task-projects",
            "Projects",
            "folder",
            count,
            self.tasks.page.projects_folded,
            true,
            Some(actions.into_any_element()),
            &p,
            |this, cx| {
                this.tasks.page.projects_folded = !this.tasks.page.projects_folded;
                cx.notify();
            },
            cx,
        )
    }
}

impl Threadbear {
    pub(crate) fn task_workspace_on(&self) -> bool {
        self.tasks.workspace
    }

    pub(crate) fn open_workspace_task(
        &mut self,
        id: &str,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.task_workspace_on() {
            return;
        }
        if let Some(task) = self
            .tasks
            .by_project
            .values()
            .flatten()
            .find(|t| t.id == id)
        {
            let pid = task.project_id.clone();
            self.select_project_task(&pid, Some(id.to_owned()), cx);
        }
    }

    pub(crate) fn render_task_filters(&mut self, cx: &mut Context<Self>) -> AnyElement {
        let projects = self.task_project_rows();
        let project_heading = self.task_project_heading(projects.len(), cx);
        let tasks = self
            .tasks
            .by_project
            .values()
            .flatten()
            .map(|t| (t, self.task_status(t)))
            .collect::<Vec<_>>();
        let tags = tasks
            .iter()
            .flat_map(|(t, _)| t.tags.iter())
            .collect::<BTreeSet<_>>();
        let mut rows = v_flex().w_full().p(px(10.)).gap(px(3.));
        let counted_row = |filter: Filter, icon: &'static str, count: usize| {
            let label = filter.label(self);
            let hover = style::hover_fill(cx);
            let active = filter == self.tasks.page.filter;
            tipped(
                h_flex()
                    .id(SharedString::from(format!("task-filter-{filter:?}")))
                    .w_full()
                    .gap(px(8.))
                    .rounded(px(6.))
                    .px(px(8.))
                    .py(px(6.))
                    .text_size(px(style::size::SIDEBAR_TITLE))
                    .cursor_pointer()
                    .when(active, |el| el.bg(style::sidebar_selected(cx)))
                    .when(!active, |el| el.hover(move |s| s.bg(hover)))
                    .child(if let Filter::Project(id) = &filter {
                        crate::projects::project_icon(self.project(id), &label, 14., cx)
                    } else {
                        crate::icons::symbol(icon)
                            .with_size(px(14.))
                            .text_color(if active {
                                style::link_text(cx)
                            } else {
                                style::secondary_text(cx)
                            })
                            .into_any_element()
                    })
                    .child(div().flex_1().min_w_0().truncate().child(label.clone()))
                    .child(
                        div()
                            .text_size(px(style::size::DETAIL))
                            .text_color(style::secondary_text(cx))
                            .child(count.to_string()),
                    ),
                format!("Show {label} in Tasks"),
            )
            .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                this.tasks.page.filter = filter.clone();
                this.set_mode(crate::shell::SidebarMode::Tasks, cx);
            }))
        };
        let row = |filter: Filter, icon: &'static str| {
            let count = tasks
                .iter()
                .filter(|(task, status)| filter.matches(task, *status))
                .count();
            counted_row(filter, icon, count)
        };
        let heading = |title: &'static str| {
            div()
                .pt(px(14.))
                .px(px(8.))
                .pb(px(4.))
                .text_size(px(style::size::LABEL))
                .text_color(style::secondary_text(cx))
                .font_weight(FontWeight::SEMIBOLD)
                .child(title)
        };
        rows = rows
            .child(row(Filter::All, "checklist"))
            .child(row(Filter::NeedsYou, "questionmark.circle"))
            .child(row(Filter::Next, "arrow.right.circle"))
            .child(row(Filter::Backlog, "tray"))
            .child(row(Filter::Unfiled, "square"))
            .child(project_heading);
        if !self.tasks.page.projects_folded {
            for (id, total) in projects {
                rows = rows.child(counted_row(Filter::Project(id), "folder", total));
            }
        }
        if !tags.is_empty() {
            rows = rows.child(heading("Tags"));
            for tag in tags {
                rows = rows.child(row(Filter::Tag(tag.clone()), "tag"));
            }
        }
        v_flex()
            .size_full()
            .child(
                div()
                    .pt(px(14.))
                    .px(px(18.))
                    .font_weight(FontWeight::SEMIBOLD)
                    .child("Tasks"),
            )
            .child(
                div()
                    .id("task-filter-scroll")
                    .min_h_0()
                    .flex_1()
                    .overflow_y_scroll()
                    .child(rows),
            )
            .into_any_element()
    }

    fn task_projects_label(&self, task: &ProjectTask) -> String {
        if task.memberships().is_empty() {
            return "No project".into();
        }
        task.memberships()
            .iter()
            .map(|id| self.project(id).map_or(id.as_str(), |p| &p.title))
            .collect::<Vec<_>>()
            .join(" + ")
    }

    fn render_workspace_task(
        &self,
        task: &ProjectTask,
        status: Status,
        cx: &Context<Self>,
    ) -> AnyElement {
        let board = self.tasks.page.view == View::Board;
        let changes = self.tasks.page.view == View::Changes;
        let selected = self
            .tasks
            .active_drawer
            .as_ref()
            .is_some_and(|(_, id)| id == &task.id);
        let hover = style::hover_fill(cx);
        let mut secondary = vec![self.task_projects_label(task)];
        if changes {
            secondary.push(task.workspace_group(status).to_owned());
        }
        if !task.tags.is_empty() {
            secondary.push(task.tags.join(", "));
        }
        if let Some(parent) = task
            .parent_id
            .as_deref()
            .and_then(|id| self.task_for(&task.project_id, id))
        {
            secondary.push(format!("Subtask of {}", parent.title));
        } else if let Some(note) = task
            .details
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .and_then(|s| s.lines().next())
        {
            secondary.push(note.chars().take(128).collect());
        }
        let age = task
            .updated_at
            .as_deref()
            .or(task.created_at.as_deref())
            .and_then(parse_ms)
            .map(|when| ago(when, crate::now_ms()))
            .unwrap_or_default();
        let id = task.id.clone();
        let mut line = h_flex()
            .id(SharedString::from(format!("workspace-{id}")))
            .w_full()
            .gap(px(10.))
            .border_color(style::hairline(cx))
            .border_b_1()
            .px(px(9.))
            .py(px(8.))
            .cursor_pointer()
            .when(board, |el| {
                el.rounded(px(7.))
                    .bg(style::chip_fill(cx))
                    .border_1()
                    .items_start()
            })
            .when(selected, |el| el.bg(style::sidebar_selected(cx)))
            .hover(move |s| s.bg(hover))
            .child(status_icon(status, cx))
            .child(
                v_flex()
                    .flex_1()
                    .min_w_0()
                    .gap(px(3.))
                    .child(
                        div()
                            .text_size(px(style::size::WORK))
                            .font_weight(FontWeight::MEDIUM)
                            .when(!board, |el| el.truncate())
                            .child(task.title.clone()),
                    )
                    .child(
                        div()
                            .truncate()
                            .text_size(px(style::size::DETAIL))
                            .text_color(style::secondary_text(cx))
                            .child(secondary.join(" · ")),
                    ),
            );
        if !task.thread_ids.is_empty() {
            line = line.child(
                h_flex()
                    .gap(px(4.))
                    .text_color(style::secondary_text(cx))
                    .text_size(px(style::size::SMALL))
                    .child(crate::icons::symbol("bubble.left").with_size(px(11.)))
                    .child(task.thread_ids.len().to_string()),
            );
        }
        tipped(
            line.child(
                div()
                    .text_size(px(style::size::SMALL))
                    .text_color(style::secondary_text(cx))
                    .child(age),
            ),
            format!("Open task {}", task.title),
        )
        .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
            this.open_workspace_task(&id, window, cx)
        }))
        .into_any_element()
    }

    pub(crate) fn reveal_ready_tasks(&mut self) {
        if self.has_unread_tasks() {
            self.tasks.page.filter = Filter::All;
            self.tasks.page.view = View::List;
        }
    }

    fn render_workspace_header(&self, cx: &Context<Self>) -> AnyElement {
        let hover = style::hover_fill(cx);
        let view = self.tasks.page.view;
        let mut header = h_flex()
            .gap(px(6.))
            .w_full()
            .p(px(14.))
            .border_b_1()
            .border_color(style::hairline(cx))
            .child(
                div()
                    .min_w_0()
                    .flex_1()
                    .truncate()
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(self.tasks.page.filter.label(self)),
            )
            .child(
                tipped(
                    div()
                        .id("new-workspace-task")
                        .rounded(px(6.))
                        .px(px(8.))
                        .py(px(5.))
                        .bg(style::chip_fill(cx))
                        .cursor_pointer()
                        .hover(move |s| s.bg(hover))
                        .text_size(px(style::size::DETAIL))
                        .child(
                            self.shortcut_display(
                                threadbear_core::shortcuts::ShortcutCommand::NewTask,
                            )
                            .map_or_else(|| "+ New task".to_owned(), |key| format!("+  {key}")),
                        ),
                    "New task from anywhere",
                )
                .on_click(cx.listener(|this, _: &ClickEvent, window, cx| {
                    this.open_task_capture(window, cx)
                })),
            );
        for (name, mode, tip) in [
            ("List", View::List, "Group tasks by status"),
            ("Board", View::Board, "Show task columns"),
            (
                "Changes",
                View::Changes,
                "Show recently changed tasks first",
            ),
        ] {
            header = header.child(
                tipped(
                    div()
                        .id(name)
                        .rounded(px(6.))
                        .px(px(8.))
                        .py(px(5.))
                        .cursor_pointer()
                        .text_size(px(style::size::LABEL))
                        .when(mode == view, |el| el.bg(style::sidebar_selected(cx)))
                        .when(mode != view, |el| {
                            el.text_color(style::secondary_text(cx))
                                .hover(move |s| s.bg(hover))
                        })
                        .child(name),
                    tip,
                )
                .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                    this.tasks.page.view = mode;
                    cx.notify();
                })),
            );
        }
        header.into_any_element()
    }

    pub(crate) fn render_all_tasks(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        if !self.task_workspace_on() {
            return div().into_any_element();
        }
        let view = self.tasks.page.view;
        let header = self.render_workspace_header(cx);
        let app = cx.weak_entity();
        let quick = self
            .tasks
            .page
            .quick
            .get_or_insert_with(|| cx.new(|cx| TaskCapture::new(app, false, window, cx)))
            .clone();
        let ready = self.render_ready_tasks(cx);
        let mut tasks = self
            .tasks
            .by_project
            .values()
            .flatten()
            .map(|t| (t, self.task_status(t)))
            .filter(|(t, s)| self.tasks.page.matches(t, *s) && !self.is_ready_task(t))
            .collect::<Vec<_>>();
        tasks.sort_by(|(a, _), (b, _)| b.updated_at.cmp(&a.updated_at).then(a.id.cmp(&b.id)));
        let board = view == View::Board;
        let mut rows = if board {
            h_flex().items_start().gap(px(14.))
        } else {
            v_flex().w_full()
        };
        if tasks.is_empty() && ready.is_none() {
            rows = rows.child(
                div()
                    .p(px(16.))
                    .text_color(style::secondary_text(cx))
                    .child("No tasks here yet"),
            );
        } else if view == View::Changes {
            rows = rows.child(
                div()
                    .p(px(8.))
                    .font_weight(FontWeight::SEMIBOLD)
                    .child("Recently changed"),
            );
            for (task, status) in tasks {
                rows = rows.child(self.render_workspace_task(task, status, cx));
            }
        } else {
            let order = if board {
                [
                    "Backlog",
                    "To do",
                    "Up next",
                    "In progress",
                    "Needs you",
                    "Waiting",
                    "Done",
                    "Dropped",
                ]
            } else {
                [
                    "Needs you",
                    "In progress",
                    "Waiting",
                    "Up next",
                    "To do",
                    "Backlog",
                    "Done",
                    "Dropped",
                ]
            };
            for name in order {
                let group = tasks
                    .iter()
                    .filter(|(t, s)| t.workspace_group(*s) == name)
                    .collect::<Vec<_>>();
                if group.is_empty() {
                    continue;
                }
                let collapsed = self.tasks.page.collapsed.contains(name);
                let title = tipped(
                    h_flex()
                        .id(name)
                        .gap(px(7.))
                        .cursor_pointer()
                        .py(px(10.))
                        .text_size(px(style::size::LABEL))
                        .child(
                            crate::icons::symbol(if collapsed {
                                "chevron.right"
                            } else {
                                "chevron.down"
                            })
                            .with_size(px(10.)),
                        )
                        .child(div().font_weight(FontWeight::SEMIBOLD).child(name))
                        .child(
                            div()
                                .text_color(style::secondary_text(cx))
                                .child(group.len().to_string()),
                        ),
                    format!("{} {name} tasks", if collapsed { "Show" } else { "Hide" }),
                )
                .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                    if !this.tasks.page.collapsed.remove(name) {
                        this.tasks.page.collapsed.insert(name);
                    }
                    cx.notify();
                }));
                let mut section = v_flex()
                    .flex_none()
                    .when(board, |el| el.w(px(272.)).gap(px(6.)))
                    .when(!board, |el| el.w_full())
                    .child(title);
                if !collapsed {
                    for (task, status) in group {
                        section = section.child(self.render_workspace_task(task, *status, cx));
                    }
                }
                rows = rows.child(section);
            }
        }
        v_flex()
            .size_full()
            .bg(cx.theme().background)
            .child(header)
            .child(div().px(px(16.)).pt(px(12.)).child(quick))
            .child(
                div()
                    .id("workspace-list")
                    .min_h_0()
                    .flex_1()
                    .w_full()
                    .overflow_y_scroll()
                    .when(board, |el| el.overflow_x_scroll())
                    .px(px(16.))
                    .pb(px(16.))
                    .children(ready)
                    .child(rows),
            )
            .into_any_element()
    }

    pub(crate) fn render_task_memberships(
        &self,
        task: &ProjectTask,
        cx: &Context<Self>,
    ) -> AnyElement {
        let id = task.id.clone();
        let pid = task.project_id.clone();
        tipped(
            div()
                .id("task-projects")
                .min_w_0()
                .truncate()
                .rounded(px(5.))
                .px(px(7.))
                .py(px(4.))
                .bg(style::chip_fill(cx))
                .text_size(px(style::size::DETAIL))
                .cursor_pointer()
                .child(format!("{}  +", self.task_projects_label(task))),
            "Add or remove projects",
        )
        .on_click(cx.listener(move |this, ev: &ClickEvent, window, cx| {
            let Some(task) = this.task_for(&pid, &id) else {
                return;
            };
            let rows = this
                .projects
                .list
                .iter()
                .filter(|p| !p.archived || task.memberships().contains(&p.id))
                .map(|p| {
                    MenuRow::item(
                        p.title.clone(),
                        if task.memberships().contains(&p.id) {
                            "checkmark"
                        } else {
                            "folder"
                        },
                        MenuAction::ProjectTask(TaskMenuAction::ToggleProject {
                            project_id: pid.clone(),
                            task_id: id.clone(),
                            member: p.id.clone(),
                        }),
                    )
                })
                .collect();
            this.open_menu(None, rows, ev.position(), false, window, cx);
        }))
        .into_any_element()
    }

    pub(crate) fn render_task_tags(
        &mut self,
        task: &ProjectTask,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        if !self
            .tasks
            .page
            .tags
            .as_ref()
            .is_some_and(|(id, tags, _, _)| id == &task.id && tags == &task.tags)
        {
            let input = cx.new(|cx| InputState::new(window, cx).placeholder("Add tags"));
            input.update(cx, |state, cx| {
                state.set_value(task.tags.join(", "), window, cx)
            });
            let pid = task.project_id.clone();
            let id = task.id.clone();
            let sub = cx.subscribe_in(&input, window, move |this, input, event, _, cx| {
                if let InputEvent::PressEnter { .. } = event {
                    let Some(task) = this.task_for(&pid, &id) else {
                        return;
                    };
                    let tags = parse_tags(input.read(cx).value().as_ref());
                    if tags != task.tags {
                        let fields = Map::from_iter([("tags".into(), json!(&tags))]);
                        this.patch_project_task(&task, move |t| t.tags = tags, fields, cx);
                    }
                }
            });
            self.tasks.page.tags = Some((task.id.clone(), task.tags.clone(), input, sub));
        }
        let Some((_, _, input, _)) = self.tasks.page.tags.as_ref() else {
            return div().into_any_element();
        };
        tipped_as(
            div().id("task-tags").min_w_0().flex_1(),
            "Separate tags with commas and press Return to save",
            Role::GenericContainer,
        )
        .child(Input::new(input).small())
        .into_any_element()
    }
}

fn parse_tags(text: &str) -> Vec<String> {
    let mut seen = BTreeSet::new();
    text.split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty() && seen.insert(s.to_lowercase()))
        .map(str::to_owned)
        .collect()
}

/// Both entry points create a task only. A failed write leaves the title and
/// selections intact so they can be corrected or retried.
struct TaskCapture {
    app: WeakEntity<Threadbear>,
    modal: bool,
    details: Option<String>,
    input: Entity<InputState>,
    tags: Entity<InputState>,
    projects: Vec<String>,
    _subs: Vec<Subscription>,
    saving: bool,
    error: Option<String>,
    choosing: bool,
}

impl TaskCapture {
    fn new(
        app: WeakEntity<Threadbear>,
        modal: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let placeholder = if modal {
            "What do you want to come back to?"
        } else {
            "Add a task for later…"
        };
        let input = cx.new(|cx| InputState::new(window, cx).placeholder(placeholder));
        let tags = cx.new(|cx| InputState::new(window, cx).placeholder("Add tags"));
        let subs = [&input, &tags]
            .into_iter()
            .map(|field| {
                cx.subscribe_in(field, window, |this, _, event, window, cx| {
                    if let InputEvent::PressEnter { .. } = event {
                        this.save(window, cx);
                    }
                })
            })
            .collect();
        Self {
            app,
            modal,
            details: None,
            input,
            tags,
            projects: Vec::new(),
            _subs: subs,
            saving: false,
            error: None,
            choosing: false,
        }
    }

    fn save(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let title = self.input.read(cx).value().trim().to_owned();
        if self.saving || title.is_empty() {
            return;
        }
        let Some(app) = self.app.upgrade() else {
            return;
        };
        if !app.read(cx).task_workspace_on() {
            return;
        }
        let mut projects = self.projects.clone();
        let mut tags = parse_tags(self.tags.read(cx).value().as_ref());
        if !self.modal {
            match &app.read(cx).tasks.page.filter {
                Filter::Project(id) => projects.push(id.clone()),
                Filter::Tag(tag) => tags.push(tag.clone()),
                _ => {}
            }
        }
        let mut params = json!({"title":title,"list":"Backlog","projectIds":projects,"tags":tags});
        if let Some(details) = &self.details {
            params["details"] = json!(details);
        }
        let going = crate::call_action(app.read(cx).client.clone(), "tasks.create", params);
        self.saving = true;
        self.error = None;
        cx.notify();
        cx.spawn_in(window, async move |this, cx| {
            let result = going.await;
            this.update_in(cx, |this, window, cx| {
                this.saving = false;
                match result {
                    Ok(value) => {
                        this.input.update(cx, |s, cx| s.set_value("", window, cx));
                        app.update(cx, |app, cx| {
                            if let Ok(task) =
                                serde_json::from_value::<ProjectTask>(value["task"].clone())
                            {
                                app.replace_task_if_newer(task.clone());
                                if !this.modal {
                                    app.tasks.page.collapsed.remove("Backlog");
                                    if !app.tasks.page.filter.matches(&task, app.task_status(&task))
                                    {
                                        app.tasks.page.filter = Filter::All;
                                    }
                                    app.open_workspace_task(&task.id, window, cx);
                                }
                            }
                            app.flash_done("Saved to Backlog", cx);
                            cx.notify();
                        });
                        if this.modal {
                            window.close_dialog(cx);
                        }
                    }
                    Err(error) => this.error = Some(error.message),
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }
}

impl Render for TaskCapture {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let hover = style::hover_fill(cx);
        let mut content = v_flex().w_full().gap(px(10.));
        let title = tipped_as(
            div().id("task-capture-title").min_w_0().flex_1(),
            "Type a task and press Return to save to Backlog",
            Role::GenericContainer,
        )
        .child(Input::new(&self.input).disabled(self.saving));
        let mut line = h_flex().w_full().gap(px(8.));
        if self.modal {
            content = content
                .child(div().font_weight(FontWeight::SEMIBOLD).child("New task"))
                .child(h_flex().w_full().child(title))
                .when_some(self.details.as_ref(), |el, _| {
                    el.child(
                        div()
                            .text_size(px(style::size::DETAIL))
                            .text_color(style::secondary_text(cx))
                            .child("The full suggestion will be saved in the description."),
                    )
                });
            let label = if self.projects.is_empty() {
                "No project".to_owned()
            } else {
                format!("Projects ({})", self.projects.len())
            };
            line = line
                .child(
                    div()
                        .text_size(px(style::size::LABEL))
                        .text_color(style::secondary_text(cx))
                        .child("Backlog"),
                )
                .child(
                    tipped(
                        div()
                            .id("task-capture-project")
                            .rounded(px(6.))
                            .p(px(6.))
                            .bg(style::chip_fill(cx))
                            .cursor_pointer()
                            .text_size(px(style::size::LABEL))
                            .child(label),
                        "Choose projects for this task",
                    )
                    .on_click(cx.listener(|this, _: &ClickEvent, _, cx| {
                        this.choosing = !this.choosing;
                        cx.notify();
                    })),
                )
                .child(
                    tipped_as(
                        div().id("task-capture-tags").min_w_0().flex_1(),
                        "Separate tags with commas",
                        Role::GenericContainer,
                    )
                    .child(Input::new(&self.tags).small().disabled(self.saving)),
                );
        } else {
            line = line.child(title);
        }
        content = content.child(
            line.child(
                tipped(
                    div()
                        .id("task-capture-save")
                        .rounded(px(6.))
                        .px(px(12.))
                        .py(px(6.))
                        .cursor_pointer()
                        .bg(style::sidebar_selected(cx))
                        .hover(move |s| s.bg(hover))
                        .text_size(px(style::size::LABEL))
                        .child(if self.saving {
                            "Saving…"
                        } else if self.modal {
                            "Save task ↵"
                        } else {
                            "Save ↵"
                        }),
                    "Save to Backlog without starting a thread",
                )
                .on_click(cx.listener(|this, _: &ClickEvent, window, cx| this.save(window, cx))),
            ),
        );
        if self.choosing {
            if let Some(app) = self.app.upgrade() {
                let mut choices = v_flex()
                    .id("capture-projects")
                    .max_h(px(200.))
                    .overflow_y_scroll();
                for p in app.read(cx).projects.list.iter().filter(|p| !p.archived) {
                    let id = p.id.clone();
                    let selected = self.projects.contains(&id);
                    choices = choices.child(
                        tipped(
                            div()
                                .id(SharedString::from(format!("capture-{id}")))
                                .cursor_pointer()
                                .p(px(6.))
                                .text_size(px(style::size::LABEL))
                                .hover(move |s| s.bg(hover))
                                .child(format!(
                                    "{}  {}",
                                    if selected { "✓" } else { "+" },
                                    p.title
                                )),
                            format!("Toggle {}", p.title),
                        )
                        .on_click(cx.listener(
                            move |this, _: &ClickEvent, _, cx| {
                                if this.saving {
                                    return;
                                }
                                if selected {
                                    this.projects.retain(|p| p != &id);
                                } else {
                                    this.projects.push(id.clone());
                                }
                                cx.notify();
                            },
                        )),
                    );
                }
                content = content.child(choices);
            }
        }
        content.when_some(self.error.clone(), |el, error| {
            el.child(div().text_color(cx.theme().danger).child(error))
        })
    }
}

// Task titles have an 80 UTF-16 unit limit on the runner. The complete
// suggestion goes into details when it is longer than the editable title.
fn suggestion_title(text: &str) -> String {
    let mut units = 0;
    text.chars()
        .take_while(|c| {
            units += c.len_utf16();
            units <= 80
        })
        .collect::<String>()
        .trim_end()
        .to_string()
}

impl Threadbear {
    pub(crate) fn capture_follow_up(
        &mut self,
        thread_id: &str,
        text: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(thread) = self.threads.get(thread_id).filter(|t| !t.is_remote()) else {
            return;
        };
        let projects = thread
            .projects
            .iter()
            .flatten()
            .filter(|p| self.project(&p.id).is_some_and(|p| !p.archived))
            .map(|p| p.id.clone())
            .take(12)
            .collect();
        self.show_task_capture(text, projects, window, cx);
    }

    pub(crate) fn open_task_capture(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.show_task_capture("", Vec::new(), window, cx);
    }

    fn show_task_capture(
        &mut self,
        text: &str,
        projects: Vec<String>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.task_workspace_on() || window.has_active_dialog(cx) {
            return;
        }
        let app = cx.weak_entity();
        let view = cx.new(|cx| {
            let mut form = TaskCapture::new(app, true, window, cx);
            form.projects = projects;
            if !text.is_empty() {
                let title = suggestion_title(text);
                if text != title {
                    form.details = Some(text.to_owned());
                }
                form.input
                    .update(cx, |input, cx| input.set_value(title, window, cx));
            }
            form
        });
        let input = view.read(cx).input.clone();
        window.open_dialog(cx, move |dialog, _, _| {
            dialog.w(px(540.)).child(view.clone()).footer(div())
        });
        window.defer(cx, move |window, cx| {
            input.update(cx, |s, cx| s.focus(window, cx));
            crate::web_panels::keyboard_to_app(window);
        });
    }

    pub(crate) fn stage_task_thread(
        &mut self,
        task: &ProjectTask,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.new_thread.creating {
            return;
        }
        let composer = self.ensure_new_composer(window, cx);
        if composer.read(cx).holds_anything(cx) {
            self.show_error(
                "There’s an unsent new thread. Send or clear that draft first.".to_owned(),
                cx,
            );
            return;
        }
        let mut words = task.title.clone();
        if let Some(details) = &task.details {
            words.push_str(&format!("\n\n{details}"));
        }
        for child in self
            .storage_tasks_for(&task.project_id)
            .iter()
            .filter(|t| t.parent_id.as_deref() == Some(task.id.as_str()) && !t.state.closed())
        {
            words.push_str(&format!("\n• {}", child.title));
        }
        let project = task
            .memberships()
            .iter()
            .find_map(|id| self.project(id))
            .cloned();
        self.start_thread_about(words, window, cx);
        self.choose_new_thread_runner(None, true, cx);
        self.new_thread.picks.project = project.as_ref().map(|p| p.id.clone());
        self.new_thread.picks.cwd = project.as_ref().and_then(|p| p.folders.first().cloned());
        self.new_thread.task = Some((task.id.clone(), task.title.clone()));
        cx.notify();
    }

    pub(crate) fn link_sent_task(&mut self, id: String, thread_id: &str, cx: &mut Context<Self>) {
        let going = crate::call_action(
            self.client.clone(),
            "tasks.update",
            json!({"taskId":id,"addThread":thread_id,"state":"doing"}),
        );
        cx.spawn(async move |this, cx| {
            let result = going.await;
            this.update(cx, |this, cx| {
                match result {
                    Ok(value) => {
                        if let Ok(task) =
                            serde_json::from_value::<ProjectTask>(value["task"].clone())
                        {
                            this.replace_task_if_newer(task);
                        }
                    }
                    Err(error) => this.show_error(
                        format!(
                            "Started the thread, but couldn’t link the task. {}",
                            error.message
                        ),
                        cx,
                    ),
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }
}

#[cfg(test)]
mod tests {
    use super::{parse_tags, suggestion_title, Filter};
    use serde_json::json;
    use threadbear_core::project_tasks::decode_list;
    use threadbear_core::project_tasks::Status;

    #[test]
    fn a_long_follow_up_respects_the_runner_title_limit() {
        let prefix = "a".repeat(79);
        assert_eq!(suggestion_title(&format!("{prefix}🌱 next")), prefix);
        assert_eq!(suggestion_title("Research 🌱"), "Research 🌱");
    }

    #[test]
    fn filters_use_live_status_and_all_memberships() {
        let tasks = decode_list(&json!([{
            "id":"t","number":1,"projectId":"old","projectIds":["new","also"],
            "title":"Test","state":"todo","tags":["Design"],"list":"Up next"
        }]));
        let task = &tasks[0];
        assert!(Filter::Next.matches(task, Status::Todo));
        assert!(!Filter::Next.matches(task, Status::Doing));
        assert!(Filter::NeedsYou.matches(task, Status::NeedsYou));
        assert!(Filter::Project("also".to_owned()).matches(task, Status::Todo));
        assert!(!Filter::Project("old".to_owned()).matches(task, Status::Todo));
        assert!(Filter::Tag("Design".to_owned()).matches(task, Status::Todo));
        assert!(!Filter::Unfiled.matches(task, Status::Todo));
    }

    #[test]
    fn capture_and_drawer_parse_the_same_tags() {
        assert_eq!(parse_tags(" Design, idea, DESIGN,, "), ["Design", "idea"]);
        assert!(parse_tags(" ,").is_empty());
    }
}
