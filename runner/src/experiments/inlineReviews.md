---
id: inlineReviews
name: Reviews in the thread
title: A design review's options are drawn in the thread, and the message box sends the answer
added: 2026-12-03
on: false
reminder: 0991d3ab
---

## What it does

When an agent puts up options to compare (its show_options), they're drawn in the thread itself while they wait for you, instead of as a small card that opens the comparison window. Each option has its name, the agent's note and its pictures, one under the other, with two pictures to a row when an option has several. Click an option's name to tick it, as many as you like, or None of them. What's ticked shows as chips over the message box, and sending a message, or just pressing Return, sends them as your answer with whatever you typed and pasted. Click a picture to make it bigger; a clip, a sound or a page opens in the comparison window to play. Open in a window still takes you to the board, for marking a picture or putting options side by side. Once it's answered, the review folds back to its small card. Mac, Windows and Linux app only: the phone and the website keep their board.

## Lives in

`desktop/gpui/src/review_window/inline.rs` (the card, its session, and the message box's chips and Send), called from `review_card` in `desktop/gpui/src/rows/cards.rs`, `send`, `has_send_content` and the chips' row in `desktop/gpui/src/composer.rs`, and `inline_reviews` in `RowsState` (`desktop/gpui/src/rows.rs`). The app's render tells the rows whether it's on (`set_inline_reviews_on` in `desktop/gpui/src/app.rs`). The runner has nothing of its own for it: the card answers through `reviews.save` and `reviews.respond`, as the window does. Specs: `features/review-inline.feature`.

## Taking it out

Delete `inline.rs` and its `mod` line, the two lines at the top of `review_card`, the `send_inline_answer`, `has_inline_picks` and `render_inline_picks` calls in `composer.rs`, `inline_reviews` in `RowsState`, the two lines in the app's render, the `reviewPicks` lines in the dump, `features/review-inline.feature` with its steps, and this file. A draft ticked in the thread is the review's own draft, so nothing is left behind.
