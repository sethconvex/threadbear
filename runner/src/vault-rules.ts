// The vault's global/RULES.md as the one place the user's global rules live
// (experiments/memoryVault.md). Claude Code loads ~/.claude/CLAUDE.md by
// itself, every extra Claude login's CLAUDE.md links to it, Codex's
// ~/.codex/AGENTS.md often does too, OpenCode reads it, and so does every CLI
// run outside Threadbear. So on the main Mac that file is written from
// RULES.md, which changes only when the user approves:
//
// - Taken over only when the user says so: with no RULES.md in the vault, the
//   current CLAUDE.md is offered once as a Tier-1 proposal for it, and nothing
//   is written until a RULES.md is approved. Whatever is on disk is never
//   trusted by itself (an agent may have put it there).
// - From then on CLAUDE.md is written from RULES.md, with a first line saying
//   so, atomically to the file's real path, so links to it stay links. Rule
//   topics, global/rules/<name>.md, go to ~/.claude/rules/<name>.md the same
//   way, and come out only when the vault's is emptied by an approval.
// - An edit to a written file (an agent's or the user's) becomes a Tier-1
//   proposal for its vault file, and the file goes back to the approved rules.
//   One too big for a proposal is moved aside into vault-rules-kept/. Looked
//   at when the runner starts, before each session's brief, after a proposal
//   is approved or dismissed, and once a minute.
// - A vault file tampered with or deleted is healed from git HEAD first; one
//   that can't be leaves its file at the last rules written (a signed copy in
//   vault-rules.json), never at whatever is in it now. Without that copy (or
//   a verified RULES.md) nothing is taken to be approved: CLAUDE.md is left
//   alone and offered again.
// - ~/.claude/rules is Threadbear's own: anything there Claude Code would load
//   that isn't an approved topic is moved into vault-rules-kept/ (a topic's
//   text proposed). A linked ~/.claude is never touched, and the rules go in
//   every brief instead.
// - A thread whose CLI loads the written file itself isn't also handed
//   RULES.md in its brief (rulesLoadedNatively). Grok, Cursor and Antigravity
//   load none, so their threads still are.
//
// Only the main Mac's own runner writes (writesGlobalRules): another runner
// gets CLAUDE.md from it through the sharedMemory experiment, which puts up
// what this would write (globalForSync), never the file as it is.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFileSync, readJsonSync } from './fsutil.ts';
import type { Logger } from './log.ts';
import { MAX_MEMORY_FILE } from './memory-sync.ts';
import { MAX_RULES_BODY, type MemoryVault } from './memory-vault.ts';

export const RULES_PATH = 'global/RULES.md';
export const RULE_TOPICS = 'global/rules';
export const VAULT_RULES_FILE = 'vault-rules.json';
export const VAULT_RULES_KEPT = 'vault-rules-kept';
export const VAULT_RULES_TICK_MS = 60_000;
const TOPIC_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*\.md$/;
const PROPOSAL_ID = /^[0-9a-f]{12}-[A-Za-z0-9._-]+\.md$/;
// A topic's `paths:` frontmatter must stay at the very top for Claude Code.
// RULES.md has none: a leading `---` there is a rule line.
const FRONTMATTER = /^---\r?\n[\s\S]*?\r?\n---[ \t]*\r?\n/;
// The first line, as written or as someone has reworded it.
const GENERATED = /^<!-- Written by Threadbear\b[^\n]*-->[ \t]*(?:\r?\n(?:[ \t]*\r?\n)?|$)/;

function isTopic(rel: string): boolean {
  return rel.startsWith(`${RULE_TOPICS}/`);
}

export function generatedLine(rel: string): string {
  return `<!-- Written by Threadbear from its memory vault's ${rel}. An edit here becomes a proposal to approve in Threadbear, and this file goes back to the approved rules. -->`;
}

export function renderRules(rel: string, body: string): string {
  const fm = isTopic(rel) ? (FRONTMATTER.exec(body)?.[0] ?? '') : '';
  return `${fm}${generatedLine(rel)}\n\n${body.slice(fm.length)}`;
}

export function stripGenerated(rel: string, text: string): string {
  const fm = isTopic(rel) ? (FRONTMATTER.exec(text)?.[0] ?? '') : '';
  const m = GENERATED.exec(text.slice(fm.length));
  return m ? fm + text.slice(fm.length + m[0].length) : text;
}

// Two names for one folder: real paths, and case aside where the disk
// ignores it (Windows, and a Mac's usual disk).
function sameDir(a: string, b: string): boolean {
  const canon = (p: string) => {
    try {
      return fs.realpathSync.native(p);
    } catch {
      return path.resolve(p);
    }
  };
  const [x, y] = [canon(a), canon(b)];
  return process.platform === 'win32' || process.platform === 'darwin' ? x.toLowerCase() === y.toLowerCase() : x === y;
}

/**
 * Whether this runner writes ~/.claude from the vault: the experiment on, on
 * the main Mac's own runner. Never a second runner (a runner key), a box, a
 * dev runner on a data dir of its own or a copy of the real one: they all
 * share the real ~/.claude.
 */
export function writesGlobalRules(o: { vaultOn: boolean; dataDir: string; realDataDir: string; box: boolean; copyOfReal: boolean; secondRunner: boolean }): boolean {
  return o.vaultOn && !o.box && !o.copyOfReal && !o.secondRunner && sameDir(o.dataDir, o.realDataDir);
}

export type NativeRulesOpts = {
  home: string;
  // The thread's login: CLAUDE_CONFIG_DIR or CODEX_HOME.
  configDir?: string;
  // What the CLI runs with (OpenCode's switches).
  env?: NodeJS.ProcessEnv;
};

function envSet(v: string | undefined): boolean {
  return Boolean(v) && v !== '0' && v!.toLowerCase() !== 'false';
}

/**
 * The file a provider's CLI reads global rules from by itself, when it's one
 * this module writes: Claude Code its login's CLAUDE.md, Codex its login's
 * AGENTS.md (unless an AGENTS.override.md there wins), OpenCode
 * ~/.claude/CLAUDE.md (unless an AGENTS.md of its own comes first or it's
 * told not to). A login's own file only: one not there yet (linked in as the
 * CLI starts) doesn't count. Grok, Cursor and Antigravity read none.
 */
export function nativeRulesFile(provider: string, o: NativeRulesOpts): string | undefined {
  const env = o.env ?? process.env;
  if (provider === 'claude') return path.join(o.configDir ?? path.join(o.home, '.claude'), 'CLAUDE.md');
  if (provider === 'codex') {
    const dir = o.configDir ?? path.join(o.home, '.codex');
    return lstatOr(path.join(dir, 'AGENTS.override.md')) ? undefined : path.join(dir, 'AGENTS.md');
  }
  if (provider === 'opencode') {
    if (envSet(env.OPENCODE_DISABLE_CLAUDE_CODE) || envSet(env.OPENCODE_DISABLE_CLAUDE_CODE_PROMPT)) return undefined;
    const own = [path.join(env.XDG_CONFIG_HOME || path.join(o.home, '.config'), 'opencode', 'AGENTS.md')];
    if (env.OPENCODE_CONFIG_DIR) own.push(path.join(env.OPENCODE_CONFIG_DIR, 'AGENTS.md'));
    return own.some((f) => lstatOr(f)) ? undefined : path.join(o.home, '.claude', 'CLAUDE.md');
  }
  return undefined;
}

/**
 * Whether a thread's CLI loads RULES.md by itself: the file it reads holds
 * exactly what this module writes from the vault's rules (given healed, as
 * MemoryVault.heal returns them). Covers a second runner too, whose
 * CLAUDE.md the sharedMemory experiment writes from the main Mac's. Anything
 * else (an edit not yet put back, a login's own file, sharedMemory off, the
 * vault not taken over yet) leaves the rules to the brief.
 */
export function rulesLoadedNatively(provider: string, o: NativeRulesOpts, rules: string | undefined): boolean {
  const file = nativeRulesFile(provider, o);
  // A linked ~/.claude isn't written (claudeLinked): what's there is nobody's approval.
  if (!file || rules === undefined || claudeLinked(o.home)) return false;
  const seen = look(file);
  return seen.state === 'text' && seen.text === renderRules(RULES_PATH, rules);
}

export type VaultRulesDeps = {
  vault: Pick<MemoryVault, 'dir' | 'proposalsDir' | 'heal' | 'write' | 'dismissProposal'>;
  // The runner's data dir: vault-rules.json and vault-rules-kept/.
  dataDir: string;
  // The user's home folder: ~/.claude.
  home: string;
  // writesGlobalRules, asked each pass.
  on: () => boolean;
  // HMAC keyed by the runner's token: vault-rules.json is checked with it, so
  // a forged copy, takeover flag or link target is never acted on.
  sign: (text: string) => string;
  log: Pick<Logger, 'info' | 'warn'>;
  // A proposal was made: the Memory panel looks again.
  onChange?: () => void;
};

export type VaultRulesPass = { wrote: string[]; proposed: string[]; removed: string[]; kept: string[] };

// What this wrote last, by vault path: the written text's hash (an edit since
// is told from a change to the rules), the real file it went to (a link is
// followed only there), and the vault text (the last rules, if the vault's go).
type Written = { hash: string; real: string; body: string };
// CLAUDE.md offered as RULES.md: the proposal, and where it was read from
// (trusted only once that very proposal is approved).
type Adopt = { hash: string; id: string; real: string };
type State = {
  takeover?: true;
  adopt?: Adopt;
  // The text of an offer dismissed, so it isn't offered again.
  declined?: string;
  written: Record<string, Written>;
  proposed: Record<string, { hash: string; id: string }>;
};

type Seen =
  | { state: 'missing' }
  | { state: 'odd'; link: boolean; real?: string }
  | { state: 'big'; link: boolean; real: string; mode: number }
  | { state: 'text'; link: boolean; real: string; text: string; hash: string; mode: number };

function sha256(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function lstatOr(p: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(p);
  } catch {
    return undefined;
  }
}

function realOr(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

// A file as it is now, links followed: missing, there but not a readable text
// file (a folder, a FIFO, a link to nowhere), over MAX_MEMORY_FILE, or its
// text. Opened non-blocking, so a FIFO can't hang the runner.
function look(file: string): Seen {
  let link: boolean;
  try {
    link = fs.lstatSync(file).isSymbolicLink();
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? { state: 'missing' } : { state: 'odd', link: false };
  }
  let real: string;
  try {
    real = fs.realpathSync(file);
  } catch {
    let to: string | undefined;
    try {
      if (link) to = path.resolve(path.dirname(file), fs.readlinkSync(file));
    } catch {
      to = undefined;
    }
    return { state: 'odd', link, ...(to ? { real: to } : {}) };
  }
  let fd: number;
  try {
    fd = fs.openSync(real, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
  } catch {
    return { state: 'odd', link, real };
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { state: 'odd', link, real };
    if (st.size > MAX_MEMORY_FILE) return { state: 'big', link, real, mode: st.mode & 0o777 };
    const buf = Buffer.alloc(st.size);
    let got = 0;
    while (got < buf.length) {
      const n = fs.readSync(fd, buf, got, buf.length - got, got);
      if (n === 0) break;
      got += n;
    }
    const text = buf.subarray(0, got).toString('utf8');
    return { state: 'text', link, real, text, hash: sha256(text), mode: st.mode & 0o777 };
  } catch {
    return { state: 'odd', link, real };
  } finally {
    fs.closeSync(fd);
  }
}

function same(a: Seen, b: Seen): boolean {
  if (a.state !== b.state) return false;
  if (a.state === 'missing') return true;
  const x = a as Exclude<Seen, { state: 'missing' }>;
  const y = b as Exclude<Seen, { state: 'missing' }>;
  if (x.link !== y.link || x.real !== y.real) return false;
  return x.state !== 'text' || y.state !== 'text' || x.hash === y.hash;
}

function claudeLinked(home: string): boolean {
  const st = lstatOr(path.join(home, '.claude'));
  return Boolean(st && (st.isSymbolicLink() || !st.isDirectory()));
}

/**
 * Moves `src` (a file, folder or link, a link to nowhere included) to `dest`.
 * Across disks, where a rename can't, it's copied and then removed: done
 * only once `src` is gone, as a copy alone leaves it loading (Codex, 1 Dec).
 */
export function moveAside(src: string, dest: string, rename: (from: string, to: string) => void = fs.renameSync): void {
  try {
    rename(src, dest);
    return;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EXDEV') throw e;
  }
  const st = fs.lstatSync(src);
  if (st.isSymbolicLink()) {
    fs.symlinkSync(fs.readlinkSync(src), dest);
    fs.unlinkSync(src);
  } else if (st.isDirectory()) {
    fs.cpSync(src, dest, { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false });
    fs.rmSync(src, { recursive: true, force: true });
  } else {
    fs.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL);
    fs.rmSync(src, { force: true });
  }
  if (lstatOr(src)) throw new Error(`${src} is still there after copying it aside`);
}

// The same file under another name: on a disk that ignores case,
// typescript.md and TypeScript.md are one.
function sameFile(a: fs.Stats | undefined, b: fs.Stats | undefined): boolean {
  return Boolean(a && b && a.ino === b.ino && a.dev === b.dev);
}

function topicNames(dir: string): string[] {
  const st = lstatOr(dir);
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return [];
  try {
    return fs.readdirSync(dir).filter((n) => TOPIC_NAME.test(n));
  } catch {
    return [];
  }
}

export class VaultRules {
  private d: VaultRulesDeps;
  private file: string;
  private state: State = { written: {}, proposed: {} };
  private dirty = false;
  private running = false;
  private stopped = false;
  private timer?: ReturnType<typeof setInterval>;
  // What was last said about each file, so a pass a minute doesn't repeat it.
  private said = new Map<string, string>();

  constructor(deps: VaultRulesDeps) {
    this.d = deps;
    this.file = path.join(deps.dataDir, VAULT_RULES_FILE);
  }

  /** A pass now, then one a minute. */
  start(): void {
    if (this.timer || this.stopped) return;
    this.syncSafely();
    this.timer = setInterval(() => this.syncSafely(), VAULT_RULES_TICK_MS);
    this.timer.unref?.();
  }

  /** A runner stopping or handing over writes nothing more, so two never take turns at the files. */
  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  syncSafely(): void {
    try {
      this.sync();
    } catch (e) {
      this.warnOnce('*', 'memory vault: writing the global rules failed', { error: String((e as Error)?.message ?? e) });
    }
  }

  /** One pass: hand edits saved as proposals, then every rules file made to match the vault. */
  sync(): VaultRulesPass {
    const pass: VaultRulesPass = { wrote: [], proposed: [], removed: [], kept: [] };
    if (this.running || this.stopped || !this.d.on()) return pass;
    this.running = true;
    try {
      this.state = this.readState();
      this.dirty = false;
      for (const [rel, p] of Object.entries(this.state.proposed)) {
        // Approved, dismissed or gone: the same edit is news again.
        if (!this.pending(p.id)) this.forget(() => delete this.state.proposed[rel]);
      }
      const entry = path.join(this.d.home, '.claude', 'CLAUDE.md');
      const rules = this.d.vault.heal(RULES_PATH);
      const offer = this.state.adopt;
      if (offer && !this.pending(offer.id) && !this.adopted(rules)) {
        // Dismissed, or another RULES.md approved: where it was read from is trusted no more.
        this.forget(() => {
          this.state.declined = offer.hash;
          delete this.state.adopt;
        });
      }
      if (this.takeoverOn(rules)) {
        this.syncRules(entry, rules, pass);
        this.syncTopics(pass);
      } else {
        this.offerAdoption(entry, pass);
      }
    } finally {
      this.running = false;
      if (this.dirty) this.save();
    }
    if (pass.proposed.length) this.d.onChange?.();
    return pass;
  }

  /**
   * RULES.md as last approved: the vault's, healed, else the signed copy of
   * what was last written from it. Undefined before a takeover. What the
   * main Mac's sharedMemory puts up and briefs fall back on (main.ts).
   */
  approvedRules(): string | undefined {
    if (this.stopped || !this.d.on()) return undefined;
    const rules = this.d.vault.heal(RULES_PATH);
    if (rules !== undefined) return rules;
    const state = this.readState();
    return state.takeover ? state.written[RULES_PATH]?.body : undefined;
  }

  /** The global CLAUDE.md the main Mac's sharedMemory puts up: what this writes there, or undefined for the file as it is. */
  globalForSync(): string | undefined {
    const rules = this.approvedRules();
    return rules === undefined ? undefined : renderRules(RULES_PATH, rules);
  }

  // vault-rules.json, if its HMAC holds: anything else is a fresh start.
  private readState(): State {
    const raw = readJsonSync<{ mac?: unknown; state?: unknown }>(this.file);
    const fresh: State = { written: {}, proposed: {} };
    if (!raw) return fresh;
    const s = raw.state as Partial<State> | undefined;
    const want = Buffer.from(this.d.sign(`vault-rules-v1\n${JSON.stringify(s ?? null)}`), 'utf8');
    const got = Buffer.from(typeof raw.mac === 'string' ? raw.mac : '', 'utf8');
    if (!s || typeof s !== 'object' || got.length !== want.length || !crypto.timingSafeEqual(got, want)) {
      this.warnOnce('state', 'memory vault: vault-rules.json failed its check; starting from the vault alone');
      return fresh;
    }
    this.said.delete('state');
    const obj = <T>(x: unknown): Record<string, T> => (x && typeof x === 'object' && !Array.isArray(x) ? { ...(x as Record<string, T>) } : {});
    const written: Record<string, Written> = {};
    for (const [rel, w] of Object.entries(obj<Partial<Written>>(s.written))) {
      if (typeof w?.hash === 'string' && typeof w.real === 'string' && typeof w.body === 'string') written[rel] = { hash: w.hash, real: w.real, body: w.body };
    }
    const proposed: State['proposed'] = {};
    for (const [rel, p] of Object.entries(obj<Partial<{ hash: string; id: string }>>(s.proposed))) {
      if (typeof p?.hash === 'string' && typeof p.id === 'string') proposed[rel] = { hash: p.hash, id: p.id };
    }
    const a = s.adopt;
    const adopt = a && typeof a.hash === 'string' && typeof a.id === 'string' && typeof a.real === 'string' ? { hash: a.hash, id: a.id, real: a.real } : undefined;
    return {
      ...(s.takeover === true ? { takeover: true as const } : {}),
      ...(adopt ? { adopt } : {}),
      ...(typeof s.declined === 'string' ? { declined: s.declined } : {}),
      written,
      proposed,
    };
  }

  private save(): void {
    const body = JSON.stringify(this.state);
    atomicWriteFileSync(this.file, `{"mac":${JSON.stringify(this.d.sign(`vault-rules-v1\n${body}`))},"state":${body}}\n`, 0o600);
    this.dirty = false;
  }

  private forget(change: () => void): void {
    change();
    this.dirty = true;
  }

  private warnOnce(key: string, msg: string, extra: Record<string, unknown> = {}): void {
    if (this.said.get(key) === msg) return;
    this.said.set(key, msg);
    this.d.log.warn(msg, extra);
  }

  // One file's work; a failure is said once and leaves the others to go on.
  private guard(rel: string, run: () => void): void {
    try {
      run();
    } catch (e) {
      this.warnOnce(rel, 'memory vault: a global rules file could not be written', { path: rel, error: String((e as Error)?.message ?? e) });
    }
  }

  private pending(id: string): boolean {
    return PROPOSAL_ID.test(id) && Boolean(lstatOr(path.join(this.d.vault.proposalsDir, id))?.isFile());
  }

  // ~/.claude and ~/.claude/rules must be real folders: through a link there
  // a write lands somewhere else (~/.claude/rules -> ~/.claude had a topic
  // overwrite CLAUDE.md, Codex, 1 Dec). Made so above; this holds if one is
  // swapped in between.
  private parentsReal(file: string): boolean {
    let cur = this.d.home;
    for (const seg of path.relative(this.d.home, path.dirname(file)).split(path.sep).filter(Boolean)) {
      cur = path.join(cur, seg);
      const st = lstatOr(cur);
      if (!st) return true;
      if (st.isSymbolicLink() || !st.isDirectory()) return false;
    }
    return true;
  }

  // Taken over once a RULES.md is approved: only an approval (or the user's
  // own write) makes a signed one, and the signed state remembers it if it
  // goes. Never guessed from anything else on disk (git history included,
  // which anyone can commit to).
  private takeoverOn(rules: string | undefined): boolean {
    if (rules === undefined && !this.state.takeover) return false;
    if (!this.state.takeover) {
      this.forget(() => (this.state.takeover = true));
      this.d.log.info('memory vault: global/RULES.md is approved, so ~/.claude/CLAUDE.md is written from it from now on');
    }
    return true;
  }

  // The offer waiting was the RULES.md approved: that very text.
  private adopted(rules: string | undefined): boolean {
    const a = this.state.adopt;
    return Boolean(a && rules !== undefined && !this.pending(a.id) && sha256(rules) === a.hash);
  }

  private claudeLinkedSaid(): boolean {
    if (!claudeLinked(this.d.home)) return false;
    this.warnOnce(RULES_PATH, 'memory vault: ~/.claude is a link (or not a folder), so the vault leaves it alone and every brief carries global/RULES.md');
    return true;
  }

  // No RULES.md yet: CLAUDE.md offered as one, once per text. A newer text
  // replaces the offer still waiting; one answered isn't asked again.
  private offerAdoption(entry: string, pass: VaultRulesPass): void {
    if (this.claudeLinkedSaid()) return;
    const seen = look(entry);
    if (seen.state === 'missing') return;
    if (seen.state !== 'text') {
      this.warnOnce(RULES_PATH, 'memory vault: ~/.claude/CLAUDE.md is not a text file it can read, so it is not offered as global/RULES.md', { file: entry });
      return;
    }
    const text = stripGenerated(RULES_PATH, seen.text).replace(/\r\n/g, '\n');
    if (!text.trim()) return;
    if (Buffer.byteLength(text, 'utf8') > MAX_RULES_BODY) {
      this.warnOnce(RULES_PATH, `memory vault: ~/.claude/CLAUDE.md is over ${MAX_RULES_BODY} bytes, too big for global/RULES.md`, { file: entry });
      return;
    }
    const hash = sha256(text);
    const had = this.state.adopt;
    if (had?.hash === hash || this.state.declined === hash) return;
    if (had && this.pending(had.id)) this.d.vault.dismissProposal(had.id);
    const res = this.d.vault.write(RULES_PATH, text, { author: 'adopt' });
    if (res.outcome !== 'proposed_tier1') {
      this.warnOnce(RULES_PATH, 'memory vault: could not offer ~/.claude/CLAUDE.md as global/RULES.md', { reason: res.reason });
      return;
    }
    const id = path.basename(res.path);
    this.forget(() => (this.state.adopt = { hash, id, real: seen.real }));
    pass.proposed.push(res.path);
    this.d.log.info('memory vault: offered ~/.claude/CLAUDE.md as global/RULES.md; once a RULES.md is approved, the vault writes CLAUDE.md', { proposal: id });
  }

  private syncRules(entry: string, rules: string | undefined, pass: VaultRulesPass): void {
    if (this.claudeLinkedSaid()) return;
    let body = rules;
    if (body === undefined) {
      // Gone from the vault, and git couldn't put it back: CLAUDE.md goes
      // back to the last rules written, never stays at whatever is in it.
      // With no copy, nothing approved is known: it's left as it is.
      body = this.state.written[RULES_PATH]?.body;
      this.warnOnce(
        `${RULES_PATH}:gone`,
        body === undefined
          ? 'memory vault: global/RULES.md has gone from the vault and no approved copy is left; CLAUDE.md left as it is'
          : 'memory vault: global/RULES.md has gone from the vault; CLAUDE.md is kept at the last rules written',
      );
      if (body === undefined) return;
    } else {
      this.said.delete(`${RULES_PATH}:gone`);
    }
    const b = body;
    this.guard(RULES_PATH, () => this.reconcile(RULES_PATH, entry, b, pass));
  }

  private syncTopics(pass: VaultRulesPass): void {
    if (claudeLinked(this.d.home)) return;
    const dir = path.join(this.d.home, '.claude', 'rules');
    // Threadbear's own folder: a link or a file in its place is moved aside for a real one.
    const st = lstatOr(dir);
    if (st && (st.isSymbolicLink() || !st.isDirectory()) && !this.keep(RULE_TOPICS, dir, { file: dir }, pass, 'was not a folder')) return;
    const names = new Set(topicNames(path.join(this.d.vault.dir, ...RULE_TOPICS.split('/'))));
    for (const rel of Object.keys(this.state.written)) {
      if (rel === RULES_PATH) continue;
      const name = isTopic(rel) ? rel.slice(RULE_TOPICS.length + 1) : '';
      if (TOPIC_NAME.test(name)) names.add(name);
      else this.forget(() => delete this.state.written[rel]);
    }
    const approved = new Set<string>();
    for (const name of [...names].sort()) {
      const rel = `${RULE_TOPICS}/${name}`;
      const entry = path.join(dir, name);
      let body = this.d.vault.heal(rel);
      // Emptied by an approval: its file comes out.
      if (body === '') {
        if (this.state.written[rel]) this.guard(rel, () => this.retire(rel, entry, pass));
        continue;
      }
      if (body === undefined) {
        // Gone from the vault without an approval: never taken out for that.
        body = this.state.written[rel]?.body;
        if (body === undefined) continue;
        this.warnOnce(`${rel}:gone`, 'memory vault: a rule topic has gone from the vault; its file is kept at the last rules written', { path: rel });
      }
      approved.add(name);
      const b = body;
      this.guard(rel, () => this.reconcile(rel, entry, b, pass));
    }
    // Anything else there Claude Code would load (a .md file, a folder, a
    // link) is no approved topic: moved aside, a topic's text proposed.
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const ours = [...approved].map((n) => lstatOr(path.join(dir, n)));
    for (const e of entries) {
      if (approved.has(e.name) || (e.isFile() && !e.name.endsWith('.md'))) continue;
      // An approved topic under another case of its name (a disk that ignores case): the same file.
      if (e.isFile() && ours.some((o) => sameFile(o, lstatOr(path.join(dir, e.name))))) continue;
      this.guard(`${RULE_TOPICS}/${e.name}`, () => this.evict(dir, e.name, pass));
    }
  }

  private evict(dir: string, name: string, pass: VaultRulesPass): void {
    const file = path.join(dir, name);
    if (!this.parentsReal(file)) return;
    const rel = TOPIC_NAME.test(name) ? `${RULE_TOPICS}/${name}` : undefined;
    const seen = look(file);
    const text = rel && seen.state === 'text' && !seen.link ? stripGenerated(rel, seen.text).replace(/\r\n/g, '\n') : undefined;
    if (!this.keep(rel ?? RULE_TOPICS, file, { file }, pass, 'is no approved rule topic')) return;
    if (rel && text !== undefined && Buffer.byteLength(text, 'utf8') <= MAX_RULES_BODY) this.propose(rel, file, text, '', pass);
    if (rel && this.state.written[rel]) this.forget(() => delete this.state.written[rel]);
  }

  // Makes `entry` hold the vault's `body`, an edit there saved first.
  private reconcile(rel: string, entry: string, body: string, pass: VaultRulesPass): void {
    if (!this.parentsReal(entry)) return;
    const want = renderRules(rel, body);
    const prev = this.state.written[rel];
    // A link is followed only to where it led when this last wrote, or when
    // CLAUDE.md was offered (someone's dotfiles). One leading anywhere else is
    // replaced by the file: where it led is never read, written or removed.
    const known = prev?.real ?? (rel === RULES_PATH && this.adopted(body) ? this.state.adopt?.real : undefined);
    const seen = look(entry);
    const linked = seen.state !== 'missing' && seen.link;
    const ours = linked && known !== undefined && seen.real === known;
    let dest = entry;
    let mode = 0o644;
    let keep: (() => boolean) | undefined;
    if (linked && !ours) {
      this.d.log.warn('memory vault: a global rules file is a link to somewhere else now; the link is replaced', { file: entry, to: seen.real });
    } else if (seen.state === 'text') {
      if (seen.text === want) {
        this.record(rel, body, seen.hash, seen.real);
        return;
      }
      if ((!prev || seen.hash !== prev.hash) && !this.propose(rel, entry, seen.text, body, pass)) return;
      dest = seen.real;
      mode = seen.mode;
    } else if (seen.state === 'big') {
      dest = seen.real;
      mode = seen.mode;
      keep = () => this.keep(rel, entry, { file: seen.real }, pass, `was over ${MAX_MEMORY_FILE} bytes`);
    } else if (seen.state === 'odd' && isTopic(rel) && !linked) {
      // In Threadbear's own folder: whatever it is goes aside.
      keep = () => this.keep(rel, entry, { file: entry }, pass, 'was not a text file it could read');
    } else if (seen.state === 'odd') {
      // A folder, a FIFO, a file it can't open, or our link whose file is out
      // of reach for now: nothing in it can be saved, so nothing is written.
      this.warnOnce(rel, 'memory vault: a global rules file is not a text file it can read; left as it is', { file: entry });
      return;
    } else if (prev) {
      this.d.log.info('memory vault: a global rules file was deleted; written again', { file: entry });
    }
    // Something written since it was read waits for the next pass, which saves it.
    if (!same(seen, look(entry))) return;
    if (keep && !keep()) return;
    atomicWriteFileSync(dest, want, mode);
    this.record(rel, body, sha256(want), realOr(dest));
    pass.wrote.push(entry);
  }

  // A topic emptied by an approval: its file goes too, an edit there saved first.
  private retire(rel: string, entry: string, pass: VaultRulesPass): void {
    if (!this.parentsReal(entry)) return;
    const prev = this.state.written[rel]!;
    const seen = look(entry);
    if (seen.state !== 'missing' && seen.link) {
      fs.unlinkSync(entry);
      pass.removed.push(entry);
    } else if (seen.state === 'text' || seen.state === 'big') {
      if (seen.state === 'text' && seen.hash !== prev.hash && !this.propose(rel, entry, seen.text, '', pass)) return;
      if (!same(seen, look(entry))) return;
      if (seen.state === 'big' && !this.keep(rel, entry, { file: seen.real }, pass, `was over ${MAX_MEMORY_FILE} bytes`)) return;
      fs.rmSync(entry, { force: true });
      pass.removed.push(entry);
    } else if (seen.state === 'odd') {
      if (!this.keep(rel, entry, { file: entry }, pass, 'was not a text file it could read')) return;
      pass.removed.push(entry);
    }
    this.forget(() => {
      delete this.state.written[rel];
      delete this.state.proposed[rel];
    });
    this.said.delete(rel);
  }

  // An edit to a written file, as a Tier-1 proposal for its vault file (one
  // too big for that is kept aside whole). False when it couldn't be saved,
  // so the file is left as it is.
  private propose(rel: string, entry: string, text: string, body: string, pass: VaultRulesPass): boolean {
    const edit = stripGenerated(rel, text).replace(/\r\n/g, '\n');
    // Emptied, or only the first line touched: there's nothing to keep.
    if (!edit.trim() || edit === body) return true;
    if (Buffer.byteLength(edit, 'utf8') > MAX_RULES_BODY) return this.keep(rel, entry, { text: edit }, pass, `was over ${MAX_RULES_BODY} bytes, too big for a proposal`);
    const hash = sha256(edit);
    const had = this.state.proposed[rel];
    if (had?.hash === hash && this.pending(had.id)) return true;
    const res = this.d.vault.write(rel, edit, { author: 'hand-edit' });
    if (res.outcome !== 'proposed_tier1') {
      this.warnOnce(rel, 'memory vault: an edit to a global rules file could not be saved as a proposal; left as it is', { file: entry, reason: res.reason });
      return false;
    }
    const id = path.basename(res.path);
    this.forget(() => (this.state.proposed[rel] = { hash, id }));
    this.d.log.info('memory vault: an edit to a global rules file is now a proposal to approve', { file: entry, proposal: id });
    pass.proposed.push(res.path);
    return true;
  }

  // What can't be a proposal (too big, not text, not a rule topic), moved (or
  // written) aside whole into vault-rules-kept/ before the file is written again.
  private keep(rel: string, entry: string, what: { file: string } | { text: string }, pass: VaultRulesPass, why: string): boolean {
    const dir = path.join(this.d.dataDir, VAULT_RULES_KEPT);
    const dest = path.join(dir, `${Date.now()}-${crypto.randomBytes(3).toString('hex')}-${rel.replace(/\//g, '__')}`);
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      if ('text' in what) atomicWriteFileSync(dest, what.text, 0o600);
      else moveAside(what.file, dest);
    } catch (e) {
      this.warnOnce(rel, `memory vault: a global rules file that ${why} could not be moved aside; left as it is`, { file: entry, error: String((e as Error)?.message ?? e) });
      return false;
    }
    this.d.log.warn(`memory vault: a global rules file that ${why} was moved aside whole`, { file: entry, kept: dest });
    pass.kept.push(dest);
    return true;
  }

  private record(rel: string, body: string, hash: string, real: string): void {
    // Right again: a later trouble with it is said again.
    this.said.delete(rel);
    const prev = this.state.written[rel];
    if (prev?.hash === hash && prev.real === real && prev.body === body && !(rel === RULES_PATH && this.state.adopt)) return;
    this.forget(() => {
      this.state.written[rel] = { hash, real, body };
      if (rel === RULES_PATH) delete this.state.adopt;
    });
  }
}
