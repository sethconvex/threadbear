---
id: weaveMerge
name: Semantic merge on land
title: Semantic merge on land: uses weave-driver during tb land so parallel threads editing different functions in one file don't conflict
added: 2026-11-30
on: false
reminder: 7e86d92a
---

## What it does

Uses Ataraxy Labs' open-source `weave-driver` (tree-sitter entity-level merge) during `tb land`'s rebases, merges and group stacking (`git merge-tree`), so two parallel threads adding or editing different functions in the same source file land cleanly instead of hitting a line-level conflict. Threadbear resolves `weave-driver` from your `PATH` or `~/.local/bin`, `~/.cargo/bin`, Homebrew and passes it directly on git's command line (`-c merge.default=weave`) after `safe-git.ts`'s repo-config overrides, without editing `.gitattributes` or `.git/info/attributes` and without trusting repository git config. Explicit `.gitattributes` rules (such as `merge=union`) still take precedence, and binary or unsupported files fall back to standard git behavior. Sets `WEAVE_STATS=1` during those merges so `weave stats` tracks auto-resolved conflicts in `~/.weave/stats.json`. If `weave-driver` is not installed, `tb land` prints a note and falls back to git's built-in merge.

## Lives in

`runner/src/weave-merge.ts` (`findWeaveDriver`, `weaveMergeArgs`), `LandOptions.mergeDriver` and `mergeGit` in `runner/src/worktrees.ts`, `MergeDriverFlags` in `runner/src/format-replay.ts`, the `experimentOn(cfg.home, 'weaveMerge')` lookup in `runner/src/cli.ts`, and `runner/test/unit/weave-merge.test.ts`.

## Taking it out

Delete `runner/src/weave-merge.ts`, `runner/test/unit/weave-merge.test.ts` and this file, remove `mergeDriver` and `mergeGit` from `runner/src/worktrees.ts`, remove `MergeDriverFlags` and `mergeRun` from `runner/src/format-replay.ts`, remove the `weaveMerge` lookup from `runner/src/cli.ts`, remove its paragraph from `docs/on-your-mac.md`, and run `npm run experiment-docs`.
