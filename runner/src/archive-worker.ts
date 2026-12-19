// The thread index's worker threads (archive-search.ts has the runner's side
// and says why). node:sqlite is synchronous, so building the index and
// answering searches happen here, never on the runner's main thread, and in
// two workers: one that writes (role "index") and one that only reads and
// answers (role "query"), so a slow search never holds up indexing and a
// long catch-up never holds up a search.
//
// The index worker's queues, in order: a thread read_thread is waiting on,
// threads with new events (from the live stream), threads whose indexing
// failed and are due to be tried again, then the look for values the
// archive's text in Convex wasn't masked with (which gets at least one
// slice in SCAN_SHARE while threads are live), then the catch-up of
// everything else, newest first. Each turn indexes one thread for at most SLICE_MS and
// then lets messages in. The catch-up sleeps as long as it worked after each
// slice, so it takes at most half a core and leaves the machine to what
// Mike's doing.
import { parentPort, workerData } from 'node:worker_threads';
import { ArchiveIndex, maskedEpoch, type Cut } from './archive-index.ts';
import { Looks } from './archive-looks.ts';
import { KnownValues } from './secret-values.ts';
import { redactSecrets, SCRUB_RULES_VERSION } from './redaction.ts';
import { packFiles } from './archive-format.ts';
import type { ArchiveReply, ArchiveRequest } from './archive-search.ts';

const SLICE_MS = 50;
// A thread that failed is tried again after this, doubling each time, up to an hour.
const RETRY_MS = 30_000;
const RETRY_MAX_MS = 3600_000;

const role: 'index' | 'query' = (workerData as { role?: 'index' | 'query' } | undefined)?.role ?? 'index';
let index: ArchiveIndex | undefined;
let known: KnownValues | undefined;
const live = new Map<string, Cut[]>();
let backfill: { id: string; cuts: Cut[] }[] = [];
const failed = new Map<string, { cuts: Cut[]; tries: number; due: number; error: string }>();
const urgent: { id: number; threadId: string; cuts: Cut[]; until: number }[] = [];
let wake: (() => void) | undefined;
let statusDue = false;
// The looks through what the archive may hold in Convex for values it
// wasn't masked with (archive-looks.ts): where each is in its thread, and
// the values it looks for there, fixed as that thread's look began.
const looks = new Looks({ next: () => index!.scanNext(), step: (found, cursor, maxMs) => index!.scanStep(found, cursor, maxMs), found: scanFor });
// Of the slices while live threads are being indexed, the look gets at least one in this many.
const SCAN_SHARE = 4;
let liveTurns = 0;
// Each value known now and the epoch it was learned in (ArchiveIndex.noteValues).
let epochs = new Map<string, number>();
// The newest epoch of a value the scrub masked since the index last asked (maskedBy).
let maskedSince = 0;

// The values of each epoch and before, as a matcher of their own (maskedEpoch).
const upTo = new Map<number, KnownValues>();
function masksUpTo(epoch: number): (text: string) => string {
  let m = upTo.get(epoch);
  if (!m) {
    m = new KnownValues({ env: {}, folders: false });
    m.adopt([...epochs].filter(([, e]) => e <= epoch).map(([v]) => v));
    upTo.set(epoch, m);
  }
  const matcher = m;
  return (text) => matcher.mask(text);
}

// The values now, to the index: a new one is given an epoch, which every
// thread the archive holds text of is behind, so it's looked at for it.
function noteValues(values: string[]): void {
  if (role !== 'index' || !index) return;
  index.noteValues(values);
  epochs = new Map(values.map((v) => [v, index!.epochOf(v) ?? index!.valuesEpoch()]));
  upTo.clear();
  looks.changed();
  statusDue = true;
}

// The values a thread's look looks for: those known now newer than its `cov`.
function scanFor(cov: number): (text: string, before: string, after: string) => boolean {
  const matcher = new KnownValues({ env: {}, folders: false });
  matcher.adopt([...epochs].filter(([, e]) => e > cov).map(([v]) => v));
  return (text, before, after) => matcher.maskBetween(text, before, after) !== text;
}

function post(m: ArchiveReply): void {
  parentPort!.postMessage(m);
}

function scrub(text: string): string {
  if (!known) throw new Error('no secret values yet');
  const masked = known.mask(text);
  if (masked !== text) maskedSince = Math.max(maskedSince, maskedEpoch(text, masked, epochs, index!.valuesEpoch(), masksUpTo));
  return redactSecrets(masked).text;
}

function maskedBy(): number {
  const e = maskedSince;
  maskedSince = 0;
  return e;
}

function mask(text: string, before: string, after: string): string {
  if (!known) throw new Error('no secret values yet');
  return known.maskBetween(text, before, after);
}

function pending(): number {
  const ids = new Set(live.keys());
  for (const b of backfill) ids.add(b.id);
  for (const id of failed.keys()) ids.add(id);
  return ids.size;
}

function stats() {
  return { pending: pending(), failed: failed.size, ...index!.stats() };
}

function fail(id: string, cuts: Cut[], e: unknown): void {
  const was = failed.get(id);
  const tries = (was?.tries ?? 0) + 1;
  const error = e instanceof Error ? e.message : String(e);
  failed.set(id, { cuts, tries, due: Date.now() + Math.min(RETRY_MAX_MS, RETRY_MS * 2 ** (tries - 1)), error });
  live.delete(id);
  backfill = backfill.filter((b) => b.id !== id);
  // A parked look on it waits no more: it's looked at again once it's read whole.
  looks.stop(id);
  post({ log: `indexing a thread failed (try ${tries}): ${error}`, threadId: id });
  statusDue = true;
}

function indexed(id: string): void {
  failed.delete(id);
  live.delete(id);
  backfill = backfill.filter((b) => b.id !== id);
  statusDue = true;
  // All of it in: one the look passed over (not all in yet) may be due
  // now, and its own look, parked, goes on first.
  looks.changed(id);
}

function open(req: Extract<ArchiveRequest, { kind: 'init' }>): void {
  // First, so no look of the old database survives a new one that fails to open.
  looks.reset();
  index?.close();
  index = undefined;
  index = new ArchiveIndex({ dbFile: req.dbFile, threadsDir: req.threadsDir, scrub, mask, maskedBy, readOnly: role === 'query' });
  if (known) noteValues(known.values());
}

function answer(req: ArchiveRequest): unknown {
  if (req.kind === 'init') {
    open(req);
    return undefined;
  }
  if (req.kind === 'values') {
    known ??= new KnownValues({ env: {}, folders: false });
    known.adopt(req.values);
    noteValues(req.values);
    return undefined;
  }
  if (!index) throw new Error('the index is not open');
  switch (req.kind) {
    case 'threads': {
      // Every thread that's this runner's now, newest first: anything else
      // leaves the index, and each one behind is caught up.
      // Held ones (their folder's secrets not read yet) stay, but wait.
      const keep = new Set(req.threads.map((t) => t.id));
      const hold = new Set(req.hold ?? []);
      for (const id of index.ids()) {
        if (keep.has(id)) continue;
        index.drop(id);
        index.noteRefusal(id, undefined);
        looks.stop(id);
      }
      for (const id of failed.keys()) if (!keep.has(id)) failed.delete(id);
      backfill = req.threads.filter((t) => !hold.has(t.id) && !failed.has(t.id) && index!.needs(t.id, t.cuts));
      statusDue = true;
      return undefined;
    }
    case 'update':
      for (const t of req.threads) {
        const f = failed.get(t.id);
        // A failed one waits its turn to be tried again.
        if (f) f.cuts = t.cuts;
        else live.set(t.id, t.cuts);
      }
      statusDue = true;
      return undefined;
    case 'drop':
    case 'exclude':
      live.delete(req.threadId);
      failed.delete(req.threadId);
      backfill = backfill.filter((b) => b.id !== req.threadId);
      if (req.kind === 'exclude') index.exclude(req.threadId);
      else {
        index.drop(req.threadId);
        index.noteRefusal(req.threadId, undefined);
      }
      looks.stop(req.threadId);
      statusDue = true;
      return undefined;
    case 'excluded':
      return index.excludedIds();
    case 'search':
      return index.search(req.options);
    case 'range':
      return index.range(req.threadId, req.fromSeq, req.toSeq, req.maxChars, req.charOffset);
    case 'status':
      return stats();
    case 'uploadState':
      return { threads: index.uploadState(), excluded: index.excludedIds(), uncleared: index.unclearedIds(), holdMs: index.holdLeft() };
    case 'refusal':
      index.noteRefusal(req.threadId, req.refusal);
      return undefined;
    case 'clearRedo':
      index.clearRedo(req.threadId, req.redo, req.again);
      return undefined;
    case 'cleared':
      index.noteCleared(req.threadId);
      return undefined;
    case 'sent':
      for (const [id, through] of req.marks) index.noteSent(id, through, req.doubt);
      looks.changed();
      return undefined;
    case 'chunk': {
      // The archive's files for one stretch of the thread (archive-format.ts),
      // masked with the values known now. A failure is that thread's own
      // (a block that won't fit, a row that won't inflate): said as such.
      if (!known) throw new Error('no secret values yet');
      try {
        const c = index.chunk(req.threadId, req.from, req.to, { maxChars: req.maxChars, maxBlock: req.maxBlock, maxBytes: req.maxFile, maxEvent: req.maxEvent });
        if (!c) return undefined;
        // Nothing in it (events that make no document): no file, only the mark moves.
        const files = !c.blocks.length ? [] : packFiles({ rules: SCRUB_RULES_VERSION, threadId: req.threadId, fromSeq: c.fromSeq, toSeq: c.toSeq, ...(c.cut ? { cut: c.cut } : {}) }, c.blocks, req.maxFile);
        return { fromSeq: c.fromSeq, toSeq: c.toSeq, files, events: new Set(c.blocks.map((b) => b.seq)).size, chars: c.chars, full: c.full, rules: SCRUB_RULES_VERSION };
      } catch (e) {
        return { fault: e instanceof Error ? e.message : String(e) };
      }
    }
    case 'catchUp':
      // Answered by the pump, when it's done or out of time.
      urgent.push({ id: req.id, threadId: req.threadId, cuts: req.cuts, until: Date.now() + req.maxMs });
      return LATER;
  }
}
const LATER = Symbol('later');

parentPort?.on('message', (req: ArchiveRequest) => {
  let reply: ArchiveReply | undefined;
  try {
    const value = answer(req);
    if (value !== LATER) reply = { id: req.id, ok: true, value };
  } catch (e) {
    reply = { id: req.id, ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  if (reply) post(reply);
  wake?.();
});

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const yieldNow = () => new Promise<void>((r) => setImmediate(r));

async function pump(): Promise<void> {
  for (;;) {
    if (statusDue && index) {
      statusDue = false;
      try {
        post({ status: stats() });
      } catch {
        // Asked again next time.
      }
    }
    const now = Date.now();
    for (const [id, f] of failed) if (f.due <= now && !live.has(id)) live.set(id, f.cuts);
    const scanning = index && known ? looks.due() : false;
    if (!index || !known || (!urgent.length && !live.size && !backfill.length && !scanning)) {
      // Woken for a thread due to be tried again, or a parked look due to go on.
      const nextDue = Math.min(...[...failed.values()].map((f) => f.due), looks.nextAt() ?? Infinity);
      await Promise.race([new Promise<void>((r) => (wake = r)), ...(Number.isFinite(nextDue) ? [sleep(Math.max(10, nextDue - Date.now()))] : [])]);
      wake = undefined;
      continue;
    }
    const started = Date.now();
    const u = urgent[0];
    if (u) {
      let done = false;
      let error: string | undefined;
      try {
        done = index.catchUp(u.threadId, u.cuts, SLICE_MS * 2).done;
        if (done) indexed(u.threadId);
      } catch (e) {
        error = e instanceof Error ? e.message : String(e);
        fail(u.threadId, u.cuts, e);
      }
      if (done || error || Date.now() >= u.until) {
        urgent.shift();
        // Out of time, part read: read to the end with the live ones.
        if (!done && !error) live.set(u.threadId, u.cuts);
        post({ id: u.id, ok: true, value: { done, ...(error ? { error } : {}) } });
      }
      await yieldNow();
      continue;
    }
    // Live threads first, but a look that's due gets a slice in SCAN_SHARE.
    if (live.size && !(scanning && ++liveTurns >= SCAN_SHARE)) {
      const [id, cuts] = live.entries().next().value!;
      live.delete(id);
      try {
        if (index.catchUp(id, cuts, SLICE_MS).done) indexed(id);
        else live.set(id, cuts);
      } catch (e) {
        fail(id, cuts, e);
      }
      await yieldNow();
      continue;
    }
    // Values the archive's text in Convex may not have been masked with,
    // before the backfill: until it's looked, Convex may hold one.
    if (scanning) {
      liveTurns = 0;
      try {
        if (looks.step(SLICE_MS)) statusDue = true;
      } catch (e) {
        post({ log: `looking for newly learned values failed: ${e instanceof Error ? e.message : String(e)}` });
        await sleep(RETRY_MS);
      }
      // With nothing live, low priority: as long asleep as it worked.
      if (live.size) await yieldNow();
      else await sleep(Math.max(5, Date.now() - started));
      continue;
    }
    const next = backfill[0]!;
    try {
      if (index.catchUp(next.id, next.cuts, SLICE_MS).done) indexed(next.id);
    } catch (e) {
      fail(next.id, next.cuts, e);
    }
    // Low priority: as long asleep as it worked.
    await sleep(Math.max(5, Date.now() - started));
  }
}

if (role === 'index') void pump();
post({ ready: true });
