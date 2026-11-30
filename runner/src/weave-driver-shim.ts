// Merge-driver shim invoked by Git during `tb land` (experiment: weaveMerge).
//
// Runs directly under the runner's own Node binary so the merge wrapper never
// resolves shell helpers (`mktemp`, `cat`, `rm`, `git`) from an inherited PATH
// that could contain repository-controlled directories:
// - resolves `git` / `git-merge-file` strictly from Git's own `GIT_EXEC_PATH`;
// - tries `git merge-file -p` first so clean line merges (including docs
//   quoting literal conflict markers or non-UTF-8 text) land cleanly, and
//   binary conflicts (exit 255 / -1 "Cannot merge binary files") leave `%A`
//   untouched and exit 1 like Git's built-in binary merge;
// - invokes the runner-vetted `weave-driver` binary only on line-level text
//   conflicts, prefixing `%P` with `./` so filenames like `--help` never act
//   as CLI flags;
// - falls back to `git merge-file`'s conflict markers if `weave-driver` exits
//   outside 0/1 (e.g. exit 2 on conflicting non-UTF-8 text).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function resolveGitMergeFile(): { cmd: string; prefix: string[] } | undefined {
  const execDir = process.env.GIT_EXEC_PATH;
  if (!execDir || !path.isAbsolute(execDir)) return undefined;
  const isWin = process.platform === 'win32';
  const gitBin = path.join(execDir, isWin ? 'git.exe' : 'git');
  try {
    if (fs.statSync(gitBin).isFile()) return { cmd: gitBin, prefix: ['merge-file'] };
  } catch { /* fall back to git-merge-file */ }
  const mergeFileBin = path.join(execDir, isWin ? 'git-merge-file.exe' : 'git-merge-file');
  try {
    if (fs.statSync(mergeFileBin).isFile()) return { cmd: mergeFileBin, prefix: [] };
  } catch { /* not found */ }
  return undefined;
}

function main(): number {
  const [driverPath, base, ours, theirs, markerSize, filePath] = process.argv.slice(2);
  if (!driverPath || !base || !ours || !theirs || !markerSize || filePath === undefined) {
    process.stderr.write('weave-driver-shim: missing merge driver arguments\n');
    return 129;
  }

  const git = resolveGitMergeFile();
  if (!git) {
    process.stderr.write('weave-driver-shim: could not locate git merge-file inside GIT_EXEC_PATH\n');
    return 129;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-weave-'));
  const tmpOut = path.join(tmpDir, 'merged');
  try {
    const outFd = fs.openSync(tmpOut, 'w', 0o600);
    let gm: ReturnType<typeof spawnSync>;
    try {
      gm = spawnSync(
        git.cmd,
        [...git.prefix, '-p', `--marker-size=${markerSize}`, '--', ours, base, theirs],
        {
          stdio: ['ignore', outFd, 'pipe'],
          env: { ...process.env, LC_ALL: 'C' },
          encoding: 'utf8',
        },
      );
    } finally {
      fs.closeSync(outFd);
    }

    if (gm.error) {
      process.stderr.write(`weave-driver-shim: git merge-file failed: ${gm.error.message}\n`);
      return 129;
    }

    const gs = gm.status;
    const errText = typeof gm.stderr === 'string' ? gm.stderr : '';
    if (gs === 0) {
      fs.copyFileSync(tmpOut, ours);
      return 0;
    }
    if ((gs === 255 || gs === -1 || gs === 0xffffffff) && errText.includes('Cannot merge binary files')) {
      // Match Git's built-in ll_binary_merge: leave %A untouched and report conflict.
      return 1;
    }
    if (gs === null || gs < 0 || gs > 127) {
      if (errText) process.stderr.write(errText);
      return gs !== null && gs > 127 ? gs : 129;
    }

    // Line-level text conflict (1..127): try semantic merge via vetted weave-driver.
    const w = spawnSync(driverPath, [base, ours, theirs, markerSize, `./${filePath}`], {
      stdio: 'inherit',
    });
    if (!w.error && (w.status === 0 || w.status === 1)) {
      return w.status;
    }

    // Driver could not handle the file (e.g. exit 2 on non-UTF-8 text) or failed:
    // fall back to git merge-file's conflict markers.
    fs.copyFileSync(tmpOut, ours);
    return 1;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

try {
  process.exit(main());
} catch (err) {
  process.stderr.write(`weave-driver-shim: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(129);
}
