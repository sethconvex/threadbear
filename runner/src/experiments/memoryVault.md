---
id: memoryVault
name: Memory vault
title: Unified git-backed Markdown memory vault shared across all providers and runners
added: 2026-11-30
on: false
reminder: 44ae5d61
---

## What it does

Gives every provider (Claude, Codex, OpenCode, Grok, Gemini and Cursor) and every runner one git-backed Markdown memory store in `memory-vault/` inside Threadbear's data folder, so decisions and gotchas learned on one model or machine reach every other one. The vault splits into global (`global/RULES.md`, `global/MEMORY.md` and `global/topics/`), project (`projects/<id>/GOALS.md`, `STATE.md`, `NOTES.md`, `CREW.md`, `MEMORY.md`, `topics/` and coordinator-private `COORDINATOR.md`) and repo (`repos/<folder>/MEMORY.md` and `topics/`) scopes. On first use it copies existing `~/.claude/projects/*/memory/` files (rewriting relative topic links to `topics/`) and mirrors `projects.json` into `GOALS.md`, `STATE.md` and `NOTES.md` without overwriting vault `MEMORY.md` (and clearing mirrored files when emptied). Every vault file is HMAC-signed with the runner's startup token (`memory-vault-sigs.json`) so direct filesystem edits cannot bypass approval or quarantine gates. Each fresh session receives a cache-stable index prefix pointing to the vault on disk; normal threads and helpers receive `CREW.md` and `MEMORY.md` but never `COORDINATOR.md`, and clean-room subagents can opt out of project memory altogether (`memoryMode: "none"` or `"rules-only"`). Writes pass a two-tier trust gate: Tier-1 rule files (`RULES.md`, `CREW.md`, `COORDINATOR.md`) can never be overwritten directly by agents (trusted edits save to `memory-vault-proposals/`), and any write from untrusted external context or another runner quarantines into `memory-offers/`. On API 117 and newer, `memory-sync.ts` syncs `vault/...` files from the main Mac to follower runners through Convex and returns remote edits as offers.

## Lives in

`runner/src/memory-vault.ts` (vault layout, git initialization and worktree merges, 2-tier write gate, legacy bootstrap, role-aware brief builder, and desktop RPC methods `memoryVault.*`), `runner/src/librarian.ts` (background Dreamer loop `dreamSweep`), `runner/src/rpc-gate.ts` (blocks agent threads from approving/dismissing Tier-1 proposals), `runner/test/unit/memory-vault.test.ts`, its `memoryBrief` hook in `runner/src/runner.ts`, its construction, project listener, Librarian vault wiring and sync wiring in `runner/src/main.ts`, the `vault/...` path sync in `runner/src/memory-sync.ts` and `convex/memorySync.ts` (API 117, `VAULT_SYNC_API_VERSION` in `runner/src/sync.ts`), the GPUI desktop browser panel in `desktop/core/src/memory_vault.rs` and `desktop/gpui/src/memory_vault.rs` (`SidebarMode::Memory`), and `runner/src/experiments/memoryVault.md`.

## Taking it out

Delete `runner/src/memory-vault.ts`, `runner/test/unit/memory-vault.test.ts`, `desktop/core/src/memory_vault.rs`, `desktop/gpui/src/memory_vault.rs` and this file, remove `dreamSweep` from `runner/src/librarian.ts`, remove `memoryVault.*` from `runner/src/rpc-gate.ts`, remove `memoryBrief` from `runner/src/runner.ts`, remove `memoryVault`, `memoryBrief`, `memoryVaultMethods`, the `projects.updated` listener and `vault` in `memorySync` from `runner/src/main.ts`, remove `SidebarMode::Memory` wiring from `desktop/gpui/src/`, revert the `vault/` extension in `runner/src/memory-sync.ts` and `convex/memorySync.ts`, remove its paragraph from `docs/on-your-mac.md`, and run `npm run experiment-docs`. Files already written in `memory-vault/` stay on disk.
