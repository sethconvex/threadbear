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
//   Inbox (`render_reviewed_prs`). Seth didn't want every PR row among the
//   Inbox's threads.
//
// A PR row has three hover buttons. "Start a thread on it" makes a new
// thread for that one PR with `threads.create` (`start_review_thread`) and
// archives the row, so the PR is worked on in a thread of its own that
// reaches the Inbox like any other. Seth asked for that on 4 Dec: the button
// used to list the PR row itself at the top of the Inbox, and a click on it
// there opened the PR beside whichever thread was open. Rows moved that way
// before are still drawn in the Inbox (`Saved::review_in_inbox`,
// `render_inbox_reviews`); a click on one starts its thread and opens it.
// Snooze hides the row until its time (`Saved::review_hidden`). The third
// depends on whose PR it is: on a review request it archives the row, in
// this app's settings only, until the review is requested again
// (`pull_requests::review_hidden`); on one of Seth's own reviewed PRs it
// closes the PR on GitHub (`close_reviewed_pr`), as he asked.
//
// What a row says is threadbear_core::pull_requests' `ReviewRequest` and
// `ReviewedPr`. A click on a row in either section opens the PR as a link
// from Highlights does: its tab in the side pane with the inlinePrs
// experiment, else the browser.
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
    /// One of the signed-in account's own reviewed PRs, not a review request:
    /// its third button closes the PR (`close_reviewed_pr`).
    reviewed: bool,
    /// Listed in the Inbox, not in its section (`Saved::review_in_inbox`).
    in_inbox: bool,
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
        let lists = &self.review_requests;
        let live: Vec<String> = lists
            .list
            .iter()
            .map(|r| review_key(false, &r.url))
            .chain(lists.reviewed.iter().map(|r| review_key(true, &r.url)))
            .collect();
        let saved = &mut self.settings.saved;
        let mut forgot = saved
            .review_hidden
            .as_mut()
            .is_some_and(|hidden| prune_review_hidden(hidden, &live, now_ms()));
        // The rows moved to the Inbox whose PRs have left both lists.
        if let Some(in_inbox) = saved.review_in_inbox.as_mut() {
            let before = in_inbox.len();
            in_inbox.retain(|key| live.contains(key));
            forgot |= in_inbox.len() != before;
        }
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

    /// Whether the row under `key` was moved to the Inbox.
    fn review_in_inbox(&self, key: &str) -> bool {
        self.settings
            .saved
            .review_in_inbox
            .as_ref()
            .is_some_and(|keys| keys.contains(key))
    }

    /// The "Move out of the Inbox" button on a row moved there before
    /// 4 Dec: the row under `key` goes back to its section at once. It's
    /// this app's own setting, so there is no answer to wait for.
    fn review_out_of_inbox(&mut self, key: &str, cx: &mut Context<Self>) {
        if let Some(in_inbox) = self.settings.saved.review_in_inbox.as_mut() {
            in_inbox.remove(key);
        }
        self.save_settings_soon(cx);
        self.notify_threads_panel(cx);
        cx.notify();
    }

    /// The folder a PR's thread starts in. First the folder of the thread
    /// that made the PR (`made_by`, a reviewed PR's `thread_id`). Otherwise
    /// the folder of the most recently active thread on this Mac whose
    /// folder is named after the repo (convex/convex in ~/convex). None when
    /// neither is known, and `threads.create` then uses the runner's default
    /// folder; the thread's first message names the repo to `gh` either way.
    fn review_thread_cwd(&self, repo: &str, made_by: Option<&str>) -> Option<String> {
        if let Some(thread) = made_by.and_then(|id| self.threads.get(id)) {
            if !thread.is_remote() && !thread.cwd.is_empty() {
                return Some(thread.cwd.clone());
            }
        }
        self.threads
            .values()
            .filter(|t| !t.is_remote())
            .filter(|t| {
                std::path::Path::new(&t.cwd)
                    .file_name()
                    .is_some_and(|name| name == repo)
            })
            .max_by(|a, b| a.last_activity_at.cmp(&b.last_activity_at))
            .map(|t| t.cwd.clone())
    }

    /// The "Start a thread on it" button, and a click on a PR row drawn in
    /// the Inbox: makes a new thread for the PR under `key` with
    /// `threads.create`, whose first turn reviews the PR (a review request)
    /// or reads its reviews (one of Seth's own). The row goes at once,
    /// archived under `key` as `hide_review` does it and taken out of
    /// `Saved::review_in_inbox`, so a second click can't start a second
    /// thread. The new thread's PR tab is put in `saved_thread_tabs`, which
    /// `main_context_maybe_changed` opens beside the thread whenever it is
    /// opened. With `open` the thread is opened now. If the runner refuses,
    /// the row comes back where it was and the error bar says why.
    fn start_review_thread(
        &mut self,
        key: &str,
        open: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let lists = &self.review_requests;
        let request = lists.list.iter().find(|r| review_key(false, &r.url) == key);
        let reviewed = lists
            .reviewed
            .iter()
            .find(|r| review_key(true, &r.url) == key);
        let (start, url, cwd) = match (request, reviewed) {
            (Some(r), _) => (
                r.thread(),
                r.url.clone(),
                self.review_thread_cwd(&r.repo, None),
            ),
            (None, Some(r)) => (
                r.thread(),
                r.url.clone(),
                self.review_thread_cwd(&r.repo, r.thread_id.as_deref()),
            ),
            (None, None) => return,
        };
        crate::activity::menu_chosen(Some("Review requests > start thread".into()), None);
        let was_in_inbox = self
            .settings
            .saved
            .review_in_inbox
            .as_mut()
            .is_some_and(|in_inbox| in_inbox.remove(key));
        self.hide_review(key, None, cx);
        let mut params = json!({ "text": start.text, "title": start.title });
        if let Some(cwd) = cwd {
            params["cwd"] = json!(cwd);
        }
        let creating = crate::call_action(self.client.clone(), "threads.create", params);
        let key = key.to_owned();
        cx.spawn_in(window, async move |this, cx| {
            let created = creating.await;
            this.update_in(cx, |this, window, cx| {
                let thread = created.map_err(|e| e.message).and_then(|v| {
                    serde_json::from_value::<threadbear_core::inbox::ThreadSummary>(
                        v["thread"].clone(),
                    )
                    .map_err(|e| e.to_string())
                });
                match thread {
                    Ok(thread) => {
                        let (id, cwd) = (thread.id.clone(), thread.cwd.clone());
                        this.store_reply_summary(thread);
                        let pr = threadbear_core::pull_requests::PrRef::parse(&url);
                        if let Some(pr) = pr {
                            this.side
                                .update(cx, |side, _| side.remember_pr_cwd(&pr.url(), cwd));
                            let panel = pr.panel_id();
                            this.thread_panels.saved_thread_tabs.insert(
                                crate::thread_panels::MainContext {
                                    thread: Some(id.clone()),
                                    project: None,
                                    page: None,
                                },
                                crate::thread_panels::SavedThreadTabs {
                                    panels: vec![panel.clone()],
                                    selected: Some(panel),
                                },
                            );
                        }
                        if open {
                            this.open(id, window, cx);
                            this.main_context_maybe_changed(cx);
                        }
                    }
                    Err(why) => {
                        let saved = &mut this.settings.saved;
                        if let Some(hidden) = saved.review_hidden.as_mut() {
                            hidden.remove(&key);
                        }
                        if was_in_inbox {
                            saved
                                .review_in_inbox
                                .get_or_insert_default()
                                .insert(key.clone());
                        }
                        this.save_settings_soon(cx);
                        this.show_error(
                            format!("Couldn't start a thread on the pull request: {why}"),
                            cx,
                        );
                    }
                }
                this.notify_threads_panel(cx);
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    /// The third button on one of Seth's own reviewed PRs: closes the PR at
    /// `url` on GitHub with `github.prAct`. The row goes at once, archived
    /// under `key` as `hide_review` does it. If GitHub refuses, the row
    /// comes back and the error bar says why. Once closed, the PR is in
    /// neither list of the next `load_review_requests`.
    fn close_reviewed_pr(&mut self, key: &str, url: &str, cx: &mut Context<Self>) {
        self.hide_review(key, None, cx);
        crate::activity::menu_chosen(Some("Review requests > close PR".into()), None);
        let closing = crate::call_action(
            self.client.clone(),
            "github.prAct",
            json!({ "url": url, "action": "close" }),
        );
        let key = key.to_owned();
        cx.spawn(async move |this, cx| {
            let closed = closing.await;
            this.update(cx, |this, cx| match closed {
                Ok(_) => this.load_review_requests(cx),
                Err(e) => {
                    if let Some(hidden) = this.settings.saved.review_hidden.as_mut() {
                        hidden.remove(&key);
                    }
                    this.save_settings_soon(cx);
                    this.notify_threads_panel(cx);
                    this.show_error(
                        format!("Couldn't close the pull request: {}", e.message),
                        cx,
                    );
                }
            })
            .ok();
        })
        .detach();
    }

    /// The review requests that aren't snoozed or archived, in the runner's
    /// order (longest wait first), as rows.
    fn request_rows(&self, p: &Palette, cx: &App) -> Vec<ReviewRow> {
        let now = now_ms();
        let (faint, secondary) = (p.faint, p.secondary);
        let (green, orange) = (style::tick_green(cx), style::needs_you_text(cx));
        self.review_requests
            .list
            .iter()
            .map(|r| {
                let key = review_key(false, &r.url);
                ReviewRow {
                    in_inbox: self.review_in_inbox(&key),
                    key,
                    stamp: r.requested_at.clone(),
                    reviewed: false,
                    url: r.url.clone(),
                    title: r.title_shown(),
                    place: r.place(),
                    waited: r.waited(now),
                    waited_colour: if r.late(now) { orange } else { faint },
                    tip: r.tip(now),
                    symbol: "arrow.triangle.pull",
                    symbol_colour: if r.draft { secondary } else { green },
                }
            })
            .filter(|row| !self.review_is_hidden(&row.key, &row.stamp, now))
            .collect()
    }

    /// Seth's reviewed PRs with no thread row to be marked on
    /// (`review_thread_row`) that aren't snoozed, newest review first, as
    /// rows.
    fn reviewed_rows(&self, p: &Palette, cx: &App) -> Vec<ReviewRow> {
        let now = now_ms();
        let faint = p.faint;
        self.review_requests
            .reviewed
            .iter()
            .rev()
            .filter(|r| !self.review_thread_row(r, now))
            .map(|r| {
                let (symbol, symbol_colour) = verdict_look(r.verdict, cx);
                let key = review_key(true, &r.url);
                ReviewRow {
                    in_inbox: self.review_in_inbox(&key),
                    key,
                    stamp: r.reviewed_at.clone(),
                    reviewed: true,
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
            .collect()
    }

    /// One of the two PR sections as `render_sidebar` places them just above
    /// the Inbox heading: its heading, then `rows` unless it's folded, each
    /// with its key for the row motion. Nothing with no rows.
    fn render_review_section(
        &mut self,
        key: &'static str,
        title: &'static str,
        symbol: &'static str,
        rows: Vec<ReviewRow>,
        p: &Palette,
        cx: &mut Context<Self>,
    ) -> Vec<(String, AnyElement)> {
        if rows.is_empty() {
            return Vec::new();
        }
        let folded = self.folded.contains(key);
        let heading = self.section_heading(
            key,
            title,
            symbol,
            rows.len(),
            folded,
            true,
            None,
            p,
            move |this, cx| {
                if !this.folded.remove(key) {
                    this.folded.insert(key);
                }
                this.sidebar_settings_changed(cx);
            },
            cx,
        );
        let mut out = vec![(format!("heading:{key}"), heading)];
        if !folded {
            for row in rows {
                out.push((row.key.clone(), self.render_review_row(row, p, cx)));
            }
        }
        out
    }

    /// The Review requests section: the requests not moved to the Inbox.
    /// Left out while searching (the search is of threads).
    pub(crate) fn render_review_requests(
        &mut self,
        searching: bool,
        p: &Palette,
        cx: &mut Context<Self>,
    ) -> Vec<(String, AnyElement)> {
        if searching {
            return Vec::new();
        }
        let mut rows = self.request_rows(p, cx);
        rows.retain(|row| !row.in_inbox);
        self.render_review_section(
            REQUESTS_KEY,
            "Review requests",
            "arrow.triangle.pull",
            rows,
            p,
            cx,
        )
    }

    /// The Your reviewed PRs section, between Review requests and the Inbox
    /// heading: the reviewed PRs with no thread row that weren't moved to the
    /// Inbox. Left out while searching.
    pub(crate) fn render_reviewed_prs(
        &mut self,
        searching: bool,
        p: &Palette,
        cx: &mut Context<Self>,
    ) -> Vec<(String, AnyElement)> {
        if searching {
            return Vec::new();
        }
        let mut rows = self.reviewed_rows(p, cx);
        rows.retain(|row| !row.in_inbox);
        self.render_review_section(
            REVIEWED_KEY,
            "Your reviewed PRs",
            "text.bubble",
            rows,
            p,
            cx,
        )
    }

    /// The PR rows moved to the Inbox before 4 Dec, when a row's first
    /// button listed the row there instead of starting a thread
    /// (`Saved::review_in_inbox`), for `render_sidebar` to place above the
    /// Inbox's threads: review requests first, then reviewed PRs. None while
    /// searching.
    pub(crate) fn render_inbox_reviews(
        &mut self,
        searching: bool,
        p: &Palette,
        cx: &mut Context<Self>,
    ) -> Vec<(String, AnyElement)> {
        if searching {
            return Vec::new();
        }
        let mut rows = self.request_rows(p, cx);
        rows.extend(self.reviewed_rows(p, cx));
        rows.retain(|row| row.in_inbox);
        rows.into_iter()
            .map(|row| (row.key.clone(), self.render_review_row(row, p, cx)))
            .collect()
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
    /// at the line's end. Under the pointer, three buttons cover the time:
    /// Start a thread on it (Move out of the Inbox on a row drawn there),
    /// Snooze, and Archive (a review request) or Close (one of Seth's own
    /// PRs). A click on a row drawn in the Inbox starts its thread and opens
    /// it (`start_review_thread`); in its section it opens the PR.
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
        let (inbox_key, close_url, reviewed) = (row.key.clone(), row.url.clone(), row.reviewed);
        let (click_key, in_inbox) = (row.key.clone(), row.in_inbox);
        let (inbox_symbol, inbox_tip) = if in_inbox {
            (
                "tray.and.arrow.up",
                "Move out of the Inbox, back to its section",
            )
        } else if reviewed {
            (
                "tray",
                "Start a thread that reads the reviews. It comes to the Inbox when it's done",
            )
        } else {
            (
                "tray",
                "Start a thread that reviews it. It comes to the Inbox when it's done",
            )
        };
        let (last_symbol, last_tip) = if reviewed {
            ("xmark.circle", "Close this pull request on GitHub")
        } else {
            ("archivebox", "Archive until the review is requested again")
        };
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
                button(format!("review-inbox-{}", row.key), inbox_symbol, inbox_tip).on_click(
                    cx.listener(move |this, _: &ClickEvent, window, cx| {
                        cx.stop_propagation();
                        if in_inbox {
                            this.review_out_of_inbox(&inbox_key, cx);
                        } else {
                            this.start_review_thread(&inbox_key, false, window, cx);
                        }
                    }),
                ),
            )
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
                button(format!("review-archive-{}", row.key), last_symbol, last_tip).on_click(
                    cx.listener(move |this, _: &ClickEvent, _, cx| {
                        cx.stop_propagation();
                        if reviewed {
                            this.close_reviewed_pr(&archive_key, &close_url, cx);
                        } else {
                            this.hide_review(&archive_key, None, cx);
                        }
                    }),
                ),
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
        .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
            if in_inbox {
                this.start_review_thread(&click_key, true, window, cx);
            } else {
                this.open_review_request(&url, cx);
            }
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

    /// A section's row or a mark clicked: the PR opens beside the open
    /// thread. `SidePane::follow_link` reads this app (the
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
    /// reviewed PRs section, `inbox` the keys of the rows moved to the Inbox, `marks` those shown on a thread's row
    /// (`thread` is its id), and `hidden` the keys snoozed or archived.
    pub(crate) fn review_requests_dump(&self) -> Value {
        let now = now_ms();
        let lists = &self.review_requests;
        let rows: Vec<Value> = lists
            .list
            .iter()
            .filter(|r| {
                let key = review_key(false, &r.url);
                !self.review_in_inbox(&key) && !self.review_is_hidden(&key, &r.requested_at, now)
            })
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
            .filter(|r| {
                let key = review_key(true, &r.url);
                !self.review_in_inbox(&key) && !self.review_is_hidden(&key, &r.reviewed_at, now)
            })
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
        json!({ "folded": self.folded.contains(REQUESTS_KEY), "reviewedFolded": self.folded.contains(REVIEWED_KEY), "rows": rows, "reviewed": listed, "inbox": self.settings.saved.review_in_inbox, "marks": marks, "hidden": hidden })
    }
}
