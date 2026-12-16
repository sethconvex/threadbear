---
id: scheduleRunLog
name: Schedule run log
title: See recent runs and change a schedule in the main pane
added: 2026-12-15
on: false
reminder: 8a6a57de
---

## What it does

Click a schedule on the desktop to see the last 100 attempts this runner saw. Filter by Sent, Skipped or Failed, open the thread a message went to, or expand an attempt to see why it didn't send. Settings opens the editor in the same pane. History starts with the latest known result. A run on another machine may be missing if this runner was offline.

## Lives in

The local history in `runner/src/schedules.ts` and the Scheduled view in `desktop/gpui/src/scheduled.rs` and `schedule_detail.rs`.

## Taking it out

Remove the history and its request, the detail view and inline editor path. Have a row click open the existing editor sheet again.
