---
id: livePagesList
name: Live pages list
title: Live pages: one list of every HTML page an agent showed or you opened, newest first, with search
added: 2026-12-11
on: false
reminder: 1456249a
---

## What it does

Every HTML page an agent shows you in a reply or pins, and every one you open in the side pane, goes on one list: Live pages, in the bar down the left. The newest page comes first, with its project below the title when known. Pick a page to open it beside the list, even when only its web copy remains. A project's threads get a Live pages panel with just that project's pages, and Open Anything (⌘K) finds a page by name. A switch hides the pages you only opened once. The list of files, the threads they came from and how often you opened them stay on this Mac in live-pages.json; only the web copies you already had are read from your backend.

## Lives in

`runner/src/live-pages-store.ts` (the record, the list and its requests), `pagesInEvent` in `runner/src/share-images.ts`, the store's wiring and `artifacts.manage`'s `source` in `runner/src/main.ts`, `artifactsList` in `runner/src/sync.ts`, `convex/sync.ts` and `convex/artifacts.ts`, and the Live pages page, panel and Open Anything group in `desktop/`. The contract is docs/protocol/connection.md, `artifacts.list`.

## Taking it out

Remove the store, its wiring in `main.ts` (keep `artifacts.manage` by path), `pagesInEvent`, the desktop page, panel and Open Anything group, and this file. Keep `sync:artifactsList` and `sync:artifactPreview` until no runner calls them, then drop them in a later backend version. live-pages.json in the data dir can be deleted.
