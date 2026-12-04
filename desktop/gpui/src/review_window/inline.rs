// A review drawn in the thread itself (the inlineReviews experiment,
// runner/src/experiments/inlineReviews.md): while it waits, its card is the
// options stacked down the reply, each with its name to tick, the agent's
// note and its shots, and the thread's own message box sends the answer.
// Mike, 3 Dec 2026: most reviews are one vertical line anyway, and the card
// and the window were "two separate things". The window stays, behind the
// card's button, for the board, marks and playing clips; with the experiment
// off nothing here runs.
//
// It keeps a `ReviewSession` per review, as the window does, so the draft,
// its saves and their conflicts follow the same rules (core/src/review.rs),
// and a window open on the same review stays in step through the runner.
use super::{queued_answer, reviews, riding_out, write_drafts};
use crate::call;
use crate::composer::{Composer, RestoreDraft};
use crate::rows::cards::pill;
use crate::rows::metrics::ROW_TOP;
use crate::style::{self, px, size};
use crate::thread::ThreadPane;
use crate::tips::Tip as _;
use gpui_kit::base::TestSupportExt as _;
use gpui_kit::component::{h_flex, v_flex, Sizable as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use serde_json::json;
use std::collections::hash_map::Entry;
use std::time::Duration;
use threadbear_core::reducer::{
    DesignReview, ImageRef, ReviewDraft, ReviewOption, ReviewShot, Row, RowContent,
};
use threadbear_core::review::{self as rules, ReviewSession};

pub(crate) const EXPERIMENT: &str = "inlineReviews";

/// A picture taller than this is drawn narrower, so a full-page phone shot
/// doesn't run for screens.
const SHOT_MAX_HEIGHT: f32 = 640.;

/// Whether the experiment is on, as the app last drew: rows are drawn inside
/// the app's own update, where they can't ask it.
struct On(bool);
impl Global for On {}

pub(crate) fn set_on(on: bool, cx: &mut App) {
    if cx.try_global::<On>().map(|o| o.0) != Some(on) {
        cx.set_global(On(on));
    }
}

fn on(cx: &App) -> bool {
    cx.try_global::<On>().is_some_and(|o| o.0)
}

/// One review being answered in the thread.
pub(crate) struct InlineReview {
    pub(crate) session: ReviewSession,
    /// The save a moment after the last tick.
    save_timer: Option<Task<()>>,
    /// The save or send on its way: kept, as a dropped task stops.
    save_task: Option<Task<()>>,
    call_task: Option<Task<()>>,
}

/// What the message box shows and sends for a review ticked in the thread.
pub(crate) struct InlinePicks {
    pub review_id: String,
    /// Each ticked option's id and name.
    pub picked: Vec<(String, String)>,
    pub none: bool,
}

fn column(inner: impl IntoElement) -> Div {
    h_flex().w_full().justify_center().child(
        div()
            .w_full()
            .min_w_0()
            .max_w(px(style::MAX_CONTENT_WIDTH))
            .child(inner),
    )
}

impl ThreadPane {
    /// Whether this review's card is the options themselves: waiting, on
    /// this Mac (another Mac's pictures aren't here to show), experiment on.
    pub(crate) fn draws_inline(&self, review: &DesignReview, cx: &App) -> bool {
        on(cx)
            && review.is_pending()
            && self.summary.runner_id.is_none()
            && !review.options.is_empty()
    }

    /// A review that's over has no session to keep.
    pub(crate) fn forget_inline(&mut self, review_id: &str) {
        if self
            .rows
            .inline_reviews
            .get(review_id)
            .is_some_and(|held| !held.session.submitting())
        {
            self.rows.inline_reviews.remove(review_id);
        }
    }

    fn inline_session(&mut self, review_id: &str) -> Option<&mut ReviewSession> {
        self.rows
            .inline_reviews
            .get_mut(review_id)
            .map(|held| &mut held.session)
    }

    /// The review's session, made at its first draw and given the row's copy
    /// when that's moved on (a save's event, a tick on the phone).
    fn inline_held(&mut self, review: &DesignReview, cx: &mut Context<Self>) -> &mut InlineReview {
        let thread_id = self.summary.id.clone();
        let held = match self.rows.inline_reviews.entry(review.id.clone()) {
            Entry::Occupied(held) => held.into_mut(),
            Entry::Vacant(place) => {
                let cache = reviews(cx).drafts.clone();
                place.insert(InlineReview {
                    session: ReviewSession::new(&thread_id, review.clone(), cache),
                    save_timer: None,
                    save_task: None,
                    call_task: None,
                })
            }
        };
        let has = held.session.review();
        if has.revision != review.revision || has.status != review.status {
            held.session.receive(review.clone());
        }
        held
    }

    /// The picks waiting to go with the next message: the last review in
    /// the thread that's drawn here with something ticked.
    pub(crate) fn inline_picks(&self) -> Option<InlinePicks> {
        self.feed.model().rows().iter().rev().find_map(|row| {
            let RowContent::Review(review) = &row.content else {
                return None;
            };
            let session = &self.rows.inline_reviews.get(&review.id)?.session;
            let draft = session.draft();
            if !session.review().is_pending()
                || session.submitting()
                || (draft.picked_ids.is_empty() && !draft.none)
            {
                return None;
            }
            Some(InlinePicks {
                review_id: review.id.clone(),
                picked: draft
                    .picked_ids
                    .iter()
                    .filter_map(|id| {
                        let option = session.review().options.iter().find(|o| &o.id == id)?;
                        Some((id.clone(), option.title.clone()))
                    })
                    .collect(),
                none: draft.none,
            })
        })
    }

    pub(crate) fn inline_pick(&mut self, review_id: &str, option: &str, cx: &mut Context<Self>) {
        if self
            .inline_session(review_id)
            .is_some_and(|s| s.pick(option))
        {
            self.inline_edited(review_id, cx);
        }
    }

    pub(crate) fn inline_none(&mut self, review_id: &str, cx: &mut Context<Self>) {
        if self
            .inline_session(review_id)
            .is_some_and(|s| s.toggle_none())
        {
            self.inline_edited(review_id, cx);
        }
    }

    /// The draft changed: kept here at once, saved to the runner a moment
    /// after the last change (the window's `edited`).
    fn inline_edited(&mut self, review_id: &str, cx: &mut Context<Self>) {
        write_drafts(cx);
        let id = review_id.to_owned();
        if let Some(held) = self.rows.inline_reviews.get_mut(review_id) {
            if held.session.autosaves() {
                held.save_timer = Some(cx.spawn(async move |this, cx| {
                    cx.background_executor()
                        .timer(Duration::from_millis(rules::SAVE_AFTER_MS))
                        .await;
                    this.update(cx, |this, cx| this.inline_save(&id, cx)).ok();
                }));
            }
        }
        // The box's chips follow, once this update is over: a chip's own ×
        // gets here from inside the composer's.
        let composer = self.composer.downgrade();
        cx.defer(move |cx| {
            if let Some(composer) = composer.upgrade() {
                composer.update(cx, |_, cx| cx.notify());
            }
        });
        cx.notify();
    }

    /// The card's height may have changed: an error under it, or its answer
    /// folding it back to the small card.
    fn inline_remeasure(&mut self, review_id: &str, cx: &mut Context<Self>) {
        let row = self
            .feed
            .model()
            .rows()
            .iter()
            .find_map(|r| match &r.content {
                RowContent::Review(v) if v.id == review_id => Some(r.id.clone()),
                _ => None,
            });
        if let Some(i) = row.and_then(|id| self.feed.model().index_of(&id)) {
            self.scroller.update(cx, |s, cx| {
                s.remeasure_items(i..i + 1, cx);
            });
        }
    }

    fn inline_save(&mut self, review_id: &str, cx: &mut Context<Self>) {
        let Some(held) = self.rows.inline_reviews.get_mut(review_id) else {
            return;
        };
        let Some(sent) = held.session.begin_save() else {
            return;
        };
        held.save_timer = None;
        let (thread_id, review_id, client) = (
            self.summary.id.clone(),
            review_id.to_owned(),
            self.client.clone(),
        );
        let key = review_id.clone();
        let task = cx.spawn(async move |this, cx| {
            let params = json!({ "threadId": thread_id, "reviewId": review_id, "revision": sent.revision, "draft": sent.draft.to_json() });
            match riding_out(client.clone(), "reviews.save", params, cx).await {
                Ok(v) => {
                    let saved = DesignReview::decode(&v["review"]);
                    this.update(cx, |this, _| {
                        if let Some(session) = this.inline_session(&review_id) {
                            match saved {
                                Some(saved) => session.save_done(saved),
                                None => {
                                    session.save_failed("The runner's answer didn't make sense.")
                                }
                            }
                        }
                    })
                    .ok();
                }
                Err(e) => {
                    this.update(cx, |this, _| {
                        if let Some(session) = this.inline_session(&review_id) {
                            session.save_failed(&e.message);
                        }
                    })
                    .ok();
                    let latest = call(
                        client,
                        "reviews.get",
                        json!({ "threadId": thread_id, "reviewId": review_id }),
                    )
                    .await
                    .ok()
                    .and_then(|v| DesignReview::decode(&v["review"]));
                    if let Some(latest) = latest {
                        this.update(cx, |this, _| {
                            if let Some(session) = this.inline_session(&review_id) {
                                session.save_failed_then_loaded(&sent, latest);
                            }
                        })
                        .ok();
                    }
                }
            }
            this.update(cx, |this, cx| {
                write_drafts(cx);
                // A newer tick may have come while it was on its way.
                if this
                    .inline_session(&review_id)
                    .is_some_and(|s| s.save_again())
                {
                    this.inline_edited(&review_id, cx);
                }
                this.inline_remeasure(&review_id, cx);
                cx.notify();
            })
            .ok();
        });
        if let Some(held) = self.rows.inline_reviews.get_mut(&key) {
            held.save_task = Some(task);
        }
    }

    /// The message box's Send with something ticked here: its words and
    /// pictures are the review's reply, and the picks go with them
    /// (`reviews.respond`, as the window's Send). False when it can't go, and
    /// nothing has changed. A send that fails gives the box its words back
    /// and says why on the card.
    pub(crate) fn inline_submit(
        &mut self,
        review_id: &str,
        words: &str,
        images: Vec<ImageRef>,
        restore: RestoreDraft,
        composer: WeakEntity<Composer>,
        cx: &mut Context<Self>,
    ) -> bool {
        let Some(held) = self.rows.inline_reviews.get_mut(review_id) else {
            return false;
        };
        let typed = !words.is_empty() || !images.is_empty();
        // Pictures alone still need their places said.
        let reply = if words.is_empty() {
            (1..=images.len())
                .map(|n| format!("[Picture {n}]"))
                .collect::<Vec<_>>()
                .join(" ")
        } else {
            words.to_owned()
        };
        if typed {
            held.session.set_reply_with_pictures(&reply, images);
        }
        if !held.session.begin_submit() {
            if typed {
                held.session.set_reply_with_pictures("", Vec::new());
            }
            return false;
        }
        held.save_timer = None;
        let (thread_id, review_id, client) = (
            self.summary.id.clone(),
            review_id.to_owned(),
            self.client.clone(),
        );
        let key = review_id.clone();
        cx.notify();
        let task = cx.spawn(async move |this, cx| {
            // A save already on its way owns the revision.
            while this
                .update(cx, |this, _| {
                    this.inline_session(&review_id).is_some_and(|s| s.saving())
                })
                .unwrap_or(false)
            {
                cx.background_executor()
                    .timer(Duration::from_millis(10))
                    .await;
            }
            let Ok(Some(sent)) = this.update(cx, |this, cx| {
                cx.notify();
                this.inline_session(&review_id).and_then(|s| s.send_call())
            }) else {
                return;
            };
            let params = json!({ "threadId": thread_id, "reviewId": review_id, "revision": sent.revision, "draft": sent.draft.to_json() });
            let answered = match riding_out(client.clone(), "reviews.respond", params, cx).await {
                Ok(v) => {
                    let answered = DesignReview::decode(&v["review"]);
                    // Behind the running turn: shown in the thread now.
                    if let Some(queued) = answered.as_ref().and_then(|_| queued_answer(&v)) {
                        cx.update(|cx| crate::thread::review_answer_queued(&thread_id, queued, cx));
                    }
                    this.update(cx, |this, _| {
                        let Some(session) = this.inline_session(&review_id) else {
                            return false;
                        };
                        match answered {
                            Some(answered) => session.submit_done(answered),
                            None => session.submit_failed_then_loaded(&sent, None),
                        }
                        session.review().status == "answered"
                    })
                    .unwrap_or(false)
                }
                Err(e) => {
                    this.update(cx, |this, _| {
                        if let Some(session) = this.inline_session(&review_id) {
                            session.submit_failed(&e.message);
                        }
                    })
                    .ok();
                    let latest = call(
                        client,
                        "reviews.get",
                        json!({ "threadId": thread_id, "reviewId": review_id }),
                    )
                    .await
                    .ok()
                    .and_then(|v| DesignReview::decode(&v["review"]));
                    this.update(cx, |this, _| {
                        let Some(session) = this.inline_session(&review_id) else {
                            return false;
                        };
                        session.submit_failed_then_loaded(&sent, latest);
                        session.review().status == "answered"
                    })
                    .unwrap_or(false)
                }
            };
            this.update(cx, |this, cx| {
                if answered {
                    this.rows.inline_reviews.remove(&review_id);
                } else {
                    // The words go back in the box, where they can be seen
                    // and changed; the picks stay ticked.
                    if typed {
                        if let Some(session) = this.inline_session(&review_id) {
                            session.set_reply_with_pictures("", Vec::new());
                        }
                        if let Some(composer) = composer.upgrade() {
                            composer.update(cx, |c, cx| c.restore_draft(restore, cx));
                        }
                    }
                }
                write_drafts(cx);
                this.inline_remeasure(&review_id, cx);
                let composer = this.composer.downgrade();
                cx.defer(move |cx| {
                    if let Some(composer) = composer.upgrade() {
                        composer.update(cx, |_, cx| cx.notify());
                    }
                });
                cx.notify();
            })
            .ok();
        });
        if let Some(held) = self.rows.inline_reviews.get_mut(&key) {
            held.call_task = Some(task);
        }
        true
    }

    /// The window on one shot: for a clip, a sound or a page, which play
    /// there, and an option's only picture, which has no bigger to get here.
    fn open_review_shot(
        &mut self,
        review: DesignReview,
        at: (usize, usize),
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(app) = self.composer.read(cx).app.upgrade() else {
            return;
        };
        let id = self.summary.id.clone();
        window.defer(cx, move |window, cx| {
            app.update(cx, |t, cx| {
                t.open_review_window(&id, review, Some(at), window, cx)
            })
        });
    }

    /// The card of a review that's waiting, as the options themselves.
    pub(crate) fn inline_review_card(
        &mut self,
        ix: usize,
        row: &Row,
        review: &DesignReview,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let held = self.inline_held(review, cx);
        let (draft, submitting, error) = (
            held.session.draft().clone(),
            held.session.submitting(),
            held.session.error.clone(),
        );
        let label = style::label_text(cx);
        let title = div()
            .text_size(px(size::BODY))
            .line_height(px(size::BODY_LINE))
            .font_weight(FontWeight::SEMIBOLD)
            .text_color(label)
            .child(review.title.clone());
        let lead = review.note.clone().filter(|n| !n.is_empty()).map(|note| {
            div()
                .mt(px(4.))
                .text_size(px(size::BODY))
                .line_height(px(size::BODY_LINE))
                .child(super::inline_note(
                    ("inline-lead", ix),
                    &note,
                    label,
                    &self.summary.cwd,
                    cx,
                ))
        });
        let mut body = v_flex()
            .w_full()
            .pt(px(ROW_TOP))
            .pb(px(10.))
            .child(column(v_flex().child(title).children(lead)));
        let card = Card {
            ix,
            row_id: &row.id,
            review,
            draft: &draft,
            submitting,
        };
        for (index, option) in review.options.iter().enumerate() {
            body = body.child(self.inline_option(&card, index, option, cx));
        }
        let foot = self.inline_foot(&card, cx);
        let error = error.map(|message| {
            div()
                .mt(px(8.))
                .text_size(px(size::DETAIL))
                .line_height(px(style::natural_line(size::DETAIL)))
                .text_color(style::needs_you_text(cx))
                .child(message)
        });
        body = body.child(column(v_flex().child(foot).children(error)));
        if row.in_group {
            crate::rows::row_wrap(row, body)
        } else {
            crate::rows::wide_row_wrap(body)
        }
    }

    /// One option: its name to tick, the agent's note, and its shots.
    fn inline_option(
        &self,
        card: &Card,
        index: usize,
        option: &ReviewOption,
        cx: &mut Context<Self>,
    ) -> Div {
        let Card {
            ix,
            review,
            draft,
            submitting,
            ..
        } = *card;
        let n = ix * 16 + index;
        let picked = draft.picked_ids.contains(&option.id);
        let secondary = style::secondary_label(cx);
        let name = div()
            .min_w_0()
            .text_size(px(size::BODY))
            .line_height(px(size::BODY_LINE))
            .font_weight(FontWeight::SEMIBOLD)
            .text_color(style::label_text(cx))
            .child(option.label());
        let mut head = h_flex().id(("inline-pick", n)).items_center().gap(px(8.));
        if option.reference {
            head = head.child(name);
        } else {
            let tick = div()
                .size(px(18.))
                .flex_none()
                .rounded_full()
                .flex()
                .items_center()
                .justify_center()
                .when(picked, |d| {
                    d.bg(style::tick_green(cx)).child(
                        gpui_kit::component::Icon::from(gpui_kit::assets::IconName::Check)
                            .with_size(px(11.))
                            .text_color(gpui_kit::white()),
                    )
                })
                .when(!picked, |d| d.border_1().border_color(secondary));
            let tip = format!("Pick {}", option.id);
            head = head
                .role(Role::CheckBox)
                .aria_label(SharedString::from(tip.clone()))
                .aria_toggled(if picked {
                    Toggled::True
                } else {
                    Toggled::False
                })
                .child(tick)
                .child(name)
                .when(
                    review.recommended.as_deref() == Some(option.id.as_str()),
                    |d| {
                        d.child(
                            crate::icons::symbol("star.fill")
                                .with_size(px(11.))
                                .text_color(style::recommended_star(cx)),
                        )
                    },
                );
            if !submitting {
                let (review_id, option_id) = (review.id.clone(), option.id.clone());
                head = head.cursor_pointer().tip(tip).on_click(cx.listener(
                    move |this, _: &ClickEvent, _, cx| this.inline_pick(&review_id, &option_id, cx),
                ));
            }
        }
        let head = if option.reference || submitting {
            head.into_any_element()
        } else {
            head.test_support().into_any_element()
        };
        let note = option.note.clone().filter(|n| !n.is_empty()).map(|note| {
            div()
                .mt(px(2.))
                .when(!option.reference, |d| d.pl(px(26.)))
                .text_size(px(size::WORK))
                .line_height(px(size::WORK_LINE))
                .child(super::inline_note(
                    ("inline-note", n),
                    &note,
                    secondary,
                    &self.summary.cwd,
                    cx,
                ))
        });
        v_flex()
            .w_full()
            .mt(px(14.))
            .pt(px(14.))
            .border_t_1()
            .border_color(style::hairline(cx))
            .child(column(v_flex().child(head).children(note)))
            .child(self.inline_shots(card, index, option, cx))
    }

    /// An option's shots two to a row; one clicked bigger, or an only one,
    /// has the row to itself.
    fn inline_shots(
        &self,
        card: &Card,
        index: usize,
        option: &ReviewOption,
        cx: &mut Context<Self>,
    ) -> Div {
        let n = card.ix * 16 + index;
        let picked = card.draft.picked_ids.contains(&option.id);
        let shots = option.all_shots();
        let mut grid = v_flex().w_full().mt(px(10.)).gap(px(12.));
        let mut pair: Vec<AnyElement> = Vec::new();
        let pair_row = |pair: &mut Vec<AnyElement>| {
            let alone = pair.len() == 1;
            h_flex()
                .w_full()
                .items_start()
                .gap(px(12.))
                .children(pair.drain(..))
                .when(alone, |d| d.child(div().flex_1().min_w_0()))
        };
        for (s, shot) in shots.iter().enumerate() {
            let key = format!("inline-big|{}|{}|{s}", card.review.id, option.id);
            let alone = shots.len() == 1;
            let big = alone || self.open_rows.contains(&key);
            let tile = shot_tile(
                ShotTile {
                    n: n * 8 + s,
                    review: card.review,
                    at: (index, s),
                    shot,
                    picked,
                    big,
                    alone,
                    key,
                    row_id: card.row_id.to_owned(),
                },
                cx,
            );
            if big {
                if !pair.is_empty() {
                    grid = grid.child(pair_row(&mut pair));
                }
                grid = grid.child(h_flex().w_full().child(tile));
            } else {
                pair.push(tile);
                if pair.len() == 2 {
                    grid = grid.child(pair_row(&mut pair));
                }
            }
        }
        if !pair.is_empty() {
            grid = grid.child(pair_row(&mut pair));
        }
        grid
    }

    /// Under the options: None of them, and the way to the window.
    fn inline_foot(&self, card: &Card, cx: &mut Context<Self>) -> Div {
        let Card {
            ix,
            review,
            draft,
            submitting,
            ..
        } = *card;
        let (plural, opened) = (rules::options_noun(review).1, review.clone());
        let mut none = pill(
            ("inline-none", ix),
            "None of them",
            draft.none,
            !submitting,
            None,
            cx,
        )
        .tip("None of them will do");
        if !submitting {
            let review_id = review.id.clone();
            none = none.on_click(
                cx.listener(move |this, _: &ClickEvent, _, cx| this.inline_none(&review_id, cx)),
            );
        }
        let none = if submitting {
            none.into_any_element()
        } else {
            none.test_support().into_any_element()
        };
        h_flex()
            .mt(px(16.))
            .gap(px(10.))
            .items_center()
            .child(none)
            .child(
                pill(
                    ("inline-open", ix),
                    "Open in a window",
                    false,
                    true,
                    None,
                    cx,
                )
                .tip(format!(
                    "Open the {plural} side by side, to mark a picture or play a clip"
                ))
                .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
                    this.open_review(opened.clone(), window, cx)
                }))
                .test_support(),
            )
            .when(submitting, |d| {
                d.child(
                    div()
                        .text_size(px(size::DETAIL))
                        .text_color(style::quiet_text(cx))
                        .child("Sending…"),
                )
            })
    }
}

/// What every part of one review's card is drawn from.
#[derive(Clone, Copy)]
struct Card<'a> {
    ix: usize,
    row_id: &'a str,
    review: &'a DesignReview,
    draft: &'a ReviewDraft,
    submitting: bool,
}

struct ShotTile<'a> {
    n: usize,
    review: &'a DesignReview,
    /// Its option and which of the option's shots it is.
    at: (usize, usize),
    shot: &'a ReviewShot,
    picked: bool,
    big: bool,
    alone: bool,
    /// Its place in the pane's `open_rows` while it's the bigger one.
    key: String,
    row_id: String,
}

/// One shot: its picture as wide as it has room for, and its title under it.
fn shot_tile(tile: ShotTile, cx: &mut Context<ThreadPane>) -> AnyElement {
    let ShotTile {
        n,
        review,
        at,
        shot,
        picked,
        big,
        alone,
        key,
        row_id,
    } = tile;
    let aspect = rules::aspect(&shot.image) as f32;
    let plays = if shot.video().is_some() {
        Some("Play it in a window")
    } else if shot.audio().is_some() {
        Some("Listen to it in a window")
    } else if shot.page().is_some() {
        Some("Try the page in a window")
    } else {
        None
    };
    let tip = plays.unwrap_or(if alone {
        "Look closer in a window"
    } else if big {
        "Make it smaller"
    } else {
        "Make it bigger"
    });
    let opened = review.clone();
    let picture = div()
        .id(("inline-shot", n))
        .role(Role::Button)
        .aria_label(tip)
        .relative()
        .w_full()
        .aspect_ratio(aspect)
        .rounded(px(8.))
        .overflow_hidden()
        .border_1()
        .border_color(if picked {
            style::tick_green(cx)
        } else {
            style::hairline(cx)
        })
        .bg(style::primary_opacity(cx, 0.08))
        .cursor_pointer()
        .tip(tip)
        .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
            if plays.is_some() || alone {
                this.open_review_shot(opened.clone(), at, window, cx)
            } else {
                this.toggle_part(&key, &row_id, cx)
            }
        }))
        .test_support()
        .child(
            img(crate::rows::markdown::file_picture(&shot.image.path))
                .size_full()
                .object_fit(ObjectFit::Contain),
        )
        .when(plays.is_some(), |d| {
            d.child(
                div()
                    .absolute()
                    .inset_0()
                    .flex()
                    .items_center()
                    .justify_center()
                    .child(
                        div()
                            .size(px(44.))
                            .rounded_full()
                            .bg(gpui_kit::black().opacity(0.55))
                            .flex()
                            .items_center()
                            .justify_center()
                            .child(
                                crate::icons::symbol("play")
                                    .with_size(px(18.))
                                    .text_color(gpui_kit::white()),
                            ),
                    ),
            )
        });
    let caption = shot.title.clone().filter(|t| !t.is_empty()).map(|title| {
        div()
            .mt(px(5.))
            .text_size(px(size::DETAIL))
            .line_height(px(style::natural_line(size::DETAIL)))
            .text_color(style::quiet_text(cx))
            .child(title)
    });
    // In the middle of its place, so a row of them breaks out evenly either
    // side of the words, as a wide table does.
    h_flex()
        .flex_1()
        .min_w_0()
        .justify_center()
        .child(
            v_flex()
                .w_full()
                .max_w(px(SHOT_MAX_HEIGHT * aspect))
                .child(picture)
                .children(caption),
        )
        .into_any_element()
}

// ---------------------------------------------------------------- the message box

impl Composer {
    fn inline_picks(&self, cx: &App) -> Option<InlinePicks> {
        if self.editing.is_some() || !self.card.picks.is_empty() || !self.card.next_picks.is_empty()
        {
            return None;
        }
        self.pane()?.read(cx).inline_picks()
    }

    /// Something's ticked on a review in the thread, so Send has an answer
    /// to send with nothing typed.
    pub(crate) fn has_inline_picks(&self, cx: &App) -> bool {
        self.inline_picks(cx).is_some()
    }

    /// The picks as chips over the box, so it's plain they go with the
    /// message: each with × to untick it.
    pub(crate) fn render_inline_picks(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let picks = self.inline_picks(cx)?;
        let green = style::tick_green(cx);
        let secondary = style::secondary_label(cx);
        let mut chips: Vec<(Option<String>, String)> = picks
            .picked
            .iter()
            .map(|(id, title)| (Some(id.clone()), format!("{id} · {title}")))
            .collect();
        if picks.none {
            chips.push((None, "None of them".to_owned()));
        }
        let mut row = h_flex()
            .id("inline-picks")
            .w_full()
            .gap(px(6.))
            .overflow_x_scroll();
        for (index, (option, words)) in chips.into_iter().enumerate() {
            let review_id = picks.review_id.clone();
            let take_back = cx.listener(move |this, _: &ClickEvent, _, cx| {
                if let Some(pane) = this.pane() {
                    pane.update(cx, |p, cx| match &option {
                        Some(id) => p.inline_pick(&review_id, id, cx),
                        None => p.inline_none(&review_id, cx),
                    });
                }
                cx.notify();
            });
            row = row.child(
                h_flex()
                    .id(("inline-pick-chip", index))
                    .flex_none()
                    .gap(px(6.))
                    .px(px(9.))
                    .py(px(4.))
                    .rounded_full()
                    .bg(green.opacity(0.14))
                    .border(gpui_kit::px(0.5))
                    .border_color(green.opacity(0.45))
                    .text_size(px(size::CHIP))
                    .line_height(px(style::natural_line(size::CHIP)))
                    .child(
                        div()
                            .max_w(px(260.))
                            .truncate()
                            .text_color(style::label_text(cx))
                            .child(words),
                    )
                    .child(
                        div()
                            .id(("inline-pick-chip-remove", index))
                            .test_support()
                            .role(Role::Button)
                            .aria_label("Take this pick back")
                            .cursor_pointer()
                            .child(
                                gpui_kit::component::Icon::from(gpui_kit::assets::IconName::X)
                                    .with_size(px(10.))
                                    .text_color(secondary),
                            )
                            .tip("Take this pick back")
                            .on_click(take_back),
                    ),
            );
        }
        Some(row.into_any_element())
    }

    /// The chips as the dump's `composer.reviewPicks`: "B · One picker".
    #[cfg(feature = "automation")]
    pub(crate) fn inline_pick_lines(&self, cx: &App) -> Vec<String> {
        self.inline_picks(cx)
            .map(|picks| {
                picks
                    .picked
                    .iter()
                    .map(|(id, title)| format!("{id} · {title}"))
                    .chain(picks.none.then(|| "None of them".to_owned()))
                    .collect()
            })
            .unwrap_or_default()
    }

    /// Send, with something ticked on a review in the thread: the box's
    /// words and pictures go as the review's answer. False when there's no
    /// such review, and the message goes as usual.
    pub(crate) fn send_inline_answer(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        let Some(picks) = self.inline_picks(cx) else {
            return false;
        };
        let Some(pane) = self.pane() else {
            return false;
        };
        if let Some(why) = pane.read(cx).cant_send_now() {
            if let Some(app) = self.app.upgrade() {
                app.update(cx, |app, cx| app.show_connection_error(why, cx));
            }
            return true;
        }
        let (draft_text, images) = self.draft(cx);
        let words = threadbear_core::composer::sent_text(&draft_text, 1)
            .trim()
            .to_owned();
        let restore = RestoreDraft::plain(draft_text, images.clone());
        let composer = cx.entity().downgrade();
        let sent = pane.update(cx, |p, cx| {
            p.inline_submit(&picks.review_id, &words, images, restore, composer, cx)
        });
        if sent {
            self.input.update(cx, |s, cx| s.set_value("", window, cx));
            self.forget_chips();
            cx.notify();
        }
        // Not sent (a draft that changed elsewhere, say): the card says why,
        // and the words stay in the box.
        true
    }
}
