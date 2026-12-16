//! One history per task, shared with the compact changes above each reply.
//! The activity is read separately so receiving the task list never loads a
//! project's comments or rewrites a thread's original transcript.
use crate::app::Threadbear;
use crate::highlights::tipped;
use crate::project_tasks::TaskMenuAction;
use crate::sidebar::{MenuAction, MenuRow};
use crate::style::{self, px};
use crate::{call, call_action};
use gpui_kit::component::input::{Textarea, TextareaState};
use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::prelude::*;
use gpui_kit::*;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use threadbear_core::chrono::{DateTime, Local};
use threadbear_core::project_tasks::ProjectTask;

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Change {
    pub(crate) id: String,
    pub(crate) task_id: String,
    pub(crate) kind: String,
    pub(crate) body: String,
    pub(crate) by: String,
    pub(crate) created_at: String,
    pub(crate) thread_id: Option<String>,
}

#[derive(Default, Deserialize)]
pub(crate) struct Page {
    pub(crate) items: Vec<Change>,
    pub(crate) before: Option<String>,
}

#[derive(Default, Clone, Copy, PartialEq)]
enum Filter {
    #[default]
    Activity,
    Comments,
    Everything,
}

impl Filter {
    fn shows(self, item: &Change) -> bool {
        match self {
            Self::Activity => {
                item.kind != "updated"
                    || item.body.split(" · ").any(|part| {
                        [
                            "To do →",
                            "Waiting →",
                            "In progress →",
                            "Done →",
                            "Dropped →",
                            "Marked done",
                            "Reopened",
                            "Linked thread",
                            "Changed answer",
                            "Renamed ",
                        ]
                        .iter()
                        .any(|key| part.starts_with(key))
                    })
            }
            Self::Comments => item.kind == "comment",
            Self::Everything => true,
        }
    }
}

impl Page {
    pub(crate) fn prepend(&mut self, mut older: Self) {
        let ids: HashSet<_> = self.items.iter().map(|i| &i.id).collect();
        older.items.retain(|i| !ids.contains(&i.id));
        older.items.append(&mut self.items);
        *self = older;
    }
}

pub(crate) async fn load_activity(
    client: std::sync::Arc<crate::Client>,
    params: Value,
) -> Result<Page, String> {
    call(client, "tasks.activity", params)
        .await
        .map_err(|e| e.message)
        .and_then(|v| serde_json::from_value(v).map_err(|e| e.to_string()))
}

#[derive(Default)]
pub(crate) struct TaskActivityState {
    task_id: String,
    rev: u64,
    request: u64,
    loading: bool,
    fetching_earlier_activity: bool,
    error: Option<String>,
    page: Page,
    filter: Filter,
    drafts: HashMap<String, (Entity<TextareaState>, Subscription)>,
    sending: HashSet<String>,
}

impl TaskActivityState {
    // Opening the drawer also refreshes comments posted elsewhere, even if
    // the task itself hasn't changed. Drafts belong to their tasks.
    pub(crate) fn reset_timeline(&mut self) {
        self.request += 1;
        self.task_id.clear();
        self.page = Page::default();
        self.error = None;
    }
}

// When the menu is a single task with its subtasks, count the open
// subtasks. The parent is still a destination in the menu.
fn open_task_label(tasks: &[&ProjectTask]) -> String {
    let children = tasks
        .iter()
        .filter_map(|task| task.parent_id.as_deref())
        .collect::<Vec<_>>();
    let subtasks = children.first().is_some_and(|first| {
        tasks.iter().all(|task| {
            task.parent_id
                .as_ref()
                .is_some_and(|id| id.as_str() == *first)
                || task.id == *first
        })
    });
    let (count, noun) = if subtasks {
        (children.len(), "subtask")
    } else {
        (tasks.len(), "task")
    };
    format!("{count} open {noun}{}", if count == 1 { "" } else { "s" })
}

impl Threadbear {
    pub(crate) fn notify_task_panes(&self, cx: &mut Context<Self>) {
        for pane in self.pane.iter().chain(self.thread_panels.panes()) {
            pane.update(cx, |_, cx| cx.notify());
        }
    }

    pub(crate) fn render_thread_tasks(
        &self,
        id: &str,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        if !self.task_workspace_on() {
            return None;
        }
        let mut linked: Vec<_> = self
            .tasks
            .by_project
            .values()
            .flatten()
            .filter(|t| !t.state.closed() && t.thread_ids.iter().any(|key| key == id))
            .collect();
        if linked.is_empty() {
            return None;
        }
        linked.sort_by_key(|t| {
            (
                &t.project_id,
                t.parent_id.as_ref().unwrap_or(&t.id),
                t.parent_id.is_some(),
                t.number,
            )
        });
        let label = open_task_label(&linked);
        let mut rows = vec![MenuRow::heading("Open in this thread")];
        for task in linked {
            let indent = if task.parent_id.is_some() { "    " } else { "" };
            let status = self.task_status(task);
            rows.push(
                MenuRow::item(
                    format!("{indent}#{}  {}", task.number, task.title),
                    "circle",
                    MenuAction::ProjectTask(TaskMenuAction::OpenTask(task.id.clone())),
                )
                .with_detail(status.heading()),
            );
        }
        let hover = style::hover_fill(cx);
        Some(
            tipped(
                h_flex()
                    .id("thread-open-tasks")
                    .flex_none()
                    .gap(px(4.))
                    .px(px(7.))
                    .py(px(2.))
                    .rounded(px(5.))
                    .text_size(px(style::size::SMALL))
                    .text_color(style::tick_green(cx))
                    .bg(style::chip_fill(cx))
                    .cursor_pointer()
                    .hover(move |s| s.bg(hover))
                    .child(format!("{label}  ⌄"))
                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation()),
                "Show open tasks in this thread",
            )
            .on_click(cx.listener(move |this, ev: &ClickEvent, window, cx| {
                let at = ev.position();
                this.open_menu(
                    None,
                    rows.clone(),
                    point(at.x, at.y + px(12.)),
                    false,
                    window,
                    cx,
                );
            }))
            .into_any_element(),
        )
    }

    fn load_task_activity(&mut self, older: bool, cx: &mut Context<Self>) {
        let state = &mut self.tasks.activity;
        let mut params = json!({"taskId":state.task_id});
        if older {
            params["before"] = json!(state.page.before);
        }
        state.loading = true;
        state.fetching_earlier_activity = older;
        state.error = None;
        state.request += 1;
        let request = state.request;
        let client = self.client.clone();
        cx.spawn(async move |this, cx| {
            let result = load_activity(client, params).await;
            this.update(cx, |this, cx| {
                let state = &mut this.tasks.activity;
                if request != state.request {
                    return;
                }
                state.loading = false;
                match result {
                    Ok(page) if older => state.page.prepend(page),
                    Ok(page) => state.page = page,
                    Err(message) => state.error = Some(message),
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    fn post_task_comment(&mut self, id: &str, cx: &mut Context<Self>) {
        let state = &mut self.tasks.activity;
        let Some((input, _)) = state.drafts.get(id) else {
            return;
        };
        let text = input.read(cx).value().to_string();
        if text.trim().is_empty() || !state.sending.insert(id.to_owned()) {
            return;
        }
        let id = id.to_owned();
        let action = call_action(
            self.client.clone(),
            "tasks.update",
            json!({"taskId":id,"comment":text.trim()}),
        );
        cx.notify();
        cx.spawn(async move |this, cx| {
            let result = action.await;
            this.update(cx, |this, cx| {
                let state = &mut this.tasks.activity;
                state.sending.remove(&id);
                if let Err(error) = result {
                    this.show_error(error.message, cx);
                } else {
                    if state
                        .drafts
                        .get(&id)
                        .is_some_and(|(input, _)| input.read(cx).value().as_str() == text)
                    {
                        state.drafts.remove(&id);
                    }
                    if state.task_id == id {
                        this.load_task_activity(false, cx);
                    }
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    pub(crate) fn render_task_activity(
        &mut self,
        task: &ProjectTask,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        if !self.task_workspace_on() || task.id.starts_with("pending:") {
            return None;
        }
        let state = &mut self.tasks.activity;
        if state.task_id != task.id || state.rev != task.rev {
            if state.task_id != task.id {
                state.page = Page::default();
                state.filter = Filter::Activity;
                state.task_id.clone_from(&task.id);
                state
                    .drafts
                    .retain(|_, (input, _)| !input.read(cx).value().is_empty());
            }
            state.rev = task.rev;
            self.load_task_activity(false, cx);
        }
        let state = &self.tasks.activity;
        let hover = style::hover_fill(cx);
        let mut tabs = h_flex().gap(px(4.)).w_full();
        for (label, filter) in [
            ("Activity", Filter::Activity),
            ("Comments", Filter::Comments),
            ("Everything", Filter::Everything),
        ] {
            let active = state.filter == filter;
            tabs = tabs.child(
                tipped(
                    div()
                        .id(label)
                        .cursor_pointer()
                        .px(px(7.))
                        .py(px(4.))
                        .rounded(px(5.))
                        .when(active, |s| {
                            s.bg(style::chip_fill(cx)).font_weight(FontWeight::SEMIBOLD)
                        })
                        .when(!active, |s| {
                            s.text_color(style::secondary_text(cx))
                                .hover(move |s| s.bg(hover))
                        })
                        .child(label),
                    format!("Show {label} for this task"),
                )
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.tasks.activity.filter = filter;
                    cx.notify();
                })),
            );
        }
        let mut col = v_flex()
            .gap(px(10.))
            .w_full()
            .border_t_1()
            .border_color(style::hairline(cx))
            .pt(px(12.))
            .text_size(px(style::size::SMALL))
            .child(tabs);
        if state.loading {
            col = col.child(
                div()
                    .text_color(style::secondary_text(cx))
                    .child("Loading activity…"),
            );
        } else if state.error.is_some() || state.page.before.is_some() {
            let label = if state.error.is_some() {
                "Retry loading activity"
            } else {
                "Show earlier activity"
            };
            let older = state.error.is_none() || state.fetching_earlier_activity;
            col = col
                .children(state.error.clone().map(|error| div().child(error)))
                .child(
                    tipped(
                        div()
                            .id("task-older")
                            .cursor_pointer()
                            .text_color(style::link_text(cx))
                            .child(label),
                        label,
                    )
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.load_task_activity(older, cx);
                        cx.notify();
                    })),
                );
        }
        let mut any = false;
        for item in state
            .page
            .items
            .iter()
            .filter(|item| state.filter.shows(item))
        {
            col = col.child(self.render_activity_item(item, cx));
            any = true;
        }
        if !any && !state.loading && state.error.is_none() {
            let empty = if state.filter == Filter::Comments {
                "No comments yet"
            } else {
                "No activity yet"
            };
            col = col.child(div().text_color(style::faint_text(cx)).child(empty));
        }
        Some(
            col.child(self.render_comment_box(task, window, cx))
                .into_any_element(),
        )
    }

    fn render_activity_item(&self, item: &Change, cx: &mut Context<Self>) -> AnyElement {
        let who = match item.by.as_str() {
            "you" => "You",
            "librarian" => "Librarian",
            _ => "Agent",
        };
        let when = DateTime::parse_from_rfc3339(&item.created_at)
            .map(|t| {
                t.with_timezone(&Local)
                    .format("%-d %b · %-I:%M %p")
                    .to_string()
            })
            .unwrap_or_default();
        let comment = item.kind == "comment";
        let mut line = h_flex()
            .items_start()
            .gap(px(6.))
            .w_full()
            .text_color(style::secondary_text(cx))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .when(comment, |s| {
                        s.font_weight(FontWeight::MEDIUM)
                            .text_color(style::label_text(cx))
                            .child(who)
                    })
                    .when(!comment, |s| s.child(format!("{who} · {}", item.body))),
            )
            .child(
                div()
                    .flex_none()
                    .text_color(style::faint_text(cx))
                    .child(when),
            );
        let mut block = v_flex().w_full().gap(px(6.));
        if let Some(id) = item.thread_id.clone() {
            let when = item.created_at.clone();
            let source = tipped(
                div()
                    .id(SharedString::from(format!("task-source-{}", item.id)))
                    .cursor_pointer()
                    .text_color(style::link_text(cx))
                    .child(if comment { "View message ↗" } else { "↗" }),
                "View the source thread",
            )
            .on_click(cx.listener(move |this, _, window, cx| {
                if let Some((pid, _)) = this.tasks.active_drawer.clone() {
                    this.select_project_task(&pid, None, cx);
                }
                this.open_thread_link(&id, window, cx);
                if let Some(pane) = this.pane_for(&id, cx) {
                    pane.update(cx, |p, cx| p.reveal_task_change(&when, window, cx));
                }
            }))
            .into_any_element();
            if comment {
                block = block.child(line).child(item.body.clone()).child(source);
            } else {
                line = line.child(source);
                block = block.child(line);
            }
        } else {
            block = block
                .child(line)
                .when(comment, |s| s.child(item.body.clone()));
        }
        block
            .when(comment, |s| {
                s.p(px(10.))
                    .rounded(px(7.))
                    .border_1()
                    .border_color(style::card_border(cx))
            })
            .into_any_element()
    }

    fn render_comment_box(
        &mut self,
        task: &ProjectTask,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let state = &mut self.tasks.activity;
        let id = task.id.clone();
        let (input, _) = state.drafts.entry(id.clone()).or_insert_with(|| {
            let input = cx.new(|cx| {
                TextareaState::new(window, cx)
                    .auto_grow(2, 6)
                    .placeholder("Add a comment…")
            });
            let sub = cx.subscribe(
                &input,
                |_, _, _: &gpui_kit::component::input::InputEvent, cx| cx.notify(),
            );
            (input, sub)
        });
        let sending = state.sending.contains(&id);
        let enabled = !sending && !input.read(cx).value().trim().is_empty();
        let post = tipped(
            div()
                .id("task-post")
                .flex_none()
                .px(px(9.))
                .py(px(4.))
                .rounded(px(5.))
                .bg(style::chip_fill(cx))
                .when(enabled, |s| {
                    s.cursor_pointer().text_color(style::link_text(cx))
                })
                .when(!enabled, |s| s.text_color(style::faint_text(cx)))
                .child(if sending { "Posting…" } else { "Comment" }),
            "Post a task comment",
        )
        .on_click(cx.listener(move |this, _, _, cx| {
            if enabled {
                this.post_task_comment(&id, cx);
            }
        }));
        v_flex()
            .w_full()
            .gap(px(6.))
            .p(px(10.))
            .rounded(px(7.))
            .border_1()
            .border_color(style::card_border(cx))
            .child(
                crate::highlights::tipped_as(
                    div().id("task-comment-input").w_full(),
                    "Write a task comment",
                    Role::GenericContainer,
                )
                .child(
                    crate::composer::bare_textarea(Textarea::new(input))
                        .text_size(px(style::size::DETAIL))
                        .line_height(px(18.)),
                ),
            )
            .child(
                h_flex()
                    .gap(px(6.))
                    .w_full()
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .text_color(style::secondary_text(cx))
                            .child("Won’t start or wake a thread"),
                    )
                    .child(post),
            )
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::{open_task_label, Change, Filter, Page};
    use serde_json::json;
    use threadbear_core::project_tasks::ProjectTask;

    #[test]
    fn comments_and_major_events_remain_visible_while_minor_edits_fold() {
        for (kind, body, visible) in [
            ("comment", "Waiting for the phone", true),
            ("created", "Added the task", true),
            ("updated", "Changed priority", false),
            ("updated", "To do → In progress", true),
            ("updated", "Marked done", true),
            ("updated", "Reopened", true),
        ] {
            let item:Change=serde_json::from_value(json!({"id":"a","taskId":"t","kind":kind,"body":body,"by":"agent","createdAt":"2026-01-03T00:00:00Z"})).unwrap();
            assert_eq!(Filter::Activity.shows(&item), visible);
            assert_eq!(Filter::Comments.shows(&item), kind == "comment");
            assert!(Filter::Everything.shows(&item));
        }
    }

    #[test]
    fn the_badge_counts_a_parent_and_children_by_open_subtasks() {
        let load = |id: &str, parent: Option<&str>| {
            serde_json::from_value::<ProjectTask>(json!({
                "id":id,"projectId":"p","title":"Task","number":1,"state":"todo","parentId":parent
            }))
            .unwrap()
        };
        let (root, a, b, c) = (
            load("r", None),
            load("a", Some("r")),
            load("b", Some("r")),
            load("c", None),
        );
        assert_eq!(open_task_label(&[&root]), "1 open task");
        assert_eq!(open_task_label(&[&root, &a, &b]), "2 open subtasks");
        assert_eq!(open_task_label(&[&root, &a]), "1 open subtask");
        assert_eq!(open_task_label(&[&root, &c]), "2 open tasks");
    }

    #[test]
    fn duplicate_page_boundary_does_not_repeat_a_comment() {
        let entry = json!({"id":"a","taskId":"t","kind":"comment","body":"A","by":"you","createdAt":"2026-01-03T00:00:00Z"});
        let mut feed: Page = serde_json::from_value(json!({"items":[entry],"before":"b"})).unwrap();
        feed.prepend(serde_json::from_value(json!({"items":[entry]})).unwrap());
        assert_eq!(feed.items.len(), 1);
        assert!(feed.before.is_none());
    }
}
