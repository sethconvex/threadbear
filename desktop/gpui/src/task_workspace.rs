//! The Tasks experiment. All views share the project drawer and its revisioned writes.
mod calendar;
mod list;

use crate::app::Threadbear;
use crate::highlights::{tipped, tipped_as};
use crate::project_tasks::{status_or_filling, TaskMenuAction};
use crate::section_drag::{DragSurface, HeadingDrag};
use crate::sidebar::{MenuAction, MenuRow};
use crate::style::{self, px};
use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::component::{h_flex, v_flex, ActiveTheme as _, Sizable as _, WindowExt as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use serde_json::{json, Map};
use std::collections::BTreeSet;
use threadbear_core::inbox::parse_ms;
use threadbear_core::project_tasks::{ProjectTask, Status};
use threadbear_core::task_badge::Rules as BadgeRules;
use threadbear_core::task_calendar::TaskLayout;
use threadbear_core::task_view::{self, Counts, Line, Row, Show, TaskGroup, TaskSort};

/// A switch in the Tasks page's filter menu.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Shown {
    Closed,
    SubtaskRows,
    AgentAdded,
}

/// The board's columns, left to right.
const BOARD_ORDER: [&str; 8] = [
    "Backlog",
    "To do",
    "Up next",
    "In progress",
    "Needs you",
    "Waiting",
    "Done",
    "Dropped",
];

const TASKS_MORE: &str = "Save work for later and see what your threads are doing about it. Saving a task never starts a thread.";

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) enum Filter {
    #[default]
    All,
    NeedsYou,
    /// What the Tasks button's badge counts (`task_badge::Rules`).
    Pressing,
    Next,
    Backlog,
    Unfiled,
    Project(String),
    Tag(String),
}

impl Workspace {
    pub(crate) fn matches(
        &self,
        task: &ProjectTask,
        status: Status,
        pressing: &BadgeRules,
    ) -> bool {
        self.filter.matches(task, status, pressing)
    }
}

impl Filter {
    pub(crate) fn matches(
        &self,
        task: &ProjectTask,
        status: Status,
        pressing: &BadgeRules,
    ) -> bool {
        match self {
            Self::All => true,
            Self::NeedsYou => status == Status::NeedsYou,
            Self::Pressing => {
                pressing.matches(task, status, threadbear_core::task_capture::today())
            }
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
            Self::Pressing => "Pressing",
            Self::Next => "Up next",
            Self::Backlog => "Backlog",
            Self::Unfiled => "No project",
            Self::Project(id) => app.project(id).map_or(id.as_str(), |p| &p.title),
            Self::Tag(tag) => tag,
        }
        .to_owned()
    }
}

#[derive(Default)]
pub(crate) struct Workspace {
    pub(crate) filter: Filter,
    projects_folded: bool,
    tags_folded: bool,
    /// The month the calendar shows, as its first day. None is this month.
    month: Option<threadbear_core::task_capture::NaiveDate>,
    /// The calendar's tasks with no due date, and those due before the
    /// month, opened over it.
    undated_open: bool,
    earlier_open: bool,
    quick: Option<Entity<crate::task_capture::TaskCapture>>,
    tags: Option<(String, Vec<String>, Entity<InputState>, Subscription)>,
    pub(crate) seen: BTreeSet<String>,
    pub(crate) dismissing: BTreeSet<String>,
    /// The headings folded away, by section key ("status:Backlog").
    pub(crate) collapsed: BTreeSet<String>,
    /// The tasks whose subtasks are unfolded, by id, and the quiet lines
    /// opened (`task_view::quiet_key`). Folded again when the app restarts.
    unfolded: BTreeSet<String>,
}

/// Where a row sits in the folds: how deep, whether its subtasks are
/// unfolded (`None` with none, or in columns), and whether it is one of the
/// quiet ones.
#[derive(Clone, Copy, Default)]
struct Fold {
    depth: usize,
    open: Option<bool>,
    quiet: bool,
    /// The list, where every row keeps a place for the fold arrow.
    list: bool,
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
    needs_you: usize,
    latest: Option<i64>,
}

impl ProjectStats {
    fn matches(&self, filter: ProjectFilter) -> bool {
        match filter {
            ProjectFilter::All => true,
            ProjectFilter::HasTasks => self.total > 0,
            ProjectFilter::Open => self.open > 0,
            ProjectFilter::NeedsYou => self.needs_you > 0,
        }
    }

    /// The number beside a project row: the tasks the filter is about, as
    /// the list beside it counts them (open ones, until done ones show).
    fn count(&self, filter: ProjectFilter, closed: bool) -> usize {
        match filter {
            ProjectFilter::All | ProjectFilter::HasTasks if closed => self.total,
            ProjectFilter::All | ProjectFilter::HasTasks | ProjectFilter::Open => self.open,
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
                s.needs_you += usize::from(needs_you);
                s.latest = s.latest.max(updated);
            }
        }
        let filter = self.settings.saved.task_project_filter.unwrap_or_default();
        let sort = self.settings.saved.task_project_sort.unwrap_or_default();
        let closed = self.task_show().closed;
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
            .map(|(id, _, s)| (id, s.count(filter, closed)))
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

    /// The Projects heading, with its filter and sort buttons (hidden while
    /// a heading is being dragged).
    fn task_project_heading(
        &mut self,
        count: usize,
        drag: Option<HeadingDrag>,
        dragging: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let p = crate::sidebar::palette(cx);
        let actions = (!dragging).then(|| self.task_project_actions(&p, cx));
        self.section_heading_inner(
            "task-projects",
            "Projects",
            "folder",
            count,
            self.tasks.page.projects_folded || dragging,
            true,
            actions,
            drag,
            &p,
            |this, cx| {
                this.tasks.page.projects_folded = !this.tasks.page.projects_folded;
                cx.notify();
            },
            cx,
        )
    }

    fn task_tag_heading(
        &mut self,
        count: usize,
        drag: Option<HeadingDrag>,
        dragging: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let p = crate::sidebar::palette(cx);
        self.section_heading_inner(
            "task-tags",
            "Tags",
            "tag",
            count,
            self.tasks.page.tags_folded || dragging,
            true,
            None,
            drag,
            &p,
            |this, cx| {
                this.tasks.page.tags_folded = !this.tasks.page.tags_folded;
                cx.notify();
            },
            cx,
        )
    }

    /// The Tasks sidebar's sections below its fixed views, in Mike's order:
    /// Projects always, Tags once a task has one.
    pub(crate) fn task_sections_shown(&self) -> Vec<&'static str> {
        let any_tags = self
            .tasks
            .by_project
            .values()
            .flatten()
            .any(|t| !t.tags.is_empty());
        self.settings
            .task_section_order()
            .into_iter()
            .filter(|key| *key != "tags" || any_tags)
            .collect()
    }

    fn task_project_actions(
        &mut self,
        p: &crate::sidebar::Palette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        h_flex()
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
                p,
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
                p,
                cx,
            ))
            .into_any_element()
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
        let tags = self
            .tasks
            .by_project
            .values()
            .flatten()
            .flat_map(|t| t.tags.iter().cloned())
            .collect::<BTreeSet<_>>();
        // Projects and Tags, in the order their headings were dragged into
        // (section_drag.rs). While one is dragged they all fold, and its
        // place is the dashed slot.
        let drag = &self.sidebar.section_drag;
        let dragging = drag.active_on(DragSurface::Tasks);
        let dragged = drag.dragged_key(DragSurface::Tasks);
        let order = drag
            .preview_order(DragSurface::Tasks)
            .unwrap_or_else(|| self.settings.task_section_order());
        let shown = self.task_sections_shown();
        let draggable = shown.len() > 1;
        let p = crate::sidebar::palette(cx);
        let mut headings = Vec::new();
        for key in order.into_iter().filter(|k| shown.contains(k)) {
            let (title, symbol, count) = match key {
                "projects" => ("Projects", "folder", projects.len()),
                _ => ("Tags", "tag", tags.len()),
            };
            let heading_drag = draggable.then_some(HeadingDrag {
                surface: DragSurface::Tasks,
                key,
                title,
                symbol,
                count,
            });
            let heading = if dragged == Some(key) {
                self.render_section_drag_slot(&p)
            } else if key == "projects" {
                self.task_project_heading(count, heading_drag, dragging, cx)
            } else {
                self.task_tag_heading(count, heading_drag, dragging, cx)
            };
            headings.push((key, heading));
        }
        let pressing = self.task_badge_rules();
        let tasks = self
            .tasks
            .by_project
            .values()
            .flatten()
            .map(|t| (t, self.task_status(t)))
            .collect::<Vec<_>>();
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
        let closed = self.task_show().closed;
        let row = |filter: Filter, icon: &'static str| {
            let count = tasks
                .iter()
                .filter(|(task, status)| filter.matches(task, *status, &pressing))
                .filter(|(task, _)| closed || !task.state.closed())
                .count();
            counted_row(filter, icon, count)
        };
        rows = rows
            .child(row(Filter::All, "checklist"))
            .child(row(Filter::NeedsYou, "questionmark.circle"))
            .child(row(Filter::Pressing, "flame"))
            .child(row(Filter::Next, "arrow.right.circle"))
            .child(row(Filter::Backlog, "tray"))
            .child(row(Filter::Unfiled, "square"));
        let mut sections = v_flex()
            .relative()
            .w_full()
            .child(self.sidebar.section_drag.viewport_marker());
        for (key, heading) in headings {
            let mut section = v_flex().w_full().gap(px(3.)).child(heading);
            if dragging {
                // Folded into the compact stack the drag moves through.
            } else if key == "projects" {
                if !self.tasks.page.projects_folded {
                    for (id, total) in &projects {
                        section = section.child(counted_row(
                            Filter::Project(id.clone()),
                            "folder",
                            *total,
                        ));
                    }
                }
            } else if !self.tasks.page.tags_folded {
                for tag in &tags {
                    section = section.child(row(Filter::Tag(tag.clone()), "tag"));
                }
            }
            sections = sections.child(section);
        }
        rows = rows.child(sections);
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

    pub(crate) fn task_projects_label(&self, task: &ProjectTask) -> String {
        if task.memberships().is_empty() {
            return "No project".into();
        }
        task.memberships()
            .iter()
            .map(|id| self.project(id).map_or(id.as_str(), |p| &p.title))
            .collect::<Vec<_>>()
            .join(" + ")
    }

    fn task_show(&self) -> Show {
        let saved = &self.settings.saved;
        Show {
            closed: saved.task_show_closed.unwrap_or(false),
            subtask_rows: saved.task_subtask_rows.unwrap_or(false),
            agent_added: !saved.task_hide_agent_added.unwrap_or(false),
        }
    }

    fn task_sort(&self) -> TaskSort {
        self.settings.saved.task_sort.unwrap_or_default()
    }

    fn task_group(&self) -> TaskGroup {
        self.settings.saved.task_group.unwrap_or_default()
    }

    fn task_layout(&self) -> TaskLayout {
        self.settings.saved.task_layout.unwrap_or_default()
    }

    fn task_layout_menu(&self) -> Vec<MenuRow> {
        let selected = self.task_layout();
        std::iter::once(MenuRow::heading("Lay tasks out as"))
            .chain(TaskLayout::ALL.into_iter().map(|layout| {
                MenuRow::item(
                    layout.title(),
                    layout.symbol(),
                    MenuAction::ProjectTask(TaskMenuAction::LayTasksOut(layout)),
                )
                .checked(layout == selected)
            }))
            .collect()
    }

    fn task_sort_menu(&self) -> Vec<MenuRow> {
        let selected = self.task_sort();
        std::iter::once(MenuRow::heading("Sort tasks by"))
            .chain(TaskSort::ALL.into_iter().map(|sort| {
                MenuRow::item(
                    sort.title(),
                    sort.symbol(),
                    MenuAction::ProjectTask(TaskMenuAction::SortTasks(sort)),
                )
                .checked(sort == selected)
            }))
            .collect()
    }

    fn task_group_menu(&self) -> Vec<MenuRow> {
        let selected = self.task_group();
        std::iter::once(MenuRow::heading("Group tasks by"))
            .chain(TaskGroup::ALL.into_iter().map(|group| {
                MenuRow::item(
                    group.title(),
                    group.symbol(),
                    MenuAction::ProjectTask(TaskMenuAction::GroupTasks(group)),
                )
                .checked(group == selected)
            }))
            .collect()
    }

    fn task_shown_menu(&self) -> Vec<MenuRow> {
        let show = self.task_show();
        let row = |title: &'static str, symbol: &'static str, shown: Shown, on: bool| {
            MenuRow::item(
                title,
                symbol,
                MenuAction::ProjectTask(TaskMenuAction::ToggleShown(shown)),
            )
            .checked(on)
        };
        vec![
            MenuRow::heading("Show"),
            row(
                "Done and dropped",
                "checkmark.circle.fill",
                Shown::Closed,
                show.closed,
            ),
            row(
                "Subtasks as their own rows",
                "arrow.turn.down.right",
                Shown::SubtaskRows,
                show.subtask_rows,
            ),
            row(
                "Tasks agents added",
                "sparkle",
                Shown::AgentAdded,
                show.agent_added,
            ),
        ]
    }

    /// One of the small icons beside the add box. Blue once it's off its
    /// default, as the Inbox's sort and group icons brighten.
    fn render_task_tool(
        &self,
        id: &'static str,
        symbol: &'static str,
        tip: String,
        changed: bool,
        cx: &mut Context<Self>,
    ) -> gpui_kit::base::ObservedElement<Stateful<Div>> {
        let hover = style::hover_fill(cx);
        let color = if changed {
            style::link_text(cx)
        } else {
            style::secondary_text(cx)
        };
        tipped(
            div()
                .id(id)
                .relative()
                .flex_none()
                .size(px(28.))
                .rounded(px(6.))
                .flex()
                .items_center()
                .justify_center()
                .cursor_pointer()
                .text_color(color)
                .hover(move |s| s.bg(hover)),
            tip,
        )
        .child(crate::icons::symbol(symbol).with_size(px(15.)))
    }

    /// A tool that opens a menu hung under it.
    fn render_task_menu_tool(
        &self,
        id: &'static str,
        symbol: &'static str,
        tip: String,
        changed: bool,
        rows: fn(&Self) -> Vec<MenuRow>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let placed: std::rc::Rc<std::cell::Cell<Bounds<Pixels>>> = Default::default();
        let anchor = placed.clone();
        self.render_task_tool(id, symbol, tip, changed, cx)
            .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
                let button = anchor.get();
                let at = point(button.left(), button.bottom() + px(6.));
                this.open_menu(None, rows(this), at, false, window, cx);
            }))
            .child(
                canvas(move |bounds, _, _| placed.set(bounds), |_, _, _, _| {})
                    .absolute()
                    .top_0()
                    .left_0()
                    .size_full(),
            )
            .into_any_element()
    }

    /// The icons beside the add box: what shows, the sort, the grouping (the
    /// list's own: columns go by status and the calendar by day), and the
    /// layout.
    fn render_task_tools(&self, cx: &mut Context<Self>) -> AnyElement {
        let (show, sort, group) = (self.task_show(), self.task_sort(), self.task_group());
        let layout = self.task_layout();
        let grouping = (layout == TaskLayout::List).then(|| {
            self.render_task_menu_tool(
                "task-group",
                "rectangle.3.group",
                "Group tasks".into(),
                group != TaskGroup::default(),
                Self::task_group_menu,
                cx,
            )
        });
        h_flex()
            .flex_none()
            .gap(px(2.))
            .child(self.render_task_menu_tool(
                "task-shown",
                "line.3.horizontal.decrease",
                "Choose which tasks show".into(),
                show != Show::default(),
                Self::task_shown_menu,
                cx,
            ))
            .child(self.render_task_menu_tool(
                "task-sort",
                "arrow.up.arrow.down",
                "Sort tasks".into(),
                sort != TaskSort::default(),
                Self::task_sort_menu,
                cx,
            ))
            .children(grouping)
            .child(self.render_task_menu_tool(
                "task-layout",
                layout.symbol(),
                "Lay tasks out as a list, columns or a calendar".into(),
                layout != TaskLayout::default(),
                Self::task_layout_menu,
                cx,
            ))
            .into_any_element()
    }

    fn render_workspace_task(
        &self,
        line: &Line,
        section: &str,
        sort: TaskSort,
        fold: Fold,
        cx: &Context<Self>,
    ) -> AnyElement {
        let (task, status) = (line.task, line.status);
        let board = self.task_layout() == TaskLayout::Columns;
        let selected = self
            .tasks
            .active_drawer
            .as_ref()
            .is_some_and(|(_, id)| id == &task.id);
        let hover = style::hover_fill(cx);
        let title = div()
            .text_size(px(style::size::WORK))
            .font_weight(FontWeight::MEDIUM)
            .when(task.state.closed(), |el| {
                el.text_color(style::secondary_text(cx))
            })
            .when(task.state.closed() && fold.depth > 0, |el| {
                el.line_through()
            })
            // A better title is on its way from the model.
            .when(task.filling("title"), |el| {
                el.text_color(style::faint_text(cx)).italic()
            })
            .child(task.title.clone());
        let content = if board {
            let mut secondary = vec![self.task_projects_label(task)];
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
                .and_then(|s| s.trim().lines().next())
            {
                secondary.push(note.chars().take(128).collect());
            }
            v_flex()
                .flex_1()
                .min_w_0()
                .gap(px(3.))
                .child(title)
                .child(
                    div()
                        .truncate()
                        .text_size(px(style::size::DETAIL))
                        .text_color(style::secondary_text(cx))
                        .child(secondary.join(" · ")),
                )
                .into_any_element()
        } else {
            self.render_list_content(line, title, cx)
        };
        // The list already shows the due date beside the project.
        let time_sort = if !board && sort == TaskSort::Due {
            TaskSort::Added
        } else {
            sort
        };
        let when = task_view::when(task, time_sort, crate::now_ms());
        let id = task.id.clone();
        let (menu_pid, menu_id) = (task.project_id.clone(), task.id.clone());
        let faint = |symbol: &'static str, text: String| {
            h_flex()
                .flex_none()
                .gap(px(4.))
                .text_color(style::secondary_text(cx))
                .text_size(px(style::size::SMALL))
                .child(crate::icons::symbol(symbol).with_size(px(11.)))
                .child(text)
        };
        // The fold arrow, or its place on a row with nothing to unfold.
        let arrow = fold.list.then(|| {
            let slot = div().flex_none().w(px(14.));
            let Some(open) = fold.open else {
                return slot.into_any_element();
            };
            let key = task.id.clone();
            tipped(
                h_flex()
                    .id(SharedString::from(format!(
                        "workspace-fold-{section}-{}-{id}",
                        fold.depth
                    )))
                    .flex_none()
                    .size(px(14.))
                    .justify_center()
                    .rounded(px(4.))
                    .cursor_pointer()
                    .text_color(style::secondary_text(cx))
                    .hover(move |s| s.bg(hover))
                    .child(
                        crate::icons::symbol(if open {
                            "chevron.down"
                        } else {
                            "chevron.right"
                        })
                        .with_size(px(10.)),
                    ),
                format!(
                    "{} subtasks of {}",
                    if open { "Hide" } else { "Show" },
                    task.title
                ),
            )
            .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                cx.stop_propagation();
                if !this.tasks.page.unfolded.remove(&key) {
                    this.tasks.page.unfolded.insert(key.clone());
                }
                cx.notify();
            }))
            .into_any_element()
        });
        let mut row = h_flex()
            .id(SharedString::from(format!(
                "workspace-{section}-{}-{id}",
                fold.depth
            )))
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
            .when(fold.quiet, |el| el.opacity(0.55))
            .when(selected, |el| el.bg(style::sidebar_selected(cx)))
            .hover(move |s| s.bg(hover))
            .children(arrow)
            .when(!board, |row| {
                row.min_h(px(45.))
                    .child(list::render_priority(task.priority, cx))
            })
            .child(tipped_as(
                div()
                    .id("status")
                    .flex_none()
                    .child(status_or_filling(task, status, cx)),
                if task.auto_filling.is_empty() {
                    task.workspace_group(status).to_owned()
                } else {
                    "Filling in from what you wrote".to_owned()
                },
                Role::Image,
            ))
            .child(content);
        let mut end = h_flex()
            .flex_none()
            .gap(px(10.))
            .justify_end()
            .when(!board, |end| {
                let extra = if line.subtasks.is_some() {
                    list::SUBTASK_WIDTH
                } else {
                    0.
                };
                end.min_w(px(56. + extra))
            });
        if let Some((done, total)) = line.subtasks {
            end = end.child(faint("arrow.turn.down.right", format!("{done} of {total}")));
        }
        if !task.thread_ids.is_empty() {
            end = end.child(faint("bubble.left", task.thread_ids.len().to_string()));
        }
        row = row.child(
            end.child(
                div()
                    .flex_none()
                    .text_size(px(style::size::SMALL))
                    .text_color(style::secondary_text(cx))
                    .child(when),
            ),
        );
        // On the calendar, a row drags onto a day to be due then.
        if self.task_layout() == TaskLayout::Calendar {
            row = row.on_drag(self.task_drag_pill(task, status), |drag, _, _, cx| {
                cx.new(|_| drag.clone())
            });
        }
        tipped(row, format!("Open task {}", task.title))
            .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
                this.open_workspace_task(&id, window, cx)
            }))
            .on_mouse_down(
                MouseButton::Right,
                cx.listener(move |this, ev: &MouseDownEvent, window, cx| {
                    this.open_task_row_menu(&menu_pid, &menu_id, ev.position, window, cx);
                }),
            )
            .into_any_element()
    }

    /// The one dim line a task's quiet subtasks sink into: agent subtasks
    /// nobody has touched for two weeks. It never asks for anything.
    fn render_quiet_tasks(
        &self,
        parent: &ProjectTask,
        count: usize,
        open: bool,
        section: &str,
        cx: &Context<Self>,
    ) -> AnyElement {
        let hover = style::hover_fill(cx);
        let key = task_view::quiet_key(&parent.id);
        let subtasks = if count == 1 { "subtask" } else { "subtasks" };
        tipped(
            h_flex()
                .id(SharedString::from(format!(
                    "workspace-quiet-{section}-{}",
                    parent.id
                )))
                .w_full()
                .gap(px(10.))
                .border_color(style::hairline(cx))
                .border_b_1()
                .px(px(9.))
                .py(px(7.))
                .cursor_pointer()
                .opacity(0.55)
                .text_size(px(style::size::DETAIL))
                .text_color(style::secondary_text(cx))
                .hover(move |s| s.bg(hover))
                .child(
                    h_flex().flex_none().size(px(14.)).justify_center().child(
                        crate::icons::symbol(if open {
                            "chevron.down"
                        } else {
                            "chevron.right"
                        })
                        .with_size(px(10.)),
                    ),
                )
                .child(format!("{count} quiet for over two weeks")),
            format!(
                "{} {count} quiet {subtasks} of {}",
                if open { "Hide" } else { "Show" },
                parent.title
            ),
        )
        .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
            if !this.tasks.page.unfolded.remove(&key) {
                this.tasks.page.unfolded.insert(key.clone());
            }
            cx.notify();
        }))
        .into_any_element()
    }

    /// One heading's rows. In the list, each unfolded task's subtasks sit in
    /// a holder under it that has a guide line down its left.
    fn render_folding_tasks(
        &self,
        lines: &[Line],
        all: &[(&ProjectTask, Status)],
        section: &str,
        (sort, show): (TaskSort, Show),
        cx: &Context<Self>,
    ) -> Vec<AnyElement> {
        // Columns hold cards, which don't unfold.
        if self.task_layout() == TaskLayout::Columns {
            let card =
                |line: &Line| self.render_workspace_task(line, section, sort, Fold::default(), cx);
            return lines.iter().map(card).collect();
        }
        // `levels[n]` is what's gathered so far at depth n.
        let mut levels: Vec<Vec<AnyElement>> = vec![Vec::new()];
        let guide = style::hairline(cx);
        let close = |levels: &mut Vec<Vec<AnyElement>>, depth: usize| {
            while levels.len() > depth + 1 {
                let kids = levels.pop().unwrap_or_default();
                // Padding, not a margin: a full-width holder pushed right
                // by one runs past the list's edge.
                let holder = div().w_full().pl(px(15.)).child(
                    v_flex()
                        .w_full()
                        .pl(px(7.))
                        .border_l_1()
                        .border_color(guide)
                        .children(kids),
                );
                if let Some(above) = levels.last_mut() {
                    above.push(holder.into_any_element());
                }
            }
        };
        let unfolded = &self.tasks.page.unfolded;
        for row in task_view::rows(lines, all, unfolded, show, crate::now_ms()) {
            let (depth, element) = match row {
                Row::Task {
                    line,
                    depth,
                    open,
                    quiet,
                } => {
                    let fold = Fold {
                        depth,
                        open,
                        quiet,
                        list: true,
                    };
                    (
                        depth,
                        self.render_workspace_task(&line, section, sort, fold, cx),
                    )
                }
                Row::Quiet {
                    parent,
                    count,
                    depth,
                    open,
                } => (
                    depth,
                    self.render_quiet_tasks(parent, count, open, section, cx),
                ),
            };
            close(&mut levels, depth);
            levels.resize_with(depth + 1, Vec::new);
            levels[depth].push(element);
        }
        close(&mut levels, 0);
        levels.pop().unwrap_or_default()
    }

    pub(crate) fn reveal_ready_tasks(&mut self) {
        if self.has_unread_tasks() {
            self.tasks.page.filter = Filter::All;
        }
    }

    /// The top of the page: the bear, the view's name and its numbers.
    fn render_tasks_band(&mut self, counts: Counts, cx: &mut Context<Self>) -> AnyElement {
        // The picture a home page shows, at six sevenths: 240 by 180.
        let picture = self.render_home_picture(crate::home_page::Art::Tasks, 6. / 7., cx);
        let title = match &self.tasks.page.filter {
            Filter::All => "Tasks".to_owned(),
            filter => filter.label(self),
        };
        let count = |id: &'static str, value: usize, label: &'static str, tip: &'static str| {
            tipped_as(
                h_flex()
                    .id(id)
                    .flex_none()
                    .items_baseline()
                    .gap(px(6.))
                    .rounded(px(9.))
                    .px(px(12.))
                    .py(px(8.))
                    .bg(style::primary_opacity(cx, 0.04)),
                tip,
                Role::GenericContainer,
            )
            .child(
                div()
                    .text_size(px(17.))
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(value.to_string()),
            )
            .child(
                div()
                    .text_size(px(style::size::LABEL))
                    .text_color(style::secondary_text(cx))
                    .child(label),
            )
        };
        h_flex()
            .flex_none()
            .w_full()
            .items_center()
            .gap(px(26.))
            .px(px(28.))
            .pt(px(18.))
            // Room under the picture for what it says when it's poked.
            .pb(px(26.))
            .child(picture)
            .child(
                v_flex()
                    .min_w_0()
                    .flex_1()
                    .gap(px(16.))
                    .child(
                        h_flex()
                            .items_center()
                            .gap(px(8.))
                            .child(
                                div()
                                    .min_w_0()
                                    .truncate()
                                    .text_size(px(24.))
                                    .line_height(px(29.))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .child(title),
                            )
                            .child(crate::home_page::info_tip("tasks-more", TASKS_MORE, cx)),
                    )
                    .child(
                        h_flex()
                            .flex_wrap()
                            .gap(px(10.))
                            .child(count(
                                "tasks-open",
                                counts.open,
                                "open",
                                "Tasks here that aren't done or dropped",
                            ))
                            .child(count(
                                "tasks-need-you",
                                counts.needs_you,
                                if counts.needs_you == 1 {
                                    "needs you"
                                } else {
                                    "need you"
                                },
                                "Open tasks here waiting on you",
                            ))
                            .child(count(
                                "tasks-added",
                                counts.added_this_week,
                                "added this week",
                                "Tasks here added in the last 7 days",
                            )),
                    ),
            )
            .into_any_element()
    }

    pub(crate) fn render_all_tasks(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        if !self.task_workspace_on() {
            return div().into_any_element();
        }
        let layout = self.task_layout();
        let board = layout == TaskLayout::Columns;
        let (show, sort) = (self.task_show(), self.task_sort());
        let group = if board {
            TaskGroup::Status
        } else {
            self.task_group()
        };
        let app = cx.weak_entity();
        let quick = self
            .tasks
            .page
            .quick
            .get_or_insert_with(|| {
                cx.new(|cx| crate::task_capture::TaskCapture::new(app, false, window, cx))
            })
            .clone();
        let ready = self.render_ready_tasks(cx);
        let pressing = self.task_badge_rules();
        let counts = {
            let here: Vec<_> = self
                .tasks
                .by_project
                .values()
                .flatten()
                .map(|t| (t, self.task_status(t)))
                .filter(|(t, s)| self.tasks.page.matches(t, *s, &pressing))
                .collect();
            task_view::counts(&here, crate::now_ms())
        };
        let band = self.render_tasks_band(counts, cx);
        // A drop from a row's menu or the drawer, on any project, can be put
        // back from here as on a project's own page.
        let undo = self
            .tasks
            .last_undo
            .clone()
            .map(|undo| self.render_page_task_undo(&undo, cx));
        let tools = self.render_task_tools(cx);
        let all: Vec<_> = self
            .tasks
            .by_project
            .values()
            .flatten()
            .map(|t| (t, self.task_status(t)))
            .collect();
        let matching: Vec<_> = all
            .iter()
            .copied()
            .filter(|(t, s)| self.tasks.page.matches(t, *s, &pressing) && !self.is_ready_task(t))
            .collect();
        let hidden = if show.closed {
            0
        } else {
            matching.iter().filter(|(t, _)| t.state.closed()).count()
        };
        let projects: Vec<(String, String)> = self
            .projects
            .list
            .iter()
            .map(|p| (p.id.clone(), p.title.clone()))
            .collect();
        let lines = task_view::lines(&matching, &all, show, sort);
        let calendar = (layout == TaskLayout::Calendar)
            .then(|| self.render_task_calendar(&matching, &all, &lines, (sort, show), cx));
        let empty = lines.is_empty();
        let mut sections = task_view::sections(lines, group, &projects);
        if board {
            sections.sort_by_key(|s| {
                BOARD_ORDER
                    .iter()
                    .position(|name| s.title == *name)
                    .unwrap_or(BOARD_ORDER.len())
            });
        }
        let mut rows = if board {
            h_flex().items_start().gap(px(14.))
        } else {
            v_flex().w_full()
        };
        if calendar.is_none() && empty && hidden == 0 && ready.is_none() {
            rows = rows.child(
                div()
                    .p(px(16.))
                    .text_color(style::secondary_text(cx))
                    .child("No tasks here yet"),
            );
        }
        for section in sections.iter().filter(|_| calendar.is_none()) {
            let mut column = v_flex()
                .flex_none()
                .when(board, |el| el.w(px(272.)).gap(px(6.)))
                .when(!board, |el| el.w_full());
            let collapsed =
                !section.title.is_empty() && self.tasks.page.collapsed.contains(&section.key);
            if !section.title.is_empty() {
                let key = section.key.clone();
                column = column.child(
                    tipped(
                        h_flex()
                            .id(SharedString::from(format!("task-section-{key}")))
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
                            .child(
                                div()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .child(section.title.clone()),
                            )
                            .child(
                                div()
                                    .text_color(style::secondary_text(cx))
                                    .child(section.lines.len().to_string()),
                            ),
                        format!(
                            "{} {} tasks",
                            if collapsed { "Show" } else { "Hide" },
                            section.title
                        ),
                    )
                    .on_click(cx.listener(
                        move |this, _: &ClickEvent, _, cx| {
                            if !this.tasks.page.collapsed.remove(&key) {
                                this.tasks.page.collapsed.insert(key.clone());
                            }
                            cx.notify();
                        },
                    )),
                );
            }
            if !collapsed {
                column = column.children(self.render_folding_tasks(
                    &section.lines,
                    &all,
                    &section.key,
                    (sort, show),
                    cx,
                ));
            }
            rows = rows.child(column);
        }
        // Finished work stays out of a newest-first list until it's asked for.
        let closed = (hidden > 0).then(|| {
            let hover = cx.theme().foreground;
            tipped(
                div()
                    .id("task-show-closed")
                    .px(px(9.))
                    .py(px(12.))
                    .cursor_pointer()
                    .text_size(px(style::size::LABEL))
                    .text_color(style::secondary_text(cx))
                    .hover(move |s| s.text_color(hover))
                    .child(format!("{hidden} done or dropped")),
                "Show done and dropped tasks",
            )
            .on_click(cx.listener(|this, _: &ClickEvent, window, cx| {
                this.run_project_task_menu(TaskMenuAction::ToggleShown(Shown::Closed), window, cx);
            }))
        });
        v_flex()
            .size_full()
            .bg(cx.theme().background)
            .child(band)
            .child(
                h_flex()
                    .flex_none()
                    .w_full()
                    .items_start()
                    .gap(px(8.))
                    .px(px(16.))
                    .pb(px(10.))
                    .child(div().min_w_0().flex_1().child(quick))
                    .child(tools),
            )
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
                    .children(undo)
                    .children(ready)
                    .child(calendar.unwrap_or_else(|| rows.into_any_element()))
                    .children(closed),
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
            let rows = this.task_membership_rows(&task);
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

pub(crate) fn parse_tags(text: &str) -> Vec<String> {
    let mut seen = BTreeSet::new();
    text.split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty() && seen.insert(s.to_lowercase()))
        .map(str::to_owned)
        .collect()
}

impl Threadbear {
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
    use super::{parse_tags, BadgeRules, Filter, ProjectFilter, ProjectStats};
    use serde_json::json;
    use threadbear_core::project_tasks::decode_list;
    use threadbear_core::project_tasks::Status;

    #[test]
    fn filters_use_live_status_and_all_memberships() {
        let tasks = decode_list(&json!([{
            "id":"t","number":1,"projectId":"old","projectIds":["new","also"],
            "title":"Test","state":"todo","tags":["Design"],"list":"Up next"
        }]));
        let task = &tasks[0];
        assert!(Filter::Next.matches(task, Status::Todo, &BadgeRules::default()));
        assert!(!Filter::Next.matches(task, Status::Doing, &BadgeRules::default()));
        assert!(Filter::NeedsYou.matches(task, Status::NeedsYou, &BadgeRules::default()));
        assert!(Filter::Project("also".to_owned()).matches(
            task,
            Status::Todo,
            &BadgeRules::default()
        ));
        assert!(!Filter::Project("old".to_owned()).matches(
            task,
            Status::Todo,
            &BadgeRules::default()
        ));
        assert!(Filter::Tag("Design".to_owned()).matches(
            task,
            Status::Todo,
            &BadgeRules::default()
        ));
        assert!(!Filter::Unfiled.matches(task, Status::Todo, &BadgeRules::default()));
    }

    #[test]
    fn a_project_row_counts_the_tasks_its_filter_shows() {
        let stats = ProjectStats {
            total: 5,
            open: 1,
            needs_you: 1,
            latest: None,
        };
        assert_eq!(stats.count(ProjectFilter::All, true), 5);
        assert_eq!(stats.count(ProjectFilter::HasTasks, true), 5);
        assert_eq!(stats.count(ProjectFilter::All, false), 1);
        assert_eq!(stats.count(ProjectFilter::HasTasks, false), 1);
        assert_eq!(stats.count(ProjectFilter::Open, true), 1);
        assert_eq!(stats.count(ProjectFilter::NeedsYou, false), 1);
        assert!(!ProjectStats::default().matches(ProjectFilter::NeedsYou));
    }

    #[test]
    fn capture_and_drawer_parse_the_same_tags() {
        assert_eq!(parse_tags(" Design, idea, DESIGN,, "), ["Design", "idea"]);
        assert!(parse_tags(" ,").is_empty());
    }
}
