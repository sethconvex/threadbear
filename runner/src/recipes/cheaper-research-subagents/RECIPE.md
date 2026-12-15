---
name: Cheaper research subagents
icon: 🪶
description: Use smaller, faster models for read-only research and lookup subagents while keeping your top model for coding, debugging and architecture.
by: Mike
when: In every thread
color: #4f7fa8
---

## About

When an agent fans out several helper subagents to search a codebase, fetch docs
or scan logs, those helpers usually inherit the main thread's strongest model by
default. Across a busy week, read-only subagents can quietly use up a huge share
of your weekly quota on work that never needed top-tier reasoning.

With this on, agents pick a smaller, faster model for read-only research,
exploration, web fetching and log or archive lookups, while keeping your main
top model on subagents that write non-trivial code, debug tricky failures, audit
security, review diffs or make architectural calls. If you ask for a specific
model, they follow your pick.

## What it sets up

- Habit: Adds one short instruction to every thread while switched on
- Safe: Creates no schedules or files and never edits your CLAUDE.md or AGENTS.md; switch off to stop at once

## Example

You: Before we refactor billing, map out every file that touches invoices, webhooks and retry queues.

I'll fan out three read-only search subagents on a faster model (Sonnet) to map invoices, webhooks and retry queues in parallel, then handle the refactor plan here on the main model.

Card: Mapped billing touchpoints across 14 files
Options: Thanks

## Example 2

You: Spawn a subagent to audit our OAuth callback and session cookie handling for security flaws and write regression tests.

Security audits and writing regression tests need full reasoning, so I'm keeping the subagent on the main top model rather than downgrading it.

Card: Auth audit found 2 edge cases with tests added
Options: Thanks

## Example 3

You: Check what changed in the last three releases of our PDF library and look up whether the streaming API is still experimental.

I'll send a quick read-only lookup subagent on Haiku to check the release notes and docs, and bring back the short answer here.

Card: Streaming API is stable since v4.2
Options: Thanks

## Habit

When spawning subagents for read-only research, codebase exploration, web fetching, or log and archive lookups, pass a smaller, faster model (such as Sonnet, or Haiku for simple lookups, or your provider's fast tier) instead of inheriting the main thread's top model. Keep the main top-tier model for subagents that write non-trivial code, debug tricky failures, audit security, review diffs, or make architectural calls. Skip downgrading when the user asks for a specific model or when the subagent tool has no model option.
