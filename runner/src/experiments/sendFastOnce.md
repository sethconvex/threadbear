---
id: sendFastOnce
name: Send fast once
title: Right-click Send for one faster reply on a supported Claude or Codex model
added: 2026-12-13
on: false
reminder: f86bc342
---

## What it does

In the desktop app, type a message and right-click Send. Choose Send fast once to ask the same model for a faster reply. Claude uses paid credits outside your plan. Codex uses more of your allowance. The next message goes at your usual speed. The choice appears for supported models on this computer when you’re starting a turn. You can keep the Send later arrow hidden.

## Lives in

The desktop Send menu in `composer_send.rs`, the local `fastOnce` option in `threads.create` and `threads.send` (docs/protocol/threads.md), the runner’s message queue and the Claude and Codex adapters.

## Taking it out

Remove the menu item and the fastOnce request and queue fields, the model support flag and the two adapter overrides. Remove this file and its feature scenario and regenerate the experiment docs.
