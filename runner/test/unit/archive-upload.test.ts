// The archive's text to Convex (archive-upload.ts, archive-index.ts's
// upload state and chunks; docs/archive-search-plan.md stage 2): only what
// the thread index holds, once it can't change, uploaded and recorded
// before the mark moves; what changes after is dropped and sent again; and
// nothing at all with the experiment off, sync off or an old backend.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir } from '../helpers/tmp.ts';
import { ArchiveIndex, maskedEpoch, type ScanCursor } from '../../src/archive-index.ts';
import { Looks, MAX_WAITS } from '../../src/archive-looks.ts';
import { formatArchiveLimits, parseSize } from '../../src/archive-limits.ts';
import { DatabaseSync } from 'node:sqlite';
import { blockText, inflateRaw, packFiles, readHeader } from '../../src/archive-format.ts';
import { ArchiveSearch, type IndexedThread } from '../../src/archive-search.ts';
import { ArchiveUploader, formatArchiveUpload, type AddText, type AddTextAnswer, type ArchiveTextBackend, type BuiltChunk, type DropAnswer, type TextMark, type TextSource, type TextThreadAnswer } from '../../src/archive-upload.ts';
import { KnownValues } from '../../src/secret-values.ts';
import { redactSecrets, SCRUB_RULES_VERSION } from '../../src/redaction.ts';
import { nullLogger } from '../../src/log.ts';

const T0 = Date.parse('2026-12-01T00:00:00Z');
const A = '11111111-aaaa-4000-8000-000000000001';
const B = '22222222-bbbb-4000-8000-000000000002';
const SECRET = 'Zq7xW9pL2mN4vB8kR3tY';
const LATER = 'Wp4kD7nQ2xV9sL3mT8zC';

type Ev = Record<string, unknown> & { type: string };
class Thread {
  seq = 0;
  readonly dir: string;
  readonly id: string;
  constructor(dir: string, id: string) {
    this.dir = dir;
    this.id = id;
    fs.mkdirSync(path.join(dir, id, 'blobs'), { recursive: true });
  }
  get file(): string {
    return path.join(this.dir, this.id, 'events.ndjson');
  }
  add(...evs: Ev[]): number {
    for (const e of evs) {
      this.seq++;
      fs.appendFileSync(this.file, JSON.stringify({ seq: this.seq, ts: new Date(T0 + this.seq * 60_000).toISOString(), threadId: this.id, ...e }) + '\n');
    }
    return this.seq;
  }
}
// A thread's file written anew the way the runner does it (runner/moves.ts):
// a file of its own, renamed over the old, so a new inode on every system.
// (Deleted and then made again, Linux hands the old inode straight back, and
// the same bytes are then the same file: nothing to read again.)
function replaceFile(file: string, bytes: Buffer): void {
  fs.writeFileSync(`${file}.tmp`, bytes);
  fs.renameSync(`${file}.tmp`, file);
}
const user = (text: string): Ev => ({ type: 'user.message', text, images: [] });
const agent = (text: string): Ev => ({ type: 'assistant.text', itemId: `a${Math.random()}`, text });
const call = (itemId: string, name: string, input: Record<string, unknown>): Ev => ({ type: 'tool.call', itemId, name, kind: 'command', title: name, input });
const result = (itemId: string, text: string, extra: Record<string, unknown> = {}): Ev => ({ type: 'tool.result', itemId, ok: true, text, truncated: false, images: [], ...extra });
const diff = (itemId: string, file: string, line: string): Ev => ({ type: 'edit.diff', itemId, path: file, hunks: [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 1, lines: [`+${line}`] }] });
const turnEnd: Ev = { type: 'turn.completed', turnId: 't' };

// An index as the worker keeps one (archive-worker.ts): the values it masks
// with, noted with their epochs, and a piece its scrub masked a known value
// in said so (as the newest epoch: the worker's answer when it can't tell which).
// A value gone is forgotten at once unless a test says how long it's waited for.
function openIndex(dbFile: string, threadsDir: string, known: KnownValues, o: { holdMs?: number; now?: () => number } = {}): ArchiveIndex {
  let masked = 0;
  const index: ArchiveIndex = new ArchiveIndex({
    dbFile,
    threadsDir,
    holdMs: o.holdMs ?? 0,
    ...(o.now ? { now: o.now } : {}),
    scrub: (t) => {
      const m = known.mask(t);
      if (m !== t) masked = index.valuesEpoch();
      return redactSecrets(m).text;
    },
    mask: (t, b, a) => known.maskBetween(t, b, a),
    maskedBy: () => {
      const e = masked;
      masked = 0;
      return e;
    },
  });
  index.noteValues(known.values());
  // Read to the end unless a test asks for a slice: the upload waits for a
  // thread read whole, and a busy machine can stop a slice short.
  const catchUp = index.catchUp.bind(index);
  index.catchUp = (id, cuts, maxMs) => {
    if (maxMs !== undefined) return catchUp(id, cuts, maxMs);
    let events = 0;
    for (;;) {
      const r = catchUp(id, cuts);
      events += r.events;
      if (r.done) return { done: true, events };
    }
  };
  return index;
}
function setup(values: string[] = []) {
  const home = tmpDir();
  const threadsDir = path.join(home, 'threads');
  const known = new KnownValues({ env: {}, folders: false });
  known.adopt(values);
  const dbFile = path.join(home, 'archive-search', 'index.db');
  const index = openIndex(dbFile, threadsDir, known);
  return { home, threadsDir, index, known, dbFile };
}
// A value learned: the worker's copy and the index's epochs, as a values message does.
function learn(index: ArchiveIndex, known: KnownValues, values: string[]): void {
  known.adopt(values);
  index.noteValues(values);
}
// Every look due (archive-worker.ts's pump, all at once), a slice of
// `maxMs` at a time: how many slices it took.
function scanAll(index: ArchiveIndex, known: KnownValues, maxMs = 60_000): number {
  let slices = 0;
  for (let c = index.scanNext(); c; c = index.scanNext()) {
    const matcher = new KnownValues({ env: {}, folders: false });
    matcher.adopt(known.values().filter((v) => (index.epochOf(v) ?? 0) > c!.cov));
    const found = (t: string, b: string, a: string) => matcher.maskBetween(t, b, a) !== t;
    while (!c.done) {
      c = index.scanStep(found, c, maxMs);
      assert.ok(++slices < 100_000, 'a look that never ends');
    }
  }
  return slices;
}
const stateOf = (index: ArchiveIndex, id: string) => index.uploadState().find((s) => s.id === id);

// Every block of a stretch's files, as Convex would read them back.
function blocksOf(files: Uint8Array[]) {
  return files.flatMap((f) => {
    const h = readHeader(f);
    assert.ok('header' in h);
    return h.blocks.map((b) => ({ seq: b.seq, piece: b.piece, kind: b.kind, tool: b.tool, text: blockText(f.subarray(b.start, b.end)) }));
  });
}
// An event's text in the files, its pieces joined, by seq.
const textsOf = (files: Uint8Array[]) => {
  const out = new Map<number, string>();
  for (const b of blocksOf(files)) out.set(b.seq, (out.get(b.seq) ?? '') + b.text);
  return out;
};

// ---- what the index says can go

test('a stretch is settled up to the oldest tool still running; a turn\'s end lets a stuck one go', () => {
  const { index, threadsDir } = setup();
  const t = new Thread(threadsDir, A);
  t.add(user('hello'), agent('working'), call('c1', 'Bash', { command: 'make' }), agent('meanwhile'));
  index.catchUp(A);
  assert.equal(stateOf(index, A)!.settled, 2, 'up to the call');
  t.add(result('c1', 'built'));
  index.catchUp(A);
  assert.equal(stateOf(index, A)!.settled, 5);
  // A background job that never answers: its turn's end gives it out as known.
  t.add(call('c2', 'Bash', { command: 'sleep 999', run_in_background: true }));
  index.catchUp(A);
  assert.equal(stateOf(index, A)!.settled, 5);
  t.add(turnEnd);
  index.catchUp(A);
  assert.equal(stateOf(index, A)!.settled, 7);
});

test("a stretch's blocks are exactly the index's text: withheld tools empty and named, secrets scrubbed, a blob whole, nothing unfinished", () => {
  const { index, threadsDir } = setup([SECRET]);
  const t = new Thread(threadsDir, A);
  const blob = Array.from({ length: 30_000 }, (_, i) => `line ${i} of the build log`).join('\n');
  fs.writeFileSync(path.join(threadsDir, A, 'blobs', 'r1.txt'), blob);
  t.add(user(`my key is ${SECRET} café ☕`), call('e', 'Bash', { command: 'env' }), result('e', `HOME=/x\nTOKEN=${SECRET}`), call('r', 'Bash', { command: 'cat log' }), result('r', blob.slice(0, 100), { truncated: true, blobPath: '/elsewhere/r1.txt' }));
  t.add(call('open', 'Bash', { command: 'still going' }));
  index.catchUp(A);
  const s = stateOf(index, A)!;
  assert.equal(s.settled, 5);
  const c = index.chunk(A, 0, s.settled, { maxChars: 1 << 30, maxBlock: 9 << 20 })!;
  assert.equal(c.toSeq, 5);
  const files = packFiles({ rules: SCRUB_RULES_VERSION, threadId: A, fromSeq: 0, toSeq: 5 }, c.blocks, 9 << 20);
  const texts = textsOf(files);
  // Each event as the index's own read gives it.
  for (const e of index.range(A, 0, 5, 1 << 30).events) assert.equal(texts.get(e.seq), e.text, `seq ${e.seq}`);
  const all = [...texts.values()].join('\n');
  assert.ok(!all.includes(SECRET));
  assert.ok(all.includes('café ☕'));
  assert.ok(all.includes('line 29999 of the build log'), 'the blob whole');
  assert.ok(!all.includes('still going'), 'not finished, not in');
  const kinds = blocksOf(files).map((b) => b.kind);
  assert.ok(kinds.includes('withheld:environment dump') || kinds.some((k) => k.startsWith('withheld:')), kinds.join());
  assert.ok(blocksOf(files).filter((b) => b.kind.startsWith('withheld')).every((b) => b.text === ''));
});

test('a stretch closes between events at about the size asked, every piece of one event together', () => {
  const { index, threadsDir } = setup();
  const t = new Thread(threadsDir, A);
  for (let i = 0; i < 20; i++) t.add(agent(`event ${i} `.padEnd(1000, 'x')));
  index.catchUp(A);
  const first = index.chunk(A, 0, 20, { maxChars: 5000, maxBlock: 9 << 20 })!;
  assert.equal(first.full, true);
  assert.deepEqual([first.fromSeq, first.toSeq], [0, 5]);
  const rest = index.chunk(A, 6, 20, { maxChars: 1 << 30, maxBlock: 9 << 20 })!;
  assert.deepEqual([rest.toSeq, rest.full, rest.blocks.length], [20, false, 15]);
  // A piece too big for a file goes as a note saying so, not cut silently.
  const tiny = index.chunk(A, 1, 1, { maxChars: 1 << 30, maxBlock: 10 })!;
  assert.match(new TextDecoder().decode(inflateRaw(tiny.blocks[0]!.z!)), /too big for one archive file/);
});

test('what changes after it was in is marked to redo: a tool withheld at last, a rewind, the file rewritten; a move-in note is seen', () => {
  const { index, threadsDir } = setup();
  const t = new Thread(threadsDir, A);
  t.add(user('start'), call('p', 'apply_patch', { patch: 'x' }), turnEnd);
  index.catchUp(A);
  assert.equal(stateOf(index, A)!.redo, undefined);
  // The patch, given out at its turn's end, turns out to write a secret file.
  t.add(diff('p', '/repo/.env', 'K=v'));
  index.catchUp(A);
  assert.equal(stateOf(index, A)!.redo, 2);
  index.clearRedo(A, 2);
  assert.equal(stateOf(index, A)!.redo, undefined);
  t.add({ type: 'thread.rewound', fromSeq: 1, toSeq: 3 });
  index.catchUp(A);
  assert.equal(stateOf(index, A)!.redo, 1);
  index.clearRedo(A, 1);
  // Rewritten under it: what this runner uploaded, again (from its move-in note: the upload's to say).
  fs.writeFileSync(t.file, '');
  t.seq = 0;
  t.add(user('Moved from the laptop'), { type: 'system.note', text: 'Moved from Laptop to Mini, in /x.' }, user('after'));
  index.catchUp(A);
  assert.equal(stateOf(index, A)!.redo, undefined);
  assert.equal(stateOf(index, A)!.again, 1);
  assert.equal(stateOf(index, A)!.whole, true);
  assert.equal(stateOf(index, A)!.movedIn, 2);
  index.clearRedo(A, undefined, 1);
  assert.equal(stateOf(index, A)!.again, undefined);
});

// ---- the uploader, against a backend that behaves as convex/archive.ts

// As convex/archive.ts has it: a page of files a dropText, stretches whole.
const DROP_ROWS = 200;

type Row = { threadId: string; fromSeq: number; toSeq: number; part: number; storageId: string; sha256: string };
type Mark = TextMark & { holes?: { from: number; to: number }[] };
// What a 151 backend answers: no `high`, a drop to nothing deletes the mark, no re-send tickets.
// A re-send, as archiveFiles.ts isResendOf has it: past what's held, up to `high`.
const isResend = (m: Mark | undefined, toSeq: number) => Boolean(m && toSeq > m.throughSeq && toSeq <= (m.high ?? -1));

class FakeBackend {
  files = new Map<string, Uint8Array>();
  rows: Row[] = [];
  stored = new Map<string, Mark>();
  urls: string[] = [];
  calls: string[] = [];
  fail?: string;
  // Threads no longer this runner's (dropText refuses them), and whether the owner allows it at all.
  notMine = new Set<string>();
  allowed = true;
  // An upload the route turns away for good (413), by the bytes.
  refuseUpload?: (bytes: Uint8Array) => boolean;
  // Uploads no stretch named, deleted by discard.
  discarded: string[] = [];
  // API 152 (high, keep, resend, the limit); false: as 151 answers.
  v152 = true;
  // The deployment's text and its limit, as usage says them; `full`: new text refused (at the limit).
  total = 0;
  limit = 700;
  full = false;
  // Tickets asked as re-sends, and those Convex took as such (by its own mark).
  resends: string[] = [];
  // Each stretch stored adds its bytes to the deployment's total.
  grow = false;
  // The route turning away every upload's body as over (a 429, finishTextUpload's 'later').
  routeFull = false;
  // Sizes said with tickets (152).
  sizes: (number | undefined)[] = [];
  private n = 0;
  async uploadUrl(resend?: { threadId: string; toSeq: number }, bytes?: number): Promise<string> {
    this.calls.push(resend ? 'uploadUrl resend' : 'uploadUrl');
    this.sizes.push(bytes);
    if (!this.allowed) throw Object.assign(new Error('not allowed'), { data: { kind: 'forbidden' } });
    if (this.fail === 'later') throw Object.assign(new Error('at the cap'), { data: { kind: 'retryLater' } });
    if (this.fail === 'rateLimited') throw Object.assign(new Error('600 an hour'), { data: { kind: 'rateLimited' } });
    const m = resend && this.v152 ? this.stored.get(resend.threadId) : undefined;
    const again = isResend(m, resend?.toSeq ?? -1);
    if (again) this.resends.push(`${resend!.threadId} ${resend!.toSeq}`);
    if (this.full && !again) throw Object.assign(new Error('at the limit'), { data: { kind: 'retryLater' } });
    const url = `https://site.example/archive/upload?ticket=${++this.n}`;
    this.urls.push(url);
    return url;
  }
  async upload(url: string, bytes: Uint8Array): Promise<string> {
    this.calls.push('upload');
    if (this.fail === 'network') throw new Error('fetch failed');
    if (this.routeFull) throw Object.assign(new Error('upload refused: HTTP 429'), { data: { kind: 'retryLater' } });
    if (this.refuseUpload?.(bytes)) throw Object.assign(new Error('upload refused: HTTP 413'), { data: { kind: 'tooMany' } });
    const id = `s${url.split('=')[1]}`;
    this.files.set(id, bytes);
    return id;
  }
  async addText(a: AddText): Promise<AddTextAnswer> {
    this.calls.push(`addText ${a.fromSeq}${a.gap ? ' gap' : ''}`);
    const discard = () => a.files.forEach((f) => this.files.delete(f.storageId));
    if (!this.allowed) return (discard(), { notAllowed: true });
    if (this.closedAdd) return (discard(), { closed: true });
    if (this.notMine.has(a.threadId)) return (discard(), { refused: "not this runner's thread" });
    const m = this.stored.get(a.threadId);
    const expected = (m?.throughSeq ?? -1) + 1;
    const overlaps = this.rows.some((r) => r.threadId === a.threadId && r.toSeq >= a.fromSeq);
    if ((m && a.fromSeq < expected) || (a.fromSeq > expected && !a.gap) || overlaps) return (discard(), { stale: true, throughSeq: m?.throughSeq ?? -1 });
    if (this.full && a.files.length && !(this.v152 && isResend(m, a.toSeq))) return (discard(), { over: true });
    for (const [part, f] of a.files.entries()) this.rows.push({ threadId: a.threadId, fromSeq: a.fromSeq, toSeq: a.toSeq, part, storageId: f.storageId, sha256: f.sha256 });
    const holes = a.fromSeq > expected ? [...(m?.holes ?? []), { from: expected, to: a.fromSeq - 1 }] : m?.holes;
    if (this.grow) this.total += a.files.reduce((n, f) => n + (this.files.get(f.storageId)?.length ?? 0), 0);
    const high = a.files.length ? Math.max(m?.high ?? -1, a.toSeq) : m?.high;
    const h = this.v152 && high !== undefined ? { high } : {};
    this.stored.set(a.threadId, { threadId: a.threadId, throughSeq: a.toSeq, rules: a.rules, ...(holes ? { holes } : {}), ...h });
    return { ok: true, throughSeq: a.toSeq, ...h, usage: this.usage() };
  }
  usage() {
    return { bytes: 0, files: this.rows.length, total: this.total, ...(this.v152 ? { textTotal: this.total, limit: this.limit } : {}), cap: this.limit, allowance: this.limit };
  }
  async dropText(threadId: string, fromSeq: number, keep?: boolean): Promise<DropAnswer> {
    this.calls.push(`dropText ${fromSeq}`);
    if (keep) this.kept.push(threadId);
    if (this.notMine.has(threadId)) return { refused: "not this runner's thread" };
    const mine = this.rows.filter((r) => r.threadId === threadId && r.toSeq >= fromSeq).sort((x, y) => y.fromSeq - x.fromSeq || y.part - x.part);
    let low = Infinity;
    let more = false;
    let last: number | undefined;
    let top = -1;
    const gone = new Set<Row>();
    for (const r of mine) {
      if (gone.size >= DROP_ROWS && r.fromSeq !== last) {
        more = true;
        break;
      }
      top = Math.max(top, r.toSeq);
      gone.add(r);
      this.files.delete(r.storageId);
      low = Math.min(low, r.fromSeq);
      last = r.fromSeq;
    }
    this.rows = this.rows.filter((r) => !gone.has(r));
    const m = this.stored.get(threadId);
    if (!m) return { throughSeq: -1, more };
    const through = Math.max(-1, Math.min(m.throughSeq, low - 1, more ? Infinity : fromSeq - 1));
    const top2 = Math.max(m.high ?? -1, top);
    if (through < 0 && !(keep && this.v152 && top2 >= 0)) {
      this.stored.delete(threadId);
      return { throughSeq: -1, more };
    }
    const high = this.v152 && top2 >= 0 ? { high: top2 } : {};
    this.stored.set(threadId, { ...m, throughSeq: through, ...high });
    return { throughSeq: through, more, ...high };
  }
  // Threads dropped with `keep`.
  kept: string[] = [];
  marksCalls = 0;
  async marksPage(): Promise<{ marks: TextMark[]; usage: { bytes: number; files: number; cap: number; allowance: number } }> {
    this.marksCalls++;
    return { marks: [...this.stored.values()].map((m) => ({ threadId: m.threadId, throughSeq: m.throughSeq, ...(m.rules !== undefined ? { rules: m.rules } : {}), ...(this.v152 && m.high !== undefined ? { high: m.high } : {}) })), usage: this.usageAlone() };
  }
  usageCalls = 0;
  usageAlone() {
    return { ...this.usage(), files: 0, allowance: this.allowed ? this.limit : 0 };
  }
  // Every thread closed (being cleared): asked about, and never uploaded.
  closedAll = false;
  // Closed only to addText (cleared after the question).
  closedAdd = false;
  asked: string[] = [];
  async thread(threadId: string): Promise<TextThreadAnswer> {
    this.calls.push('thread');
    this.asked.push(threadId);
    if (this.closedAll) return { closed: true };
    if (this.notMine.has(threadId)) return { refused: "not this runner's thread" };
    const m = this.stored.get(threadId);
    return { throughSeq: m?.throughSeq ?? -1, ...(m?.rules !== undefined ? { rules: m.rules } : {}), ...(m?.high !== undefined && this.v152 ? { high: m.high } : {}) };
  }
  async discard(ids: string[]): Promise<void> {
    this.calls.push('discard');
    for (const id of ids) {
      if (this.rows.some((r) => r.storageId === id)) continue;
      this.files.delete(id);
      this.discarded.push(id);
    }
  }
  get api(): ArchiveTextBackend {
    return {
      uploadUrl: (r, n) => this.uploadUrl(r, n),
      upload: (u, b) => this.upload(u, b),
      addText: (a) => this.addText(a),
      dropText: (t, f, k) => this.dropText(t, f, k),
      marks: () => this.marksPage(),
      thread: (t) => this.thread(t),
      discard: (ids) => this.discard(ids),
      ...(this.v152 ? { usage: async () => (this.usageCalls++, this.usageAlone()) } : {}),
    };
  }
  // The text Convex holds of a thread, by seq.
  texts(threadId: string): Map<number, string> {
    return textsOf(this.rows.filter((r) => r.threadId === threadId).sort((a, b) => a.fromSeq - b.fromSeq || a.part - b.part).map((r) => this.files.get(r.storageId)!));
  }
}

// An index of its own as the uploader's source, as the worker answers.
function source(index: ArchiveIndex, excluded?: () => string[]): TextSource {
  return {
    // A test's own list of private threads, or the index's (all of them may have text in Convex).
    state: async () => {
      const ex = excluded ? excluded() : index.excludedIds();
      const holdMs = index.holdLeft();
      return { threads: index.uploadState(), excluded: ex, uncleared: excluded ? ex : index.unclearedIds(), ...(holdMs !== undefined ? { holdMs } : {}) };
    },
    refusal: async (id, r) => index.noteRefusal(id, r),
    chunk: async (a) => {
      const c = index.chunk(a.threadId, a.from, a.to, { maxChars: a.maxChars, maxBlock: a.maxBlock, maxBytes: a.maxFile, maxEvent: a.maxEvent });
      if (!c) return undefined;
      const files = c.blocks.length ? packFiles({ rules: SCRUB_RULES_VERSION, threadId: a.threadId, fromSeq: c.fromSeq, toSeq: c.toSeq, ...(c.cut ? { cut: c.cut } : {}) }, c.blocks, a.maxFile) : [];
      return { fromSeq: c.fromSeq, toSeq: c.toSeq, files, events: new Set(c.blocks.map((b) => b.seq)).size, chars: c.chars, full: c.full, rules: SCRUB_RULES_VERSION } satisfies BuiltChunk;
    },
    clearRedo: async (id, redo, again) => index.clearRedo(id, redo, again),
    cleared: async (id) => index.noteCleared(id),
    sent: async (marks, doubt) => {
      for (const [id, through] of marks) index.noteSent(id, through, doubt);
    },
  };
}

type Limits = { chunkChars?: number; maxFile?: number; maxEvent?: number };
function uploader(o: { index: ArchiveIndex; backend: () => ArchiveTextBackend | 'tooOld' | undefined; on?: () => boolean; clock?: { t: number }; excluded?: () => string[]; limits?: Limits; isPrivate?: (id: string) => boolean; mine?: () => Set<string>; source?: TextSource }) {
  const clock = o.clock ?? { t: T0 };
  return new ArchiveUploader({
    on: o.on ?? (() => true),
    backend: o.backend,
    source: o.source ?? source(o.index, o.excluded),
    sha256: (b) => crypto.createHash('sha256').update(b).digest('hex'),
    log: nullLogger,
    now: () => clock.t,
    ...(o.limits ? { limits: o.limits } : {}),
    ...(o.isPrivate ? { isPrivate: o.isPrivate } : {}),
    ...(o.mine ? { mine: o.mine } : {}),
  });
}

test('what has settled goes up, the mark moving only once it is recorded; a second look sends nothing', async () => {
  const { index, threadsDir } = setup();
  const t = new Thread(threadsDir, A);
  t.add(user('upload me'), agent('sure'), call('c', 'Bash', { command: 'ls' }));
  index.catchUp(A);
  const be = new FakeBackend();
  const u = uploader({ index, backend: () => be.api });
  await u.run();
  assert.equal(be.stored.get(A)!.throughSeq, 2);
  assert.deepEqual([...be.texts(A).values()], ['upload me', 'sure']);
  const before = be.calls.length;
  await u.run();
  assert.equal(be.calls.length, before, 'nothing new');
  t.add(result('c', 'a.txt'), turnEnd);
  index.catchUp(A);
  await u.run();
  assert.equal(be.stored.get(A)!.throughSeq, 5);
  assert.match(be.texts(A).get(3)!, /^Bash/);
  assert.equal(u.status().state, 'up');
  assert.match(formatArchiveUpload(u.status()), /archive upload: 2 files/);
});

test('a failed upload leaves the mark, and after a sleep goes again with a fresh URL; over the cap it pauses and says so', async () => {
  const { index, threadsDir } = setup();
  const t = new Thread(threadsDir, A);
  t.add(user('one'), user('two'));
  index.catchUp(A);
  const be = new FakeBackend();
  const clock = { t: T0 };
  const u = uploader({ index, backend: () => be.api, clock });
  be.fail = 'network';
  await u.run();
  assert.equal(be.stored.get(A), undefined);
  assert.equal(u.status().state, 'error');
  // Asleep for hours (a ticket lasts one): the next look is a new URL.
  be.fail = undefined;
  await u.run();
  assert.equal(be.urls.length, 1, 'waits out its backoff');
  clock.t += 3 * 3600_000;
  await u.run();
  assert.equal(be.urls.length, 2);
  assert.notEqual(be.urls[0], be.urls[1]);
  assert.equal(be.stored.get(A)!.throughSeq, 2);
  // Over the cap: paused a while, tb status says so, then tries again.
  t.add(user('three'));
  index.catchUp(A);
  be.fail = 'later';
  await u.run();
  assert.equal(u.status().state, 'over');
  assert.match(formatArchiveUpload(u.status()), /new text paused at the archive's limit/);
  be.fail = undefined;
  clock.t += 60_000;
  await u.run();
  assert.equal(be.stored.get(A)!.throughSeq, 2, 'still paused');
  clock.t += 20 * 60_000;
  await u.run();
  assert.equal(be.stored.get(A)!.throughSeq, 3);
});

test('a restart goes on from the mark in Convex, not from the start', async () => {
  const { index, threadsDir } = setup();
  const t = new Thread(threadsDir, A);
  t.add(user('one'), user('two'));
  index.catchUp(A);
  const be = new FakeBackend();
  await uploader({ index, backend: () => be.api }).run();
  t.add(user('three'));
  index.catchUp(A);
  const again = uploader({ index, backend: () => be.api });
  await again.run();
  assert.equal(be.marksCalls, 2, 'each read the marks first');
  assert.deepEqual(be.rows.map((r) => [r.fromSeq, r.toSeq]), [
    [0, 2],
    [3, 3],
  ]);
});

test("nothing is called with the experiment off, sync not connected, or a backend too old for it", async () => {
  const { index, threadsDir } = setup();
  new Thread(threadsDir, A).add(user('quiet'));
  index.catchUp(A);
  const be = new FakeBackend();
  const off = uploader({ index, backend: () => be.api, on: () => false });
  await off.run();
  assert.equal(off.status().state, 'off');
  const notYet = uploader({ index, backend: () => undefined });
  await notYet.run();
  const old = uploader({ index, backend: () => 'tooOld' });
  await old.run();
  assert.equal(old.status().state, 'tooOld');
  assert.match(formatArchiveUpload(old.status()), /backend is too old/);
  assert.deepEqual(be.calls, []);
  assert.equal(be.marksCalls, 0);
});

test('a change after upload is dropped from there and sent again; a private thread leaves Convex; older rules go again', async () => {
  const { index, threadsDir } = setup();
  const t = new Thread(threadsDir, A);
  t.add(user('before'), call('p', 'apply_patch', { patch: 'the patch text' }), turnEnd, user('after'));
  index.catchUp(A);
  const be = new FakeBackend();
  let excluded: string[] = [];
  const u = uploader({ index, backend: () => be.api, excluded: () => excluded });
  await u.run();
  assert.match(be.texts(A).get(2)!, /the patch text/);
  // The patch writes a secret file after all: from its call again, withheld now.
  t.add(diff('p', '/repo/.env', 'K=v'));
  index.catchUp(A);
  await u.run();
  assert.ok(be.calls.includes('dropText 2'));
  assert.equal(be.texts(A).get(2), '');
  assert.ok(![...be.texts(A).values()].join().includes('the patch text'));
  assert.equal(stateOf(index, A)!.redo, undefined, 'seen to');
  assert.equal(be.texts(A).get(1), 'before');
  // Scrubbed under older rules: dropped and sent again.
  be.stored.set(A, { ...be.stored.get(A)!, rules: SCRUB_RULES_VERSION - 1 });
  const fresh = uploader({ index, backend: () => be.api, excluded: () => excluded });
  await fresh.run();
  assert.ok(be.calls.includes('dropText 0'));
  assert.equal(be.stored.get(A)!.rules, SCRUB_RULES_VERSION);
  assert.equal(be.texts(A).get(1), 'before');
  // Its folder made private: nothing of it stays.
  index.exclude(A);
  excluded = [A];
  await fresh.run();
  assert.equal(be.stored.get(A), undefined);
  assert.equal(be.rows.length, 0);
});

test('a thread moved here uploads only what came after its move: the other runner\'s stretch is its own', async () => {
  const { index, threadsDir } = setup();
  const t = new Thread(threadsDir, A);
  t.add(user('on the other runner'), agent('its words'), { type: 'system.note', text: 'Moved from Laptop to Mini, in /x.' }, user('here now'));
  index.catchUp(A);
  const be = new FakeBackend();
  be.stored.set(A, { threadId: A, throughSeq: 1, rules: SCRUB_RULES_VERSION });
  await uploader({ index, backend: () => be.api }).run();
  assert.deepEqual(be.rows.map((r) => [r.fromSeq, r.toSeq]), [[3, 4]]);
  assert.deepEqual([...be.texts(A).keys()], [3, 4]);
  // Past the mark on purpose, so said: the backend records the gap as a hole.
  assert.ok(be.calls.includes('addText 3 gap'));
  assert.deepEqual(be.stored.get(A)!.holes, [{ from: 2, to: 2 }]);
  // With no mark at all (the other runner never uploaded), still only from the note.
  const be2 = new FakeBackend();
  await uploader({ index, backend: () => be2.api }).run();
  assert.deepEqual(be2.rows.map((r) => [r.fromSeq, r.toSeq]), [[3, 4]]);
});

test('a thread being worked on holds its text up to five minutes, unless its turn ends with enough to be worth a file or a stretch is full; what it holds is not built again', async () => {
  const { index, threadsDir } = setup();
  const t = new Thread(threadsDir, A);
  const clock = { t: T0 };
  const be = new FakeBackend();
  const src = source(index);
  let builds = 0;
  const counted: TextSource = { ...src, chunk: (a) => (builds++, src.chunk(a)) };
  const u = uploader({ index, backend: () => be.api, clock, limits: { chunkChars: 40_000 }, source: counted });
  t.add(user('go'));
  index.catchUp(A);
  u.noteEvent(A, 'user.message');
  await u.run();
  assert.equal(be.rows.length, 0, 'a turn going, under five minutes');
  await u.run();
  await u.run();
  assert.equal(builds, 1, 'held, and nothing new: not built again');
  // A short turn that ends: still held (a file of its own would count for more than it is).
  t.add(agent('short answer'), turnEnd);
  index.catchUp(A);
  u.noteEvent(A, 'turn.completed');
  await u.run();
  assert.equal(be.rows.length, 0, 'a short turn ended, held');
  assert.equal(builds, 2, 'built again once there was more');
  clock.t += 5 * 60_000;
  await u.run();
  assert.equal(be.rows.length, 1, 'five minutes on, it goes');
  assert.equal(be.stored.get(A)!.throughSeq, 3);
  // A turn that ends with enough text: at once.
  t.add(user('next'));
  index.catchUp(A);
  u.noteEvent(A, 'user.message');
  t.add(agent('z'.repeat(20_000)), turnEnd);
  index.catchUp(A);
  u.noteEvent(A, 'turn.completed');
  await u.run();
  assert.equal(be.rows.length, 2, 'a turn ended worth a file');
  // A full stretch, mid-turn: at once.
  t.add(user('more'));
  index.catchUp(A);
  u.noteEvent(A, 'user.message');
  t.add(agent('x'.repeat(50_000)), agent('y'));
  index.catchUp(A);
  u.noteEvent(A, 'assistant.text');
  await u.run();
  assert.equal(be.rows.length, 3, 'a full stretch goes at once');
  u.close();
});

// ---- the whole runner side: workers, index and uploader together

function meta(id: string): IndexedThread {
  return { id, title: id.slice(0, 4), cwd: '/tmp/repo', lastActivityAt: new Date(T0).toISOString() };
}
async function until(f: () => Promise<boolean> | boolean, what: string): Promise<void> {
  for (let i = 0; i < 300; i++) {
    if (await f()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.fail(what);
}

test('the runner side uploads what its index holds, read back the same: never a private thread, nor one whose folder\'s secrets are unread', async () => {
  const home = tmpDir();
  const threadsDir = path.join(home, 'threads');
  const a = new Thread(threadsDir, A);
  a.add(user(`plain words and a key ${SECRET}`), call('c', 'Bash', { command: 'echo hi' }), result('c', 'hi'), turnEnd, user(`a password not known yet ${LATER}`), turnEnd);
  const b = new Thread(threadsDir, B);
  b.add(user('private words'));
  const C = '33333333-cccc-4000-8000-000000000003';
  const c = new Thread(threadsDir, C);
  c.add(user('unread folder words'));
  const known = new KnownValues({ env: {}, folders: false });
  known.adopt([SECRET]);
  known.folderRead = (dir) => dir !== '/tmp/unread';
  const recs = new Map<string, IndexedThread>([
    [A, meta(A)],
    [C, { ...meta(C), cwd: '/tmp/unread' }],
  ]);
  const be = new FakeBackend();
  const s = new ArchiveSearch({
    home,
    log: nullLogger,
    on: () => true,
    known,
    scrub: (t) => t,
    threads: () => [...recs.values()],
    thread: (id) => recs.get(id),
    isPrivate: (id) => id === B,
    ids: () => [A, B, C],
    text: { backend: () => be.api, sha256: (x) => crypto.createHash('sha256').update(x).digest('hex') },
  });
  try {
    s.start();
    await until(async () => (await s.search(B, { query: 'plain' }).catch(() => '')).includes('11111111'), 'indexed');
    await until(async () => {
      await s.uploadNow();
      return (be.stored.get(A)?.throughSeq ?? -1) >= 6;
    }, 'uploaded');
    assert.ok(be.texts(A).get(5)!.includes(LATER), 'not known when it went up');
    // Learned now: the worker looks for it in what went up, and that thread goes again, masked.
    known.adopt([SECRET, LATER]);
    await until(async () => {
      await s.uploadNow();
      const t5 = be.texts(A).get(5);
      return t5 !== undefined && !t5.includes(LATER);
    }, 'sent again masked');
    // Learned a moment before its stretch is built: masked in it, not 5 s later.
    const NEWV = 'Jm6pT3wQ9zR2kV8nX5bL';
    a.add(user(`fresh words ${NEWV}`), turnEnd);
    await s.range(A, { fromSeq: 7 });
    known.adopt([SECRET, LATER, NEWV]);
    await s.uploadNow();
    const fresh = be.texts(A).get(7);
    assert.ok(fresh?.includes('fresh words') && !fresh.includes(NEWV), String(fresh));
    const texts = be.texts(A);
    const read = await s.range(A, { fromSeq: 1 });
    assert.ok(!texts.get(1)!.includes(SECRET), 'scrubbed');
    assert.ok(read.includes(texts.get(1)!.slice(0, 20)), 'what the index holds');
    assert.ok(![...be.stored.keys()].includes(B), 'never the private one');
    assert.ok(![...be.stored.keys()].includes(C), 'nor one whose folder is unread');
    assert.match(String(s.status()?.upload?.state), /up/);
  } finally {
    await s.close();
  }
});

// ---- the stage 2 review's findings (docs/archive-search-plan.md, stage 2)

const LATE = 'Hq3vN8xT2pK7wZ5mR9bY';

test('a value learned after the text was indexed is masked on the way up, never sent as it was kept', async () => {
  const { index, threadsDir, known } = setup();
  new Thread(threadsDir, A).add(user(`the password is ${LATE} ok`), agent('noted'));
  index.catchUp(A);
  known.adopt([LATE]);
  const be = new FakeBackend();
  await uploader({ index, backend: () => be.api }).run();
  const text = be.texts(A).get(1)!;
  assert.ok(!text.includes(LATE), text);
  assert.match(text, /the password is \[REDACTED\] ok/);
});

test('a value learned after the text went up is looked for in what was sent, and that thread dropped and sent again masked', async () => {
  const { index, threadsDir, known } = setup();
  new Thread(threadsDir, A).add(user('nothing here'), user(`the password is ${LATE} ok`), agent('noted'));
  new Thread(threadsDir, B).add(user('another thread'));
  index.catchUp(A);
  index.catchUp(B);
  const be = new FakeBackend();
  const u = uploader({ index, backend: () => be.api });
  await u.run();
  assert.ok(be.texts(A).get(2)!.includes(LATE), 'went up before it was known');
  learn(index, known, [LATE]);
  assert.ok(scanAll(index, known) > 0);
  assert.equal(index.scanNext(), undefined, 'looked at, and remembered');
  assert.equal(stateOf(index, A)!.redo, 2, 'from the event that has it');
  assert.equal(stateOf(index, B)!.redo, undefined);
  await u.run();
  assert.ok(be.calls.includes('dropText 2'));
  assert.ok(![...be.texts(A).values()].join().includes(LATE));
  assert.equal(be.texts(A).get(1), 'nothing here');
  // A slice at a time: where it stopped, it goes on.
  const NEXT = 'Xr5tB2nM8kQ4wP7zL3vJ';
  const t = new Thread(threadsDir, '44444444-dddd-4000-8000-000000000004');
  for (let i = 0; i < 50; i++) t.add(user(`event ${i}`));
  t.add(user(`and ${NEXT}`));
  index.catchUp(t.id);
  index.noteSent(t.id, 51);
  learn(index, known, [LATE, NEXT]);
  const slices = scanAll(index, known, 0);
  assert.ok(slices > 10, `${slices} slices`);
  assert.equal(stateOf(index, t.id)!.redo, 51);
});

test('a drop goes on until the backend says there is no more, a page at a time, before the redo is forgotten', async () => {
  const { index, threadsDir } = setup();
  const t = new Thread(threadsDir, A);
  for (let i = 0; i < 260; i++) t.add(user(`event ${i}`));
  index.catchUp(A);
  const be = new FakeBackend();
  // 260 files already up, one an event (another look's doing).
  for (let seq = 0; seq <= 260; seq++) {
    be.rows.push({ threadId: A, fromSeq: seq, toSeq: seq, part: 0, storageId: `pre${seq}`, sha256: 'x' });
    be.files.set(`pre${seq}`, packFiles({ rules: SCRUB_RULES_VERSION, threadId: A, fromSeq: seq, toSeq: seq }, [], 1 << 20)[0]!);
  }
  be.stored.set(A, { threadId: A, throughSeq: 260, rules: SCRUB_RULES_VERSION });
  t.add({ type: 'thread.rewound', fromSeq: 5, toSeq: 6 });
  index.catchUp(A);
  assert.equal(stateOf(index, A)!.redo, 5);
  const u = uploader({ index, backend: () => be.api });
  await u.run();
  assert.equal(be.calls.filter((c) => c === 'dropText 5').length, 2, 'two pages');
  assert.equal(be.rows.filter((r) => r.storageId.startsWith('pre') && r.toSeq >= 5).length, 0, 'none of what was there from the rewind on');
  assert.equal(stateOf(index, A)!.redo, undefined);
  // And a private one: every page of it.
  index.exclude(A);
  await uploader({ index, backend: () => be.api, excluded: () => [A], mine: () => new Set([A]) }).run();
  assert.equal(be.rows.filter((r) => r.threadId === A).length, 0);
  assert.equal(be.stored.get(A), undefined);
});

test('the cached marks never skip a drop: a private thread, or a redo, whose files came after the marks were read', async () => {
  const { index, threadsDir } = setup();
  const ta = new Thread(threadsDir, A);
  ta.add(user('mine'), user('more'));
  index.catchUp(A);
  const be = new FakeBackend();
  let excluded: string[] = [];
  const u = uploader({ index, backend: () => be.api, excluded: () => excluded, mine: () => new Set([A, B]) });
  await u.run();
  // B moved here with its files (rehomeRows), its folder private here: the cached marks don't have it.
  be.rows.push({ threadId: B, fromSeq: 0, toSeq: 3, part: 0, storageId: 'b0', sha256: 'x' });
  be.stored.set(B, { threadId: B, throughSeq: 3 });
  excluded = [B];
  await u.run();
  assert.equal(be.rows.filter((r) => r.threadId === B).length, 0);
  assert.equal(be.stored.get(B), undefined);
  // A redo whose mark the cache lost (read again since): the drop is asked anyway.
  const v = uploader({ index, backend: () => be.api });
  await v.run();
  be.rows.push({ threadId: A, fromSeq: 3, toSeq: 9, part: 0, storageId: 'a9', sha256: 'x' });
  be.stored.set(A, { threadId: A, throughSeq: 9, rules: SCRUB_RULES_VERSION });
  ta.add({ type: 'thread.rewound', fromSeq: 1, toSeq: 1 });
  index.catchUp(A);
  await v.run();
  assert.equal(be.rows.some((r) => r.storageId === 'a9'), false);
});

test('a thread found private as it is about to go is never uploaded, whatever the sweep has done', async () => {
  const { index, threadsDir } = setup();
  new Thread(threadsDir, A).add(user('private words'));
  index.catchUp(A);
  const be = new FakeBackend();
  await uploader({ index, backend: () => be.api, isPrivate: () => true }).run();
  assert.deepEqual(be.calls, []);
  assert.equal(be.rows.length, 0);
});

test('a runner key not allowed yet waits, plainly, with nothing tried; refused at the URL, the same', async () => {
  const { index, threadsDir } = setup();
  new Thread(threadsDir, A).add(user('hello'));
  index.catchUp(A);
  const be = new FakeBackend();
  be.allowed = false;
  const clock = { t: T0 };
  const u = uploader({ index, backend: () => be.api, clock });
  await u.run();
  assert.equal(u.status().state, 'notAllowed');
  assert.equal(u.status().error, undefined);
  assert.equal(be.calls.filter((c) => c === 'uploadUrl').length, 0);
  assert.match(formatArchiveUpload(u.status()), /hasn't allowed this runner/);
  // Allowed: on after its pause.
  be.allowed = true;
  clock.t += 16 * 60_000;
  await u.run();
  assert.equal(be.stored.get(A)!.throughSeq, 1);
  // With no usage in the marks (an older answer), the URL's refusal pauses it the same way.
  const be2 = new FakeBackend();
  be2.allowed = false;
  const api = { ...be2.api, marks: async () => ({ marks: [] }) };
  const w = uploader({ index, backend: () => api });
  await w.run();
  assert.equal(w.status().state, 'notAllowed');
  assert.equal(be2.calls.filter((c) => c === 'uploadUrl').length, 1);
});

test("one very big event is cut to what one event may take, said in the header, every file under the size; one thread's refusal leaves the rest going", async () => {
  const { index, threadsDir } = setup();
  const t = new Thread(threadsDir, A);
  // About 4 MB that won't compress much, in pieces of about a megabyte.
  const blob = Array.from({ length: 4 }, () => crypto.randomBytes(768 * 1024).toString('base64')).join('\n');
  fs.writeFileSync(path.join(threadsDir, A, 'blobs', 'big.txt'), blob);
  t.add(call('r', 'Bash', { command: 'cat big' }), result('r', blob.slice(0, 100), { truncated: true, blobPath: '/x/big.txt' }), turnEnd);
  while (!index.catchUp(A).done);
  const limits = { maxFile: 1536 * 1024, maxEvent: 2 * 1024 * 1024 };
  const be = new FakeBackend();
  await uploader({ index, backend: () => be.api, limits }).run();
  const files = be.rows.filter((r) => r.threadId === A).map((r) => be.files.get(r.storageId)!);
  assert.ok(files.length >= 2, `${files.length} files`);
  for (const f of files) assert.ok(f.length <= limits.maxFile, `a file of ${f.length}`);
  const headers = files.map((f) => readHeader(f)).map((h) => ('header' in h ? h.header : undefined));
  assert.ok(headers.every((h) => h?.cut?.includes(2)), 'the header says seq 2 was cut');
  assert.match(be.texts(A).get(2)!, /more than the archive takes of one event/);
  // B's refused by the route for good; A, older, still goes.
  const { index: index2, threadsDir: dir2 } = setup();
  new Thread(dir2, A).add(user('older'));
  index2.catchUp(A);
  const b = new Thread(dir2, B);
  b.seq = 5;
  b.add(user('newer, refused'));
  index2.catchUp(B);
  const be2 = new FakeBackend();
  be2.refuseUpload = (bytes) => new TextDecoder().decode(bytes).includes(B);
  const u = uploader({ index: index2, backend: () => be2.api });
  await u.run();
  assert.equal(be2.stored.get(A)!.throughSeq, 1);
  assert.equal(u.status().state, 'up');
  assert.equal(u.status().skipped, 1);
  assert.match(formatArchiveUpload(u.status()), /1 left for an hour/);
});

test('a thread moved here says its gap on purpose, and a rewind across the move-in note leaves a hole said, not sealed', async () => {
  const { index, threadsDir } = setup();
  const t = new Thread(threadsDir, A);
  t.add(user('on the other runner'), agent('its words'), { type: 'system.note', text: 'Moved from Laptop to Mini, in /x.' }, user('here now'));
  index.catchUp(A);
  const be = new FakeBackend();
  // The other runner's file, 0 to 2, carried over by the move.
  be.rows.push({ threadId: A, fromSeq: 0, toSeq: 2, part: 0, storageId: 'theirs', sha256: 'x' });
  be.stored.set(A, { threadId: A, throughSeq: 2, rules: SCRUB_RULES_VERSION });
  const u = uploader({ index, backend: () => be.api });
  await u.run();
  assert.ok(be.calls.includes('addText 3'), be.calls.join());
  // Rewound across the note: the other runner's file goes (it holds the rewound text), and the hole is said.
  t.add({ type: 'thread.rewound', fromSeq: 1, toSeq: 1 }, user('after the rewind'));
  index.catchUp(A);
  await u.run();
  assert.equal(be.rows.some((r) => r.storageId === 'theirs'), false);
  assert.ok(be.calls.includes('addText 3 gap'), be.calls.join());
  assert.deepEqual(be.stored.get(A)!.holes, [{ from: 0, to: 2 }]);
  assert.deepEqual([...be.texts(A).keys()], [3, 4, 6]);
});

// ---- the stage 2 review, round 2 (docs/archive-search-plan.md, stage 2)

test('every drop due goes before anything is sent: at the cap a redo still goes, look after look, and so does a private thread', async () => {
  const { index, threadsDir } = setup();
  const a = new Thread(threadsDir, A);
  a.add(user('a one'), user('a two'));
  const b = new Thread(threadsDir, B);
  b.add(user('b one'), user('b two'));
  index.catchUp(A);
  index.catchUp(B);
  const be = new FakeBackend();
  const clock = { t: T0 };
  const u = uploader({ index, backend: () => be.api, clock, limits: { chunkChars: 1 } });
  // A stretch an event, and each thread asked about first: two looks' share.
  await u.run();
  await u.run();
  assert.equal(be.stored.get(B)!.throughSeq, 2);
  // A, newest (first in line), has more to send; the archive is at its cap.
  a.add(user('a three'));
  index.catchUp(A);
  be.fail = 'later';
  b.add({ type: 'thread.rewound', fromSeq: 2, toSeq: 2 });
  index.catchUp(B);
  await u.run();
  assert.equal(u.status().state, 'over');
  assert.ok(be.calls.includes('dropText 2'), be.calls.join());
  assert.deepEqual([...be.texts(B).keys()], [1]);
  // Paused: the next look sends nothing, but drops what's due.
  b.add({ type: 'thread.rewound', fromSeq: 1, toSeq: 1 });
  index.catchUp(B);
  clock.t += 60_000;
  const urls = be.urls.length;
  await u.run();
  assert.ok(be.calls.includes('dropText 1'));
  assert.equal(be.texts(B).size, 0);
  assert.equal(be.urls.length, urls, 'nothing tried to go');
  assert.equal(u.status().state, 'over');
  index.exclude(A);
  await u.run();
  assert.equal(be.stored.get(A), undefined, 'a private thread, while paused');
});

test('an index made again, with a value learned since the text went up: once Convex says what it holds, that text is looked at for it and redone', async () => {
  const { index, threadsDir, dbFile } = setup();
  new Thread(threadsDir, A).add(user('nothing'), user(`the password is ${LATE} ok`), agent('noted'));
  index.catchUp(A);
  const be = new FakeBackend();
  await uploader({ index, backend: () => be.api }).run();
  assert.ok(be.texts(A).get(2)!.includes(LATE));
  index.close();
  fs.rmSync(path.dirname(dbFile), { recursive: true });
  // Learned while it was stopped: the new index masks it as it's built, so its text can't show it.
  const known = new KnownValues({ env: {}, folders: false });
  known.adopt([LATE]);
  const fresh = openIndex(dbFile, threadsDir, known);
  fresh.catchUp(A);
  assert.equal(fresh.scanNext(), undefined, 'nothing known to be in Convex yet');
  const u = uploader({ index: fresh, backend: () => be.api });
  await u.run();
  // The marks say Convex holds it: looked at, and the piece masked as it went in counts as found.
  assert.ok(scanAll(fresh, known) > 0);
  assert.equal(stateOf(fresh, A)!.redo, 2);
  await u.run();
  assert.ok(be.calls.includes('dropText 2'));
  assert.ok(![...be.texts(A).values()].join().includes(LATE));
  assert.equal(fresh.scanNext(), undefined);
  // A mark for a thread not in the index yet is kept for when it is.
  const C = '33333333-cccc-4000-8000-000000000003';
  new Thread(threadsDir, C).add(user('later in'));
  fresh.noteSent(C, 1);
  fresh.catchUp(C);
  assert.ok(fresh.scanNext(), 'due a look as soon as it is in');
  // Convex holding more than this index sent (another runner's, say): looked at for every value, old ones too.
  const o = setup([SECRET]);
  new Thread(o.threadsDir, A).add(user('plain'), user('plain too'), user(`theirs had ${SECRET}`));
  o.index.catchUp(A);
  o.index.chunk(A, 0, 2, { maxChars: 1 << 30, maxBlock: 9 << 20 });
  assert.equal(o.index.scanNext(), undefined, 'what it sent was masked with it');
  o.index.noteSent(A, 3);
  scanAll(o.index, o.known);
  assert.equal(stateOf(o.index, A)!.redo, 3);
});

test('a value gone and back keeps what was looked at, unless anything was built or looked at without it', () => {
  const { index, threadsDir, known } = setup();
  const t = new Thread(threadsDir, A);
  for (let i = 0; i < 5; i++) t.add(user(`event ${i}`));
  index.catchUp(A);
  index.chunk(A, 0, 5, { maxChars: 1 << 30, maxBlock: 9 << 20 });
  learn(index, known, [LATE]);
  scanAll(index, known);
  assert.equal(index.scanNext(), undefined);
  // Gone for a moment (a file read mid-write), nothing built meanwhile: not looked at again.
  learn(index, known, []);
  learn(index, known, [LATE]);
  assert.equal(index.scanNext(), undefined);
  // Gone while a stretch was built without it: back, the thread is looked at for it again.
  learn(index, known, []);
  t.add(user(`now with ${LATE}`));
  index.catchUp(A);
  index.chunk(A, 6, 6, { maxChars: 1 << 30, maxBlock: 9 << 20 });
  learn(index, known, [LATE]);
  assert.ok(index.scanNext());
  scanAll(index, known);
  assert.equal(stateOf(index, A)!.redo, 6);
  index.clearRedo(A, 6);
  // Gone and back during a look that began with it, a stretch built without it meanwhile: looked at again after.
  const NEXT = 'Xr5tB2nM8kQ4wP7zL3vJ';
  learn(index, known, [LATE, NEXT]);
  let c = index.scanNext()!;
  const matcher = new KnownValues({ env: {}, folders: false });
  matcher.adopt([NEXT]);
  const found = (x: string, b: string, a: string) => matcher.maskBetween(x, b, a) !== x;
  c = index.scanStep(found, c, 0);
  assert.ok(!c.done);
  learn(index, known, [LATE]);
  t.add(user(`and ${NEXT}`));
  index.catchUp(A);
  index.chunk(A, 7, 7, { maxChars: 1 << 30, maxBlock: 9 << 20 });
  learn(index, known, [LATE, NEXT]);
  while (!c.done) c = index.scanStep(found, c, 60_000);
  assert.ok(index.scanNext(), 'due again: the stretch built while it was gone');
  scanAll(index, known);
  assert.equal(stateOf(index, A)!.redo, 7);
});

test("a look stopped mid-event goes on with the piece before it; one cut short by a restart isn't counted, and one finished is", () => {
  const { index, threadsDir, known, dbFile } = setup();
  const t = new Thread(threadsDir, A);
  const blob = Array.from({ length: 120_000 }, (_, i) => `line ${i} of a long log`).join('\n');
  fs.writeFileSync(path.join(threadsDir, A, 'blobs', 'log.txt'), blob);
  t.add(call('r', 'Bash', { command: 'cat log' }), result('r', blob.slice(0, 100), { truncated: true, blobPath: '/x/log.txt' }), turnEnd);
  while (!index.catchUp(A).done);
  index.noteSent(A, 3);
  learn(index, known, [LATE]);
  let c = index.scanNext()!;
  const befores: string[] = [];
  const found = (_x: string, b: string) => (befores.push(b), false);
  // A piece a step.
  c = index.scanStep(found, c, 0);
  c = index.scanStep(found, c, 0);
  c = index.scanStep(found, c, 0);
  assert.ok(befores.length >= 3 && !c.done);
  assert.ok(befores.slice(2).every((b) => b.length > 0), 'the piece before, kept across steps');
  // Stopped there (a restart): the thread is still due.
  index.close();
  const again = openIndex(dbFile, threadsDir, known);
  assert.ok(again.scanNext());
  scanAll(again, known);
  again.close();
  assert.equal(openIndex(dbFile, threadsDir, known).scanNext(), undefined, 'done, and remembered');
});

test("a thread moved here: the other runner's text is looked at for this runner's values at once, and a secret in it drops it, hole and all", async () => {
  const { index, threadsDir, known } = setup([LATE]);
  const t = new Thread(threadsDir, A);
  t.add(user('on the other runner'), user(`their password ${LATE}`), { type: 'system.note', text: 'Moved from Laptop to Mini, in /x.' }, user('here now'));
  index.catchUp(A);
  // No marks read yet: due a look anyway, up to the note.
  assert.ok(index.scanNext());
  const be = new FakeBackend();
  be.rows.push({ threadId: A, fromSeq: 0, toSeq: 2, part: 0, storageId: 'theirs', sha256: 'x' });
  be.stored.set(A, { threadId: A, throughSeq: 2, rules: SCRUB_RULES_VERSION });
  scanAll(index, known);
  assert.equal(stateOf(index, A)!.redo, 2, 'below its move-in note');
  await uploader({ index, backend: () => be.api }).run();
  assert.equal(be.rows.some((r) => r.storageId === 'theirs'), false);
  assert.deepEqual(be.stored.get(A)!.holes, [{ from: 0, to: 2 }]);
  assert.deepEqual([...be.texts(A).keys()], [3, 4]);
});

test("the index built again, or a moved-in thread's file read again, never drops the other runner's text before the note", async () => {
  const { index, threadsDir, known, dbFile } = setup();
  const t = new Thread(threadsDir, A);
  t.add(user('on the other runner'), agent('its words'), { type: 'system.note', text: 'Moved from Laptop to Mini, in /x.' }, user('here now'));
  index.catchUp(A);
  const be = new FakeBackend();
  be.rows.push({ threadId: A, fromSeq: 0, toSeq: 2, part: 0, storageId: 'theirs', sha256: 'x' });
  be.stored.set(A, { threadId: A, throughSeq: 2, rules: SCRUB_RULES_VERSION });
  await uploader({ index, backend: () => be.api }).run();
  assert.deepEqual(be.rows.map((r) => r.fromSeq), [0, 3]);
  // A new index format: built again.
  index.db.prepare("UPDATE meta SET value = 'old' WHERE key = 'format'").run();
  index.close();
  const rebuilt = openIndex(dbFile, threadsDir, known);
  rebuilt.catchUp(A);
  assert.equal(stateOf(rebuilt, A)!.redo, undefined);
  await uploader({ index: rebuilt, backend: () => be.api }).run();
  assert.ok(!be.calls.some((c) => c.startsWith('dropText')), be.calls.join());
  assert.deepEqual(be.rows.map((r) => r.fromSeq), [0, 3]);
  // Its file written anew (a new inode): this runner's own text goes again, from the note.
  replaceFile(t.file, fs.readFileSync(t.file));
  rebuilt.catchUp(A);
  assert.equal(stateOf(rebuilt, A)!.again, 1);
  await uploader({ index: rebuilt, backend: () => be.api }).run();
  assert.ok(be.calls.includes('dropText 3'), be.calls.join());
  assert.ok(!be.calls.includes('dropText 0'));
  assert.ok(be.rows.some((r) => r.storageId === 'theirs'));
  assert.deepEqual([...be.rows.map((r) => r.fromSeq)], [0, 3]);
  assert.equal(stateOf(rebuilt, A)!.again, undefined);
  // Read again but not all of it yet (where its note is isn't known): nothing of it goes, but a drop due still does.
  rebuilt.db.prepare('UPDATE threads SET again = 1, size = -1, redo = 4 WHERE id = ?').run(A);
  const before = be.calls.length;
  await uploader({ index: rebuilt, backend: () => be.api }).run();
  assert.deepEqual(be.calls.slice(before).filter((c) => !c.startsWith('thread')), ['dropText 4']);
  assert.equal(stateOf(rebuilt, A)!.again, 1, 'still to do');
  assert.equal(stateOf(rebuilt, A)!.redo, undefined);
});

test('a private thread is dropped from Convex once, only if it may have text there: a runner key refused, an owner key cleared, not asked again', async () => {
  const { index, threadsDir } = setup();
  new Thread(threadsDir, A).add(user('indexed, then private'));
  index.catchUp(A);
  index.exclude(A);
  // Never indexed: nothing of it can be in Convex.
  index.exclude(B);
  const be = new FakeBackend();
  // A runner key's: Convex has no thread row for either, so both are refused.
  be.notMine = new Set([A, B]);
  const clock = { t: T0 };
  const mine = () => new Set([A, B]);
  await uploader({ index, backend: () => be.api, clock, mine }).run();
  assert.deepEqual(be.calls.filter((c) => c.startsWith('dropText')), ['dropText 0']);
  clock.t += 3 * 3600_000;
  await uploader({ index, backend: () => be.api, clock, mine }).run();
  assert.equal(be.calls.filter((c) => c.startsWith('dropText')).length, 1, 'not every hour, nor every start');
  // On the owner's key: dropped once, then cleared for good.
  const o = setup();
  new Thread(o.threadsDir, A).add(user('mine'));
  o.index.catchUp(A);
  const be2 = new FakeBackend();
  await uploader({ index: o.index, backend: () => be2.api }).run();
  o.index.exclude(A);
  await uploader({ index: o.index, backend: () => be2.api }).run();
  await uploader({ index: o.index, backend: () => be2.api }).run();
  assert.equal(be2.calls.filter((c) => c === 'dropText 0').length, 1);
  assert.equal(be2.stored.get(A), undefined);
});

test("nothing of a thread Convex won't take is uploaded; a stretch half up when it fails is deleted at once; a thread's own build failure leaves the rest going", async () => {
  const { index, threadsDir } = setup();
  new Thread(threadsDir, A).add(user('mine'));
  const b = new Thread(threadsDir, B);
  b.seq = 5;
  b.add(user('not mine'));
  index.catchUp(A);
  index.catchUp(B);
  const be = new FakeBackend();
  be.notMine = new Set([B]);
  const u = uploader({ index, backend: () => be.api });
  await u.run();
  assert.equal(be.calls.filter((c) => c === 'upload').length, 1, be.calls.join());
  assert.equal(be.stored.get(A)!.throughSeq, 1);
  // Remembered as refused, to be asked again later: not a fault of the thread's.
  assert.equal(stateOf(index, B)!.refusal!.tries, 1);
  // A stretch in several files, the second turned away: the first is deleted now, not in a day.
  const big = setup();
  const t = new Thread(big.threadsDir, A);
  for (let i = 0; i < 6; i++) t.add(agent(crypto.randomBytes(200 * 1024).toString('base64')));
  while (!big.index.catchUp(A).done);
  const be2 = new FakeBackend();
  let n = 0;
  be2.refuseUpload = () => ++n === 2;
  await uploader({ index: big.index, backend: () => be2.api, limits: { maxFile: 600 * 1024 } }).run();
  assert.equal(be2.discarded.length, 1);
  assert.equal(be2.files.size, 0);
  // Building one thread's stretch fails (a row that won't inflate, a block that won't fit): that thread's, not the rest's.
  const c = setup();
  new Thread(c.threadsDir, A).add(user('fine'));
  new Thread(c.threadsDir, B).add(user('broken'));
  c.index.catchUp(A);
  c.index.catchUp(B);
  const src = source(c.index);
  const be3 = new FakeBackend();
  const w = uploader({ index: c.index, backend: () => be3.api, source: { ...src, chunk: async (a) => (a.threadId === B ? { fault: 'inflate: bad code' } : src.chunk(a)) } });
  await w.run();
  assert.equal(be3.stored.get(A)!.throughSeq, 1);
  assert.equal(w.status().state, 'up');
  assert.match(String(w.status().skipReason), /inflate: bad code/);
});

// ---- review round 3

const NEXT = 'Xr5tB2nM8kQ4wP7zL3vJ';
const moved: Ev = { type: 'system.note', text: 'Moved from Laptop to Mini, in /x.' };

test("an index from stage 1 (no `vm` kept): its own text, uploaded from it, isn't redone for a value learned after, nor a second; another runner's text before a move-in note with anything masked still counts as unknown", async () => {
  const { index, threadsDir, dbFile } = setup([SECRET]);
  new Thread(threadsDir, A).add(user(`my key ${SECRET}`), agent('plain words'), user('more'));
  new Thread(threadsDir, B).add(user('theirs'), user(`their key ${SECRET}`), moved, user('here'));
  index.catchUp(A);
  index.catchUp(B);
  index.close();
  // As stage 1 left it: no `vm`, nothing of the upload's.
  const db = new DatabaseSync(dbFile);
  db.exec('ALTER TABLE rows DROP COLUMN vm; DROP TABLE kept; DROP TABLE vals;');
  for (const c of ['settled', 'redo', 'moved_in', 'sent', 'cov', 'again']) db.exec(`ALTER TABLE threads DROP COLUMN ${c}`);
  db.exec("DELETE FROM meta WHERE key IN ('gen', 'salt')");
  db.close();
  const known = new KnownValues({ env: {}, folders: false });
  known.adopt([SECRET]);
  const up = openIndex(dbFile, threadsDir, known);
  const nulls = () => (up.db.prepare('SELECT count(*) AS c FROM rows WHERE vm IS NULL').get() as { c: number }).c;
  assert.ok(nulls() > 0);
  up.catchUp(A);
  up.catchUp(B);
  assert.ok(nulls() > 0, 'read again to fill in what the upload needs, its rows as they were');
  const be = new FakeBackend();
  be.rows.push({ threadId: B, fromSeq: 0, toSeq: 2, part: 0, storageId: 'theirs', sha256: 'x' });
  be.stored.set(B, { threadId: B, throughSeq: 2, rules: SCRUB_RULES_VERSION });
  const u = uploader({ index: up, backend: () => be.api });
  await u.run();
  assert.deepEqual([...be.texts(A).keys()], [1, 2, 3]);
  const ofA = be.rows.filter((r) => r.threadId === A).map((r) => r.storageId);
  scanAll(up, known);
  assert.equal(stateOf(up, A)!.redo, undefined, 'built from those rows, masked as they are');
  assert.equal(stateOf(up, B)!.redo, 2, "the other runner's, with something masked: it may hold what was masked here");
  // A value learned, and a second: its own text, which holds neither, stays.
  for (const values of [[SECRET, LATE], [SECRET, LATE, NEXT]]) {
    learn(up, known, values);
    assert.ok(up.scanNext(), 'looked at for it');
    scanAll(up, known);
    assert.equal(stateOf(up, A)!.redo, undefined, values.join());
  }
  const drops = be.calls.filter((c) => c.startsWith('dropText')).length;
  await u.run();
  assert.equal(be.calls.filter((c) => c.startsWith('dropText')).length, drops + 1, "only B's");
  assert.deepEqual(be.rows.filter((r) => r.threadId === A).map((r) => r.storageId), ofA);
  assert.equal(be.rows.some((r) => r.storageId === 'theirs'), false);
});

test("a moved-in thread read a slice at a time: nothing of it is asked about, sent or dropped for older rules until all of it is in, then only from its note on", async () => {
  const { index, threadsDir, known, dbFile } = setup();
  const t = new Thread(threadsDir, A);
  t.add(user('on the other runner'), agent(`with ${LATE}, a value only it knew`), user('more of theirs'), moved, user('here now'));
  // The other runner never uploaded it.
  const be = new FakeBackend();
  const u = uploader({ index, backend: () => be.api });
  assert.equal(index.catchUp(A, [], 0).done, false);
  assert.deepEqual([stateOf(index, A)!.whole, stateOf(index, A)!.movedIn], [false, -1]);
  assert.ok(stateOf(index, A)!.settled >= 0);
  await u.run();
  assert.deepEqual(be.calls, [], 'not even asked about');
  while (!index.catchUp(A, [], 0).done);
  await u.run();
  assert.deepEqual(be.rows.map((r) => [r.fromSeq, r.toSeq]), [[4, 5]]);
  assert.ok(![...be.texts(A).values()].join().includes(LATE));
  // Another runner's text there, and this runner's after it, under rules older than this runner's now.
  const be2 = new FakeBackend();
  be2.rows.push({ threadId: A, fromSeq: 0, toSeq: 3, part: 0, storageId: 'theirs', sha256: 'x' });
  be2.stored.set(A, { threadId: A, throughSeq: 3, rules: SCRUB_RULES_VERSION });
  await uploader({ index, backend: () => be2.api }).run();
  be2.stored.set(A, { ...be2.stored.get(A)!, rules: SCRUB_RULES_VERSION - 1 });
  // The rules bumped: the index is built again, a slice at a time.
  index.db.prepare("UPDATE meta SET value = 'old' WHERE key = 'format'").run();
  index.close();
  const rebuilt = openIndex(dbFile, threadsDir, known);
  assert.equal(rebuilt.catchUp(A, [], 0).done, false);
  const before = be2.calls.length;
  const u2 = uploader({ index: rebuilt, backend: () => be2.api });
  await u2.run();
  assert.deepEqual(be2.calls.slice(before), [], "no drop from 0, nothing sent");
  assert.ok(be2.rows.some((r) => r.storageId === 'theirs'));
  while (!rebuilt.catchUp(A, [], 0).done);
  await u2.run();
  assert.ok(be2.calls.includes('dropText 4') && !be2.calls.includes('dropText 0'), be2.calls.join());
  assert.deepEqual(be2.rows.map((r) => [r.storageId === 'theirs', r.fromSeq]), [[true, 0], [false, 4]]);
  assert.equal(be2.stored.get(A)!.rules, SCRUB_RULES_VERSION);
});

test("an index made again under an uploader whose marks are cached: a stretch past what the index knows was sent vouches for nothing before it, which is looked at; told, the uploader reads the marks again", async () => {
  const { index, threadsDir, dbFile } = setup();
  const t = new Thread(threadsDir, A);
  t.add(user('nothing'), user(`the password is ${LATE} ok`), agent('noted'));
  index.catchUp(A);
  const be = new FakeBackend();
  let current = index;
  const src: TextSource = {
    state: () => source(current).state(),
    chunk: (a) => source(current).chunk(a),
    clearRedo: (id, redo, again) => source(current).clearRedo(id, redo, again),
    cleared: (id) => source(current).cleared(id),
    sent: (marks, doubt) => source(current).sent(marks, doubt),
    refusal: (id, r) => source(current).refusal(id, r),
  };
  const u = uploader({ index, backend: () => be.api, source: src });
  await u.run();
  assert.ok(be.texts(A).get(2)!.includes(LATE));
  index.close();
  fs.rmSync(path.dirname(dbFile), { recursive: true });
  // Made again with the value known (so its rows mask it), the uploader still holding Convex's mark.
  const known = new KnownValues({ env: {}, folders: false });
  known.adopt([LATE]);
  current = openIndex(dbFile, threadsDir, known);
  t.add(user('one more'));
  current.catchUp(A);
  const marks = be.marksCalls;
  await u.run();
  assert.equal(be.marksCalls, marks, 'the cached marks');
  assert.ok(be.calls.includes('addText 4'));
  scanAll(current, known);
  assert.equal(stateOf(current, A)!.redo, 2, 'what came before the stretch is looked at, and found');
  await u.run();
  assert.ok(![...be.texts(A).values()].join().includes(LATE));
  // Told the index's worker started again: the marks are read again and given to it.
  u.forgetMarks();
  await u.run();
  assert.equal(be.marksCalls, marks + 1);
});

test('a value missing at a start is waited for a few minutes: nothing built without it, a look for a value learned meanwhile still goes on threads looked at for it, and back it keeps its epoch; one gone later is forgotten at once', async () => {
  const clock = { t: T0 };
  const home = tmpDir();
  const threadsDir = path.join(home, 'threads');
  const dbFile = path.join(home, 'archive-search', 'index.db');
  const known = new KnownValues({ env: {}, folders: false });
  known.adopt([SECRET, LATE]);
  const o = { holdMs: 3 * 60_000, now: () => clock.t };
  const index = openIndex(dbFile, threadsDir, known, o);
  new Thread(threadsDir, A).add(user('plain'), user(`now with ${NEXT}`));
  index.catchUp(A);
  const be = new FakeBackend();
  await uploader({ index, backend: () => be.api }).run();
  assert.equal(index.scanNext(), undefined);
  const epoch = index.valuesEpoch();
  index.close();
  // Started again, a folder's values not read yet.
  known.adopt([SECRET]);
  const again = openIndex(dbFile, threadsDir, known, o);
  assert.equal(again.holdLeft(), 3 * 60_000);
  assert.equal(again.chunk(A, 0, 2, { maxChars: 1 << 30, maxBlock: 9 << 20 }), undefined, 'waits for it');
  // A value learned meanwhile (a key rotated): looked for at once in a thread already looked at for the missing one.
  learn(again, known, [SECRET, NEXT]);
  assert.ok(again.scanNext(), 'not held back');
  scanAll(again, known);
  assert.equal(stateOf(again, A)!.redo, 2);
  again.clearRedo(A, 2);
  clock.t += 60_000;
  learn(again, known, [SECRET, LATE, NEXT]);
  assert.equal(again.epochOf(LATE), 1, 'back with its epoch');
  assert.equal(again.holdLeft(), undefined);
  assert.equal(again.scanNext(), undefined, 'nothing to look at again');
  assert.ok(again.chunk(A, 0, 2, { maxChars: 1 << 30, maxBlock: 9 << 20 }));
  // After the first minutes, a value gone holds nothing back: forgotten at the next stretch, and back it's new.
  clock.t += 3 * 60_000;
  learn(again, known, [SECRET, NEXT]);
  assert.equal(again.holdLeft(), undefined);
  assert.ok(again.chunk(A, 0, 2, { maxChars: 1 << 30, maxBlock: 9 << 20 }));
  learn(again, known, [SECRET, LATE, NEXT]);
  assert.ok(again.epochOf(LATE)! > epoch);
  assert.ok(again.scanNext());
});

test("a piece's `vm` names the newest value masked in it: a guess from the values found, checked, and the newest of all when the guess doesn't account for the mask", () => {
  const known = new KnownValues({ env: {}, folders: false });
  known.adopt([SECRET, LATE]);
  const epochs = new Map([[SECRET, 1], [LATE, 2]]);
  const upTo = (e: number) => {
    const m = new KnownValues({ env: {}, folders: false });
    m.adopt([...epochs].filter(([, x]) => x <= e).map(([v]) => v));
    return (t: string) => m.mask(t);
  };
  const of = (text: string) => maskedEpoch(text, known.mask(text), epochs, 2, upTo);
  assert.equal(of(`only ${SECRET} here`), 1);
  assert.equal(of(`both ${SECRET} and ${LATE}`), 2);
  // The older one whole, the newer cut off at the end: not the older one's.
  const cut = `old ${SECRET} and the new one cut off ${LATE.slice(0, 14)}`;
  assert.notEqual(known.mask(cut), upTo(1)(cut));
  assert.equal(of(cut), 2);
  assert.equal(of(`nothing of either ${LATE.slice(0, 14)}`), 2);
});

test("a thread's file read again from the start: its rows are new, so what was looked at in the old ones counts for nothing and it's looked at again", async () => {
  const { index, threadsDir, known } = setup();
  const t = new Thread(threadsDir, A);
  t.add(user('plain'), user('plain too'));
  index.catchUp(A);
  await uploader({ index, backend: () => new FakeBackend().api }).run();
  learn(index, known, [LATE]);
  scanAll(index, known);
  assert.equal(index.scanNext(), undefined);
  replaceFile(t.file, fs.readFileSync(t.file));
  index.catchUp(A);
  assert.equal(stateOf(index, A)!.again, 1);
  assert.ok(index.scanNext(), 'due a look');
});

test("Convex's mark not what was cached (stale): asked again, so its rules and how far it holds are Convex's, and the index hears of it", async () => {
  const { index, threadsDir } = setup();
  const t = new Thread(threadsDir, A);
  t.add(user('one'), user('two'));
  index.catchUp(A);
  const be = new FakeBackend();
  const u = uploader({ index, backend: () => be.api });
  await u.run();
  // Meanwhile Convex came to hold more of it, under older rules (another runner's, an answer lost).
  be.rows.push({ threadId: A, fromSeq: 3, toSeq: 9, part: 0, storageId: 'elsewhere', sha256: 'x' });
  be.stored.set(A, { threadId: A, throughSeq: 9, rules: SCRUB_RULES_VERSION - 1 });
  t.add(user('three'));
  index.catchUp(A);
  await u.run();
  const at = be.calls.indexOf('addText 3');
  assert.ok(at >= 0);
  assert.ok(be.calls.slice(at).includes('thread'), 'asked');
  assert.ok(be.calls.slice(at).includes('dropText 0'), 'its older rules seen, so dropped and sent again');
  assert.equal(be.stored.get(A)!.rules, SCRUB_RULES_VERSION);
  // And what Convex held past what the index sent is looked at (`cov` 0).
  const s = index.db.prepare('SELECT sent, cov FROM threads WHERE id = ?').get(A) as { sent: number; cov: number };
  assert.deepEqual([s.sent >= 9, s.cov], [true, 0]);
});

// ---- review round 4

test("a look that spans slices is tied to the row it began on: a thread dropped, or read again, meanwhile ends it with nothing recorded", () => {
  const { index, threadsDir, known } = setup([LATE]);
  const a = new Thread(threadsDir, A);
  a.add(user('theirs, plain'), user('theirs, plain too'), moved, user('here'));
  index.catchUp(A);
  let c = index.scanNext()!;
  assert.equal(c.id, A);
  const found = (x: string, b: string, af: string) => known.maskBetween(x, b, af) !== x;
  c = index.scanStep(found, c, 0);
  assert.ok(!c.done);
  // Read again from the start, its early text not what was looked at.
  fs.rmSync(a.file);
  a.seq = 0;
  a.add(user(`theirs, with ${LATE}`), user('theirs, plain too'), moved, user('here'));
  index.catchUp(A);
  while (!c.done) c = index.scanStep(found, c, 60_000);
  const cov = (id: string) => (index.db.prepare('SELECT cov FROM threads WHERE id = ?').get(id) as { cov: number }).cov;
  assert.equal(cov(A), 0, 'nothing recorded for the new row');
  scanAll(index, known);
  assert.equal(stateOf(index, A)!.redo, 1);
  // Dropped mid-look, and another thread in: never the old look's.
  const o = setup([LATE]);
  new Thread(o.threadsDir, A).add(user('plain'), user('plain too'), moved, user('here'));
  o.index.catchUp(A);
  let d = o.index.scanNext()!;
  d = o.index.scanStep(found, d, 0);
  o.index.drop(A);
  new Thread(o.threadsDir, B).add(user(`theirs, with ${LATE}`), user('plain'), moved, user('here'));
  o.index.catchUp(B);
  const nums = o.index.db.prepare('SELECT n FROM threads').all() as { n: number }[];
  assert.ok(nums.every((r) => r.n !== d.n), 'its number is never used again');
  while (!d.done) d = o.index.scanStep(found, d, 60_000);
  assert.equal((o.index.db.prepare('SELECT cov FROM threads WHERE id = ?').get(B) as { cov: number }).cov, 0);
  scanAll(o.index, o.known);
  assert.equal(stateOf(o.index, B)!.redo, 1);
});

test('while the index waits for a value at a start, a look sends nothing and asks Convex nothing, only drops; after, it asks about a few threads a look, never all', async () => {
  const clock = { t: T0 };
  const home = tmpDir();
  const threadsDir = path.join(home, 'threads');
  const dbFile = path.join(home, 'archive-search', 'index.db');
  const known = new KnownValues({ env: {}, folders: false });
  known.adopt([SECRET]);
  const o = { holdMs: 3 * 60_000, now: () => clock.t };
  const first = openIndex(dbFile, threadsDir, known, o);
  const a = new Thread(threadsDir, A);
  a.add(user('one'), user('two'));
  first.catchUp(A);
  const be = new FakeBackend();
  await uploader({ index: first, backend: () => be.api, clock }).run();
  const ids = Array.from({ length: 30 }, (_, i) => `44444444-dddd-4000-8000-${String(i).padStart(12, '0')}`);
  for (const id of ids) {
    new Thread(threadsDir, id).add(user(`thread ${id}`));
    first.catchUp(id);
  }
  first.close();
  a.add({ type: 'thread.rewound', fromSeq: 2, toSeq: 2 });
  known.adopt([]);
  const index = openIndex(dbFile, threadsDir, known, o);
  index.catchUp(A);
  const u = uploader({ index, backend: () => be.api, clock });
  const before = be.calls.length;
  await u.run();
  const calls = be.calls.slice(before);
  assert.deepEqual(calls, ['dropText 2'], 'the drop due, nothing else');
  assert.equal(u.status().state, 'held');
  assert.match(formatArchiveUpload(u.status()), /waiting until .* for secret values still being read/);
  clock.t += 3 * 60_000;
  const after = be.calls.length;
  await u.run();
  const asked = be.calls.slice(after).filter((c) => c === 'thread').length;
  assert.ok(asked > 0 && asked <= 8, `${asked} asked`);
  // Every answer one that sends nothing: still a few a look, never all thirty.
  be.closedAll = true;
  const again = be.calls.length;
  await u.run();
  const closed = be.calls.slice(again).filter((c) => c === 'thread').length;
  assert.ok(closed > 0 && closed <= 8, `${closed} asked`);
});

test("stage 1 pieces redacted by a pattern: a thread with no move-in note isn't redone for them; before a note they count, fail-safe", async () => {
  const { index, threadsDir, dbFile } = setup();
  const url = 'https://bob:s3cretpassw0rd@db.example.com/x';
  new Thread(threadsDir, A).add(user(`connect to ${url}`), user('plain'));
  new Thread(threadsDir, B).add(user(`theirs: ${url}`), moved, user('here'));
  index.catchUp(A);
  index.catchUp(B);
  assert.ok(index.range(A, 1, 1, 1000).events[0]!.text.includes('[REDACTED]'), 'a pattern redaction');
  index.close();
  const db = new DatabaseSync(dbFile);
  db.exec('ALTER TABLE rows DROP COLUMN vm');
  db.close();
  // No values known when it first went up: `cov` 0.
  const known = new KnownValues({ env: {}, folders: false });
  const up = openIndex(dbFile, threadsDir, known);
  const be = new FakeBackend();
  be.rows.push({ threadId: B, fromSeq: 0, toSeq: 1, part: 0, storageId: 'theirs', sha256: 'x' });
  be.stored.set(B, { threadId: B, throughSeq: 1, rules: SCRUB_RULES_VERSION });
  await uploader({ index: up, backend: () => be.api }).run();
  learn(up, known, [LATE]);
  scanAll(up, known);
  assert.equal(stateOf(up, A)!.redo, undefined, 'its own text, built from those pieces');
  assert.equal(stateOf(up, B)!.redo, 1, "the other runner's: can't tell a pattern from a value, so dropped");
});

test("a stale answer: what Convex holds is vouched for by none of it, even below what the index had recorded sending", async () => {
  const { index, threadsDir } = setup([SECRET]);
  const t = new Thread(threadsDir, A);
  t.add(user('one'), user('two'));
  index.catchUp(A);
  const be = new FakeBackend();
  const u = uploader({ index, backend: () => be.api });
  await u.run();
  // Convex came to hold 3..4 from elsewhere; the cached mark says 2.
  be.rows.push({ threadId: A, fromSeq: 3, toSeq: 4, part: 0, storageId: 'elsewhere', sha256: 'x' });
  be.stored.set(A, { threadId: A, throughSeq: 4, rules: SCRUB_RULES_VERSION });
  t.add(user('three'), user('four'), user('five'));
  index.catchUp(A);
  await u.run();
  assert.ok(be.calls.includes('addText 3') && be.calls.includes('thread'));
  assert.equal((index.db.prepare('SELECT cov FROM threads WHERE id = ?').get(A) as { cov: number }).cov, 0);
  assert.ok(index.scanNext(), 'looked at');
});

test("a thread whose settled stays below what Convex may hold is still looked at: what's past it is dropped, once", async () => {
  const { index, threadsDir, known } = setup([LATE]);
  // The other runner left a tool open before the move, and said a secret after it.
  const t = new Thread(threadsDir, A);
  t.add(user('theirs'), call('c', 'Bash', { command: 'sleep' }), user(`theirs: ${LATE}`), moved, user('here'));
  index.catchUp(A);
  const s = stateOf(index, A)!;
  assert.ok(s.settled < s.movedIn - 1, `settled ${s.settled}`);
  assert.ok(index.scanNext(), 'due a look');
  scanAll(index, known);
  assert.equal(stateOf(index, A)!.redo, s.settled + 1);
  assert.equal(index.scanNext(), undefined);
  const be = new FakeBackend();
  const u = uploader({ index, backend: () => be.api });
  await u.run();
  const drops = () => be.calls.filter((c) => c === `dropText ${s.settled + 1}`).length;
  assert.equal(drops(), 1);
  // Later events, read; a value learned later; looks and uploads since: no drop again.
  for (let i = 0; i < 3; i++) {
    t.add(user(`more ${i}`));
    index.catchUp(A);
    scanAll(index, known);
    await u.run();
  }
  learn(index, known, [LATE, NEXT]);
  scanAll(index, known);
  await u.run();
  assert.equal(stateOf(index, A)!.redo, undefined);
  assert.equal(drops(), 1);
});

// ---- review round 5

const many = (threadsDir: string, n: number, tag: string) =>
  Array.from({ length: n }, (_, i) => {
    const id = `55555555-${tag}-4000-8000-${String(i).padStart(12, '0')}`;
    new Thread(threadsDir, id).add(user(`thread ${i}`));
    return id;
  });

test("threads Convex won't take: a few asked a look; the refusal is remembered across restarts and asked again after minutes, then a day or more, spread out, or once a thread moves on", async () => {
  const clock = { t: T0 };
  const { index, threadsDir } = setup();
  const ids = many(threadsDir, 30, 'eeee');
  for (const id of ids) index.catchUp(id);
  const be = new FakeBackend();
  be.notMine = new Set(ids);
  const u = uploader({ index, backend: () => be.api, clock });
  await u.run();
  assert.ok(be.asked.length > 0 && be.asked.length <= 4, `${be.asked.length} asked in a backfill look`);
  for (let i = 0; i < 20 && new Set(be.asked).size < 30; i++) {
    clock.t += 10_000;
    const before = be.asked.length;
    await u.run();
    assert.ok(be.asked.length - before <= 4);
  }
  assert.equal(new Set(be.asked).size, 30);
  const waits = () => (index.db.prepare('SELECT tries, until - at AS wait FROM refusals').all() as { tries: number; wait: number }[]);
  // First a few minutes (sync may not have given Convex its row yet), spread out.
  assert.ok(waits().every((w) => w.tries === 1 && w.wait >= 150_000 && w.wait < 300_000), JSON.stringify(waits()));
  // Then half an hour, then a day: a minute at a time until each is past its second.
  for (let i = 0; i < 200 && waits().some((w) => w.tries < 3); i++) {
    clock.t += 60_000;
    await u.run();
  }
  const third = waits();
  assert.equal(third.length, 30);
  assert.ok(third.every((w) => w.tries === 3 && w.wait >= 12 * 3600_000 && w.wait < 24 * 3600_000), JSON.stringify(third));
  assert.ok(Math.max(...third.map((w) => w.wait)) - Math.min(...third.map((w) => w.wait)) > 4 * 3600_000);
  // Hours on, and after a restart: none asked again.
  clock.t += 3 * 3600_000;
  const before = be.asked.length;
  await uploader({ index, backend: () => be.api, clock }).run();
  assert.equal(be.asked.length, before);
  // One with new events: asked again (sync may have given Convex its row).
  const moving = new Thread(threadsDir, ids[0]!);
  moving.seq = 1;
  moving.add(user('more'));
  index.catchUp(ids[0]!);
  const u2 = uploader({ index, backend: () => be.api, clock });
  await u2.run();
  assert.deepEqual(be.asked.slice(before), [ids[0]]);
  assert.equal(stateOf(index, ids[0]!)!.refusal!.tries, 4);
  // Accepted at last: forgotten.
  be.notMine.delete(ids[1]!);
  clock.t += 25 * 3600_000;
  await u2.run();
  assert.equal(stateOf(index, ids[1]!)?.refusal, undefined);
});

test('a fault after an upload uses up the share like any stretch', async () => {
  const { index, threadsDir } = setup();
  const others = many(threadsDir, 6, 'ffff');
  for (const id of others) index.catchUp(id);
  // The newest, first in line: three stretches, the second fails to build.
  const x = new Thread(threadsDir, A);
  x.add(user('one'), user('two'), user('three'), user('four'));
  index.catchUp(A);
  const be = new FakeBackend();
  for (const id of [A, ...others]) be.stored.set(id, { threadId: id, throughSeq: 0, rules: SCRUB_RULES_VERSION });
  be.stored.set(A, { threadId: A, throughSeq: 0, rules: SCRUB_RULES_VERSION });
  const src = source(index);
  let built = 0;
  const u = uploader({ index, backend: () => be.api, limits: { chunkChars: 1 }, source: { ...src, chunk: async (a) => (a.threadId === A && ++built === 2 ? { fault: 'inflate: bad code' } : src.chunk(a)) } });
  await u.run();
  const added = be.calls.filter((c) => c.startsWith('addText')).length;
  assert.equal(added, 4, `${added} stretches in a look of four`);
});

test("after a stale answer the index hears at once, even when that was the look's last stretch", async () => {
  const { index, threadsDir } = setup([SECRET]);
  const t = new Thread(threadsDir, A);
  t.add(user('one'), user('two'));
  index.catchUp(A);
  const be = new FakeBackend();
  // Three newer threads, all up already.
  const newer = ['66666666-aaaa-4000-8000-000000000001', '66666666-aaaa-4000-8000-000000000002', '66666666-aaaa-4000-8000-000000000003'].map((id) => new Thread(threadsDir, id));
  for (const n of newer) {
    for (let i = 0; i < 8; i++) n.add(user(`n ${i}`));
    index.catchUp(n.id);
    be.stored.set(n.id, { threadId: n.id, throughSeq: 8, rules: SCRUB_RULES_VERSION });
  }
  const u = uploader({ index, backend: () => be.api });
  await u.run();
  // Each has one more stretch to send, before A's in line.
  for (const n of newer) {
    n.add(user('one more'));
    index.catchUp(n.id);
  }
  be.rows.push({ threadId: A, fromSeq: 3, toSeq: 4, part: 0, storageId: 'elsewhere', sha256: 'x' });
  be.stored.set(A, { threadId: A, throughSeq: 4, rules: SCRUB_RULES_VERSION });
  t.add(user('three'), user('four'), user('five'));
  index.catchUp(A);
  // Its marks as cached a moment ago: A's still says 2. A's stale stretch is the look's fourth, its last.
  await u.run();
  assert.ok(be.calls.includes('addText 3'));
  assert.equal((index.db.prepare('SELECT cov FROM threads WHERE id = ?').get(A) as { cov: number }).cov, 0);
});

test('a thread being cleared is left a few minutes, so the rest of the backfill goes on', async () => {
  const clock = { t: T0 };
  const { index, threadsDir } = setup();
  const ids = many(threadsDir, 12, 'abab');
  for (const id of ids) index.catchUp(id);
  const be = new FakeBackend();
  be.closedAll = true;
  const u = uploader({ index, backend: () => be.api, clock });
  await u.run();
  const first = new Set(be.asked);
  clock.t += 30_000;
  await u.run();
  const second = be.asked.slice(first.size);
  assert.ok(second.length > 0 && second.every((id) => !first.has(id)), 'others asked, not the same ones');
});

test('a look on a thread being written to waits where it is and goes on, never starting over', () => {
  const { index, threadsDir, known } = setup([LATE]);
  const t = new Thread(threadsDir, A);
  for (let i = 0; i < 5; i++) t.add(user(`plain ${i}`));
  index.catchUp(A);
  index.noteSent(A, 5);
  let c = index.scanNext()!;
  const found = (x: string, b: string, af: string) => known.maskBetween(x, b, af) !== x;
  c = index.scanStep(found, c, 0);
  const at = c.next;
  // New events, read a slice at a time: part read.
  for (let i = 0; i < 5; i++) t.add(user(`more ${i}`));
  assert.equal(index.catchUp(A, [], 0).done, false);
  c = index.scanStep(found, c, 60_000);
  assert.deepEqual([c.waiting, c.done, c.next], [true, undefined, at]);
  while (!index.catchUp(A, [], 0).done);
  while (!c.done) c = index.scanStep(found, c, 60_000);
  assert.equal(index.scanNext(), undefined, 'finished, and recorded');
});

// ---- review round 6

test("a look waiting on a thread being written to doesn't hold up the others; it goes on first once its thread is read to the end", () => {
  const { index, threadsDir, known } = setup();
  const a = new Thread(threadsDir, A);
  for (let i = 0; i < 5; i++) a.add(user(`plain ${i}`));
  index.catchUp(A);
  // Went up before the value was known.
  new Thread(threadsDir, B).add(user('nothing'), user(`the password is ${LATE}`));
  index.catchUp(B);
  index.noteSent(A, 5);
  index.noteSent(B, 2);
  learn(index, known, [LATE]);
  const looks = new Looks({
    next: () => index.scanNext(),
    step: (f, c, ms) => index.scanStep(f, c, ms),
    found: (cov) => {
      const m = new KnownValues({ env: {}, folders: false });
      m.adopt(known.values().filter((v) => (index.epochOf(v) ?? 0) > cov));
      return (t, b, af) => m.maskBetween(t, b, af) !== t;
    },
  });
  assert.ok(looks.due());
  assert.equal(looks.step(0), false, "A's look, a piece in");
  // A gets new events, read a slice at a time: part read, its look parks.
  for (let i = 0; i < 5; i++) a.add(user(`more ${i}`));
  assert.equal(index.catchUp(A, [], 0).done, false);
  assert.equal(looks.step(60_000), false);
  assert.ok(looks.nextAt() !== undefined, 'parked');
  // B is looked at meanwhile, and its secret found.
  let steps = 0;
  while (looks.due() && !looks.step(60_000)) assert.ok(++steps < 100);
  assert.equal(stateOf(index, B)!.redo, 2);
  // A read to the end: its look goes on and finishes, and is recorded.
  while (!index.catchUp(A, [], 0).done);
  looks.changed(A);
  assert.ok(looks.due());
  while (!looks.step(60_000)) assert.ok(++steps < 100);
  assert.equal(index.scanNext(), undefined, 'every look through');
});

test("a part-read thread whose file can't be opened says so, to be tried again; one read whole is left as it is", () => {
  const { index, threadsDir } = setup();
  const t = new Thread(threadsDir, A);
  for (let i = 0; i < 5; i++) t.add(user(`event ${i}`));
  index.catchUp(B);
  assert.equal(index.catchUp(A, [], 0).done, false);
  fs.renameSync(t.file, `${t.file}.away`);
  assert.throws(() => index.catchUp(A, [], 0));
  fs.renameSync(`${t.file}.away`, t.file);
  index.catchUp(A);
  fs.renameSync(t.file, `${t.file}.away`);
  assert.equal(index.catchUp(A, [], 0).done, true);
});

test('a thread Convex refused is still dropped on the next look: a redo, or private since', async () => {
  const clock = { t: T0 };
  const { index, threadsDir } = setup();
  const a = new Thread(threadsDir, A);
  a.add(user('one'), user('two'), user('three'));
  new Thread(threadsDir, B).add(user('one'));
  index.catchUp(A);
  index.catchUp(B);
  const be = new FakeBackend();
  be.notMine = new Set([A, B]);
  const u = uploader({ index, backend: () => be.api, clock });
  await u.run();
  assert.deepEqual(new Set(be.asked), new Set([A, B]));
  // Convex has their rows now; A is rewound over what may be up, B made private.
  be.notMine.clear();
  be.stored.set(B, { threadId: B, throughSeq: 1, rules: SCRUB_RULES_VERSION });
  a.add({ type: 'thread.rewound', fromSeq: 2, toSeq: 3 });
  index.catchUp(A);
  index.exclude(B);
  clock.t += 60_000;
  await u.run();
  // A never had text in Convex (nothing built, no mark, not moved here):
  // its redo is done with no call. B, with a mark, is dropped.
  assert.ok(!be.calls.some((c) => c.startsWith('dropText 2')), be.calls.join());
  assert.ok(be.calls.includes('dropText 0'), be.calls.join());
  assert.equal(stateOf(index, A)!.redo, undefined);
  assert.equal(stateOf(index, A)!.refusal?.drop, undefined);
});

test("a drop Convex refuses (not this runner's thread) waits as a refusal does, and goes once it would be taken", async () => {
  const clock = { t: T0 };
  const { index, threadsDir } = setup();
  const a = new Thread(threadsDir, A);
  a.add(user('one'), user('two'), user('three'));
  index.catchUp(A);
  a.add({ type: 'thread.rewound', fromSeq: 2, toSeq: 3 });
  index.catchUp(A);
  // Some of it went up before (so it may be in Convex).
  index.noteSent(A, 3);
  const be = new FakeBackend();
  be.notMine = new Set([A]);
  const u = uploader({ index, backend: () => be.api, clock });
  const drops = () => be.calls.filter((c) => c.startsWith('dropText')).length;
  await u.run();
  assert.equal(drops(), 1);
  assert.equal(stateOf(index, A)!.refusal?.drop, true);
  for (let i = 0; i < 2; i++) {
    clock.t += 10_000;
    await u.run();
  }
  assert.equal(drops(), 1, 'not asked again each look');
  // A few minutes on, still refused: tried again a minute, two and five
  // minutes on (a move completing is picked up), then a day or more.
  for (let i = 0; i < 4; i++) {
    clock.t += 5 * 60_000;
    await u.run();
  }
  assert.equal(drops(), 4);
  assert.ok(stateOf(index, A)!.refusal!.until - clock.t >= 11 * 3600_000);
  // Its wait over, and Convex would take it now: it goes, and the refusal is forgotten.
  be.notMine.clear();
  clock.t += 25 * 3600_000;
  await u.run();
  assert.equal(drops(), 5);
  assert.equal(stateOf(index, A)!.redo, undefined);
  assert.equal(stateOf(index, A)!.refusal, undefined);
});

test('a thread found being cleared as its text goes up is left a few minutes too', async () => {
  const clock = { t: T0 };
  const { index, threadsDir } = setup();
  new Thread(threadsDir, A).add(user('one'), user('two'));
  index.catchUp(A);
  const be = new FakeBackend();
  be.stored.set(A, { threadId: A, throughSeq: 0, rules: SCRUB_RULES_VERSION });
  be.closedAdd = true;
  const u = uploader({ index, backend: () => be.api, clock });
  await u.run();
  const adds = () => be.calls.filter((c) => c.startsWith('addText')).length;
  assert.equal(adds(), 1);
  clock.t += 30_000;
  await u.run();
  assert.equal(adds(), 1);
});

test('an upload that fails as a fault of its thread uses up the share like any stretch', async () => {
  const { index, threadsDir } = setup();
  const others = many(threadsDir, 6, 'cdcd');
  for (const id of others) index.catchUp(id);
  // The newest, first in line: its first upload is turned away.
  new Thread(threadsDir, A).add(user('one'), user('two'), user('three'));
  index.catchUp(A);
  const be = new FakeBackend();
  for (const id of [A, ...others]) be.stored.set(id, { threadId: id, throughSeq: 0, rules: SCRUB_RULES_VERSION });
  let n = 0;
  be.refuseUpload = () => ++n === 1;
  await uploader({ index, backend: () => be.api, limits: { chunkChars: 1 } }).run();
  const added = be.calls.filter((c) => c.startsWith('addText')).length;
  assert.equal(added, 3, `${added} stretches after one turned away, in a look of four`);
});

// ---- stage 3, carry-overs from stage 2's last review

test('a drop refused after questions refused counts on its own: a few minutes at most, and at once when its mark shows', async () => {
  const clock = { t: T0 };
  const { index, threadsDir } = setup();
  const a = new Thread(threadsDir, A);
  a.add(user('one'), user('two'), user('three'));
  index.catchUp(A);
  const be = new FakeBackend();
  be.notMine = new Set([A]);
  const u = uploader({ index, backend: () => be.api, clock });
  for (let i = 0; i < 3; i++) {
    await u.run();
    clock.t += 25 * 3600_000;
  }
  assert.equal(be.asked.length, 3);
  assert.equal(stateOf(index, A)!.refusal!.tries, 3);
  a.add({ type: 'thread.rewound', fromSeq: 2, toSeq: 3 });
  index.catchUp(A);
  index.noteSent(A, 3);
  await u.run();
  const r = stateOf(index, A)!.refusal!;
  assert.deepEqual([r.drop, r.tries], [true, 1]);
  assert.ok(r.until - r.at <= 5 * 60_000, `${r.until - r.at}`);
  // Convex holds it as this runner's now (its mark shows): the next look drops at once.
  be.notMine.clear();
  be.stored.set(A, { threadId: A, throughSeq: 3, rules: SCRUB_RULES_VERSION });
  const drops = be.calls.filter((c) => c.startsWith('dropText')).length;
  clock.t += 10_000;
  await uploader({ index, backend: () => be.api, clock }).run();
  assert.equal(be.calls.filter((c) => c.startsWith('dropText')).length, drops + 1);
  assert.equal(stateOf(index, A)!.redo, undefined);
});

test('a drop accepted after a drop refusal lets the thread send in the same look', async () => {
  const clock = { t: T0 };
  const { index, threadsDir } = setup();
  const a = new Thread(threadsDir, A);
  a.add(user('one'), user('two'), user('three'));
  index.catchUp(A);
  a.add({ type: 'thread.rewound', fromSeq: 2, toSeq: 3 });
  index.catchUp(A);
  index.noteSent(A, 3);
  const be = new FakeBackend();
  be.notMine = new Set([A]);
  const u = uploader({ index, backend: () => be.api, clock });
  await u.run();
  assert.equal(stateOf(index, A)!.refusal?.drop, true);
  // Its refusal still stands, but its mark shows: dropped at once, and sent on in the same look.
  be.notMine.clear();
  be.stored.set(A, { threadId: A, throughSeq: 3, rules: SCRUB_RULES_VERSION });
  clock.t += 10_000;
  const from = be.calls.length;
  await uploader({ index, backend: () => be.api, clock }).run();
  const calls = be.calls.slice(from);
  assert.ok(calls.includes('dropText 2'), calls.join());
  assert.ok(calls.some((c) => c.startsWith('addText')), calls.join());
});

test('a parked look on a thread that never becomes whole gives up, nothing recorded, and is taken up again once it is', () => {
  let whole = true;
  const clock = { t: T0 };
  const cursor = (): ScanCursor => ({ n: 1, id: A, next: 1, cov: 0, epoch: 1 });
  let started = 0;
  const looks = new Looks({
    next: () => (whole ? (started++, cursor()) : undefined),
    step: (_f, c) => (whole ? { ...c, done: true } : { ...c, waiting: true }),
    found: () => () => false,
    now: () => clock.t,
  });
  assert.ok(looks.due());
  whole = false;
  let waits = 0;
  for (; waits < MAX_WAITS + 10; waits++) {
    if (!looks.due()) break;
    looks.step(50);
    clock.t += 1000;
  }
  assert.equal(waits, MAX_WAITS);
  assert.equal(looks.nextAt(), undefined, 'not parked any more');
  clock.t += 60_000;
  assert.equal(looks.due(), false, 'not taken up while part read');
  whole = true;
  looks.changed(A);
  assert.ok(looks.due());
  assert.equal(started, 2);
  assert.equal(looks.step(50), true);
});

test('a rewind with a seq below 0 redoes from 0, and the next look drops from there', async () => {
  const { index, threadsDir } = setup();
  const a = new Thread(threadsDir, A);
  a.add(user('one'), user('two'), user('three'));
  index.catchUp(A);
  const be = new FakeBackend();
  await uploader({ index, backend: () => be.api }).run();
  a.add({ type: 'thread.rewound', fromSeq: -3, toSeq: 1 });
  index.catchUp(A);
  assert.equal(stateOf(index, A)!.redo, 0);
  await uploader({ index, backend: () => be.api }).run();
  assert.ok(be.calls.includes('dropText 0'), be.calls.join());
  assert.equal(stateOf(index, A)!.redo, undefined);
});

// ---- stage 3: the limit (API 152)

test('past 65% of the limit the backfill stops while a live thread goes on, says so, and goes on once the limit is raised', async () => {
  const clock = { t: T0 };
  const { index, threadsDir } = setup();
  new Thread(threadsDir, B).add(user('from before'), user('old'));
  new Thread(threadsDir, A).add(user('being worked on'), turnEnd);
  index.catchUp(A);
  index.catchUp(B);
  const be = new FakeBackend();
  be.total = 500;
  be.limit = 700;
  const u = uploader({ index, backend: () => be.api, clock });
  u.noteEvent(A, 'turn.completed');
  clock.t += 6 * 60_000;
  await u.run();
  assert.ok(be.stored.has(A), 'the live thread went');
  assert.ok(!be.stored.has(B) && !be.asked.includes(B), 'the backfill stopped, not even asked about');
  assert.equal(u.status().state, 'stopped');
  assert.match(formatArchiveUpload(u.status()), /backfill stopped at 65%/);
  assert.match(formatArchiveUpload(u.status()), /MiB of the archive's 0\.0 MiB text limit in use/);
  const reads = be.marksCalls;
  // The owner raises the limit: seen at the next read of the usage (not every mark), within PAUSE_MS.
  be.limit = 7000;
  clock.t += 60_000;
  await u.run();
  assert.ok(!be.stored.has(B));
  clock.t += 15 * 60_000;
  await u.run();
  assert.ok(be.stored.has(B), 'the backfill goes on');
  assert.equal(u.status().state, 'up');
  assert.deepEqual([be.marksCalls, be.usageCalls], [reads, 1]);
});

test('at the limit new text pauses while a redo drops and goes again up to its high; past high waits with the rest', async () => {
  const clock = { t: T0 };
  const { index, threadsDir } = setup();
  const a = new Thread(threadsDir, A);
  for (let i = 0; i < 6; i++) a.add(user(`event ${i}`));
  index.catchUp(A);
  const be = new FakeBackend();
  const u = uploader({ index, backend: () => be.api, clock });
  await u.run();
  assert.equal(be.stored.get(A)!.high, 6);
  // More after it, a redo from 2 (a secret found), another thread new, and the deployment full.
  a.add(user('more'), user('and more'));
  index.catchUp(A);
  index.db.prepare('UPDATE threads SET redo = 2 WHERE id = ?').run(A);
  new Thread(threadsDir, B).add(user('new thread'));
  index.catchUp(B);
  be.full = true;
  for (let i = 0; i < 3; i++) {
    clock.t += 30_000;
    await u.run();
  }
  assert.ok(be.calls.includes('dropText 2'), 'the drop never waits');
  assert.deepEqual(be.resends, [`${A} 6`], 'the re-send went, as one, up to high');
  assert.equal(be.stored.get(A)!.throughSeq, 6, 'nothing past high');
  assert.ok(!be.stored.has(B));
  assert.equal(u.status().state, 'over');
  assert.match(formatArchiveUpload(u.status()), /new text paused at the archive's limit/);
  // Room again: the rest goes once the pause is over.
  be.full = false;
  clock.t += 16 * 60_000;
  await u.run();
  assert.equal(be.stored.get(A)!.throughSeq, 8);
  assert.ok(be.stored.has(B));
});

test('a drop to the start keeps the mark at -1 (152): not asked about again, and a private thread\'s drop still clears it for good', async () => {
  const clock = { t: T0 };
  const { index, threadsDir } = setup();
  const a = new Thread(threadsDir, A);
  for (let i = 0; i < 4; i++) a.add(user(`event ${i}`));
  index.catchUp(A);
  const be = new FakeBackend();
  const u = uploader({ index, backend: () => be.api, clock });
  await u.run();
  assert.equal(be.asked.length, 1);
  index.db.prepare('UPDATE threads SET redo = 0 WHERE id = ?').run(A);
  be.full = true;
  clock.t += 30_000;
  await u.run();
  assert.deepEqual(be.kept, [A]);
  assert.equal(be.asked.length, 1, 'its kept mark is Convex\'s word: not asked again');
  assert.deepEqual(be.resends, [`${A} 4`], 'and what goes again is a re-send, at the limit too');
  // Private now: dropped without keep, and Convex forgets it; marks read again don't bring it back.
  index.exclude(A);
  clock.t += 30_000;
  await u.run();
  assert.equal(be.stored.has(A), false);
  const drops = be.calls.filter((c) => c.startsWith('dropText')).length;
  clock.t += 2 * 3600_000;
  await u.run();
  assert.equal(be.calls.filter((c) => c.startsWith('dropText')).length, drops);
});

test('against a 151 backend: no high, a drop to the start forgets the mark and it goes again as new text; at its cap everything waits but the drops', async () => {
  const clock = { t: T0 };
  const { index, threadsDir } = setup();
  const a = new Thread(threadsDir, A);
  for (let i = 0; i < 4; i++) a.add(user(`event ${i}`));
  index.catchUp(A);
  const be = new FakeBackend();
  be.v152 = false;
  const u = uploader({ index, backend: () => be.api, clock });
  await u.run();
  assert.equal(be.stored.get(A)!.high, undefined);
  index.db.prepare('UPDATE threads SET redo = 0 WHERE id = ?').run(A);
  clock.t += 30_000;
  await u.run();
  assert.equal(be.stored.get(A)!.throughSeq, 4, 'gone, and sent again as new text');
  assert.equal(be.stored.get(A)!.high, undefined);
  index.db.prepare('UPDATE threads SET redo = 0 WHERE id = ?').run(A);
  be.full = true;
  clock.t += 30_000;
  await u.run();
  assert.ok(!be.stored.has(A), 'dropped');
  assert.deepEqual(be.resends, []);
  assert.equal(u.status().state, 'over');
});

test('tb archive limits reads a size as the owner writes it, and says the limit, the use and the 65% line', () => {
  const G = 1024 ** 3;
  assert.deepEqual(['10G', '650M', '650MiB', '1.5g', '2048', ' 1 T '].map(parseSize), [10 * G, 650 * 1024 ** 2, 650 * 1024 ** 2, 1.5 * G, 2048, 1024 * G]);
  for (const bad of ['', 'ten', '10X', '-1G', '1e9', '10ib', '10 iB', 'G']) assert.equal(parseSize(bad), undefined, bad);
  assert.deepEqual(['10b', '10 KB', '3gib'].map(parseSize), [10, 10 * 1024, 3 * G]);
  const text = formatArchiveLimits({ text: 650 * 1024 ** 2, isDefault: true, textTotal: 455 * 1024 ** 2, min: 64 * 1024 ** 2, max: 1024 * G });
  assert.match(text, /650 MiB \(the default\)/);
  assert.match(text, /455 MiB \(70%\)/);
  assert.match(text, /backfill stops at 65% \(422\.5 MiB\)/);
});

// ---- stage 3 A1 review: drops Convex refuses, re-sends at the route, the margin

const dropCalls = (be: FakeBackend) => be.calls.filter((c) => c.startsWith('dropText')).length;

test('a redo of a thread Convex may hold text of still drops: one moved here, or one whose index was made again but whose mark Convex has', async () => {
  const clock = { t: T0 };
  const { index, threadsDir } = setup();
  // Moved here: the other runner's text may be there, whatever this index sent.
  new Thread(threadsDir, A).add(user('before'), { type: 'system.note', text: 'Moved from Laptop to Mini, in /x.' }, user('after'), { type: 'thread.rewound', fromSeq: 0, toSeq: 0 });
  index.catchUp(A);
  // Made again (nothing sent, as it knows), but Convex has this runner's mark.
  new Thread(threadsDir, B).add(user('one'), user('two'), { type: 'thread.rewound', fromSeq: 1, toSeq: 1 });
  index.catchUp(B);
  assert.deepEqual([stateOf(index, B)!.sent, stateOf(index, A)!.redo, stateOf(index, B)!.redo], [-1, 0, 1]);
  assert.ok(stateOf(index, A)!.movedIn > 0);
  const be = new FakeBackend();
  be.stored.set(B, { threadId: B, throughSeq: 1, rules: SCRUB_RULES_VERSION, high: 1 });
  await uploader({ index, backend: () => be.api, clock }).run();
  assert.ok(be.calls.includes('dropText 0'), be.calls.join());
  assert.ok(be.calls.includes('dropText 1'), be.calls.join());
});

test("a drop refused with a mark cached isn't tried every look: at most once a marks read while Convex shows it, and backing off to days once it doesn't", async () => {
  const clock = { t: T0 };
  const { index, threadsDir } = setup();
  const a = new Thread(threadsDir, A);
  a.add(user('one'), user('two'), user('three'));
  index.catchUp(A);
  const be = new FakeBackend();
  const u = uploader({ index, backend: () => be.api, clock });
  await u.run();
  assert.ok(be.stored.has(A));
  // Moved away (Convex's mark still says this runner's until the move moves it), and a redo.
  be.notMine.add(A);
  a.add({ type: 'thread.rewound', fromSeq: 1, toSeq: 2 });
  index.catchUp(A);
  await u.run();
  assert.equal(dropCalls(be), 1);
  for (let i = 0; i < 10; i++) {
    clock.t += 30_000;
    await u.run();
  }
  assert.ok(dropCalls(be) <= 3, `${dropCalls(be)} drops in five minutes`);
  // While Convex shows this runner's mark: once a marks read (hourly, and one more soon after the first refusal).
  for (let i = 0; i < 10 * 120; i++) {
    clock.t += 30_000;
    await u.run();
  }
  assert.ok(dropCalls(be) <= 3 + 2 + 10, `${dropCalls(be)} drops in ten hours`);
  // Convex has no mark of this runner's for it any more: a few minutes' tries are spent, then a day doubling to 16.
  be.stored.delete(A);
  const was = dropCalls(be);
  for (let i = 0; i < 4 * 90; i++) {
    clock.t += 6 * 3600_000;
    await u.run();
  }
  assert.ok(dropCalls(be) - was <= 9, `${dropCalls(be) - was} drops in 90 days`);
  const before = dropCalls(be);
  for (let i = 0; i < 4 * 60; i++) {
    clock.t += 6 * 3600_000;
    await u.run();
  }
  assert.ok(dropCalls(be) - before <= 8, `${dropCalls(be) - before} drops in 60 days`);
});

test('a refused drop whose tries are spent goes at the first marks read that shows its mark once Convex would take it', async () => {
  const clock = { t: T0 };
  const { index, threadsDir } = setup();
  const a = new Thread(threadsDir, A);
  a.add(user('one'), user('two'), user('three'));
  index.catchUp(A);
  const be = new FakeBackend();
  const u = uploader({ index, backend: () => be.api, clock });
  await u.run();
  be.notMine.add(A);
  a.add({ type: 'thread.rewound', fromSeq: 1, toSeq: 2 });
  index.catchUp(A);
  // Refused through its short tries: its next wait is half a day or more.
  for (let i = 0; i < 30; i++) {
    clock.t += 30_000;
    await u.run();
  }
  assert.ok(stateOf(index, A)!.refusal!.tries >= 4 && stateOf(index, A)!.refusal!.until - clock.t > 11 * 3600_000);
  // The move completes: within the hour's marks read, it's dropped.
  be.notMine.clear();
  for (let i = 0; i < 70 * 2 && stateOf(index, A)!.redo !== undefined; i++) {
    clock.t += 30_000;
    await u.run();
  }
  assert.equal(stateOf(index, A)!.redo, undefined, 'dropped within the hour');
  assert.equal(stateOf(index, A)!.refusal, undefined);
});

test('a drop refused for a thread that had a mark reads the marks again a few minutes on, once', async () => {
  const clock = { t: T0 };
  const { index, threadsDir } = setup();
  const a = new Thread(threadsDir, A);
  a.add(user('one'), user('two'), user('three'));
  index.catchUp(A);
  const be = new FakeBackend();
  const u = uploader({ index, backend: () => be.api, clock });
  await u.run();
  const reads = be.marksCalls;
  be.notMine.add(A);
  a.add({ type: 'thread.rewound', fromSeq: 1, toSeq: 2 });
  index.catchUp(A);
  for (let i = 0; i < 40; i++) {
    clock.t += 30_000;
    await u.run();
  }
  assert.equal(be.marksCalls, reads + 1, 'one read ten minutes on, then the hourly ones');
});

test("a private thread whose drop Convex refuses while it holds the thread's mark is tried each marks read, never left a day", async () => {
  const clock = { t: T0 };
  const { index, threadsDir } = setup();
  new Thread(threadsDir, A).add(user('one'), user('two'));
  index.catchUp(A);
  const be = new FakeBackend();
  const u = uploader({ index, backend: () => be.api, clock, mine: () => new Set([A]) });
  await u.run();
  be.notMine.add(A);
  index.exclude(A);
  for (let i = 0; i < 20; i++) {
    clock.t += 30_000;
    await u.run();
  }
  assert.ok(dropCalls(be) <= 4, `${dropCalls(be)} drops in ten minutes`);
  // Hours on, still refused: once a marks read, not every look.
  for (let i = 0; i < 6 * 120; i++) {
    clock.t += 30_000;
    await u.run();
  }
  assert.ok(dropCalls(be) <= 4 + 2 + 6, `${dropCalls(be)} drops in six hours`);
  // Convex would take it now: gone within the hour, and cleared for good.
  be.notMine.clear();
  for (let i = 0; i < 70 * 2 && be.stored.has(A); i++) {
    clock.t += 30_000;
    await u.run();
  }
  assert.equal(be.stored.has(A), false, 'dropped within the hour');
});

test("a private thread's drop refused again and again is never taken as nothing to drop: its minutes' tries go, the extra marks read once", async () => {
  const clock = { t: T0 };
  const { index, threadsDir } = setup();
  new Thread(threadsDir, A).add(user('one'), user('two'));
  index.catchUp(A);
  const be = new FakeBackend();
  const u = uploader({ index, backend: () => be.api, clock, mine: () => new Set([A]) });
  await u.run();
  const reads = be.marksCalls;
  be.notMine.add(A);
  index.exclude(A);
  // Refused at once, then at its one, two and five minutes (spread to half of each): all before nine minutes.
  for (let i = 0; i < 18; i++) {
    await u.run();
    clock.t += 30_000;
  }
  assert.equal(dropCalls(be), 4, 'refused, then tried at a minute, two and five');
  assert.ok(index.unclearedIds().includes(A), 'Convex still holds its text: not cleared');
  // Half an hour on: the one extra read (ten minutes on), not one for each refusal.
  for (let i = 0; i < 42; i++) {
    await u.run();
    clock.t += 30_000;
  }
  assert.equal(be.marksCalls, reads + 1);
  assert.ok(index.unclearedIds().includes(A));
  be.notMine.clear();
  for (let i = 0; i < 70 * 2 && be.stored.has(A); i++) {
    clock.t += 30_000;
    await u.run();
  }
  assert.equal(be.stored.has(A), false);
  assert.equal(index.unclearedIds().includes(A), false, 'cleared once dropped');
});

test('a marks read cut off vouches for nothing for a private thread: a refused drop with no mark read is tried again, not cleared', async () => {
  const clock = { t: T0 };
  const { index, threadsDir } = setup();
  new Thread(threadsDir, A).add(user('one'));
  index.catchUp(A);
  const be = new FakeBackend();
  await uploader({ index, backend: () => be.api, clock }).run();
  index.exclude(A);
  be.notMine.add(A);
  // A runner with more marks than it reads: A's isn't among those read.
  const api = be.api;
  const cut = () => ({ ...api, marks: async () => ({ ...(await api.marks()), marks: [], next: 'more' }) });
  const u = uploader({ index, backend: cut, clock, mine: () => new Set([A]) });
  await u.run();
  assert.equal(dropCalls(be), 1);
  assert.ok(index.unclearedIds().includes(A), 'not cleared on a cut-off read');
  clock.t += 2 * 3600_000;
  await u.run();
  assert.equal(dropCalls(be), 2, 'tried again');
  // Every mark read, none of this runner's for it (Convex says so): cleared with no call.
  be.stored.delete(A);
  clock.t += 2 * 3600_000;
  await uploader({ index, backend: () => be.api, clock, mine: () => new Set([A]) }).run();
  assert.equal(index.unclearedIds().includes(A), false);
});

test("an older-rules drop Convex refuses keeps its count whatever's asked after, and reads the marks early once, not every ten minutes", async () => {
  const clock = { t: T0 };
  const { index, threadsDir } = setup();
  new Thread(threadsDir, A).add(user('one'), user('two'), user('three'));
  index.catchUp(A);
  const be = new FakeBackend();
  const u = uploader({ index, backend: () => be.api, clock });
  await u.run();
  // Its mark (as Convex reads it next) under older rules, and the thread on its way to another runner.
  be.stored.set(A, { ...be.stored.get(A)!, rules: SCRUB_RULES_VERSION - 1 });
  be.notMine.add(A);
  clock.t += 61 * 60_000;
  await u.run();
  assert.deepEqual([stateOf(index, A)!.refusal!.drop, stateOf(index, A)!.refusal!.tries], [true, 1]);
  const reads = be.marksCalls;
  for (let i = 0; i < 6 * 60; i++) {
    clock.t += 30_000;
    await u.run();
  }
  assert.ok(be.marksCalls <= reads + 1 + 3, `${be.marksCalls - reads} reads in three hours`);
  const r = stateOf(index, A)!.refusal!;
  assert.equal(r.drop, true, 'still a drop refusal');
  assert.ok(r.tries >= 4, `tries ${r.tries}`);
  // Its mark gone from what Convex reads (moved on), so the thread is asked
  // about, and refused: still the drop's refusal, its count going on.
  const mark = be.stored.get(A)!;
  be.stored.delete(A);
  const asked = be.asked.length;
  for (let i = 0; i < 40 && be.asked.length === asked; i++) {
    clock.t += 6 * 3600_000;
    await u.run();
  }
  assert.ok(be.asked.length > asked, 'asked');
  assert.deepEqual([stateOf(index, A)!.refusal!.drop, stateOf(index, A)!.refusal!.tries], [true, r.tries + 1]);
  // Back with its older-rules mark: the count goes on, no early read again.
  be.stored.set(A, mark);
  const again = be.marksCalls;
  for (let i = 0; i < 2 * 120; i++) {
    clock.t += 30_000;
    await u.run();
  }
  assert.ok(stateOf(index, A)!.refusal!.tries > r.tries + 1);
  assert.ok(be.marksCalls <= again + 3, `${be.marksCalls - again} reads in two hours`);
});

test("a 152 runner against a backend with stage 3's groundwork: the new answer fields change nothing, and it never asks for numbers", async () => {
  const run = async (extra: boolean) => {
    const clock = { t: T0 };
    const { index, threadsDir } = setup();
    const a = new Thread(threadsDir, A);
    a.add(user('one'), user('two'), user('three'));
    new Thread(threadsDir, B).add(user('private soon'));
    index.catchUp(A);
    index.catchUp(B);
    const be = new FakeBackend();
    const api = be.api;
    const more = { rev: 7, num: 3, holes: [{ from: 0, to: 0 }] };
    const usage = <U extends { limit?: number; cap: number }>(u: U | undefined) => (u ? { ...u, indexBytes: 4096, indexFiles: 1, indexCeiling: Math.floor(1.1 * (u.limit ?? u.cap)) } : u);
    const used: string[] = [];
    const stage3: ArchiveTextBackend = {
      ...api,
      addText: async (x) => {
        const r = await api.addText(x);
        return 'ok' in r ? { ...r, ...more, usage: usage(r.usage)! } : r;
      },
      dropText: async (t, f, k) => {
        const r = await api.dropText(t, f, k);
        return 'refused' in r ? r : { ...r, rev: 7, num: 3 };
      },
      marks: async (c) => {
        const r = await api.marks(c);
        return { ...r, marks: r.marks.map((m) => ({ ...m, rev: 7, num: 3 })), usage: usage(r.usage) };
      },
      thread: async (t) => {
        const r = await api.thread(t);
        return 'throughSeq' in r ? { ...r, rev: 7, num: 3 } : r;
      },
    };
    // Whatever it reaches for is seen: `nums` is never among it.
    const watched = new Proxy(extra ? stage3 : api, { get: (o, k) => (used.push(String(k)), Reflect.get(o, k)) });
    const u = uploader({ index, backend: () => watched, clock, mine: () => new Set([A, B]) });
    await u.run();
    a.add({ type: 'thread.rewound', fromSeq: 1, toSeq: 2 }, user('four'));
    index.catchUp(A);
    index.exclude(B);
    clock.t += 61 * 60_000;
    await u.run();
    return { calls: be.calls, stored: [...be.stored.values()], texts: [...be.texts(A)], used: [...new Set(used)].sort() };
  };
  const plain = await run(false);
  const stage3 = await run(true);
  assert.deepEqual(stage3, plain);
  assert.ok(!plain.used.includes('nums'), plain.used.join());
  assert.ok(plain.calls.includes('dropText 0') && plain.calls.includes('dropText 1'), plain.calls.join());
  // Nor does the runner's Convex client have such a call.
  assert.doesNotMatch(fs.readFileSync(new URL('../../src/sync.ts', import.meta.url), 'utf8'), /archive:nums/);
});

test("a re-send the route turns away as over pauses every send, and its body isn't sent again each look", async () => {
  const clock = { t: T0 };
  const { index, threadsDir } = setup();
  const a = new Thread(threadsDir, A);
  for (let i = 0; i < 6; i++) a.add(user(`event ${i}`));
  index.catchUp(A);
  const be = new FakeBackend();
  const u = uploader({ index, backend: () => be.api, clock });
  await u.run();
  assert.ok(be.sizes.every((n) => typeof n === 'number' && n > 0), 'each ticket says its file\'s size');
  index.db.prepare('UPDATE threads SET redo = 2 WHERE id = ?').run(A);
  be.full = true;
  be.routeFull = true;
  const uploads = () => be.calls.filter((c) => c === 'upload').length;
  const was = uploads();
  for (let i = 0; i < 4; i++) {
    clock.t += 30_000;
    await u.run();
  }
  assert.ok(be.calls.includes('dropText 2'));
  assert.equal(uploads(), was + 1, 'the re-send went once, then waited');
  assert.equal(u.status().all, true);
  assert.match(formatArchiveUpload(u.status()), /re-sends too, drops go on/);
  // Room again: once the pause is over, it goes.
  be.full = false;
  be.routeFull = false;
  clock.t += 16 * 60_000;
  await u.run();
  assert.equal(be.stored.get(A)!.throughSeq, 6);
  assert.equal(u.status().all, undefined);
});

test('too many uploads this hour pauses re-sends as well as new text', async () => {
  const clock = { t: T0 };
  const { index, threadsDir } = setup();
  new Thread(threadsDir, A).add(user('one'));
  index.catchUp(A);
  const be = new FakeBackend();
  be.fail = 'rateLimited';
  const u = uploader({ index, backend: () => be.api, clock });
  await u.run();
  assert.deepEqual([u.status().state, u.status().all], ['over', true]);
});

test('a re-send answered stale while new text waits asks again at once, not at the next read of the marks', async () => {
  const clock = { t: T0 };
  const { index, threadsDir } = setup();
  const a = new Thread(threadsDir, A);
  for (let i = 0; i < 7; i++) a.add(user(`event ${i}`));
  index.catchUp(A);
  index.noteSent(A, 6);
  const be = new FakeBackend();
  // Its text dropped (kept mark), the backfill stopped; Convex holds 0..2 again by the time it sends.
  be.stored.set(A, { threadId: A, throughSeq: -1, high: 6, rules: SCRUB_RULES_VERSION });
  be.total = 500;
  be.limit = 700;
  const api = be.api;
  const u = uploader({
    index,
    clock,
    backend: () => ({
      ...api,
      marks: async () => {
        const r = await api.marks();
        be.stored.set(A, { threadId: A, throughSeq: 2, high: 6, rules: SCRUB_RULES_VERSION });
        return r;
      },
    }),
  });
  await u.run();
  clock.t += 30_000;
  await u.run();
  assert.equal(be.stored.get(A)!.throughSeq, 6, be.calls.join());
});

test('the backfill stops as soon as an answer says 65%, not a few stretches later', async () => {
  const { index, threadsDir } = setup();
  const b = new Thread(threadsDir, B);
  for (let i = 0; i < 8; i++) b.add(user(`old event ${i} ${'x'.repeat(200)}`));
  index.catchUp(B);
  const be = new FakeBackend();
  be.stored.set(B, { threadId: B, throughSeq: -1, rules: SCRUB_RULES_VERSION });
  be.limit = 100_000;
  be.total = 64_999;
  be.grow = true;
  await uploader({ index, backend: () => be.api, limits: { chunkChars: 1 } }).run();
  assert.equal(be.calls.filter((c) => c.startsWith('addText')).length, 1);
});

test('against a 151 backend the backfill has no 65% stop', async () => {
  const { index, threadsDir } = setup();
  new Thread(threadsDir, B).add(user('from before'));
  index.catchUp(B);
  const be = new FakeBackend();
  be.v152 = false;
  be.total = 600;
  be.limit = 700;
  await uploader({ index, backend: () => be.api }).run();
  assert.ok(be.stored.has(B));
});

test("a rewind's fractional fromSeq is a whole seq", () => {
  const { index, threadsDir } = setup();
  const t = new Thread(threadsDir, A);
  t.add(user('one'), user('two'), user('three'), { type: 'thread.rewound', fromSeq: 1.5, toSeq: 2 });
  index.catchUp(A);
  assert.equal(stateOf(index, A)!.redo, 1);
});

test("while new text waits, a thread with no mark is asked about once, not hourly, and one with nothing of this runner's to send again isn't", async () => {
  const clock = { t: T0 };
  const { index, threadsDir } = setup();
  // A sent before (sent 2) but Convex has no mark for it; B moved here, never uploaded by this runner.
  new Thread(threadsDir, A).add(user('one'), user('two'), user('three'));
  index.catchUp(A);
  index.noteSent(A, 2);
  new Thread(threadsDir, B).add(user('before'), { type: 'system.note', text: 'Moved from Laptop to Mini, in /x.' }, user('after'));
  index.catchUp(B);
  const be = new FakeBackend();
  // The backfill stopped: only re-sends go.
  be.total = 500;
  be.limit = 700;
  const u = uploader({ index, backend: () => be.api, clock });
  for (let i = 0; i < 6 * 120; i++) {
    await u.run();
    clock.t += 30_000;
  }
  assert.deepEqual(be.asked, [A], `${be.asked.length} questions in six hours`);
});

test('marks cut off at MARK_PAGES vouch for nothing: a redo of a thread never sent still drops', async () => {
  const { index, threadsDir } = setup();
  const a = new Thread(threadsDir, A);
  a.add(user('one'), user('two'), { type: 'thread.rewound', fromSeq: 1, toSeq: 1 });
  index.catchUp(A);
  const be = new FakeBackend();
  const api = be.api;
  // A runner with more marks than the runner reads.
  await uploader({ index, backend: () => ({ ...api, marks: async () => ({ ...(await api.marks()), next: 'more' }) }) }).run();
  assert.ok(be.calls.includes('dropText 1'), be.calls.join());
});

test("a stretch whose uploads are gone before it's recorded is that thread's fault, not the look's", async () => {
  const { index, threadsDir } = setup();
  new Thread(threadsDir, A).add(user('one'));
  new Thread(threadsDir, B).add(user('two'));
  index.catchUp(A);
  index.catchUp(B);
  const be = new FakeBackend();
  const api = be.api;
  const u = uploader({
    index,
    backend: () => ({
      ...api,
      addText: async (a) => {
        if (a.threadId === A) throw Object.assign(new Error("name a file it didn't upload"), { data: { kind: 'forbidden' } });
        return api.addText(a);
      },
    }),
  });
  await u.run();
  assert.ok(be.stored.has(B));
  assert.notEqual(u.status().state, 'error');
  assert.equal(u.status().skipped, 1);
});
