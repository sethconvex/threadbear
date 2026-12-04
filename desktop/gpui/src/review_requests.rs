// Pull requests in the Threads sidebar (Seth asked, 3 Dec 2026), from the
// runner's `github.reviewRequests` (docs/protocol/panels.md, "Review
// requests"):
//
// - "Review requests", a section above the Inbox: the open PRs GitHub is
//   waiting on the signed-in gh account to review, each with how long it
//   has waited.
// - That account's own open PRs a person has reviewed, which wait on it to
//   fix or merge. One that a thread made is a mark on that thread's row
//   (`render_review_mark`) while the row is in Starred, Inbox or Running.
//   Any other is a row of "Your reviewed PRs", a second section above the
//   Inbox (`render_reviewed_prs`). Seth didn't want PR rows among the
//   Inbox's threads.
//
// A PR row can be snoozed or archived from its hover buttons. That is kept
// in this app's settings (`Saved::review_hidden`), not on GitHub: a snoozed
// row comes back at its time, an archived one when the PR gets a new review
// or the review is requested again (`pull_requests::review_hidden`).
//
// What a row says is threadbear_core::pull_requests' `ReviewRequest` and
// `ReviewedPr`. A click opens the PR as a link from Highlights does: its tab
// in the side pane with the inlinePrs experiment, else the browser.
use crate::app::Threadbear;
use crate::sidebar::{
    below, icon, tipped, MenuAction, MenuRow, Palette, CORNER, LEADING, TILE, TRAILING,
};
use crate::style::px;
use crate::tips::Tip as _;
use crate::{call, now_ms, style};
use gpui_kit::base::TestSupportExt as _;
use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::prelude::*;
use gpui_kit::*;
use serde_json::{json, Value};
use threadbear_core::pull_requests::{
    prune_review_hidden, review_hidden, review_key, ReviewHidden, ReviewRequest, ReviewVerdict,
    ReviewedPr,
};
use threadbear_core::sidebar as rows;

/// The Review requests section's key among the folded headings
/// (`Threadbear::folded`, saved as `collapsedSections`).
pub(crate) const REQUESTS_KEY: &str = "reviews";

/// The Your reviewed PRs section's key among the folded headings.
pub(crate) const REVIEWED_KEY: &str = "reviewed";

/// How often the lists are read again while the app runs. The runner keeps
/// its answer a minute, so this is at most one GitHub call every three.
const POLL_SECS: u64 = 180;

#[derive(Default)]
pub(crate) struct ReviewRequests {
    /// PRs waiting on Mike's review, longest waiting first, as the runner
    /// sends them.
    pub(crate) list: Vec<ReviewRequest>,
    /// Mike's own PRs with a review to act on, longest waiting first.
    pub(crate) reviewed: Vec<ReviewedPr>,
    /// A `github.reviewRequests` is on its way, so a second isn't sent.
    loading: bool,
    /// When the last `github.reviewRequests` was sent, for the poll.
    asked_at: Option<std::time::Instant>,
}

/// One PR row, as `render_review_row` draws it.
struct ReviewRow {
    /// `review_key`: the row's id, and what its snooze or archive is kept under.
    key: String,
    /// `requested_at` or `reviewed_at`, kept with an archive.
    stamp: String,
    url: String,
    title: String,
    /// The second line: repo, number, and the author or the verdict.
    place: String,
    /// "3d", at the second line's end.
    waited: String,
    waited_colour: Hsla,
    tip: String,
    symbol: &'static str,
    symbol_colour: Hsla,
}

/// A verdict's icon and colour: a pencil for changes to make, a merge arrow
/// for an approval, a bubble for comments.
fn verdict_look(verdict: ReviewVerdict, cx: &App) -> (&'static str, Hsla) {
    match verdict {
        ReviewVerdict::Changes => ("pencil", style::needs_you_text(cx)),
        ReviewVerdict::Approved => ("arrow.triangle.merge", style::tick_green(cx)),
        ReviewVerdict::Commented => ("bubble.left", style::secondary_text(cx)),
    }
}

impl Threadbear {
    /// From the sidebar's tick (sidebar.rs `SidebarState::new`), which runs
    /// every second while a thread works and every 20 otherwise: reads the
    /// lists again once the last read is `POLL_SECS` old.
    pub(crate) fn poll_review_requests(&mut self, cx: &mut Context<Self>) {
        let due = self
            .review_requests
            .asked_at
            .is_none_or(|at| at.elapsed().as_secs() >= POLL_SECS);
        if due {
            self.load_review_requests(cx);
        }
    }

    /// Reads the lists: at connect, every `POLL_SECS` (`poll_review_requests`),
    /// and after a PR tab's button lands (an approval takes its PR off).
    /// A failed read keeps the rows it had: a runner from before this
    /// answers "no such method" and nothing shows, and a GitHub hiccup
    /// shouldn't blank a list that was right a minute ago.
    pub(crate) fn load_review_requests(&mut self, cx: &mut Context<Self>) {
        if std::mem::replace(&mut self.review_requests.loading, true) {
            return;
        }
        self.review_requests.asked_at = Some(std::time::Instant::now());
        let client = self.client.clone();
        cx.spawn(async move |this, cx| {
            let answer = call(client, "github.reviewRequests", json!({})).await;
            this.update(cx, |this, cx| {
                this.review_requests.loading = false;
                if let Ok(v) = answer {
                    let list = ReviewRequest::decode_list(&v["requests"]);
                    // A runner from before `reviewed` sends none.
                    let reviewed = ReviewedPr::decode_list(&v["reviewed"]);
                    let lists = &mut this.review_requests;
                    let changed = list != lists.list || reviewed != lists.reviewed;
                    lists.list = list;
                    lists.reviewed = reviewed;
                    let forgot = this.forget_gone_reviews(cx);
                    if changed || forgot {
                        this.notify_threads_panel(cx);
                        cx.notify();
                    }
                }
            })
            .ok();
        })
        .detach();
    }

    /// After a read: drops the snoozes that are over and the hidden entries
    /// of PRs that have left both lists, so `Saved::review_hidden` doesn't
    /// grow for ever. True if any went.
    fn forget_gone_reviews(&mut self, cx: &mut Context<Self>) -> bool {
        let Some(hidden) = self.settings.saved.review_hidden.as_mut() else {
            return false;
        };
        let lists = &self.review_requests;
        let live: Vec<String> = lists
            .list
            .iter()
            .map(|r| review_key(false, &r.url))
            .chain(lists.reviewed.iter().map(|r| review_key(true, &r.url)))
            .collect();
        let forgot = prune_review_hidden(hidden, &live, now_ms());
        if forgot {
            self.save_settings_soon(cx);
        }
        forgot
    }

    /// Whether Mike snoozed or archived the row under `key` and it hasn't
    /// come back (`pull_requests::review_hidden`).
    fn review_is_hidden(&self, key: &str, stamp: &str, now: i64) -> bool {
        self.settings
            .saved
            .review_hidden
            .as_ref()
            .is_some_and(|hidden| review_hidden(hidden, key, stamp, now))
    }

    /// Snoozes the row under `key` until `until_ms`, or archives it with
    /// None. The row goes at once; it's this app's own setting, so there is
    /// no answer to wait for.
    pub(crate) fn hide_review(&mut self, key: &str, until_ms: Option<i64>, cx: &mut Context<Self>) {
        let lists = &self.review_requests;
        let stamp = lists
            .list
            .iter()
            .find(|r| review_key(false, &r.url) == key)
            .map(|r| r.requested_at.clone())
            .or_else(|| {
                lists
                    .reviewed
                    .iter()
                    .find(|r| review_key(true, &r.url) == key)
                    .map(|r| r.reviewed_at.clone())
            })
            .unwrap_or_default();
        self.settings
            .saved
            .review_hidden
            .get_or_insert_default()
            .insert(key.to_owned(), ReviewHidden { stamp, until_ms });
        self.save_settings_soon(cx);
        self.notify_threads_panel(cx);
        cx.notify();
    }

    /// The thread row a reviewed PR is marked on, if it has one: its
    /// `thread_id` names a thread here that is neither archived nor
    /// hibernating, so its row is in Starred, Inbox or Running.
    fn review_thread_row(&self, pr: &ReviewedPr, now: i64) -> bool {
        pr.thread_id
            .as_ref()
            .and_then(|id| self.threads.get(id))
            .is_some_and(|t| !t.is_archived() && !t.snoozed(now))
    }

    /// The Review requests section as `render_sidebar` places it just above
    /// the Inbox heading: its heading, then a row a PR unless it's folded,
    /// each with its key for the row motion. Left out with no rows to show,
    /// and while searching (the search is of threads).
    pub(crate) fn render_review_requests(
        &mut self,
        searching: bool,
        p: &Palette,
        cx: &mut Context<Self>,
    ) -> Vec<(String, AnyElement)> {
        if searching {
            return Vec::new();
        }
        let now = now_ms();
        let (faint, secondary) = (p.faint, p.secondary);
        let (green, orange) = (style::tick_green(cx), style::needs_you_text(cx));
        let requests: Vec<ReviewRow> = self
            .review_requests
            .list
            .iter()
            .map(|r| ReviewRow {
                key: review_key(false, &r.url),
                stamp: r.requested_at.clone(),
                url: r.url.clone(),
                title: r.title_shown(),
                place: r.place(),
                waited: r.waited(now),
                waited_colour: if r.late(now) { orange } else { faint },
                tip: r.tip(now),
                symbol: "arrow.triangle.pull",
                symbol_colour: if r.draft { secondary } else { green },
            })
            .filter(|row| !self.review_is_hidden(&row.key, &row.stamp, now))
            .collect();
        if requests.is_empty() {
            return Vec::new();
        }
        let folded = self.folded.contains(REQUESTS_KEY);
        let heading = self.section_heading(
            REQUESTS_KEY,
            "Review requests",
            "arrow.triangle.pull",
            requests.len(),
            folded,
            true,
            None,
            p,
            |this, cx| {
                if !this.folded.remove(REQUESTS_KEY) {
                    this.folded.insert(REQUESTS_KEY);
                }
                this.sidebar_settings_changed(cx);
            },
            cx,
        );
        let mut out = vec![(format!("heading:{REQUESTS_KEY}"), heading)];
        if !folded {
            for row in requests {
                out.push((row.key.clone(), self.render_review_row(row, p, cx)));
            }
        }
        out
    }

    /// The Your reviewed PRs section as `render_sidebar` places it between
    /// Review requests and the Inbox heading: its heading, then, unless it's
    /// folded, a row for each of Mike's reviewed PRs with no thread row to
    /// be marked on (`review_thread_row`) that he hasn't snoozed or
    /// archived, newest review first. Left out with no rows, and while
    /// searching.
    pub(crate) fn render_reviewed_prs(
        &mut self,
        searching: bool,
        p: &Palette,
        cx: &mut Context<Self>,
    ) -> Vec<(String, AnyElement)> {
        if searching {
            return Vec::new();
        }
        let now = now_ms();
        let faint = p.faint;
        let reviewed: Vec<ReviewRow> = self
            .review_requests
            .reviewed
            .iter()
            .rev()
            .filter(|r| !self.review_thread_row(r, now))
            .map(|r| {
                let (symbol, symbol_colour) = verdict_look(r.verdict, cx);
                ReviewRow {
                    key: review_key(true, &r.url),
                    stamp: r.reviewed_at.clone(),
                    url: r.url.clone(),
                    title: r.title_shown(),
                    place: r.place(),
                    waited: r.waited(now),
                    waited_colour: faint,
                    tip: r.tip(now),
                    symbol,
                    symbol_colour,
                }
            })
            .filter(|row| !self.review_is_hidden(&row.key, &row.stamp, now))
            .collect();
        if reviewed.is_empty() {
            return Vec::new();
        }
        let folded = self.folded.contains(REVIEWED_KEY);
        let heading = self.section_heading(
            REVIEWED_KEY,
            "Your reviewed PRs",
            "checkmark.circle",
            reviewed.len(),
            folded,
            true,
            None,
            p,
            |this, cx| {
                if !this.folded.remove(REVIEWED_KEY) {
                    this.folded.insert(REVIEWED_KEY);
                }
                this.sidebar_settings_changed(cx);
            },
            cx,
        );
        let mut out = vec![(format!("heading:{REVIEWED_KEY}"), heading)];
        if !folded {
            for row in reviewed {
                out.push((row.key.clone(), self.render_review_row(row, p, cx)));
            }
        }
        out
    }

    /// The mark on a thread's row for a review of the PR it made: the
    /// verdict's icon and one word ("Changes", "Approved", "Comments"), in
    /// the row's second line. Its tooltip says who and when, and a click
    /// opens the PR. None for a thread with no reviewed PR. The thread's own
    /// Hibernate and Archive put the mark away with it.
    pub(crate) fn render_review_mark(
        &mut self,
        thread_id: &str,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let pr = self
            .review_requests
            .reviewed
            .iter()
            .rev()
            .find(|r| r.thread_id.as_deref() == Some(thread_id))?;
        let (symbol, colour) = verdict_look(pr.verdict, cx);
        let url = pr.url.clone();
        Some(
            h_flex()
                .id(ElementId::Name(format!("review-mark-{thread_id}").into()))
                .test_support()
                .flex_none()
                .items_center()
                .gap(px(3.))
                .text_size(px(style::size::SIDEBAR_META + 1.))
                .line_height(px(15.))
                .text_color(colour)
                .tip(pr.tip(now_ms()))
                // The row under it selects its thread on mouse down.
                .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                    cx.stop_propagation();
                    this.open_review_request(&url, cx);
                }))
                .child(icon(symbol, 10., colour).flex_none())
                .child(pr.verdict.short())
                .into_any_element(),
        )
    }

    /// One PR row: a tile with the row's symbol, its title, and under it
    /// the repo, number and author or verdict, with how long it has waited
    /// at the line's end. Under the pointer, Snooze and Archive buttons
    /// cover the time.
    fn render_review_row(
        &mut self,
        row: ReviewRow,
        p: &Palette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let (hover, fg, secondary) = (p.hover, p.fg, p.secondary);
        // The row's colour under the pointer, opaque, so the buttons hide
        // the time behind them.
        let buttons_behind = p.side.blend(p.hover);
        let (icon_hover, icon_pressed) = (p.icon_hover, p.icon_pressed);
        let url = row.url.clone();
        let meta = px(style::size::SIDEBAR_META + 1.);
        // As a thread row's: the pointer on it, or a script's `hover`.
        let hovered = self
            .sidebar
            .hover_override
            .as_deref()
            .or(self.sidebar.hovered.as_deref())
            == Some(row.key.as_str());
        let hover_key = row.key.clone();
        let button = |id: String, symbol: &'static str, tip: &'static str| {
            tipped!(
                div()
                    .flex_none()
                    .size(px(22.))
                    .rounded(px(5.))
                    .flex()
                    .items_center()
                    .justify_center()
                    .text_color(secondary)
                    .hover(move |s| s.bg(icon_hover).text_color(fg)),
                ElementId::Name(id.into()),
                tip
            )
            .active(move |s| s.bg(icon_pressed))
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .child(icon(symbol, 13., secondary))
        };
        let (snooze_key, archive_key) = (row.key.clone(), row.key.clone());
        let buttons = h_flex()
            .absolute()
            .right(px(TRAILING - 5.))
            .top_0()
            .bottom_0()
            .items_center()
            .gap(px(2.))
            .pl(px(6.))
            .bg(buttons_behind)
            .child(
                button(
                    format!("review-snooze-{}", row.key),
                    "moon.zzz",
                    "Snooze this pull request",
                )
                .on_click(cx.listener(move |this, ev: &ClickEvent, window, cx| {
                    cx.stop_propagation();
                    let presets = rows::snooze_presets(&rows::local_now())
                        .into_iter()
                        .map(|preset| {
                            MenuRow::item(
                                preset.title,
                                preset.symbol(),
                                MenuAction::SnoozeReview(preset.id),
                            )
                        })
                        .collect();
                    this.open_menu(
                        Some(snooze_key.clone()),
                        presets,
                        below(ev.position()),
                        false,
                        window,
                        cx,
                    );
                })),
            )
            .child(
                button(
                    format!("review-archive-{}", row.key),
                    "archivebox",
                    "Archive until it gets a new review or request",
                )
                .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                    cx.stop_propagation();
                    this.hide_review(&archive_key, None, cx);
                })),
            );
        tipped!(
            h_flex()
                .relative()
                .items_center()
                .gap(px(10.))
                .py(px(crate::sidebar::row_pad()))
                .pl(px(LEADING))
                .pr(px(TRAILING))
                .rounded(px(CORNER))
                .when(hovered, |s| s.bg(hover)),
            ElementId::Name(format!("review-{}", row.key).into()),
            row.tip,
            Role::ListItem
        )
        .on_hover(cx.listener(move |this, over: &bool, _, cx| {
            if *over {
                this.sidebar.hovered = Some(hover_key.clone());
            } else if this.sidebar.hovered.as_deref() == Some(hover_key.as_str()) {
                this.sidebar.hovered = None;
            }
            this.notify_threads_panel(cx);
        }))
        .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
            this.open_review_request(&url, cx);
        }))
        .child(
            div()
                .flex()
                .flex_none()
                .items_center()
                .justify_center()
                .size(px(TILE))
                .rounded(px(7.))
                .bg(p.tile_empty)
                .child(icon(row.symbol, 14., row.symbol_colour)),
        )
        .child(
            v_flex()
                .flex_1()
                .min_w_0()
                .gap(px(if style::compact() { 1. } else { 3. }))
                .child(
                    div()
                        .min_w_0()
                        .truncate()
                        .text_size(px(style::size::SIDEBAR_TITLE))
                        .line_height(px(17.))
                        .text_color(fg)
                        .child(row.title),
                )
                .child(
                    h_flex()
                        .items_baseline()
                        .gap(px(6.))
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .truncate()
                                .text_size(meta)
                                .line_height(px(15.))
                                .text_color(secondary)
                                .child(row.place),
                        )
                        .child(
                            div()
                                .flex_none()
                                .text_size(px(style::size::SIDEBAR_META))
                                .line_height(px(15.))
                                .text_color(row.waited_colour)
                                .child(row.waited),
                        ),
                ),
        )
        .when(hovered, |s| s.child(buttons))
        .into_any_element()
    }

    /// A row or a mark clicked. `SidePane::follow_link` reads this app (the
    /// open thread, the inlinePrs experiment), which it can't while this
    /// click's listener is still updating it, so it runs once the listener
    /// returns.
    fn open_review_request(&mut self, url: &str, cx: &mut Context<Self>) {
        crate::activity::menu_chosen(Some("Review requests > open".into()), None);
        let (side, url) = (self.side.clone(), url.to_owned());
        cx.defer(move |cx| side.update(cx, |side, cx| side.follow_link(&url, cx)));
    }

    /// The PR rows and marks for `sidebar_dump`, as drawn: scripts and specs
    /// read it. `rows` is the Review requests section, `reviewed` the Your
    /// reviewed PRs section, `marks` those shown on a thread's row
    /// (`thread` is its id), and `hidden` the keys snoozed or archived.
    pub(crate) fn review_requests_dump(&self) -> Value {
        let now = now_ms();
        let lists = &self.review_requests;
        let rows: Vec<Value> = lists
            .list
            .iter()
            .filter(|r| !self.review_is_hidden(&review_key(false, &r.url), &r.requested_at, now))
            .map(|r| json!({ "url": r.url, "title": r.title_shown(), "place": r.place(), "waited": r.waited(now), "late": r.late(now), "draft": r.draft }))
            .collect();
        let reviewed = |r: &ReviewedPr| json!({ "url": r.url, "title": r.title_shown(), "place": r.place(), "waited": r.waited(now), "draft": r.draft, "thread": r.thread_id, "mark": r.verdict.short() });
        let (marks, loose): (Vec<&ReviewedPr>, Vec<&ReviewedPr>) = lists
            .reviewed
            .iter()
            .rev()
            .partition(|r| self.review_thread_row(r, now));
        let listed: Vec<Value> = loose
            .into_iter()
            .filter(|r| !self.review_is_hidden(&review_key(true, &r.url), &r.reviewed_at, now))
            .map(reviewed)
            .collect();
        let marks: Vec<Value> = marks.into_iter().map(reviewed).collect();
        let hidden: Vec<&String> = self
            .settings
            .saved
            .review_hidden
            .iter()
            .flat_map(|h| h.keys())
            .collect();
        json!({ "folded": self.folded.contains(REQUESTS_KEY), "reviewedFolded": self.folded.contains(REVIEWED_KEY), "rows": rows, "reviewed": listed, "marks": marks, "hidden": hidden })
    }
}
