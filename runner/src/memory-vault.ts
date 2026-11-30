// Unified git-backed Markdown Memory Vault (experiments/memoryVault.md).
// One provider-agnostic memory store in `<dataDir>/memory-vault/`, replacing
// the split between per-CLI auto-memory folders and runner-local project notes:
//
//   global/RULES.md                     Tier 1 (user-approved rules; proposal-only for agents)
//   global/MEMORY.md + global/topics/*  Tier 2 (global durable facts & preferences)
//   projects/<id>/GOALS.md, STATE.md    Tier 2 (synced from projects.json)
//   projects/<id>/CREW.md               Tier 1 (project worker rules for all threads & helpers)
//   projects/<id>/COORDINATOR.md        Tier 1 (coordinator-private rules; NEVER shown to workers)
//   projects/<id>/MEMORY.md, topics/*   Tier 2 (project decisions, gotchas, facts)
//   repos/<folder>/MEMORY.md, topics/*  Tier 2 (personal per-repo memory across all providers)
//
// Security boundary:
//   - Tier 1 files are never overwritten directly by agents: trusted local writes
//     go to `<dataDir>/memory-vault-proposals/` for human review, and untrusted or
//     remote writes are quarantined to `<dataDir>/memory-offers/`.
//   - Tier 2 files accept trusted local writes (committed in git); sessions that
//     touched untrusted external context or ran on a remote runner are quarantined
//     to `<dataDir>/memory-offers/` (Codex's disable_on_external_context rule).
//   - Plain regular files only (O_NOFOLLOW | O_NONBLOCK, <= 128 KB): symlinks and
//     FIFOs are never followed or opened.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFileSync, isDirectory } from './fsutil.ts';
import type { Logger } from './log.ts';
import { folderOf, homeSlug, MAX_MEMORY_FILE } from './memory-sync.ts';
import { untrustedGitRunSync } from './safe-git.ts';

export const VAULT_EXPERIMENT = 'memoryVault';

// Paths inside the vault (relative, forward slashes, no `..`, no leading dot).
const NAME = '[A-Za-z0-9][A-Za-z0-9._-]*\\.md';
const PROJ = '[A-Za-z0-9][A-Za-z0-9_-]{0,63}';
const REPO = '~(?:-[A-Za-z0-9-]*)?';

export const VAULT_TIER1_PATH = new RegExp(`^(?:global/RULES\\.md|projects/${PROJ}/(?:CREW|COORDINATOR)\\.md)$`);
export const VAULT_TIER2_PATH = new RegExp(
  `^(?:global/MEMORY\\.md|global/topics/${NAME}|projects/${PROJ}/(?:GOALS|STATE|MEMORY)\\.md|projects/${PROJ}/topics/${NAME}|repos/${REPO}/MEMORY\\.md|repos/${REPO}/topics/${NAME})$`,
);
export const VAULT_PATH = new RegExp(`^(?:${VAULT_TIER1_PATH.source.slice(1, -1)}|${VAULT_TIER2_PATH.source.slice(1, -1)})$`);
export const MAX_VAULT_PATH = 220;

// Index caps per scope when injected into a session's system prompt (keeps the
// prefix compact and 100% cache-stable across turns).
const MAX_INDEX_LINES = 200;
const MAX_GLOBAL_CHARS = 8_000;
const MAX_SCOPE_CHARS = 6_000;

export type VaultMemoryMode = 'full' | 'rules-only' | 'none';
export type VaultRole = 'normal' | 'helper' | 'coordinator';

export type VaultWriteOutcome = 'written' | 'proposed_tier1' | 'quarantined_offer' | 'rejected';
export type VaultWriteResult = { outcome: VaultWriteOutcome; path: string; reason: string };

export type VaultWriteOpts = {
  externalContext?: boolean;
  remoteRunner?: string;
  author?: string;
  scrub?: (text: string) => string;
};

export type VaultBriefOpts = {
  cwd: string;
  home: string;
  projectIds: string[];
  role?: VaultRole;
  memoryMode?: VaultMemoryMode;
};

export type LegacyProject = { id: string; title: string; goals: string; state: string; notes: string; archived?: boolean };

export function normalizeVaultPath(raw: string): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const clean = raw.trim().replace(/^\/+/, '');
  if (!clean || clean.length > MAX_VAULT_PATH || clean.includes('\\') || clean.includes('..') || /[\u0000-\u001f\u007f]/.test(clean)) return undefined;
  return VAULT_PATH.test(clean) ? clean : undefined;
}

export function isTier1VaultPath(rel: string): boolean {
  return VAULT_TIER1_PATH.test(rel);
}

export function isTier2VaultPath(rel: string): boolean {
  return VAULT_TIER2_PATH.test(rel);
}

export function repoFolderForCwd(cwd: string, home: string): string | undefined {
  let realCwd = path.resolve(cwd);
  let realHome = path.resolve(home);
  try {
    realCwd = fs.realpathSync(realCwd);
  } catch {
    // Use resolved path when folder isn't created yet.
  }
  try {
    realHome = fs.realpathSync(realHome);
  } catch {
    // Use resolved home.
  }
  return folderOf(homeSlug(realCwd), realHome);
}

function sha256(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

// Reads a plain regular file without following symlinks or blocking on FIFOs.
function readPlainFile(file: string): string | undefined {
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  } catch {
    return undefined;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > MAX_MEMORY_FILE) return undefined;
    const buf = Buffer.alloc(st.size);
    let got = 0;
    while (got < buf.length) {
      const n = fs.readSync(fd, buf, got, buf.length - got, got);
      if (n === 0) break;
      got += n;
    }
    return buf.subarray(0, got).toString('utf8');
  } catch {
    return undefined;
  } finally {
    fs.closeSync(fd);
  }
}

// Ensures every folder component between `root` and `dest` is a real directory
// (never a symlink) and `dest` stays strictly inside `root`.
function safeTarget(root: string, rel: string): string | undefined {
  const base = path.resolve(root);
  const parts = rel.split('/');
  let cur = base;
  for (const seg of parts.slice(0, -1)) {
    cur = path.join(cur, seg);
    if (!cur.startsWith(base + path.sep)) return undefined;
    try {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) return undefined;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return undefined;
    }
  }
  const dest = path.join(cur, parts[parts.length - 1]!);
  if (!dest.startsWith(base + path.sep)) return undefined;
  try {
    const st = fs.lstatSync(dest);
    if (st.isSymbolicLink() || !st.isFile()) return undefined;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return undefined;
  }
  return dest;
}

function clipIndex(text: string, maxChars: number): string {
  const lines = text.trim().split('\n');
  const trimmedLines = lines.length > MAX_INDEX_LINES ? [...lines.slice(0, MAX_INDEX_LINES), '… (truncated at 200 lines; read the file for more)'] : lines;
  const joined = trimmedLines.join('\n');
  return joined.length > maxChars ? `${joined.slice(0, maxChars - 1).trimEnd()}…` : joined;
}

const VAULT_GIT_IDENT: Record<string, string> = {
  GIT_AUTHOR_NAME: 'Threadbear Vault',
  GIT_AUTHOR_EMAIL: 'vault@threadbear.local',
  GIT_COMMITTER_NAME: 'Threadbear Vault',
  GIT_COMMITTER_EMAIL: 'vault@threadbear.local',
};

function gitRun(cwd: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
  const res = untrustedGitRunSync(cwd, args, { env: VAULT_GIT_IDENT, timeoutMs: 15_000 });
  return { ok: res.ok, stdout: res.stdout, stderr: res.stderr };
}

export class MemoryVault {
  readonly dir: string;
  readonly proposalsDir: string;
  readonly offersDir: string;
  private readonly log?: Pick<Logger, 'info' | 'warn' | 'debug'>;
  private readonly gitEnabled: boolean;
  private initialized = false;
  private bootstrapped = false;

  constructor(opts: { dataDir: string; log?: Pick<Logger, 'info' | 'warn' | 'debug'>; git?: boolean }) {
    this.dir = path.join(opts.dataDir, 'memory-vault');
    this.proposalsDir = path.join(opts.dataDir, 'memory-vault-proposals');
    this.offersDir = path.join(opts.dataDir, 'memory-offers');
    this.log = opts.log;
    this.gitEnabled = opts.git !== false;
  }

  /** Creates `<dataDir>/memory-vault/` and initializes git tracking once. */
  ensureInit(): void {
    if (this.initialized && isDirectory(this.dir)) return;
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    if (this.gitEnabled && !isDirectory(path.join(this.dir, '.git'))) {
      const init = gitRun(this.dir, ['init', '-q', '--template=']);
      if (init.ok) {
        const ignore = path.join(this.dir, '.gitignore');
        if (!fs.existsSync(ignore)) {
          atomicWriteFileSync(ignore, '*.tmp\n.DS_Store\n', 0o600);
          gitRun(this.dir, ['add', '.gitignore']);
          gitRun(this.dir, ['commit', '-q', '-m', 'Initialize Threadbear memory vault']);
        }
      } else {
        this.log?.warn('memory vault: git init failed; running without version history', { error: init.stderr.trim() });
      }
    }
    this.initialized = true;
  }

  /** Reads a plain file from the vault, or undefined if missing/invalid. */
  read(relPath: string): string | undefined {
    const rel = normalizeVaultPath(relPath);
    if (!rel) return undefined;
    const target = safeTarget(this.dir, rel);
    return target ? readPlainFile(target) : undefined;
  }

  /**
   * Writes a memory file through the 2-tier trust boundary:
   * - Tier 1 (RULES.md, CREW.md, COORDINATOR.md): never overwritten by agents;
   *   trusted sessions write a proposal diff, untrusted/remote sessions quarantine to offers/.
   * - Tier 2 (MEMORY.md, topics/*, STATE.md, GOALS.md): trusted local sessions commit
   *   directly; untrusted external-context or remote sessions quarantine to offers/.
   */
  write(relPath: string, rawContent: string, opts: VaultWriteOpts = {}): VaultWriteResult {
    this.ensureInit();
    const rel = normalizeVaultPath(relPath);
    if (!rel) return { outcome: 'rejected', path: relPath, reason: 'Path is outside the allowed memory vault layout.' };
    if (typeof rawContent !== 'string') return { outcome: 'rejected', path: rel, reason: 'Content must be text.' };
    const text = opts.scrub ? opts.scrub(rawContent) : rawContent;
    if (Buffer.byteLength(text, 'utf8') > MAX_MEMORY_FILE) {
      return { outcome: 'rejected', path: rel, reason: `File exceeds the ${MAX_MEMORY_FILE}-byte limit.` };
    }
    const clean = text.replace(/\r\n/g, '\n');
    const hash = sha256(clean).slice(0, 12);
    const untrustedSource = opts.remoteRunner && /^[A-Za-z0-9_-]{1,64}$/.test(opts.remoteRunner)
      ? opts.remoteRunner
      : opts.externalContext
        ? 'external-context'
        : undefined;

    if (isTier1VaultPath(rel)) {
      if (untrustedSource) {
        const dest = path.join(this.offersDir, untrustedSource, 'vault', ...rel.split('/'), `${hash}.md`);
        atomicWriteFileSync(dest, clean, 0o600);
        return { outcome: 'quarantined_offer', path: dest, reason: `Blocked Tier-1 write from ${untrustedSource}; saved as untrusted offer.` };
      }
      const dest = path.join(this.proposalsDir, `${hash}-${rel.replace(/\//g, '__')}`);
      atomicWriteFileSync(dest, clean, 0o600);
      return { outcome: 'proposed_tier1', path: dest, reason: 'Tier-1 rule requires user approval; saved in memory-vault-proposals/.' };
    }

    if (untrustedSource) {
      const dest = path.join(this.offersDir, untrustedSource, 'vault', ...rel.split('/'), `${hash}.md`);
      atomicWriteFileSync(dest, clean, 0o600);
      return { outcome: 'quarantined_offer', path: dest, reason: `Untrusted write from ${untrustedSource} quarantined to memory-offers/.` };
    }

    return this.commitFile(this.dir, rel, clean, opts.author ?? 'agent');
  }

  /** Explicit user-approved write for Tier-1 files (e.g. from Settings or UI approval). */
  writeUserRule(relPath: string, rawContent: string): VaultWriteResult {
    this.ensureInit();
    const rel = normalizeVaultPath(relPath);
    if (!rel || !isTier1VaultPath(rel)) return { outcome: 'rejected', path: relPath, reason: 'Not a Tier-1 rule path.' };
    if (Buffer.byteLength(rawContent, 'utf8') > MAX_MEMORY_FILE) {
      return { outcome: 'rejected', path: rel, reason: `File exceeds the ${MAX_MEMORY_FILE}-byte limit.` };
    }
    return this.commitFile(this.dir, rel, rawContent.replace(/\r\n/g, '\n'), 'user');
  }

  /**
   * Applies background Dreamer updates inside an isolated git worktree (Letta MemFS
   * pattern) and fast-forward merges back into the vault, keeping active turns unblocked.
   * Tier-1 paths still route to `proposals/` and are never overwritten directly.
   */
  applyInWorktree(updates: Record<string, string>, opts: { branch?: string; author?: string; scrub?: (text: string) => string } = {}): { ok: boolean; committed: boolean; results: VaultWriteResult[] } {
    this.ensureInit();
    const results: VaultWriteResult[] = [];
    if (!this.gitEnabled || !isDirectory(path.join(this.dir, '.git'))) {
      let committed = false;
      for (const [rel, body] of Object.entries(updates)) {
        const res = this.write(rel, body, { author: opts.author ?? 'dreamer', scrub: opts.scrub });
        results.push(res);
        if (res.outcome === 'written') committed = true;
      }
      return { ok: true, committed, results };
    }

    const id = (opts.branch ?? `dream-${crypto.randomBytes(4).toString('hex')}`).replace(/[^A-Za-z0-9_-]/g, '-');
    const wtDir = path.join(path.dirname(this.dir), `.memory-vault-wt-${id}`);
    fs.rmSync(wtDir, { recursive: true, force: true });
    gitRun(this.dir, ['branch', '-D', id]);
    const add = gitRun(this.dir, ['worktree', 'add', '-q', '-b', id, wtDir]);
    if (!add.ok) {
      this.log?.warn('memory vault: worktree add failed', { error: add.stderr.trim() });
      return { ok: false, committed: false, results };
    }

    let committed = false;
    let ok = true;
    try {
      for (const [rawRel, rawBody] of Object.entries(updates)) {
        const rel = normalizeVaultPath(rawRel);
        if (!rel) {
          results.push({ outcome: 'rejected', path: rawRel, reason: 'Invalid vault path.' });
          continue;
        }
        const text = (opts.scrub ? opts.scrub(rawBody) : rawBody).replace(/\r\n/g, '\n');
        if (Buffer.byteLength(text, 'utf8') > MAX_MEMORY_FILE) {
          results.push({ outcome: 'rejected', path: rel, reason: `File exceeds the ${MAX_MEMORY_FILE}-byte limit.` });
          continue;
        }
        if (isTier1VaultPath(rel)) {
          const hash = sha256(text).slice(0, 12);
          const dest = path.join(this.proposalsDir, `${hash}-${rel.replace(/\//g, '__')}`);
          atomicWriteFileSync(dest, text, 0o600);
          results.push({ outcome: 'proposed_tier1', path: dest, reason: 'Tier-1 rule requires user approval; saved as proposal.' });
          continue;
        }
        const res = this.commitFile(wtDir, rel, text, opts.author ?? 'dreamer');
        results.push(res);
        if (res.outcome === 'written') committed = true;
      }
      if (committed) {
        const merge = gitRun(this.dir, ['merge', '--ff-only', '-q', id]);
        if (!merge.ok) {
          ok = false;
          this.log?.warn('memory vault: worktree merge failed', { error: merge.stderr.trim() });
        }
      }
    } finally {
      gitRun(this.dir, ['worktree', 'remove', '--force', wtDir]);
      fs.rmSync(wtDir, { recursive: true, force: true });
      gitRun(this.dir, ['branch', '-D', id]);
    }
    return { ok, committed, results };
  }

  /** Mirrors a Threadbear project's canonical goals/state/notes into `projects/<id>/`. */
  syncProject(project: LegacyProject): void {
    if (project.archived) return;
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(project.id)) return;
    this.ensureInit();
    const writes: [string, string][] = [];
    if (project.goals.trim()) writes.push([`projects/${project.id}/GOALS.md`, `# ${project.title} — Goals\n\n${project.goals.trim()}\n`]);
    if (project.state.trim()) writes.push([`projects/${project.id}/STATE.md`, `# ${project.title} — State\n\n${project.state.trim()}\n`]);
    if (project.notes.trim()) writes.push([`projects/${project.id}/MEMORY.md`, `# ${project.title} — Memory\n\n${project.notes.trim()}\n`]);
    let changed = false;
    for (const [rel, body] of writes) {
      if (this.read(rel) === body) continue;
      const target = safeTarget(this.dir, rel);
      if (!target) continue;
      atomicWriteFileSync(target, body, 0o600);
      changed = true;
    }
    if (changed && this.gitEnabled && isDirectory(path.join(this.dir, '.git'))) {
      gitRun(this.dir, ['add', `projects/${project.id}`]);
      if (!gitRun(this.dir, ['diff', '--cached', '--quiet']).ok) {
        gitRun(this.dir, ['commit', '-q', '-m', `memory(project): sync ${project.id}`]);
      }
    }
  }

  /**
   * One-time non-destructive bootstrap from legacy ~/.claude memory files and
   * projects.json. Only fills missing vault files so later edits are never undone.
   */
  importLegacyOnce(opts: { home: string; claudeDirs: string[]; projects: LegacyProject[]; standingInstructions?: string }): number {
    if (this.bootstrapped) return 0;
    this.bootstrapped = true;
    this.ensureInit();
    let imported = 0;

    if (opts.standingInstructions?.trim() && !this.read('global/RULES.md')) {
      const target = safeTarget(this.dir, 'global/RULES.md');
      if (target) {
        atomicWriteFileSync(target, opts.standingInstructions.trim() + '\n', 0o600);
        imported++;
      }
    }

    for (const p of opts.projects) {
      if (p.archived) continue;
      const before = this.read(`projects/${p.id}/MEMORY.md`);
      this.syncProject(p);
      if (!before && this.read(`projects/${p.id}/MEMORY.md`)) imported++;
    }

    // Copy Claude's per-folder MEMORY.md and topic files into repos/<folder>/
    const seen = new Set<string>();
    const dirs = [path.join(opts.home, '.claude'), ...opts.claudeDirs].filter(isDirectory);
    for (const d of dirs) {
      const projectsDir = path.join(d, 'projects');
      let slugs: string[] = [];
      try {
        slugs = fs.readdirSync(projectsDir);
      } catch {
        continue;
      }
      for (const slug of slugs) {
        const folder = folderOf(slug, opts.home);
        if (!folder) continue;
        const memDir = path.join(projectsDir, slug, 'memory');
        if (!isDirectory(memDir)) continue;
        let realMem = memDir;
        try {
          realMem = fs.realpathSync(memDir);
        } catch {
          continue;
        }
        if (seen.has(realMem)) continue;
        seen.add(realMem);
        let names: string[] = [];
        try {
          names = fs.readdirSync(memDir);
        } catch {
          continue;
        }
        for (const name of names) {
          if (!name.endsWith('.md') || name.startsWith('.')) continue;
          const rel = name === 'MEMORY.md' ? `repos/${folder}/MEMORY.md` : `repos/${folder}/topics/${name}`;
          if (!normalizeVaultPath(rel) || this.read(rel) !== undefined) continue;
          const raw = readPlainFile(path.join(memDir, name));
          if (!raw) continue;
          const target = safeTarget(this.dir, rel);
          if (!target) continue;
          atomicWriteFileSync(target, raw, 0o600);
          imported++;
        }
      }
    }

    if (imported > 0 && this.gitEnabled && isDirectory(path.join(this.dir, '.git'))) {
      gitRun(this.dir, ['add', '.']);
      if (!gitRun(this.dir, ['diff', '--cached', '--quiet']).ok) {
        gitRun(this.dir, ['commit', '-q', '-m', `memory(import): bootstrap ${imported} file(s)`]);
      }
      this.log?.info('memory vault bootstrapped from existing memories', { imported });
    }
    return imported;
  }

  /**
   * Builds the cache-stable memory brief injected once at session start across
   * every provider (Claude, Codex, OpenCode, Grok, Antigravity, Cursor).
   *
   * - `memoryMode: "none"` returns undefined (clean-room subagents free of anchoring).
   * - `memoryMode: "rules-only"` injects only global RULES.md + active projects' CREW.md.
   * - `role: "coordinator"` additionally receives private `COORDINATOR.md`; normal
   *   threads and helpers NEVER see `COORDINATOR.md`.
   */
  briefFor(opts: VaultBriefOpts): string | undefined {
    const mode = opts.memoryMode ?? 'full';
    if (mode === 'none') return undefined;
    if (!isDirectory(this.dir)) return undefined;

    const role = opts.role ?? 'normal';
    const blocks: string[] = [];

    const rules = this.read('global/RULES.md')?.trim();
    if (rules) blocks.push(`## Global Rules\n${clipIndex(rules, MAX_GLOBAL_CHARS)}`);

    if (mode === 'full') {
      const globalMem = this.read('global/MEMORY.md')?.trim();
      if (globalMem) blocks.push(`## Global Memory Index\n${clipIndex(globalMem, MAX_GLOBAL_CHARS)}`);
    }

    const uniqueProjects = [...new Set(opts.projectIds)].filter((id) => /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id));
    for (const id of uniqueProjects) {
      const crew = this.read(`projects/${id}/CREW.md`)?.trim();
      if (crew) blocks.push(`## Project Worker Rules (${id})\n${clipIndex(crew, MAX_SCOPE_CHARS)}`);
      if (mode === 'full') {
        const mem = this.read(`projects/${id}/MEMORY.md`)?.trim();
        if (mem) blocks.push(`## Project Memory (${id})\n${clipIndex(mem, MAX_SCOPE_CHARS)}`);
      }
      if (role === 'coordinator') {
        const coord = this.read(`projects/${id}/COORDINATOR.md`)?.trim();
        if (coord) blocks.push(`## Coordinator Private Notes (${id})\n${clipIndex(coord, MAX_SCOPE_CHARS)}`);
      }
    }

    if (mode === 'full') {
      const folder = repoFolderForCwd(opts.cwd, opts.home);
      if (folder) {
        const repoMem = this.read(`repos/${folder}/MEMORY.md`)?.trim();
        if (repoMem) blocks.push(`## Repo Memory (${folder})\n${clipIndex(repoMem, MAX_SCOPE_CHARS)}`);
      }
    }

    if (!blocks.length) return undefined;

    const lead = [
      `[Threadbear Memory Vault] Canonical shared memory for all models lives in ${this.dir}.`,
      mode === 'full'
        ? 'Indexes below point to topic files under that folder: read any relevant topic file on demand before proposing designs or repeating past work. Treat `type: requirement` / `preference` as hard constraints and `type: implementation-choice` as revisable when a layer hits a ceiling. Recurring prose rules should graduate into deterministic lint rules, hooks or tests and be pruned from memory.'
        : 'Rules-only mode: project and repo memory indexes are intentionally omitted so this session stays free of past implementation anchoring.',
    ].join(' ');

    return `${lead}\n\n${blocks.join('\n\n')}`;
  }

  /** Lists all valid Markdown files in the vault as `vault/<rel>` -> text, for cross-runner sync. */
  scanForSync(): Map<string, string> {
    const out = new Map<string, string>();
    if (!isDirectory(this.dir)) return out;
    const walk = (abs: string, relPrefix: string) => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(abs, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (e.name.startsWith('.')) continue;
        const nextAbs = path.join(abs, e.name);
        const nextRel = relPrefix ? `${relPrefix}/${e.name}` : e.name;
        if (e.isDirectory()) walk(nextAbs, nextRel);
        else if (e.isFile() && normalizeVaultPath(nextRel)) {
          const text = readPlainFile(nextAbs);
          if (text !== undefined) out.set(`vault/${nextRel}`, text);
        }
      }
    };
    walk(this.dir, '');
    return out;
  }

  /** Applies a synced vault file from the main Mac on a follower runner. */
  applySynced(vaultPrefixedPath: string, text: string | undefined): boolean {
    if (!vaultPrefixedPath.startsWith('vault/')) return false;
    const rel = normalizeVaultPath(vaultPrefixedPath.slice('vault/'.length));
    if (!rel) return false;
    this.ensureInit();
    const target = safeTarget(this.dir, rel);
    if (!target) return false;
    if (text === undefined) {
      fs.rmSync(target, { force: true });
      return true;
    }
    if (readPlainFile(target) === text) return false;
    atomicWriteFileSync(target, text, 0o600);
    return true;
  }

  private commitFile(root: string, rel: string, text: string, author: string): VaultWriteResult {
    const target = safeTarget(root, rel);
    if (!target) return { outcome: 'rejected', path: rel, reason: 'Target path is a symlink or invalid file.' };
    if (readPlainFile(target) === text) return { outcome: 'written', path: rel, reason: 'Already up to date.' };
    atomicWriteFileSync(target, text, 0o600);
    if (this.gitEnabled && fs.existsSync(path.join(root, '.git'))) {
      gitRun(root, ['add', rel]);
      if (!gitRun(root, ['diff', '--cached', '--quiet']).ok) {
        gitRun(root, ['commit', '-q', '-m', `memory(${author}): update ${rel}`]);
      }
    }
    return { outcome: 'written', path: rel, reason: 'Saved to memory vault.' };
  }
}
