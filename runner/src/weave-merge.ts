// Entity-level semantic merge during `tb land` (experiment: weaveMerge).
//
// `tb land` runs git through untrustedGit (safe-git.ts), which intentionally
// ignores core.attributesFile, refuses .git/info/attributes and overrides every
// repo-configured merge.*.driver with git merge-file. When the weaveMerge
// experiment is on and Ataraxy's `weave-driver` binary is installed on this
// machine, `tb land` passes `-c merge.default=weave` and our resolved binary
// path after safe-git's overrides so rebases and group merge-tree stacks merge
// by function instead of by line — without trusting repo git config or editing
// .gitattributes.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const WEAVE_MERGE = 'weaveMerge';
const SHIM_PATH = fileURLToPath(new URL('./weave-driver-shim.ts', import.meta.url));

export type MergeDriverSpec = {
  args: string[];
  env: Record<string, string>;
};

type Probe = {
  env?: NodeJS.ProcessEnv;
  home?: string;
  platform?: NodeJS.Platform;
  executable?: (file: string) => boolean;
  realpath?: (file: string) => string;
  // Repository/worktree roots that may never supply the merge driver, even
  // via PATH (e.g. node_modules/.bin) or a symlink pointing into the repo.
  excludeRoots?: readonly string[];
};

function isExecutable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function safeDriverPath(file: string, platform: NodeJS.Platform): boolean {
  const isAbs = platform === 'win32' ? path.win32.isAbsolute(file) : path.posix.isAbsolute(file);
  return isAbs && !/[\r\n\0%]/.test(file);
}

function realOrNull(file: string, rp: (f: string) => string): string | undefined {
  try {
    return rp(file);
  } catch {
    return undefined;
  }
}

function insideAny(file: string, roots: readonly string[], platform: NodeJS.Platform): boolean {
  const api = platform === 'win32' ? path.win32 : path.posix;
  const norm = (p: string) => {
    if (platform === 'win32') return p.toLowerCase();
    if (platform === 'darwin') return p.normalize('NFC').toLowerCase();
    return p;
  };
  const f = norm(file);
  for (const r of roots) {
    const rel = api.relative(norm(r), f);
    if (
      rel === '' ||
      (rel !== '..' &&
        !rel.startsWith('../') &&
        !(platform === 'win32' && rel.startsWith('..\\')) &&
        !api.isAbsolute(rel))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Finds the installed `weave-driver` executable by canonical absolute path,
 * checking absolute PATH directories first and then standard user/Homebrew
 * install locations. Never returns relative paths, `node_modules` entries, or
 * executables (or symlink targets) inside `excludeRoots`.
 */
export function findWeaveDriver(p: Probe = {}): string | undefined {
  const platform = p.platform ?? process.platform;
  const env = p.env ?? process.env;
  const home = p.home ?? env.HOME ?? env.USERPROFILE ?? os.homedir();
  const executable = p.executable ?? isExecutable;
  const rp = p.realpath ?? (p.executable ? (f: string) => f : (f: string) => fs.realpathSync.native(f));
  const join = platform === 'win32' ? path.win32.join : path.posix.join;
  const isAbs = platform === 'win32' ? path.win32.isAbsolute : path.posix.isAbsolute;
  const sep = platform === 'win32' ? ';' : ':';
  const name = platform === 'win32' ? 'weave-driver.exe' : 'weave-driver';

  const excluded: string[] = [];
  for (const r of p.excludeRoots ?? []) {
    if (!r) continue;
    excluded.push(r);
    const resolved = realOrNull(r, rp);
    if (resolved && resolved !== r) excluded.push(resolved);
  }

  const dirs: string[] = [];
  const seen = new Set<string>();
  const addDir = (dir: string | undefined) => {
    if (!dir || !isAbs(dir) || /[\r\n\0%]/.test(dir)) return;
    if (/(^|[\\/])node_modules([\\/]|$)/i.test(dir)) return;
    if (insideAny(dir, excluded, platform)) return;
    const realDir = realOrNull(dir, rp);
    if (realDir && (/(^|[\\/])node_modules([\\/]|$)/i.test(realDir) || insideAny(realDir, excluded, platform))) return;
    if (seen.has(dir)) return;
    seen.add(dir);
    dirs.push(dir);
  };

  for (const entry of (env.PATH ?? env.Path ?? '').split(sep)) addDir(entry.trim());
  if (home) {
    addDir(join(home, '.local', 'bin'));
    addDir(join(home, '.cargo', 'bin'));
  }
  if (platform !== 'win32') {
    addDir(join('/opt', 'homebrew', 'bin'));
    addDir(join('/usr', 'local', 'bin'));
  }

  for (const dir of dirs) {
    const full = join(dir, name);
    if (!safeDriverPath(full, platform) || insideAny(full, excluded, platform) || !executable(full)) continue;
    const canonical = realOrNull(full, rp);
    if (!canonical || !safeDriverPath(canonical, platform)) continue;
    if (/(^|[\\/])node_modules([\\/]|$)/i.test(canonical)) continue;
    if (insideAny(canonical, excluded, platform)) continue;
    return canonical;
  }
  return undefined;
}

function quoteShellArg(file: string, platform: NodeJS.Platform): string {
  const shellPath = platform === 'win32' ? file.replace(/\\/g, '/') : file;
  return `'${shellPath.replace(/'/g, `'\\''`)}'`;
}

/**
 * Git `-c` flags and environment for running a merge/rebase/merge-tree through
 * a runner-vetted `weave-driver` binary via `weave-driver-shim.ts`:
 * - invokes `exec <node> <shim> <driver> %O %A %B %L %P` directly by absolute
 *   path so no shell helper (`mktemp`, `cat`, `rm`, `git`) is ever resolved
 *   from an inherited `PATH`;
 * - the shim runs `git merge-file -p` (from `GIT_EXEC_PATH`) first so clean
 *   line-level merges (including files quoting literal conflict markers or
 *   non-UTF-8 text) land cleanly without invoking weave-driver, and binary
 *   files (exit 255 "Cannot merge binary files") leave `%A` untouched and exit
 *   1 like Git's built-in binary merge;
 * - on line-level text conflicts (exit 1..127), invokes `weave-driver` with
 *   `%P` prefixed by `./` so root filenames like `--help` or `--version`
 *   cannot trigger weave-driver's CLI flag parser and exit 0 silently;
 * - if `weave-driver` exits outside 0/1 (e.g. exit 2 on conflicting non-UTF-8
 *   text), writes `git merge-file`'s conflict markers to `%A` and exits 1;
 * - disables `WEAVE_STATS` by default (`WEAVE_STATS=0`) so parallel `tb land`
 *   preflights and tests never race on or pollute `~/.weave/stats.json`.
 */
export function weaveMergeArgs(
  driverPath: string,
  opts: { stats?: boolean; platform?: NodeJS.Platform; nodePath?: string; shimPath?: string } = {},
): MergeDriverSpec {
  const platform = opts.platform ?? process.platform;
  const nodePath = opts.nodePath ?? process.execPath;
  const shimPath = opts.shimPath ?? SHIM_PATH;
  if (!safeDriverPath(driverPath, platform)) {
    throw new Error(`Invalid weave-driver path: ${JSON.stringify(driverPath)}`);
  }
  if (!safeDriverPath(nodePath, opts.nodePath ? platform : process.platform)) {
    throw new Error(`Invalid node path: ${JSON.stringify(nodePath)}`);
  }
  if (!safeDriverPath(shimPath, opts.shimPath ? platform : process.platform)) {
    throw new Error(`Invalid weave shim path: ${JSON.stringify(shimPath)}`);
  }
  const cmd = `exec ${quoteShellArg(nodePath, platform)} ${quoteShellArg(shimPath, platform)} ${quoteShellArg(driverPath, platform)} %O %A %B %L %P`;
  return {
    args: [
      '-c', 'merge.default=weave',
      '-c', 'merge.weave.name=Weave',
      '-c', `merge.weave.driver=${cmd}`,
    ],
    env: { WEAVE_STATS: opts.stats === true ? '1' : '0' },
  };
}
