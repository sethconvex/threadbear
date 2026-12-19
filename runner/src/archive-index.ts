// The thread index: a SQLite full-text index (FTS5) of this runner's own
// threads, one document per event (archive-docs.ts), in its own database
// file in the data folder (the archiveSearch experiment;
// docs/archive-search-plan.md, stage 1). Synchronous, as node:sqlite is:
// the runner only ever uses it from worker threads (archive-worker.ts), one
// that writes and one that answers, and catching a thread up works in
// slices of bounded time.
//
// Each event's text is scrubbed whole before anything is cut from it (as
// full sync's prepareBody), and the scrubbed text is what's kept: the
// full-text table holds only its words, and `rows` each event's time, kind
// and tool with a compressed copy of the text that snippets and
// read_thread's ranges are cut from. `rows` is also how a range of a thread
// is found: FTS5 reads every row for a range of ids, a plain table doesn't. Nothing is ever read again
// from the thread's own files to answer. A cut tool result's whole text
// (its blob) goes in as several pieces of one event, each scrubbed whole
// with its edges checked, so a blob of any size is read in bounded memory.
//
// A row's id is the thread's number here times 2^32, plus the event's seq
// times 256, plus the piece: a thread, or any range of one, is a range of ids.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import zlib from 'node:zlib';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { openSqlite } from './sqlite.ts';
import type { PersistedEvent } from './protocol.ts';
import { DocBuilder, exactMatch, fold, inputText, rankedMatch, RECENCY_BOOST, recencyFactor, snippet, type RawDoc } from './archive-docs.ts';
import { SCRUB_RULES_VERSION, scrubEveryString } from './redaction.ts';
import { MAX_BLOCK_TEXT, type ArchiveBlock } from './archive-format.ts';

// Bumped when what a document holds changes: the index is built again.
// A rebuild for FORMAT alone redoes nothing in Convex (archive-upload.ts
// drops and sends this runner's text again only for older scrub rules):
// any change to what is withheld, scrubbed or cut out of a document that
// the archive's text in Convex must follow needs SCRUB_RULES_VERSION
// (redaction.ts) bumped too, not only this.
const FORMAT = 4;
const THREAD = 2 ** 32;
// Pieces an event can have, and so the most seqs a thread can have here.
const PIECES = 256;
const MAX_SEQ = THREAD / PIECES - 1;
// A piece of a blob: about this many characters, or more for a very big
// one (a hundredth of it), so even cut at half that it needs at most about
// 200 pieces.
const PIECE = 1024 * 1024;
// How far a piece can grow looking for a clean place to cut, as a multiple
// of what it was meant to be: past it the rest is left out, and says so.
const GROW = 4;
// What's scrubbed either side of a cut between pieces to see it's clean.
const SEAM = 64 * 1024;
const READ_CHUNK = 1024 * 1024;
// A line of events.ndjson longer than this is passed over, not read.
const MAX_LINE = 64 * 1024 * 1024;
// Threads whose withhold state is kept between slices.
const STATES = 64;
// Bytes at the start and before the place it got to that say a thread's
// events file is still the one it read.
const MARK_BYTES = 4096;
// Ranked search: documents looked at first, and the most it widens to.
// Each look scores every matching event again, and asking for more costs
// little more than asking for fewer (only the times of those used are read).
const FIRST_ROWS = 20_000;
const MAX_ROWS = 2_000_000;
const EXACT_READS = 20_000;
// A word in more than this share of events is left out of a ranked search
// that has rarer ones: it decides little and costs the most.
const COMMON = 0.1;
// The deepest a ranked search pages.
const MAX_SKIP = 500;
// What either side of a piece is masked with it, for a value across the cut.
const AROUND = 4096;
// For this long after the index opens, a value known before and missing now
// (a folder whose .env answered late) is waited for: no stretch is built
// without it, and a look only starts on a thread already looked at for it
// (chunk, scanNext), so one back in time keeps its epoch and nothing is
// looked at again for it. After that, a value gone is forgotten at the next
// stretch or look, and back it's new: nothing waits on a value gone later
// (a key rotated, a .env rewritten every minute).
const HOLD_MS = 3 * 60_000;
// The most threads a thread's number may reach: its rows' ids (n * THREAD
// + ...) stay exact in a JavaScript number.
const MAX_N = 2 ** 21 - 1;
// What a known value is masked as (secret-values.ts): a stage 1 piece, with
// no `vm`, that has none had no known value masked in it.
const MASKED = '[REDACTED]';

export type Cut = { from: number; to: number };
export type Hit = { seq: number; ts: number; kind: string; tool?: string; snippet: string; cursor?: string };
type ThreadHits = { threadId: string; hits: Hit[]; cursor?: string };
export type SearchOptions = {
  query: string;
  mode?: 'ranked' | 'exact';
  // Threads to show (ranked) or events (exact), and where the last page ended.
  limit?: number;
  cursor?: string;
  hitsPerThread?: number;
  // ms since 1970. Events from `since` on and before `until`.
  since?: number;
  until?: number;
  // Only these threads, or none of these.
  only?: string[];
  exclude?: string[];
  now?: number;
  // When it stops looking and answers with what it has (ms since 1970).
  deadline?: number;
};
// `next`: where the page after this starts. Each thread (ranked) or hit
// (exact) has its own `cursor` too, for an answer that shows only some.
// `pagedOut`: there's more, past as deep as paging goes. `cut`: a deadline
// or a ceiling stopped it before it had looked at every match.
export type SearchAnswer = { threads: ThreadHits[]; next?: string; words: string[]; leftOut?: string[]; cut?: boolean; pagedOut?: boolean };
type RangeEvent = { seq: number; ts: number; kind: string; tool?: string; text: string; from?: number };
export type RangeAnswer = { events: RangeEvent[]; next?: number; nextOffset?: number };
export type CatchUp = { done: boolean; events: number };
// Masks the values known now in a piece of scrubbed text, with what's either side of it.
export type Mask = (text: string, before: string, after: string) => string;

// What the archive's upload knows of a thread, kept across its row going and coming back.
type Upload = { redo: number | null; again: number; sent: number; cov: number };
type ThreadRow = { n: number; id: string; seq: number; offset: number; cuts: string; ino: string | null; mark: string | null; size: number; mtime: number; moved_in: number };
type DocRow = { rowid: number; ts: number; kind: string; tool: string | null };
type State = { n: number; builder: DocBuilder; pos: number; rewound: Cut[]; movedIn: number };

// What the archive's upload to Convex (archive-upload.ts) needs of a thread.
// `settled`: the last seq whose documents are as they'll stay (nothing
// before it still waits on a tool), or -1. `redo`: the lowest seq whose
// documents changed after they were in (a tool withheld at last, a rewind,
// other cuts, the file rewritten), until the upload has seen it. `movedIn`:
// the seq of the last "Moved from" note, so the events before it are
// another runner's and never uploaded from here, or -1.
// `redo`: what changed from that seq on since it was uploaded. `again`: its
// file was read again from the start, so what this runner uploaded is redone
// (from its move-in note on; a count, so a clear can't lose a newer one).
// `whole`: the index has read all of its file (so its move-in note is known).
// `refusal`: Convex said it won't take it (noteRefusal). `seq`: its newest event here.
export type Refusal = { seq: number; tries: number; at: number; until: number; drop?: boolean };
// `sent`: how far this index ever built a stretch of it for Convex, or learned Convex holds (-1: never).
export type UploadState = { id: string; settled: number; redo?: number; again?: number; movedIn: number; lastTs: number; whole: boolean; seq: number; sent: number; refusal?: Refusal };
// Where a scan is (scanStep): the thread, the next row, the `cov` it started
// from and the epoch it looks up to, the piece before (for a value across
// two), and whether it's done with this thread.
// `n` and `id`: the row it began on (n is never used again, so a thread
// dropped or read again since is a row of another number).
// `waiting`: its thread is part read just now; asked again in a while.
export type ScanCursor = { n: number; id: string; next: number; cov: number; epoch: number; prev?: { seq: number; text: string }; done?: boolean; waiting?: boolean };
// One stretch of a thread's documents, as the archive's files hold them.
export type ChunkBlocks = { fromSeq: number; toSeq: number; blocks: ArchiveBlock[]; chars: number; full: boolean; cut?: number[] };
// The note that stands for a piece too big for one archive file, and for the rest of an event too big for one stretch.
const TOO_BIG = (kb: number) => `[This part of the output, about ${kb} KB compressed, is too big for one archive file and is only in this computer's thread index.]`;
const CUT_SHORT = (kb: number) => `[The rest of this output, after the first ${kb} KB compressed, is more than the archive takes of one event and is only in this computer's thread index.]`;

export class ArchiveIndex {
  readonly db: DatabaseSync;
  private threadsDir: string;
  private scrub: (text: string) => string;
  private mask: Mask;
  private states = new Map<string, State>();
  private reads = new Map<string, StatementSync>();
  private writes = new Map<string, StatementSync>();
  // When the search under way stops (ms since 1970), and whether it had to.
  private deadline = Infinity;
  private late = false;

  // The highest epoch (noteValues) of the known values the scrub has masked
  // since it was last asked, 0 for none: what a piece's `vm` records.
  private maskedBy: () => number;

  constructor(o: { dbFile: string; threadsDir: string; scrub: (text: string) => string; mask?: Mask; maskedBy?: () => number; readOnly?: boolean; holdMs?: number; now?: () => number }) {
    this.threadsDir = o.threadsDir;
    this.holdMs = o.holdMs ?? HOLD_MS;
    // The hold's clock: one that never goes back (a wall clock set back
    // would hold uploads for as long).
    this.now = o.now ?? (() => performance.now());
    this.openedAt = this.now();
    this.scrub = o.scrub;
    this.mask = o.mask ?? ((t) => t);
    this.maskedBy = o.maskedBy ?? (() => 0);
    const want = `${FORMAT}/${SCRUB_RULES_VERSION}`;
    if (o.readOnly) {
      this.db = openSqlite(o.dbFile, { readOnly: true });
      this.db.exec('PRAGMA busy_timeout=5000;');
      const have = (this.db.prepare("SELECT value FROM meta WHERE key = 'format'").get() as { value?: string } | undefined)?.value;
      if (have !== want) throw new Error('the index is not built yet');
      this.stopwatch();
      return;
    }
    fs.mkdirSync(path.dirname(o.dbFile), { recursive: true });
    this.db = openSqlite(o.dbFile);
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000;');
    this.db.exec('CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    const have = (this.db.prepare("SELECT value FROM meta WHERE key = 'format'").get() as { value?: string } | undefined)?.value;
    // Thread numbers near their end: built again, numbered from 1.
    const nearEnd = Number((this.db.prepare("SELECT value FROM meta WHERE key = 'nextn'").get() as { value?: string } | undefined)?.value ?? 0) > MAX_N / 2;
    if (have !== want || nearEnd) {
      this.db.exec("DELETE FROM meta WHERE key = 'nextn'");
      // Another format, or text scrubbed under other rules: built again.
      // `excluded` stays: a thread that was ever private never goes in.
      // What the archive's upload knows of each thread stays too (`kept`):
      // how far Convex may hold it and for which values that's been looked
      // at (`sent`, `cov`), and what's still to redo. Its text in Convex is
      // still what it was: older rules go again by its mark (archive-upload.ts),
      // and nothing else of it needs to.
      this.keptTable();
      const old = this.db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'threads'").get() ? (this.db.prepare('PRAGMA table_info(threads)').all() as { name: string }[]).map((c) => c.name) : [];
      if (old.includes('sent')) {
        const col = (name: string, or: string) => (old.includes(name) ? name : or);
        this.db.exec(`INSERT OR REPLACE INTO kept(id, redo, again, sent, cov) SELECT id, redo, ${col('again', '0')}, sent, ${col('cov', '0')} FROM threads WHERE sent >= 0 OR redo IS NOT NULL OR ${col('again', '0')} != 0`);
      }
      this.db.exec('DROP TABLE IF EXISTS docs_v; DROP TABLE IF EXISTS docs; DROP TABLE IF EXISTS texts; DROP TABLE IF EXISTS rows; DROP TABLE IF EXISTS threads;');
      // Dropping a contentless_unindexed FTS5 table leaves its docs_content
      // behind (SQLite 3.54), which then stops it being made again, and
      // defensive mode won't drop a shadow table: let it, for this.
      if (this.db.prepare("SELECT 1 AS x FROM sqlite_master WHERE name = 'docs_content'").get()) {
        const db = this.db as DatabaseSync & { enableDefensive?: (on: boolean) => void };
        db.enableDefensive?.(false);
        try {
          this.db.exec('DROP TABLE docs_content');
        } finally {
          db.enableDefensive?.(true);
        }
      }
      this.db.exec("DELETE FROM meta WHERE key = 'rows'");
    }
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS threads(n INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, seq INTEGER NOT NULL DEFAULT 0, offset INTEGER NOT NULL DEFAULT 0, cuts TEXT NOT NULL DEFAULT '', first_ts INTEGER, last_ts INTEGER, ino TEXT, mark TEXT, size INTEGER NOT NULL DEFAULT -1, mtime REAL NOT NULL DEFAULT -1)`,
    );
    // For the archive's upload (stage 2): added to an index built before
    // it, whose threads are then each read again once to fill them in.
    const cols = (this.db.prepare('PRAGMA table_info(threads)').all() as { name: string }[]).map((c) => c.name);
    if (!cols.includes('settled')) {
      this.db.exec('ALTER TABLE threads ADD COLUMN settled INTEGER NOT NULL DEFAULT -1; ALTER TABLE threads ADD COLUMN redo INTEGER; ALTER TABLE threads ADD COLUMN moved_in INTEGER NOT NULL DEFAULT -1; UPDATE threads SET size = -1;');
    }
    // How far the archive may have uploaded it (noteSent, chunk), and the
    // newest epoch of values (noteValues) every piece up to there has been
    // masked with as it went up or looked at for since (`cov`, scanStep).
    if (!cols.includes('sent')) this.db.exec('ALTER TABLE threads ADD COLUMN sent INTEGER NOT NULL DEFAULT -1');
    // `again`: read again from the start (its file rewritten), so what this
    // runner uploaded of it is redone: from its move-in note, never the other
    // runner's text before it (UploadState.again).
    if (!cols.includes('cov')) this.db.exec('ALTER TABLE threads ADD COLUMN cov INTEGER NOT NULL DEFAULT 0; ALTER TABLE threads ADD COLUMN again INTEGER NOT NULL DEFAULT 0');
    // `past`: the `sent` for which what Convex may hold past `settled` was
    // already set to be dropped (scanStep), so it's set once, not each look.
    if (!cols.includes('past')) this.db.exec('ALTER TABLE threads ADD COLUMN past INTEGER NOT NULL DEFAULT -1');
    this.keptTable();
    this.db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS docs USING fts5(body, ts UNINDEXED, kind UNINDEXED, tool UNINDEXED, content='', contentless_delete=1, contentless_unindexed=1, tokenize='unicode61')`);
    this.db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS docs_v USING fts5vocab(docs, 'row')`);
    // `vm`: the highest epoch of a known value the scrub masked in it as it
    // went in, 0 for none. NULL: indexed by stage 1, before this was kept
    // (scanStep says what that counts as).
    this.db.exec('CREATE TABLE IF NOT EXISTS rows(id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, kind TEXT NOT NULL, tool TEXT, len INTEGER NOT NULL DEFAULT 0, z BLOB, vm INTEGER DEFAULT 0)');
    if (!(this.db.prepare('PRAGMA table_info(rows)').all() as { name: string }[]).some((c) => c.name === 'vm')) this.db.exec('ALTER TABLE rows ADD COLUMN vm INTEGER');
    // `maybe`: the archive may still hold some of it (it was indexed, so may
    // have gone up): dropped from Convex once, then 0 (archive-upload.ts).
    this.db.exec('CREATE TABLE IF NOT EXISTS excluded(id TEXT PRIMARY KEY, maybe INTEGER NOT NULL DEFAULT 1)');
    if (!(this.db.prepare('PRAGMA table_info(excluded)').all() as { name: string }[]).some((c) => c.name === 'maybe')) this.db.exec('ALTER TABLE excluded ADD COLUMN maybe INTEGER NOT NULL DEFAULT 1');
    // The secret values the archive's upload has known, by keyed hash (never
    // the values), each with the epoch it was learned in (noteValues).
    this.db.exec('CREATE TABLE IF NOT EXISTS vals(h TEXT PRIMARY KEY, epoch INTEGER NOT NULL, present INTEGER NOT NULL)');
    // Threads Convex said it won't take (archive-upload.ts): the seq they
    // were at, how many times in a row, when, and until when (ms since 1970)
    // it isn't asked again (sooner once the thread has moved on since);
    // `fordrop`: it was a drop of its text Convex refused.
    this.db.exec('CREATE TABLE IF NOT EXISTS refusals(id TEXT PRIMARY KEY, seq INTEGER NOT NULL, tries INTEGER NOT NULL, at INTEGER NOT NULL, until INTEGER NOT NULL, fordrop INTEGER NOT NULL DEFAULT 0)');
    if (!(this.db.prepare('PRAGMA table_info(refusals)').all() as { name: string }[]).some((c) => c.name === 'fordrop')) this.db.exec('ALTER TABLE refusals ADD COLUMN fordrop INTEGER NOT NULL DEFAULT 0');
    this.db.exec("INSERT OR IGNORE INTO meta(key, value) VALUES('gen', '0')");
    this.db.exec(`INSERT OR IGNORE INTO meta(key, value) VALUES('salt', '${crypto.randomBytes(32).toString('hex')}')`);
    this.db.exec("DELETE FROM meta WHERE key = 'scanned'");
    // The next thread's number: never one used before (SQLite's own would
    // reuse the highest after it's dropped), from past any there now.
    this.db.exec("INSERT OR IGNORE INTO meta(key, value) VALUES('nextn', '1')");
    this.db.exec("UPDATE meta SET value = CAST(max(CAST(value AS INTEGER), coalesce((SELECT max(n) FROM threads), 0) + 1) AS TEXT) WHERE key = 'nextn'");
    // A thread moved here: the other runner may have uploaded all of it
    // before its note, which this runner's values must be looked for in.
    if (!cols.includes('cov')) this.db.exec('UPDATE threads SET sent = moved_in - 1 WHERE moved_in > 0 AND sent < moved_in - 1');
    this.loadValues();
    this.write("INSERT OR IGNORE INTO meta(key, value) VALUES('rows', '0')");
    this.write("INSERT OR REPLACE INTO meta(key, value) VALUES('format', ?)", want);
    this.stopwatch();
  }

  // A search's deadline, inside SQLite: every matching row passes through
  // tb_live() before it's scored or sorted, and once it's late none do, so
  // a word in a million events stops there with what it had.
  private stopwatch(): void {
    this.db.function('tb_live', { deterministic: false, varargs: false }, () => {
      if (this.late) return 0;
      if (Date.now() <= this.deadline) return 1;
      this.late = true;
      return 0;
    });
  }

  // The lowest seq a catch-up changed after it was in (UploadState.redo).
  private redoFrom = Infinity;
  // Rows in the index, kept as they change (for what share a word is in).
  private counted = 0;
  private count(n: number): void {
    this.counted += n;
  }
  private saveCount(): void {
    if (this.counted) this.write("UPDATE meta SET value = CAST(value AS INTEGER) + ? WHERE key = 'rows'", this.counted);
    this.counted = 0;
  }

  // A new thread row's number, never one used before (ScanCursor).
  private nextN(): number {
    const n = Number((this.read("SELECT value FROM meta WHERE key = 'nextn'").get() as { value: string }).value);
    if (n > MAX_N) throw new Error('the thread index has run out of thread numbers: it is built again at the next start');
    this.write("UPDATE meta SET value = ? WHERE key = 'nextn'", String(n + 1));
    return n;
  }

  // What the archive's upload knew of a thread not in the index (now): from
  // before the index was built again, or a mark for one not read yet.
  private keptTable(): void {
    const cols = (this.db.prepare('PRAGMA table_info(kept)').all() as { name: string }[]).map((c) => c.name);
    if (cols.length && !cols.includes('cov')) this.db.exec('DROP TABLE kept');
    this.db.exec('CREATE TABLE IF NOT EXISTS kept(id TEXT PRIMARY KEY, redo INTEGER, again INTEGER NOT NULL DEFAULT 0, sent INTEGER NOT NULL DEFAULT -1, cov INTEGER NOT NULL DEFAULT 0)');
  }

  close(): void {
    this.db.close();
  }

  // ---- the secret values the archive's upload masks with (noteValues)

  // The epoch the newest values were learned in, and the newest of those known now.
  private gen = 0;
  private newestKnown = 0;
  private salt = '';
  private holdMs: number;
  private now: () => number;
  private openedAt: number;
  // Values gone (present 0), by keyed hash, with their epochs.
  private gone = new Map<string, number>();

  private loadValues(): void {
    this.gen = Number((this.db.prepare("SELECT value FROM meta WHERE key = 'gen'").get() as { value: string }).value);
    this.salt = (this.db.prepare("SELECT value FROM meta WHERE key = 'salt'").get() as { value: string }).value;
    this.newestKnown = (this.db.prepare('SELECT max(epoch) AS newest FROM vals WHERE present = 1').get() as { newest: number | null }).newest ?? 0;
    this.gone = new Map((this.db.prepare('SELECT h, epoch FROM vals WHERE present = 0').all() as { h: string; epoch: number }[]).map((r) => [r.h, r.epoch]));
  }

  /**
   * How long building still waits for values gone (HOLD_MS after the index
   * opened, while any value known before is missing), in ms, or undefined.
   */
  holdLeft(): number | undefined {
    const left = this.openedAt + this.holdMs - this.now();
    return this.gone.size && left > 0 ? left : undefined;
  }

  // Values gone are forgotten, once the hold is over (holdLeft): back
  // again, they're new, past every `cov`.
  private forgetGone(): void {
    if (!this.gone.size || this.holdLeft() !== undefined) return;
    this.write('DELETE FROM vals WHERE present = 0');
    this.gone.clear();
  }

  private hashOf(value: string): string {
    return crypto.createHmac('sha256', this.salt).update(value).digest('hex');
  }

  /**
   * The values the scrub and the upload's masking know now (archive-worker.ts
   * gives every change). One not known before is given a new epoch, newer
   * than any thread's `cov`; one gone and back before it was forgotten
   * (forgetGone, after the hold at a start) keeps its own.
   */
  noteValues(values: string[]): void {
    const now = new Map(values.map((v) => [this.hashOf(v), v]));
    const had = new Map((this.read('SELECT h, present FROM vals').all() as { h: string; present: number }[]).map((r) => [r.h, r.present]));
    this.db.exec('BEGIN');
    try {
      let fresh = false;
      for (const h of now.keys()) {
        const was = had.get(h);
        if (was === undefined) {
          if (!fresh) this.gen++;
          fresh = true;
          this.write('INSERT INTO vals(h, epoch, present) VALUES (?, ?, 1)', h, this.gen);
        } else if (!was) this.write('UPDATE vals SET present = 1 WHERE h = ?', h);
      }
      for (const [h, present] of had) if (present && !now.has(h)) this.write('UPDATE vals SET present = 0 WHERE h = ?', h);
      if (fresh) this.write("UPDATE meta SET value = ? WHERE key = 'gen'", String(this.gen));
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      this.loadValues();
      throw e;
    }
    this.loadValues();
  }

  /** A value's epoch, if it's one noteValues has had. */
  epochOf(value: string): number | undefined {
    return (this.read('SELECT epoch FROM vals WHERE h = ?').get(this.hashOf(value)) as { epoch: number } | undefined)?.epoch;
  }

  /** The newest epoch: every value known now was learned in it or before. */
  valuesEpoch(): number {
    return this.gen;
  }

  setScrub(scrub: (text: string) => string): void {
    this.scrub = scrub;
  }

  private read(sql: string): StatementSync {
    let st = this.reads.get(sql);
    if (!st) {
      st = this.db.prepare(sql);
      this.reads.set(sql, st);
    }
    return st;
  }

  // A change. FTS5's own rows can have ids past 2^53, and a statement's
  // last insert id would be read as a number, which throws.
  private write(sql: string, ...params: (string | number | null | Uint8Array)[]): void {
    let st = this.writes.get(sql);
    if (!st) {
      st = this.db.prepare(sql);
      st.setReadBigInts(true);
      this.writes.set(sql, st);
    }
    st.run(...params);
  }

  private row(id: string): ThreadRow | undefined {
    return this.read('SELECT n, id, seq, offset, cuts, ino, mark, size, mtime, moved_in FROM threads WHERE id = ?').get(id) as ThreadRow | undefined;
  }

  private file(id: string): string {
    return path.join(this.threadsDir, id, 'events.ndjson');
  }

  /** Every thread with anything indexed. */
  ids(): string[] {
    return (this.read('SELECT id FROM threads').all() as { id: string }[]).map((r) => r.id);
  }

  /** Takes a thread out for good: it was in a private folder. */
  exclude(id: string): void {
    // In the index (or known to the upload), so maybe uploaded: made sure gone from Convex once.
    const maybe = this.row(id) || this.read('SELECT 1 AS x FROM kept WHERE id = ?').get(id) ? 1 : 0;
    this.drop(id);
    this.write('DELETE FROM kept WHERE id = ?', id);
    this.write('DELETE FROM refusals WHERE id = ?', id);
    this.write('INSERT OR IGNORE INTO excluded(id, maybe) VALUES (?, ?)', id, maybe);
    if (maybe) this.write('UPDATE excluded SET maybe = 1 WHERE id = ?', id);
  }

  excludedIds(): string[] {
    return (this.read('SELECT id FROM excluded').all() as { id: string }[]).map((r) => r.id);
  }

  /** Private threads whose text the archive may still hold in Convex (exclude). */
  unclearedIds(): string[] {
    return (this.read('SELECT id FROM excluded WHERE maybe != 0').all() as { id: string }[]).map((r) => r.id);
  }

  /** A private thread made sure gone from Convex: not asked about again. */
  noteCleared(id: string): void {
    this.write('UPDATE excluded SET maybe = 0 WHERE id = ?', id);
  }

  private isExcluded(id: string): boolean {
    return Boolean(this.read('SELECT 1 AS x FROM excluded WHERE id = ?').get(id));
  }

  /** Whether catchUp has anything to do for it: new events, other cuts, or a file that changed. */
  needs(id: string, cuts: Cut[] = []): boolean {
    let st: fs.Stats;
    try {
      st = fs.statSync(this.file(id));
    } catch {
      return false;
    }
    if (this.isExcluded(id)) return false;
    const r = this.row(id);
    if (!r) return st.size > 0;
    return st.size !== r.size || String(st.ino) !== r.ino || st.mtimeMs !== r.mtime || r.cuts !== JSON.stringify(cuts);
  }

  /** Takes a thread out: deleted, moved away or no longer this runner's. */
  drop(id: string): void {
    const r = this.row(id);
    this.states.delete(id);
    if (!r) return;
    this.db.exec('BEGIN');
    try {
      this.dropRows(r.n * THREAD, r.n * THREAD + THREAD - 1);
      this.write('DELETE FROM threads WHERE n = ?', r.n);
      this.saveCount();
      this.db.exec('COMMIT');
    } catch (e) {
      this.counted = 0;
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  private dropSeqs(base: number, from: number, to: number): void {
    const lo = base + Math.max(0, from) * PIECES;
    const hi = base + Math.min(MAX_SEQ, to) * PIECES + PIECES - 1;
    if (hi >= lo) this.dropRows(lo, hi);
  }

  // Each row's own delete: FTS5 would read the whole table for a range.
  private dropRows(lo: number, hi: number): void {
    const ids = this.read('SELECT id FROM rows WHERE id BETWEEN ? AND ?').all(lo, hi) as { id: number }[];
    for (const r of ids) this.write('DELETE FROM docs WHERE rowid = ?', r.id);
    this.write('DELETE FROM rows WHERE id BETWEEN ? AND ?', lo, hi);
    this.count(-ids.length);
  }

  /**
   * Indexes what's new in the thread, for at most `maxMs` (then it says it isn't done).
   * `cuts`: the seq ranges an edit took out and messages held back (thread.json's
   * `rewinds` and `withheldSeqs`), taken out of the index too.
   */
  catchUp(id: string, cuts: Cut[] = [], maxMs = 100): CatchUp {
    const started = Date.now();
    const over = () => Date.now() - started >= maxMs;
    if (this.isExcluded(id)) return { done: true, events: 0 };
    let fd: number;
    try {
      fd = fs.openSync(this.file(id), 'r');
    } catch (e) {
      // Part read (its rows not all in, so not looked at or sent): it must
      // be read to the end, so the failure is said and it's tried again.
      if ((this.row(id)?.size ?? 0) < 0) throw e;
      return { done: true, events: 0 };
    }
    let events = 0;
    try {
      const st = fs.fstatSync(fd);
      const size = st.size;
      let r = this.row(id);
      // Not the file it read (rewritten, cut short, replaced, or a thread
      // that moved away and came back): again from the start.
      let had: Upload | undefined;
      if (r && r.offset > 0 && (size < r.offset || String(st.ino) !== r.ino || markOf(fd, r.offset) !== r.mark)) {
        // Read again from the start: what this runner uploaded of it is
        // redone (`again`), and what the upload knew of it stays.
        // Its rows are made again from a file that changed under them: what
        // was looked at in the old ones says nothing of the new (`cov` 0).
        const u = this.upload(r.n);
        if (u) had = { ...u, again: u.again + 1, cov: 0 };
        this.drop(id);
        r = undefined;
      }
      if (!r) {
        // Or what it knew before the index was built again, or of a mark read before it was in (`kept`).
        const kept = this.read('SELECT redo, again, sent, cov FROM kept WHERE id = ?').get(id) as Upload | undefined;
        const u = had ?? kept;
        this.write('INSERT INTO threads(n, id, redo, again, sent, cov) VALUES (?, ?, ?, ?, ?, ?)', this.nextN(), id, u?.redo ?? null, u?.again ?? 0, u?.sent ?? -1, u?.cov ?? 0);
        if (kept) this.write('DELETE FROM kept WHERE id = ?', id);
        r = this.row(id)!;
      }
      let s = this.states.get(id);
      if (!s || s.n !== r.n || s.pos > r.offset) s = { n: r.n, builder: new DocBuilder(), pos: 0, rewound: [], movedIn: -1 };
      this.states.delete(id);
      this.states.set(id, s);
      if (this.states.size > STATES) this.states.delete(this.states.keys().next().value!);
      const state = s;
      // What's already in decides what follows (a tool still open, a
      // background job's output): its state is read again from the
      // thread's start, nothing indexed, a slice at a time like the rest.
      if (state.pos < r.offset) {
        const got = readLines(fd, state.pos, r.offset, (e) => {
          if (e.type === 'thread.rewound') {
            if (isNum(e.fromSeq)) state.rewound.push({ from: seqFrom(e.fromSeq), to: e.toSeq });
          } else {
            if (movedInNote(e)) state.movedIn = e.seq;
            state.builder.see(e);
          }
        }, over);
        state.pos = got.stopped ? got.at : r.offset;
        state.builder.retract.length = 0;
        if (state.pos < r.offset) return { done: false, events: 0 };
      }

      const base = r.n * THREAD;
      const cutKey = JSON.stringify(cuts);
      const cutOut = (seq: number) => seq > MAX_SEQ || cuts.some((c) => seq >= c.from && seq <= c.to) || state.rewound.some((c) => seq >= c.from && seq <= c.to);
      let seq = r.seq;
      let first: number | undefined;
      let last: number | undefined;
      let done = false;
      this.redoFrom = Infinity;
      this.db.exec('BEGIN');
      try {
        if (cutKey !== r.cuts) {
          // Other cuts than it had: whatever they reach is redone.
          const was = r.cuts ? (JSON.parse(r.cuts) as Cut[]) : [];
          const changed = [...cuts.filter((c) => !was.some((w) => w.from === c.from && w.to === c.to)), ...was.filter((w) => !cuts.some((c) => w.from === c.from && w.to === c.to))];
          // From 0 at the least: a seq below it is nothing Convex holds, and dropText refuses one.
          for (const c of changed) this.redoFrom = Math.min(this.redoFrom, seqFrom(c.from));
          for (const c of cuts) this.dropSeqs(base, c.from, c.to);
        }
        const got = readLines(fd, r.offset, size, (e) => {
          if (typeof e.seq !== 'number' || e.seq < 0) return;
          seq = Math.max(seq, e.seq);
          events++;
          if (e.type === 'thread.rewound') {
            if (!isNum(e.fromSeq)) return;
            const from = seqFrom(e.fromSeq);
            state.rewound.push({ from, to: e.toSeq });
            this.dropSeqs(base, from, e.toSeq);
            this.redoFrom = Math.min(this.redoFrom, from);
            return;
          }
          if (movedInNote(e)) state.movedIn = e.seq;
          for (const doc of state.builder.see(e)) {
            if (cutOut(doc.seq)) continue;
            this.put(id, base, doc);
            if (doc.ts) {
              first ??= doc.ts;
              last = doc.ts;
            }
          }
          for (const x of state.builder.retract.splice(0)) {
            if (!cutOut(x.seq)) this.put(id, base, { seq: x.seq, ts: x.ts, kind: 'withheld', tool: x.tool, text: '', reason: x.reason });
          }
        }, over);
        state.pos = got.at;
        done = !got.stopped;
        // As far as nothing can change any more: up to the oldest tool still open.
        const settled = Math.min(seq, state.builder.oldestOpen() - 1);
        // Moved here: the other runner may have uploaded everything before
        // its note, which is looked at for this runner's values (`cov` 0).
        const theirs = state.movedIn - 1;
        this.write(
          'UPDATE threads SET cov = CASE WHEN ? > sent THEN 0 ELSE cov END, sent = max(sent, ?), settled = ?, moved_in = ?, redo = CASE WHEN ? IS NULL THEN redo ELSE min(coalesce(redo, ?), ?) END, seq = ?, offset = ?, cuts = ?, first_ts = coalesce(first_ts, ?), last_ts = coalesce(?, last_ts), ino = ?, mark = ?, size = ?, mtime = ? WHERE n = ?',
          theirs,
          theirs,
          settled,
          state.movedIn,
          Number.isFinite(this.redoFrom) ? this.redoFrom : null,
          Number.isFinite(this.redoFrom) ? this.redoFrom : 0,
          Number.isFinite(this.redoFrom) ? this.redoFrom : 0,
          seq,
          got.at,
          cutKey,
          first ?? null,
          last ?? null,
          String(st.ino),
          markOf(fd, got.at),
          done ? size : -1,
          done ? st.mtimeMs : -1,
          r.n,
        );
        this.saveCount();
        this.db.exec('COMMIT');
      } catch (e) {
        this.counted = 0;
        this.db.exec('ROLLBACK');
        // The state saw events that didn't go in: read again next time.
        this.states.delete(id);
        throw e;
      }
      return { done, events };
    } finally {
      fs.closeSync(fd);
    }
  }

  // `words`: what's searchable, when it isn't all of it (a note of ours isn't).
  // `vm`: what maskedBy said of it (its scrub's), 0 for a note of ours or nothing.
  private insert(rowid: number, body: string, ts: number, kind: string, tool: string | undefined, words = body, vm = 0): void {
    this.write('INSERT OR REPLACE INTO docs(rowid, body, ts, kind, tool) VALUES (?, ?, ?, ?, ?)', rowid, words, ts, kind, tool ?? null);
    this.write('INSERT OR REPLACE INTO rows(id, ts, kind, tool, len, z, vm) VALUES (?, ?, ?, ?, ?, ?, ?)', rowid, ts, kind, tool ?? null, body.length, body ? zlib.deflateRawSync(body, { level: 6 }) : null, vm);
    this.count(1);
  }

  private put(id: string, base: number, doc: RawDoc): void {
    const at = base + doc.seq * PIECES;
    // In already (a tool given out at its turn's end, now withheld): out first, every piece.
    if (this.read('SELECT 1 AS x FROM rows WHERE id BETWEEN ? AND ? LIMIT 1').get(at, at + PIECES - 1)) {
      this.dropSeqs(base, doc.seq, doc.seq);
      this.redoFrom = Math.min(this.redoFrom, doc.seq);
    }
    if (doc.kind === 'withheld') {
      this.insert(at, '', doc.ts, `withheld:${doc.reason ?? ''}`, doc.tool);
      return;
    }
    try {
      this.maskedBy();
      // Scrubbed whole, and only then kept or cut: a call's input field by
      // field first, as full sync does, which knows what a field's name says.
      const pieces: Iterable<string | { note: string }> = doc.blob
        ? (this.blobPieces(id, doc.blob) ?? [this.scrub(doc.text)])
        : doc.input
          ? [this.scrub(`${doc.text}\n${inputText(scrubEveryString(doc.input, this.scrub))}`)]
          : [this.scrub(doc.text)];
      let i = 0;
      // Each piece is scrubbed as it's given out, so what was masked since it last asked is that piece's.
      for (const p of pieces) {
        const vm = this.maskedBy();
        if (typeof p === 'string') this.insert(at + i++, p, doc.ts, doc.kind, doc.tool, p, vm);
        else this.insert(at + i++, p.note, doc.ts, doc.kind, doc.tool, '');
      }
    } catch {
      // The check itself failed: nothing of it goes in.
      this.dropSeqs(base, doc.seq, doc.seq);
      this.insert(at, '', doc.ts, 'withheld:the secret check failed', doc.tool);
    }
  }

  // A cut tool result's whole text, from this thread's own blobs/ only: a
  // thread moved here names the other runner's path, and an event's path is
  // never followed anywhere else. Read a piece at a time, each cut where
  // scrubbing either side apart gives what scrubbing them together does,
  // so no secret is split between two pieces. Undefined when there's no
  // such file to read.
  private blobPieces(id: string, blob: string): Iterable<string | { note: string }> | undefined {
    const file = path.join(this.threadsDir, id, 'blobs', path.basename(blob));
    let fd: number;
    let size: number;
    try {
      fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    } catch {
      return undefined;
    }
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile()) throw new Error('not a file');
      size = st.size;
    } catch {
      fs.closeSync(fd);
      return undefined;
    }
    const scrub = this.scrub;
    return (function* () {
      try {
        const decoder = new StringDecoder('utf8');
        const buf = Buffer.allocUnsafe(READ_CHUNK);
        const target = Math.max(PIECE, Math.ceil(size / 100));
        let pos = 0;
        let ended = false;
        let pending = '';
        let want = target;
        let pieces = 0;
        // What's not read or not yet given out, as a note in its place.
        // Shown where the rest would be, never searched for.
        const leftOut = (why: string) => ({ note: `${pieces ? '\n' : ''}[The rest of this output, about ${Math.round((size - pos + Buffer.byteLength(pending)) / 1024)} KB, isn't in the thread index: ${why}.]` });
        for (;;) {
          while (!ended && pending.length < want + SEAM) {
            const n = pos < size ? fs.readSync(fd, buf, 0, Math.min(buf.length, size - pos), pos) : 0;
            if (n <= 0) {
              pending += decoder.end();
              ended = true;
            } else {
              pos += n;
              pending += decoder.write(buf.subarray(0, n));
            }
          }
          if (ended && pending.length <= want + SEAM) {
            if (pending) yield scrub(pending);
            return;
          }
          // The last piece an event can have.
          if (pieces >= PIECES - 1) {
            yield leftOut('it has more pieces than an event can');
            return;
          }
          const c = cleanCut(pending, want, scrub);
          if (c < 0) {
            // Nowhere clean to cut near here: a bigger piece, up to a point.
            if (want < GROW * target) {
              want += target;
              continue;
            }
            yield leftOut('nowhere in it could be cut without maybe splitting a secret');
            return;
          }
          yield scrub(pending.slice(0, c));
          pieces++;
          pending = pending.slice(c);
          want = target;
        }
      } finally {
        fs.closeSync(fd);
      }
    })();
  }

  // ---- answers

  // A piece's scrubbed text as kept, with the values known now masked over
  // the whole of it (and a value across its edges, from the pieces either side).
  private textAt(rowid: number): string {
    const z = this.read('SELECT z FROM rows WHERE id = ?').get(rowid) as { z: Uint8Array | null } | undefined;
    if (!z?.z) return '';
    const text = zlib.inflateRawSync(z.z).toString('utf8');
    const piece = rowid % PIECES;
    const before = piece > 0 ? this.rawText(rowid - 1).slice(-AROUND) : '';
    const after = piece < PIECES - 1 ? this.rawText(rowid + 1).slice(0, AROUND) : '';
    return this.mask(text, before, after);
  }

  private rawText(rowid: number): string {
    const z = this.read('SELECT z FROM rows WHERE id = ?').get(rowid) as { z: Uint8Array | null } | undefined;
    return z?.z ? zlib.inflateRawSync(z.z).toString('utf8') : '';
  }

  private threadNumbers(): { n: Map<string, number>; id: Map<number, string> } {
    const n = new Map<string, number>();
    const id = new Map<number, string>();
    for (const r of this.read('SELECT n, id FROM threads').all() as { n: number; id: string }[]) {
      n.set(r.id, r.n);
      id.set(r.n, r.id);
    }
    return { n, id };
  }

  // since and until are a read of a row's stored columns for every match,
  // but reading only the best and filtering after needed up to five times
  // as many reads again when most were outside the dates.
  private filters(o: SearchOptions, params: (number | string)[], numbers: Map<string, number>): string {
    let sql = '';
    if (o.since !== undefined) {
      sql += ' AND ts >= ?';
      params.push(o.since);
    }
    if (o.until !== undefined) {
      sql += ' AND ts < ?';
      params.push(o.until);
    }
    const nums = (ids: string[]) => ids.map((id) => numbers.get(id)).filter((n): n is number => n !== undefined);
    if (o.only) sql += ` AND (rowid >> 32) IN (${[-1, ...nums(o.only)].join(',')})`;
    const ex = o.exclude ? nums(o.exclude) : [];
    if (ex.length) sql += ` AND (rowid >> 32) NOT IN (${ex.join(',')})`;
    return sql;
  }

  // Rows in the index now, for what share a word is in: kept by the writer
  // as it goes, so it's right during a catch-up too.
  private total(): number {
    return Number((this.read("SELECT value FROM meta WHERE key = 'rows'").get() as { value?: string } | undefined)?.value ?? 0);
  }

  // Runs a search with its deadline in force inside SQLite.
  private timed<T>(deadline: number | undefined, run: () => T): { value: T; late: boolean } {
    this.deadline = deadline ?? Infinity;
    this.late = false;
    try {
      return { value: run(), late: this.late };
    } finally {
      this.deadline = Infinity;
    }
  }

  private docsWith(word: string): number {
    return (this.read('SELECT doc FROM docs_v WHERE term = ?').get(fold(word)) as { doc?: number } | undefined)?.doc ?? 0;
  }

  search(o: SearchOptions): SearchAnswer {
    const { value, late } = this.timed(o.deadline, () => (o.mode === 'exact' ? this.exact(o) : this.ranked(o)));
    return late && !value.cut ? { ...value, cut: true } : value;
  }

  private ranked(o: SearchOptions): SearchAnswer {
    let q = rankedMatch(o.query);
    if (!q) return { threads: [], words: [] };
    const late = () => o.deadline !== undefined && Date.now() > o.deadline;
    // Common words go when there are rarer ones to rank by.
    let leftOut: string[] = [];
    if (q.words.length > 1) {
      const total = this.total();
      const counts = q.words.map((w) => this.docsWith(w));
      const common = q.words.filter((_, i) => counts[i] > COMMON * total);
      if (common.length && q.words.some((_, i) => counts[i] > 0 && counts[i] <= COMMON * total)) {
        leftOut = common;
        q = rankedMatch(o.query, common)!;
      }
    }
    const limit = o.limit ?? 10;
    const skip = Math.max(0, Number.parseInt(o.cursor ?? '0', 10) || 0);
    // As deep as paging goes.
    if (skip >= MAX_SKIP) return { threads: [], words: q.words, pagedOut: true, ...(leftOut.length ? { leftOut } : {}) };
    const end = Math.min(skip + limit, MAX_SKIP);
    const per = o.hitsPerThread ?? 3;
    const now = o.now ?? Date.now();
    const numbers = this.threadNumbers();
    let cut = false;
    // Events by BM25 first (FTS5 reads no stored column for that), then each
    // one's time, kind and tool by its rowid, in that order, only as far as
    // needed. The lean to recent events is at most RECENCY_BOOST, so once
    // the events read reach BM25 b, nothing further can lean past b with the
    // whole lean: everything read that scores better than that is in its
    // final place. When scores are close that can mean reading very many,
    // so past EXACT_READS the rest go in as read. More are asked for only
    // when those aren't enough threads, and not once it's late.
    const cols = this.read('SELECT ts, kind, tool FROM rows WHERE id = ?');
    const boost = 1 + RECENCY_BOOST;
    for (let rows = FIRST_ROWS; ; rows *= 10) {
      const params: (number | string)[] = [q.match];
      const where = this.filters(o, params, numbers.n);
      params.push(rows);
      const found = this.db.prepare(`SELECT rowid, bm25(docs) AS b FROM docs WHERE docs MATCH ?${where} AND tb_live() ORDER BY b LIMIT ?`).all(...params) as { rowid: number; b: number }[];
      // Every match, unless it stopped at the deadline or the most it reads.
      if (this.late || (rows >= MAX_ROWS && found.length >= rows)) cut = true;
      const all = found.length < rows || rows >= MAX_ROWS || this.late;
      const order: number[] = [];
      const byThread = new Map<number, DocRow[]>();
      const place = (d: DocRow) => {
        const n = Math.floor(d.rowid / THREAD);
        let list = byThread.get(n);
        if (!list) {
          list = [];
          byThread.set(n, list);
          order.push(n);
        }
        const seq = Math.floor((d.rowid % THREAD) / PIECES);
        if (list.length < per && !list.some((x) => Math.floor((x.rowid % THREAD) / PIECES) === seq)) list.push(d);
      };
      const enough = () => order.length >= end + 1;
      // Read but not yet placed, best (lowest) score first.
      const held = new MinHeap<DocRow>();
      for (let i = 0; i < found.length && !enough(); i++) {
        if ((i & 255) === 255 && late()) {
          cut = true;
          break;
        }
        const f = found[i];
        const c = cols.get(f.rowid) as Omit<DocRow, 'rowid'> | undefined;
        if (c) held.push(f.b * recencyFactor(now - c.ts), { rowid: f.rowid, ...c });
        const bar = i >= EXACT_READS || (all && i + 1 === found.length) ? Infinity : i + 1 < found.length ? found[i + 1].b * boost : f.b * boost;
        while (held.size && held.min() < bar && !enough()) place(held.pop()!);
      }
      while (held.size && !enough()) place(held.pop()!);
      if (!enough() && !all && !cut && !late()) continue;
      if (!enough() && !all) cut = true;
      const page = order.slice(skip, end);
      const threads: ThreadHits[] = [];
      page.forEach((n, i) => {
        const id = numbers.id.get(n);
        if (!id) return;
        threads.push({ threadId: id, cursor: String(skip + i + 1), hits: byThread.get(n)!.map((d) => this.hit(d, q.words)) });
      });
      return {
        threads,
        words: q.words,
        ...(order.length > end && end < MAX_SKIP ? { next: String(end) } : {}),
        ...(order.length > end && end >= MAX_SKIP ? { pagedOut: true } : {}),
        ...(leftOut.length ? { leftOut } : {}),
        ...(cut ? { cut } : {}),
      };
    }
  }

  private exact(o: SearchOptions): SearchAnswer {
    const q = exactMatch(o.query);
    if (!q) return { threads: [], words: [] };
    const limit = o.limit ?? 20;
    const numbers = this.threadNumbers();
    const params: (number | string)[] = [q.match];
    let where = this.filters(o, params, numbers.n);
    const at = /^(-?\d+)\.(\d+)$/.exec(o.cursor ?? '');
    if (at) {
      where += ' AND (ts < ? OR (ts = ? AND rowid < ?))';
      params.push(Number(at[1]), Number(at[1]), Number(at[2]));
    }
    const threads: ThreadHits[] = [];
    let shown = 0;
    let last: DocRow | undefined;
    let more = false;
    let cut = false;
    // The pieces of one event come together: one hit, the first piece's place.
    let lastSeqKey = '';
    for (const d of this.db.prepare(`SELECT rowid, ts, kind, tool FROM docs WHERE docs MATCH ?${where} AND tb_live() ORDER BY ts DESC, rowid DESC`).iterate(...params) as Iterable<DocRow>) {
      const n = Math.floor(d.rowid / THREAD);
      const seq = Math.floor((d.rowid % THREAD) / PIECES);
      const key = `${n}.${seq}`;
      if (key === lastSeqKey) {
        last = d;
        continue;
      }
      if (shown >= limit) {
        more = true;
        break;
      }
      if (shown && o.deadline !== undefined && Date.now() > o.deadline) {
        cut = more = true;
        break;
      }
      lastSeqKey = key;
      last = d;
      const id = numbers.id.get(n);
      if (!id) continue;
      shown++;
      const hit = { ...this.hit(d, q.words), cursor: `${d.ts}.${d.rowid - (d.rowid % PIECES)}` };
      const lastThread = threads.at(-1);
      if (lastThread?.threadId === id) lastThread.hits.push(hit);
      else threads.push({ threadId: id, hits: [hit] });
    }
    // Matches the deadline kept out of the sort may be newer than any shown,
    // so there's no page after this one to give: narrower words find them.
    if (this.late) cut = true;
    // Past every piece of the last event shown.
    const next = more && !this.late && last ? `${last.ts}.${last.rowid - (last.rowid % PIECES)}` : undefined;
    return { threads, words: q.words, ...(next ? { next } : {}), ...(cut ? { cut } : {}) };
  }

  private hit(d: DocRow, want: string[]): Hit {
    const kind = d.kind;
    const text = kind.startsWith('withheld') ? '' : this.textAt(d.rowid);
    return { seq: Math.floor((d.rowid % THREAD) / PIECES), ts: d.ts, kind, ...(d.tool ? { tool: d.tool } : {}), snippet: text ? snippet(text, want) : '' };
  }

  /**
   * Events fromSeq..toSeq as indexed (scrubbed, withheld tools named but
   * empty), at most `maxChars` of text; `charOffset` skips that many
   * characters of the first event.
   */
  range(id: string, fromSeq: number, toSeq: number, maxChars: number, charOffset = 0): RangeAnswer {
    const r = this.row(id);
    if (!r) return { events: [] };
    const base = r.n * THREAD;
    const lo = base + Math.max(0, fromSeq) * PIECES;
    const hi = base + Math.min(MAX_SEQ, toSeq) * PIECES + PIECES - 1;
    const rows = this.read('SELECT id AS rowid, ts, kind, tool, len FROM rows WHERE id BETWEEN ? AND ? ORDER BY id').all(lo, hi) as (DocRow & { len: number })[];
    const out: RangeEvent[] = [];
    let used = 0;
    for (let i = 0; i < rows.length; ) {
      const d = rows[i];
      const seq = Math.floor((d.rowid - base) / PIECES);
      let j = i;
      while (j < rows.length && Math.floor((rows[j].rowid - base) / PIECES) === seq) j++;
      const pieces = rows.slice(i, j);
      i = j;
      const left = maxChars - used;
      if (left <= 0) return { events: out, next: seq };
      const head = { seq, ts: d.ts, kind: d.kind, ...(d.tool ? { tool: d.tool } : {}) };
      if (d.kind.startsWith('withheld')) {
        out.push({ ...head, text: '' });
        used += 80;
        continue;
      }
      const skip = out.length === 0 ? charOffset : 0;
      let pos = 0;
      let text = '';
      let rest = false;
      // Offsets are in the text as kept (its stored length), whatever
      // masking a value learned since does to what's shown, so pages
      // neither overlap nor skip; each part is masked with the text either
      // side of it.
      let taken = 0;
      for (let k = 0; k < pieces.length; k++) {
        // A piece wholly before charOffset, not read.
        if (pos + pieces[k].len <= skip) {
          pos += pieces[k].len;
          continue;
        }
        const raw = this.rawText(pieces[k].rowid);
        const from = Math.max(0, skip - pos);
        const room = Math.max(0, left - text.length);
        let end = Math.min(raw.length, from + room);
        // Never half a surrogate pair.
        if (end < raw.length && /[\uD800-\uDBFF]/.test(raw[end - 1] ?? '')) end--;
        const before = (from < AROUND && k > 0 ? this.rawText(pieces[k - 1].rowid).slice(-AROUND) : '') + raw.slice(Math.max(0, from - AROUND), from);
        const after = raw.slice(end, end + AROUND) + (end + AROUND > raw.length && k + 1 < pieces.length ? this.rawText(pieces[k + 1].rowid).slice(0, AROUND) : '');
        text += this.mask(raw.slice(from, end), before.slice(-AROUND), after.slice(0, AROUND));
        taken += end - from;
        pos += raw.length;
        if (end < raw.length || (text.length >= left && k + 1 < pieces.length)) {
          rest = true;
          break;
        }
      }
      out.push({ ...head, text, ...(skip ? { from: skip } : {}) });
      used += text.length + 80;
      if (rest) return { events: out, next: seq, nextOffset: skip + taken };
    }
    return { events: out };
  }

  /** For tb status and the replay: threads in, and the file's size. */
  stats(): { threads: number; bytes: number } {
    const threads = (this.read('SELECT count(*) AS c FROM threads').get() as { c: number }).c;
    const page = this.db.prepare('PRAGMA page_count').get() as { page_count: number };
    const size = this.db.prepare('PRAGMA page_size').get() as { page_size: number };
    return { threads, bytes: page.page_count * size.page_size };
  }

  // ---- the archive's upload to Convex (archive-upload.ts)

  /** Every thread in the index, newest first, as the upload needs it. */
  uploadState(): UploadState[] {
    const rows = this.read('SELECT t.id, t.settled, t.redo, t.again, t.moved_in, t.size, t.seq, t.sent, coalesce(t.last_ts, 0) AS last, f.seq AS fseq, f.tries, f.at, f.until, f.fordrop FROM threads t LEFT JOIN refusals f ON f.id = t.id ORDER BY last DESC').all() as { id: string; settled: number; redo: number | null; again: number; moved_in: number; size: number; seq: number; sent: number; last: number; fseq: number | null; tries: number | null; at: number | null; until: number | null; fordrop: number | null }[];
    return rows.map((r) => ({
      id: r.id,
      settled: r.settled,
      movedIn: r.moved_in,
      lastTs: r.last,
      whole: r.size >= 0,
      seq: r.seq,
      sent: r.sent,
      ...(r.redo !== null ? { redo: r.redo } : {}),
      ...(r.again ? { again: r.again } : {}),
      ...(r.fseq !== null ? { refusal: { seq: r.fseq, tries: r.tries!, at: r.at!, until: r.until!, ...(r.fordrop ? { drop: true } : {}) } } : {}),
    }));
  }

  /** Convex said it won't take the thread (archive-upload.ts), or, undefined, that it will. */
  noteRefusal(id: string, r: Refusal | undefined): void {
    if (r) this.write('INSERT OR REPLACE INTO refusals(id, seq, tries, at, until, fordrop) VALUES (?, ?, ?, ?, ?, ?)', id, r.seq, r.tries, r.at, r.until, r.drop ? 1 : 0);
    else this.write('DELETE FROM refusals WHERE id = ?', id);
  }

  private upload(n: number): Upload | undefined {
    return this.read('SELECT redo, again, sent, cov FROM threads WHERE n = ?').get(n) as Upload | undefined;
  }

  /**
   * The upload has dealt with the thread's documents changing from `redo`
   * on, and with `again`: forgotten, unless they changed again since (from
   * further back, or read again once more).
   */
  clearRedo(id: string, redo: number | undefined, again = 0): void {
    if (redo !== undefined) this.write('UPDATE threads SET redo = NULL WHERE id = ? AND redo >= ?', id, redo);
    if (again) this.write('UPDATE threads SET again = 0 WHERE id = ? AND again = ?', id, again);
  }

  /**
   * Convex holds the thread's text up to `through` (its mark, read from
   * Convex): past what this index knew it had sent, it's text this index
   * didn't build (another runner's, or before the index was made again),
   * so every value known is looked for in it (`cov` 0). Never lowered. For
   * a thread not in yet, kept for when it is.
   */
  noteSent(id: string, through: number, doubt = false): void {
    // `doubt`: Convex's mark wasn't what the upload thought (a stale answer),
    // so what it holds may not be this index's build, wherever `sent` is.
    const sql = (table: string) => `UPDATE ${table} SET cov = CASE WHEN ? > sent OR ? THEN 0 ELSE cov END, sent = max(sent, ?) WHERE id = ?`;
    if (this.row(id)) {
      this.write(sql('threads'), through, doubt ? 1 : 0, through, id);
      return;
    }
    if (this.isExcluded(id)) return;
    this.write('INSERT OR IGNORE INTO kept(id) VALUES (?)', id);
    this.write(sql('kept'), through, doubt ? 1 : 0, through, id);
  }

  /**
   * The invariant the archive's upload keeps (decision 2 of the stage 2
   * review, round 2): for every thread, every piece up to `sent` has been
   * masked with every value known now as it went up, or looked at for it
   * since. A thread's `cov` is the epoch (noteValues) up to which that holds;
   * this finds the next whose `cov` is behind the newest value known, and
   * scanStep looks at it a slice at a time. `found` says whether masking
   * with the values known as the look began that are newer than its `cov`
   * changes a piece (given the text either side). A piece
   * whose scrub masked a value newer than `cov` as it went in (its `vm`)
   * counts as found, as the text the archive holds may not have had it
   * masked. Found: the thread is redone from that seq (the upload drops its
   * text in Convex from there, before anything else, and sends it again
   * masked). Once it's been through every piece up to `sent` as it is then
   * (stretches built meanwhile included), `cov` goes up to the epoch it
   * looked for, unless something lowered it meanwhile. Undefined: no thread is due.
   */
  scanNext(): ScanCursor | undefined {
    if (this.newestKnown === 0) return undefined;
    // Looked at for the values known now, all of them: one gone is
    // forgotten, but while the hold at a start waits for one, only a thread
    // already looked at for it (`cov` at or past its epoch) is looked at.
    this.forgetGone();
    const floor = this.holdLeft() !== undefined ? Math.max(...this.gone.values()) : 0;
    // All of its file read (`size` set), so every row up to `sent` is in as it will be.
    const t = this.read('SELECT n, id, cov FROM threads WHERE sent >= 0 AND cov < ? AND cov >= ? AND size >= 0 ORDER BY n LIMIT 1').get(this.newestKnown, floor) as { n: number; id: string; cov: number } | undefined;
    if (!t) return undefined;
    return { n: t.n, id: t.id, next: t.n * THREAD, cov: t.cov, epoch: this.gen };
  }

  /** One step of a thread's look (scanNext): where it got to, `done` once it's through. */
  scanStep(found: (text: string, before: string, after: string) => boolean, cursor: ScanCursor, maxMs: number): ScanCursor {
    const started = Date.now();
    const c = { ...cursor };
    delete c.waiting;
    const t = this.read('SELECT id, sent, cov, redo, settled, size, moved_in, past FROM threads WHERE n = ?').get(c.n) as { id: string; sent: number; cov: number; redo: number | null; settled: number; size: number; moved_in: number; past: number } | undefined;
    // Gone (dropped, or read again as a row of another number): stopped,
    // nothing recorded, and looked at again later.
    if (!t || t.id !== c.id) return { ...c, done: true };
    // The same row, its file part read (new events coming in): rows up to
    // `sent` may not all be in yet, so it waits where it is and goes on once
    // they are. What's behind it that changes meanwhile sets `redo`, which
    // each step reads again; read again from the start, it's a new row.
    if (t.size < 0) return { ...c, waiting: true };
    // What Convex may hold past what's settled here (a file read again
    // shorter, a tool another runner left open before a move): no row says
    // what it is, so it's dropped from there (the other runner uploaded no
    // further than its own settled, so that drops nothing of theirs).
    // Once for each `sent` (`past`): `sent` is only ever raised, so a later
    // look, new events or a move-in note's rule don't set it again.
    if (t.settled < t.sent && t.past !== t.sent) {
      this.write('UPDATE threads SET redo = min(coalesce(redo, ?), ?), past = ? WHERE n = ?', t.settled + 1, t.settled + 1, t.sent, c.n);
      t.redo = Math.min(t.redo ?? Infinity, t.settled + 1);
    }
    const base = c.n * THREAD;
    // What's redone anyway goes up masked: only what's before it.
    const upTo = Math.min(t.sent, t.redo === null ? Infinity : t.redo - 1, MAX_SEQ);
    const hi = base + upTo * PIECES + PIECES - 1;
    const finish = () => {
      this.write('UPDATE threads SET cov = CASE WHEN cov < ? THEN cov ELSE ? END WHERE n = ?', c.cov, c.epoch, c.n);
      return { ...c, done: true };
    };
    let looked = 0;
    for (const row of this.read('SELECT id, z, vm FROM rows WHERE id BETWEEN ? AND ? ORDER BY id').iterate(c.next, hi) as Iterable<{ id: number; z: Uint8Array | null; vm: number | null }>) {
      // At least one piece a call, however short the time: it always gets on.
      if (looked++ && Date.now() - started >= maxMs) return { ...c, next: row.id };
      const seq = Math.floor((row.id - base) / PIECES);
      const text = row.z ? zlib.inflateRawSync(row.z).toString('utf8') : '';
      const before = c.prev && c.prev.seq === seq ? c.prev.text.slice(-AROUND) : '';
      const after = row.id % PIECES < PIECES - 1 ? this.rawText(row.id + 1).slice(0, AROUND) : '';
      // Masked as it went in with a value newer than `cov`: Convex's copy may
      // not have it masked (text this index didn't build), so found. A stage 1
      // piece (no `vm`) counts so only where Convex's copy can be another
      // runner's: before the thread's move-in note, in a look from `cov` 0,
      // and only if anything in it was masked (`[REDACTED]`, which a pattern
      // rule writes too: such a piece is dropped, fail-safe). Anywhere else
      // its text in Convex was built by this index from that piece, masked
      // the same (an index from before stage 2 uploaded nothing, and one
      // made again has no stage 1 pieces).
      const unknown = row.vm === null ? c.cov === 0 && seq < t.moved_in && text.includes(MASKED) : row.vm > c.cov;
      if (text && (unknown || found(text, before, after))) {
        this.write('UPDATE threads SET redo = min(coalesce(redo, ?), ?) WHERE n = ?', seq, seq, c.n);
        return finish();
      }
      c.prev = { seq, text: text.slice(-AROUND) };
      c.next = row.id + 1;
    }
    return finish();
  }

  /**
   * The documents of seqs `from` to `to` (scrubbed, compressed), every
   * piece of an event together, up to about `maxChars` of text or `maxBytes`
   * compressed (at least one event): `toSeq` is the last seq it covers, `to`
   * when it got there. Each piece is masked again with the values known now
   * (as the index's own answers are), so nothing a value learned since its
   * indexing would take out goes up. A piece whose compressed text is
   * bigger than `maxBlock` goes as a note saying so, and an event's pieces
   * past `maxEvent` compressed bytes as one note, its seq in `cut`; so a
   * stretch is at most about maxBytes + maxEvent. Records how far it went
   * (noteSent) before it answers. Undefined when the thread isn't here, or
   * during the hold at a start (holdLeft): built without a value it waits
   * for, it would have to be looked for again if it came back.
   */
  chunk(id: string, from: number, to: number, o: { maxChars: number; maxBlock: number; maxBytes?: number; maxEvent?: number }): ChunkBlocks | undefined {
    const r = this.row(id);
    if (!r || this.holdLeft() !== undefined) return undefined;
    this.forgetGone();
    const maxBytes = o.maxBytes ?? Infinity;
    const maxEvent = o.maxEvent ?? Infinity;
    const base = r.n * THREAD;
    const lo = base + Math.max(0, from) * PIECES;
    const hi = base + Math.min(MAX_SEQ, to) * PIECES + PIECES - 1;
    const blocks: ArchiveBlock[] = [];
    const cut: number[] = [];
    let chars = 0;
    let bytes = 0;
    let lastSeq = -1;
    let eventBytes = 0;
    let prev = '';
    // Recorded before it answers: Convex may hold it from now on, masked
    // with every value known now. `cov` rises only for what this builds
    // from the thread's very start (nothing of it was in Convex before, as
    // the index knows); a stretch past what it knew was sent (Convex's mark
    // ahead of an index made again, say) leaves text before it the index
    // can't vouch for: `cov` 0, and it's looked at. Otherwise what's built
    // follows on from what's vouched for, and `cov` stays.
    const done = (c: ChunkBlocks): ChunkBlocks => {
      this.write('UPDATE threads SET cov = CASE WHEN ? > sent + 1 THEN 0 WHEN sent < 0 THEN ? ELSE cov END, sent = max(sent, ?) WHERE n = ?', from, this.gen, c.toSeq, r.n);
      return c;
    };
    for (const row of this.read('SELECT id, ts, kind, tool, len, z FROM rows WHERE id BETWEEN ? AND ? ORDER BY id').iterate(lo, hi) as Iterable<{ id: number; ts: number; kind: string; tool: string | null; len: number; z: Uint8Array | null }>) {
      const seq = Math.floor((row.id - base) / PIECES);
      if (seq !== lastSeq) {
        // A whole event at a time: past the size only between two.
        if ((chars >= o.maxChars || bytes >= maxBytes) && blocks.length) return done({ fromSeq: from, toSeq: lastSeq, blocks, chars, full: true, ...(cut.length ? { cut } : {}) });
        lastSeq = seq;
        eventBytes = 0;
        prev = '';
      } else if (cut.at(-1) === seq) continue;
      const head = { seq, piece: row.id % PIECES, ts: row.ts, kind: row.kind, ...(row.tool !== null ? { tool: row.tool } : {}) };
      if (!row.z?.length) {
        blocks.push({ ...head, z: null, len: row.len });
        continue;
      }
      const raw = zlib.inflateRawSync(row.z).toString('utf8');
      const after = head.piece < PIECES - 1 ? this.rawText(row.id + 1).slice(0, AROUND) : '';
      const text = this.mask(raw, prev.slice(-AROUND), after);
      prev = raw;
      let z: Uint8Array = text === raw ? row.z : zlib.deflateRawSync(text, { level: 6 });
      let len = text.length;
      // Past what a reader takes of one block (archive-format.ts MAX_BLOCK_TEXT) too.
      if (z.length > o.maxBlock || len > MAX_BLOCK_TEXT) {
        const note = TOO_BIG(Math.round(z.length / 1024));
        z = zlib.deflateRawSync(note);
        len = note.length;
      }
      if (eventBytes + z.length > maxEvent) {
        // The rest of a very big event: one note, and the header says so.
        const note = CUT_SHORT(Math.round(eventBytes / 1024));
        z = zlib.deflateRawSync(note);
        len = note.length;
        cut.push(seq);
      }
      blocks.push({ ...head, z, len });
      eventBytes += z.length;
      bytes += z.length;
      chars += len;
    }
    return done({ fromSeq: from, toSeq: to, blocks, chars, full: false, ...(cut.length ? { cut } : {}) });
  }

  /** A thread's first and last indexed event times (the replay's since and until). */
  span(id: string): { first?: number; last?: number } {
    const r = this.read('SELECT first_ts, last_ts FROM threads WHERE id = ?').get(id) as { first_ts: number | null; last_ts: number | null } | undefined;
    return { ...(r?.first_ts != null ? { first: r.first_ts } : {}), ...(r?.last_ts != null ? { last: r.last_ts } : {}) };
  }
}

/**
 * Which known values the scrub masked in `text` (`masked`: as its mask left
 * it), by their epochs (noteValues): the newest, for a piece's `vm`. A guess
 * from the values found in it, checked: unless masking with only the values
 * that old (`masksUpTo`) gives the same, it counts as `newest` (a value cut
 * off at the end, say, or one found as part of a longer word that masking
 * passed over, beside a newer one it can't name).
 */
export function maskedEpoch(text: string, masked: string, epochs: Map<string, number>, newest: number, masksUpTo: (epoch: number) => (text: string) => string): number {
  let best = 0;
  for (const [v, e] of epochs) {
    if (e <= best) continue;
    if (text.includes(v) || text.includes(JSON.stringify(v).slice(1, -1)) || (/\s/.test(v) && text.replace(/\s+/g, ' ').includes(v.replace(/\s+/g, ' ')))) best = e;
  }
  if (!best || best >= newest) return newest;
  return masksUpTo(best)(text) === masked ? best : newest;
}

// The note a runner writes on a thread another runner moved to it
// (runner/moves.ts, MOVED_IN): what's before it is the other runner's.
function isNum(x: unknown): x is number {
  return typeof x === 'number' && Number.isFinite(x);
}

// Where a rewind or cut starts, as a seq dropText takes: whole, and from 0 at the least.
function seqFrom(x: number): number {
  return Math.max(0, Math.floor(x));
}

function movedInNote(e: PersistedEvent): boolean {
  return e.type === 'system.note' && typeof e.text === 'string' && e.text.startsWith('Moved from ');
}

// What says an events file is still the one read up to `at`: its start and
// the bytes just before `at`.
function markOf(fd: number, at: number): string {
  const h = crypto.createHash('sha256');
  const take = (from: number, n: number) => {
    const buf = Buffer.alloc(n);
    const got = fs.readSync(fd, buf, 0, n, from);
    h.update(buf.subarray(0, got));
  };
  take(0, Math.min(MARK_BYTES, at));
  take(Math.max(0, at - MARK_BYTES), Math.min(MARK_BYTES, at));
  return h.update(String(at)).digest('hex').slice(0, 32);
}

// Where to cut `text` near `want` (after a line, or else a space) so that
// scrubbing either side apart gives what scrubbing them together does: no
// value or key block runs across it. -1 when nowhere near is clean.
export function cleanCut(text: string, want: number, scrub: (text: string) => string): number {
  const clean = (c: number) => {
    const l = text.slice(Math.max(0, c - SEAM), c);
    const r = text.slice(c, c + SEAM);
    return scrub(l) + scrub(r) === scrub(l + r);
  };
  const floor = Math.floor(want / 2);
  for (const sep of ['\n', ' ']) {
    let at = Math.min(want, text.length - 1);
    for (let tries = 0; tries < 16; tries++) {
      const i = text.lastIndexOf(sep, at);
      if (i < floor) break;
      if (clean(i + 1)) return i + 1;
      at = i - SEAM / 16;
    }
  }
  // A run with no line or space in it (minified, encoded): anywhere clean,
  // never inside a surrogate pair.
  for (let c = Math.min(want, text.length - 1), tries = 0; c >= floor && tries < 16; c -= SEAM / 16, tries++) {
    const at = /[\uDC00-\uDFFF]/.test(text[c] ?? '') ? c - 1 : c;
    if (at > 0 && clean(at)) return at;
  }
  return -1;
}

// Lowest score first.
class MinHeap<T> {
  private items: { s: number; v: T }[] = [];
  get size(): number {
    return this.items.length;
  }
  min(): number {
    return this.items[0].s;
  }
  push(s: number, v: T): void {
    const a = this.items;
    a.push({ s, v });
    for (let i = a.length - 1; i > 0; ) {
      const p = (i - 1) >> 1;
      if (a[p].s <= a[i].s) break;
      [a[p], a[i]] = [a[i], a[p]];
      i = p;
    }
  }
  pop(): T | undefined {
    const a = this.items;
    const top = a[0];
    const last = a.pop();
    if (a.length && last) {
      a[0] = last;
      for (let i = 0; ; ) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < a.length && a[l].s < a[m].s) m = l;
        if (r < a.length && a[r].s < a[m].s) m = r;
        if (m === i) break;
        [a[m], a[i]] = [a[i], a[m]];
        i = m;
      }
    }
    return top?.v;
  }
}

/**
 * Reads whole lines of events.ndjson from `from` up to `to`, handing each
 * event and its line's offset to `each`, until `stop` says so (checked
 * between lines). Where it got to, never into a line not yet whole, and
 * whether it stopped with whole lines still to read. A line longer than
 * MAX_LINE is passed over.
 */
function readLines(fd: number, from: number, to: number, each: (e: PersistedEvent, at: number) => void, stop: () => boolean = () => false): { at: number; stopped: boolean } {
  let at = from;
  let buf = Buffer.allocUnsafe(READ_CHUNK);
  while (at < to) {
    const n = fs.readSync(fd, buf, 0, Math.min(buf.length, to - at), at);
    if (n <= 0) break;
    let start = 0;
    let nl = buf.subarray(0, n).indexOf(0x0a);
    if (nl < 0) {
      // The rest isn't a whole line yet.
      if (at + n >= to) break;
      if (buf.length >= MAX_LINE) {
        const end = nextLineEnd(fd, at + n, to);
        if (end < 0) break;
        at = end + 1;
        continue;
      }
      buf = Buffer.allocUnsafe(Math.min(buf.length * 2, MAX_LINE));
      continue;
    }
    while (nl >= 0) {
      const line = buf.toString('utf8', start, nl);
      const lineAt = at + start;
      start = nl + 1;
      if (line) {
        let e: PersistedEvent | undefined;
        try {
          e = JSON.parse(line) as PersistedEvent;
        } catch {
          e = undefined;
        }
        if (e) each(e, lineAt);
      }
      if (at + start < to && stop()) return { at: at + start, stopped: true };
      const next = buf.subarray(start, n).indexOf(0x0a);
      nl = next < 0 ? -1 : start + next;
    }
    at += start;
  }
  return { at, stopped: false };
}

function nextLineEnd(fd: number, from: number, to: number): number {
  const buf = Buffer.allocUnsafe(READ_CHUNK);
  for (let at = from; at < to; ) {
    const n = fs.readSync(fd, buf, 0, Math.min(buf.length, to - at), at);
    if (n <= 0) return -1;
    const i = buf.subarray(0, n).indexOf(0x0a);
    if (i >= 0) return at + i;
    at += n;
  }
  return -1;
}
