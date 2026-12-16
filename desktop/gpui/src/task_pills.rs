//! A task named in a reply (`#67`) as a pill inside the text: its status,
//! its number and the first few words of its title, so it can't be taken for
//! a pull request's number beside it (pr_view.rs's `PrMarks`). A click opens
//! the task. The link is put there by `with_task_links`
//! (threadbear_core::task_mentions) for the tasks linked to the thread.
use crate::style::{self, px};
use crate::tips::Tip as _;
use gpui_kit::base::text::{
    InlineElement, InlineRenderContext, MarkdownNode, MarkdownParseContext, MarkdownPlugin,
};
use gpui_kit::component::h_flex;
use gpui_kit::prelude::*;
use gpui_kit::*;
use std::collections::HashMap;
use std::sync::Arc;
use threadbear_core::project_tasks::Status;
use threadbear_core::task_mentions;

/// What a pill shows of its task.
#[derive(Clone)]
pub(crate) struct Pill {
    pub(crate) id: String,
    pub(crate) number: u64,
    pub(crate) title: String,
    pub(crate) status: Status,
    /// What the reply it's in did to the task, a line each; empty when it
    /// only names it.
    pub(crate) changes: String,
}

impl Pill {
    /// Its name, for a click and the specs.
    pub(crate) fn label(&self) -> String {
        format!(
            "Open #{} {} · {}",
            self.number,
            self.title,
            self.status.heading()
        )
    }
}

/// 13 pt on a 16 pt line in a 20 pt pill, sitting on the reply's baseline.
const HEIGHT: f32 = 20.;
const BASELINE: f32 = 14.9;

/// The pill, in a reply's text or on the line under it. `key` is its
/// element's id: one per place it's drawn.
pub(crate) fn pill(key: String, task: &Pill, cx: &App) -> impl IntoElement {
    let hover = style::hover_fill(cx);
    let label = task.label();
    let tip = if task.changes.is_empty() {
        label.clone()
    } else {
        format!("{label}\n{}", task.changes)
    };
    let id = task.id.clone();
    let el = h_flex()
        .id(SharedString::from(key))
        .flex_none()
        .mx(px(2.))
        .h(px(HEIGHT))
        .px(px(5.))
        .gap(px(4.))
        .rounded(px(5.))
        .bg(style::chip_fill(cx))
        .hover(move |s| s.bg(hover))
        .text_size(px(style::size::LABEL))
        .line_height(px(16.))
        .text_color(style::label_text(cx))
        .whitespace_nowrap()
        .cursor_pointer()
        // Not the start of a selection in the text around it.
        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
        .child(crate::project_tasks::status_icon(task.status, cx))
        .child(format!("#{}", task.number))
        .child(
            div()
                .text_color(style::secondary_text(cx))
                .child(task_mentions::short_title(&task.title)),
        );
    crate::a11y::A11yRole::a11y_role(el.test_support(), Role::Button)
        .aria_label(label)
        .tip(tip)
        .on_click(move |_, window, cx| {
            let Some(app) = cx
                .try_global::<crate::open_gate::GateNotices>()
                .and_then(|n| n.0.upgrade())
            else {
                return;
            };
            let id = id.clone();
            window.defer(cx, move |window, cx| {
                app.update(cx, |app, cx| app.open_workspace_task(&id, window, cx));
            });
        })
}

/// The markdown plugin that draws `[#67](tbtask:67)` as task 67's pill, for
/// one reply: `tasks` are the thread's, by number, with what that reply did.
pub(crate) struct Pills {
    pub(crate) row: String,
    pub(crate) tasks: Arc<HashMap<u64, Pill>>,
}

impl MarkdownPlugin for Pills {
    fn name(&self) -> &str {
        "task-pill"
    }

    fn parse(
        &self,
        node: &markdown::mdast::Node,
        _cx: &MarkdownParseContext<'_>,
    ) -> Option<MarkdownNode> {
        let markdown::mdast::Node::Link(link) = node else {
            return None;
        };
        let number = task_mentions::number_of(&link.url)?;
        let words = format!("#{number}");
        Some(
            MarkdownNode::new("task-pill", number)
                .text(words.clone())
                .markdown(words),
        )
    }

    fn render_inline(
        &self,
        node: &MarkdownNode,
        _context: &InlineRenderContext,
        _window: &mut Window,
        cx: &mut App,
    ) -> Option<InlineElement> {
        let number = *node.data::<u64>()?;
        // A task unlinked since the text was parsed is its number again.
        let Some(task) = self.tasks.get(&number) else {
            return Some(InlineElement::new(div().child(format!("#{number}"))));
        };
        let key = format!("task-pill-{}-{number}", self.row);
        Some(InlineElement::new(pill(key, task, cx)).with_baseline(px(BASELINE)))
    }
}
