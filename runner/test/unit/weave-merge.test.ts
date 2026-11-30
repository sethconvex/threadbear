// Semantic merge driver during `tb land` (experiment: weaveMerge).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { findWeaveDriver, weaveMergeArgs } from '../../src/weave-merge.ts';
import { land, git as worktreeGit } from '../../src/worktrees.ts';
import { IS_WINDOWS } from '../../src/platform.ts';
import { tmpDir } from '../helpers/fakes.ts';

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-C', dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgSign=false', ...args], {
    encoding: 'utf8',
  }).trim();
}

function repoWithTwoFunctions() {
  const root = tmpDir();
  const main = path.join(root, 'repo');
  const wt = path.join(root, 'wt');
  fs.mkdirSync(main);
  git(main, 'init', '-q', '-b', 'main');
  git(main, 'config', 'user.name', 'Test');
  git(main, 'config', 'user.email', 'test@example.invalid');
  fs.writeFileSync(path.join(main, 'app.ts'), 'export function alpha(): number {\n  return 1;\n}\n');
  git(main, 'add', '.');
  git(main, 'commit', '-qm', 'base');

  git(main, 'worktree', 'add', '-q', '-b', 'thread/one', wt, 'main');
  fs.writeFileSync(path.join(wt, 'app.ts'), 'export function alpha(): number {\n  return 1;\n}\n\nexport function beta(): number {\n  return 2;\n}\n');
  git(wt, 'commit', '-qam', 'add beta');

  fs.writeFileSync(path.join(main, 'app.ts'), 'export function alpha(): number {\n  return 1;\n}\n\nexport function gamma(): number {\n  return 3;\n}\n');
  git(main, 'commit', '-qam', 'add gamma');

  return { root, main, wt };
}

test('findWeaveDriver checks absolute PATH dirs and user bin dirs, ignoring relative, node_modules and excluded-repo executables', () => {
  const found = findWeaveDriver({
    platform: 'darwin',
    home: '/Users/test',
    env: { PATH: '.:relative/bin:/repo/node_modules/.bin:/repo/bin:/custom/bin' },
    excludeRoots: ['/repo'],
    executable: (f) =>
      f === './weave-driver' ||
      f === 'relative/bin/weave-driver' ||
      f === '/repo/node_modules/.bin/weave-driver' ||
      f === '/repo/bin/weave-driver' ||
      f === '/Users/test/.local/bin/weave-driver',
  });
  assert.equal(found, '/Users/test/.local/bin/weave-driver');

  // Symlink outside the repo pointing into an excluded repo root is rejected.
  const viaSymlink = findWeaveDriver({
    platform: 'darwin',
    home: '/Users/test',
    env: { PATH: '/opt/bad:/opt/good' },
    excludeRoots: ['/work/repo'],
    executable: (f) => f === '/opt/bad/weave-driver' || f === '/opt/good/weave-driver',
    realpath: (f) => (f === '/opt/bad/weave-driver' ? '/work/repo/evil-driver' : f),
  });
  assert.equal(viaSymlink, '/opt/good/weave-driver');

  // Symlink INSIDE an excluded repo root pointing outside (e.g. -> /bin/sh) is also rejected.
  const repoSymlinkOut = findWeaveDriver({
    platform: 'darwin',
    home: '/Users/test',
    env: { PATH: '/work/repo/bin:/opt/good' },
    excludeRoots: ['/work/repo'],
    executable: (f) => f === '/work/repo/bin/weave-driver' || f === '/opt/good/weave-driver',
    realpath: (f) => (f === '/work/repo/bin/weave-driver' ? '/bin/sh' : f),
  });
  assert.equal(repoSymlinkOut, '/opt/good/weave-driver');

  const onWin = findWeaveDriver({
    platform: 'win32',
    home: 'C:\\Users\\test',
    env: { PATH: '.;C:\\repo\\node_modules\\.bin;C:\\tools' },
    executable: (f) => f === 'C:\\repo\\node_modules\\.bin\\weave-driver.exe' || f === 'C:\\tools\\weave-driver.exe',
  });
  assert.equal(onWin, 'C:\\tools\\weave-driver.exe');

  assert.equal(findWeaveDriver({ platform: 'linux', home: '/home/test', env: { PATH: '' }, executable: () => false }), undefined);
});

test('weaveMergeArgs quotes special characters, prefixes %P with ./, falls back to git merge-file, and rejects invalid paths', () => {
  const w = weaveMergeArgs("/Users/o'neil/my tools/weave-driver", { platform: 'darwin' });
  assert.equal(w.args[0], '-c');
  assert.equal(w.args[1], 'merge.default=weave');
  assert.equal(w.args[2], '-c');
  assert.equal(w.args[3], 'merge.weave.name=Weave');
  assert.equal(w.args[4], '-c');
  assert.match(w.args[5]!, /^merge\.weave\.driver=set -- %O %A %B %L %P; '\/Users\/o'\\''neil\/my tools\/weave-driver' "\$1" "\$2" "\$3" "\$4" "\.\/\$5";/);
  assert.match(w.args[5]!, /exec git merge-file --marker-size="\$4" -- "\$2" "\$1" "\$3"$/);
  assert.deepEqual(w.env, { WEAVE_STATS: '1' });
  assert.throws(() => weaveMergeArgs('weave-driver', { platform: 'darwin' }));
  assert.throws(() => weaveMergeArgs('/usr/local/bin/weave-driver\n-c', { platform: 'darwin' }));
  assert.throws(() => weaveMergeArgs('/opt/%P/weave-driver', { platform: 'darwin' }));
});

test('tb land with mergeDriver resolves non-overlapping additions while repo-configured drivers stay blocked', { skip: IS_WINDOWS }, async () => {
  const { root, main, wt } = repoWithTwoFunctions();
  const marker = path.join(root, 'evil-ran');
  const evil = path.join(root, 'evil.sh');
  fs.writeFileSync(evil, `#!/bin/sh\nprintf evil >> '${marker}'\nexit 0\n`, { mode: 0o755 });

  // Malicious repo config tries to hijack merge.weave.driver and merge.evil.driver.
  git(main, 'config', 'merge.weave.driver', evil);
  git(main, 'config', 'merge.evil.driver', evil);

  const withoutOut: string[] = [];
  const withoutErr: string[] = [];
  const codeWithout = await land(
    { path: wt, branch: 'thread/one', mainCheckout: main },
    { out: (l) => withoutOut.push(l), err: (l) => withoutErr.push(l) },
  );
  assert.equal(codeWithout, 1);
  assert.match(withoutErr.join('\n'), /conflicts in:\n  app\.ts/);
  assert.equal(fs.existsSync(marker), false, 'repo merge.weave.driver must not run when mergeDriver is off');

  const driverRan = path.join(root, 'driver-ran');
  const driver = path.join(root, 'fake-weave-driver');
  fs.writeFileSync(driver, `#!/usr/bin/env node
const fs = require('node:fs');
const [base, ours, theirs, , filePath] = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(driverRan)}, filePath + '\\n');
const b = fs.readFileSync(base, 'utf8');
const o = fs.readFileSync(ours, 'utf8');
const t = fs.readFileSync(theirs, 'utf8');
if (o.startsWith(b) && t.startsWith(b)) {
  fs.writeFileSync(ours, b + o.slice(b.length) + t.slice(b.length));
  process.exit(0);
}
process.exit(1);
`, { mode: 0o755 });

  const withOut: string[] = [];
  const withErr: string[] = [];
  const codeWith = await land(
    { path: wt, branch: 'thread/one', mainCheckout: main },
    { out: (l) => withOut.push(l), err: (l) => withErr.push(l), mergeDriver: driver },
  );
  assert.equal(codeWith, 0, withErr.join('\n'));
  assert.equal(fs.existsSync(marker), false, 'repo merge.weave.driver must never override runner mergeDriver');
  assert.equal(fs.readFileSync(driverRan, 'utf8').trim(), './app.ts');
  const merged = fs.readFileSync(path.join(main, 'app.ts'), 'utf8');
  assert.match(merged, /function alpha/);
  assert.match(merged, /function beta/);
  assert.match(merged, /function gamma/);
});

test('mergeDriver keeps other repo drivers neutralized, blocks filename shell injection, and falls back to git merge-file on driver exit 2', { skip: IS_WINDOWS }, async () => {
  const root = tmpDir();
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@example.invalid');

  const evilMarker = path.join(root, 'evil-ran');
  const evil = path.join(root, 'evil.sh');
  fs.writeFileSync(evil, `#!/bin/sh\nprintf evil >> '${evilMarker}'\nexit 0\n`, { mode: 0o755 });
  git(repo, 'config', 'merge.evil.driver', evil);

  const pwnName = 'pwned-by-filename';
  const weirdFile = `a $(touch ${pwnName}) 'b'.ts`;
  fs.writeFileSync(path.join(repo, '.gitattributes'), '*.txt merge=evil\n');
  fs.writeFileSync(path.join(repo, 'note.txt'), 'base\n');
  fs.writeFileSync(path.join(repo, weirdFile), 'base\n');
  fs.writeFileSync(path.join(repo, 'latin.dat'), Buffer.from('line1 caf\xe9\nline2\nline3\n', 'latin1'));
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'base');

  git(repo, 'checkout', '-qb', 'topic');
  fs.writeFileSync(path.join(repo, 'note.txt'), 'topic\n');
  fs.writeFileSync(path.join(repo, weirdFile), 'base\ntopic\n');
  fs.writeFileSync(path.join(repo, 'latin.dat'), Buffer.from('line1 caf\xe9 topic\nline2\nline3\n', 'latin1'));
  git(repo, 'commit', '-qam', 'topic');

  git(repo, 'checkout', '-q', 'main');
  fs.writeFileSync(path.join(repo, 'note.txt'), 'main\n');
  fs.writeFileSync(path.join(repo, weirdFile), 'base\nmain\n');
  fs.writeFileSync(path.join(repo, 'latin.dat'), Buffer.from('line1 caf\xe9\nline2\nline3 main\n', 'latin1'));
  git(repo, 'commit', '-qam', 'main');

  // Fake driver exits 2 for non-UTF-8 files (like weave-driver), triggering git merge-file fallback.
  const driver = path.join(root, 'fake-weave');
  fs.writeFileSync(driver, `#!/usr/bin/env node
const fs = require('node:fs');
const [base, ours, theirs, , filePath] = process.argv.slice(2);
if (filePath === '--help' || filePath === '--version') process.exit(0); // would silently lose changes without ./ prefix
if (filePath.endsWith('latin.dat')) process.exit(2);
const b = fs.readFileSync(base, 'utf8');
const o = fs.readFileSync(ours, 'utf8');
const t = fs.readFileSync(theirs, 'utf8');
if (o.startsWith(b) && t.startsWith(b)) {
  fs.writeFileSync(ours, b + o.slice(b.length) + t.slice(b.length));
  process.exit(0);
}
process.exit(1);
`, { mode: 0o755 });

  const w = weaveMergeArgs(driver, { stats: false });
  const r = await worktreeGit(repo, [...w.args, 'merge-tree', '--write-tree', '--merge-base=main~1', 'main', 'topic'], w.env);
  assert.equal(r.ok, false);
  assert.equal(fs.existsSync(evilMarker), false, 'repo merge.evil.driver must stay neutralized');
  assert.equal(fs.existsSync(path.join(repo, pwnName)), false, 'shell metacharacters in %P must not execute');

  // Now merge only latin.dat (no note.txt conflict): driver exits 2 -> git merge-file resolves disjoint Latin-1 edits cleanly.
  git(repo, 'checkout', '-q', 'topic');
  git(repo, 'checkout', 'main', '--', 'note.txt');
  git(repo, 'commit', '--amend', '--no-edit', '-q');
  const clean = await worktreeGit(repo, [...w.args, 'merge-tree', '--write-tree', '--merge-base=main~1', 'main', 'topic'], w.env);
  assert.equal(clean.ok, true, clean.stderr);
  const tree = clean.stdout.split('\n')[0]!.trim();
  const latinMerged = execFileSync('git', ['-C', repo, 'cat-file', 'blob', `${tree}:latin.dat`]);
  assert.equal(latinMerged.toString('latin1'), 'line1 caf\xe9 topic\nline2\nline3 main\n');
});

test('real weave-driver (when installed) merges TS functions, preserves non-UTF-8 disjoint merges, and never drops --help conflicts', { skip: IS_WINDOWS || !findWeaveDriver() }, async () => {
  const driver = findWeaveDriver()!;
  const { main, wt } = repoWithTwoFunctions();

  // Also add disjoint Latin-1 edits on both branches.
  fs.writeFileSync(path.join(main, 'latin.txt'), Buffer.from('a caf\xe9\nb\nc\n', 'latin1'));
  git(main, 'add', 'latin.txt');
  git(main, 'commit', '-qm', 'add latin');
  const baseWithLatin = git(main, 'rev-parse', 'HEAD');
  git(main, 'checkout', '-qb', 'thread/latin', baseWithLatin);
  fs.writeFileSync(path.join(main, 'latin.txt'), Buffer.from('a caf\xe9 one\nb\nc\n', 'latin1'));
  git(main, 'commit', '-qam', 'latin one');
  git(main, 'checkout', '-q', 'main');
  fs.writeFileSync(path.join(main, 'latin.txt'), Buffer.from('a caf\xe9\nb\nc two\n', 'latin1'));
  git(main, 'commit', '-qam', 'latin two');

  // 1. Disjoint Latin-1 edits merge cleanly through fallback.
  const w = weaveMergeArgs(driver, { stats: false });
  const latinRes = await worktreeGit(main, [...w.args, 'merge-tree', '--write-tree', `--merge-base=${baseWithLatin}`, 'main', 'thread/latin'], w.env);
  assert.equal(latinRes.ok, true, latinRes.stderr);
  const latinTree = latinRes.stdout.split('\n')[0]!.trim();
  assert.equal(execFileSync('git', ['-C', main, 'cat-file', 'blob', `${latinTree}:latin.txt`]).toString('latin1'), 'a caf\xe9 one\nb\nc two\n');

  // 2. Root-level file named `--help` edited incompatibly on both branches must conflict, never silently exit 0.
  fs.writeFileSync(path.join(main, '--help'), 'base\n');
  git(main, 'add', '--', '--help');
  git(main, 'commit', '-qm', 'add --help');
  const baseHelp = git(main, 'rev-parse', 'HEAD');
  git(main, 'checkout', '-qb', 'thread/help', baseHelp);
  fs.writeFileSync(path.join(main, '--help'), 'branch\n');
  git(main, 'commit', '-qam', 'help branch');
  git(main, 'checkout', '-q', 'main');
  fs.writeFileSync(path.join(main, '--help'), 'main\n');
  git(main, 'commit', '-qam', 'help main');
  const helpRes = await worktreeGit(main, [...w.args, 'merge-tree', '--write-tree', `--merge-base=${baseHelp}`, 'main', 'thread/help'], w.env);
  assert.equal(helpRes.ok, false, '--help conflict must not silently pass via weave-driver --help flag');

  // 3. Real TypeScript function additions land cleanly via tb land.
  const out: string[] = [];
  const err: string[] = [];
  const code = await land(
    { path: wt, branch: 'thread/one', mainCheckout: main },
    { out: (l) => out.push(l), err: (l) => err.push(l), mergeDriver: driver },
  );
  assert.equal(code, 0, err.join('\n'));
  const merged = fs.readFileSync(path.join(main, 'app.ts'), 'utf8');
  assert.match(merged, /function alpha/);
  assert.match(merged, /function beta/);
  assert.match(merged, /function gamma/);
});
