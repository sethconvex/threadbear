---
id: askBox
name: Ask for a thread
title: Ask for a thread: the Open Anything box finds a thread from a sentence about it, by asking the small model
added: 2026-12-10
on: false
reminder: cf8baa2e
---

## What it does

The Open Anything box (⌘K) can be told what a thread is about in a sentence, for when its name won't come: "the one where uploads kept failing halfway" finds "Make uploads resume after a crash". A name you're sure of still opens as before, with no model call. The runner hands your words to its small model (Haiku, on the pool your other small jobs use) with one line for each candidate thread: the start of its id, whether it's running, open, hibernating or archived, when it last did anything, its title, the librarian's line on where it's up to, and its search words. The candidates are every thread that isn't archived, the 50 archived ones that did something most recently, and the 100 other archived ones that share most words with what you typed. A thread in a private folder is never listed, nor one that was once in one, and only this runner's own threads are. The answer is up to three threads, best first, and the box opens the first by itself only when the model says it's sure. While the box is open the runner keeps one `claude` process started and waiting, so the answer takes about two seconds rather than three or four: it is stopped after 90 seconds unasked, and as soon as it has answered. Each ask is one small model call on your own login, written down as one line in `models/usage.ndjson` (`feature: "ask"`), without your words.

## Lives in

`runner/src/thread-ask.ts` (which threads are candidates, the line each gets, the prompt, reading the answer, and `ask.warm` and `ask.threads`), made in `runner/src/main.ts` beside Agent Archive with its methods added to `methods` and `models.stopWarm()` in the two stops; the process started ahead is `warmCli` in `runner/src/models/claude-pool.ts`, and `warm`, `stopWarm` and a generate's `waiting` in `runner/src/models/index.ts`, with `ahead` in `models/ledger.ts`; the app's side in `desktop/` (`desktop/core/src/ask_box.rs` and the Open Anything box); the contract in `docs/protocol/threads.md`, "Asking for a thread"

## Taking it out

Delete `thread-ask.ts` and its test, its lines in `main.ts` (`threadAsk`, `askMethods`, both `models.stopWarm()`), and the box's ask in `desktop/`. If nothing else starts a CLI ahead by then, also `warmCli` and `warmCliArgs` in `models/claude-pool.ts`, `warm`, `isWarm`, `stopWarm`, `takeWarm`, `waiting` and `timeoutMs` in `models/index.ts`, `ahead` in `models/ledger.ts`, and their tests in `models-pool.test.ts`. Nothing is kept on disk but lines in `models/usage.ndjson`.
