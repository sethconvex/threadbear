---
id: runnerScreens
name: Runner screens
title: Runner screens: a screen icon on a runner in the Runners panel opens that machine's screen in your browser
added: 2026-12-08
on: false
reminder: b28ac48b
---

## What it does

Each runner you've given a screen address gets a screen icon in the Runners panel, beside its build. Clicking it, or picking "<name>'s screen" in Open Anything (⌘K, type "screen" or the runner's name), opens that address in your browser: a remote screen you already run on that machine, such as a [Voxl](https://github.com/tembo/voxl) stream behind `tailscale serve`. Threadbear doesn't start, reach or check the screen itself. Addresses go in this Mac's `runner.json`, keyed by the runner's name or id:

```json
"screens": { "studio": "https://studio.example.ts.net:6901/" }
```

Only https addresses, or http on this Mac (`localhost`, `127.0.0.1`), are used. An address can carry the screen's sign-in (Voxl's `?token=`); it stays in this Mac's `runner.json` and the browser's history, and never goes to the backend.

## Lives in

`runner/src/runner-screens.ts` adds `screenUrl` to `runners.list` (`withScreens` in `Scheduler.runners`, `runner/src/schedules.ts`), from `screens` in runner.json (`RunnerJson`, `runner/src/config.ts`). The app's `RunnerInfo.screen_url` (`desktop/core/src/remote.rs`) and the icon in `render_runner_header` (`desktop/gpui/src/runners_panel.rs`), which opens it through `open_gate::open_web`, and `Page::Screen` in Open Anything (`desktop/core/src/open_anything.rs`, `anything_pages` and `open_anything_page` in `desktop/gpui/src/open_anything.rs`). `features/runners.feature` and `features/open-anything.feature` try them.

## Taking it out

Delete this file, `runner-screens.ts`, `screens` in `RunnerJson`, the `withScreens` calls in `schedules.ts` and their tests in `schedules.test.ts`, `screenUrl` in `docs/protocol/types.md`, `screen_url` in `remote.rs` and the icon in `runners_panel.rs`, `Page::Screen` in both `open_anything.rs`, and their scenarios.
