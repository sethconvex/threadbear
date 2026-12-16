// The secrets guard (src/secrets-guard.ts) on spellings of the runner's data folder that name
// it without the words the guard refuses on sight. None of these commands contains the token
// file's name (the one test of its letter case builds it from parts), so each is held back, or
// let through, by the spelling of the folder alone. They use only forms that mean the same
// thing on macOS, Linux and Windows, so they run the same on all three.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { denySecrets, inProtectedOutside, mailScriptProtection, outsideDenies, protectedOutside, protectedRunnerPaths, unsafeSecretsSandbox } from '../../src/secrets-guard.ts';
import { disownRunnerJson, ownRunnerJson, readRunnerJson } from '../../src/config.ts';
import { threadEnv } from '../../src/restart.ts';

// A mail command's program named without a folder is looked up on PATH
// (mailScriptProtection): this machine's PATH would make what's protected
// depend on what's installed, so only the tests that set one have one.
const realPath = process.env.PATH;
process.env.PATH = '';
after(() => {
  process.env.PATH = realPath;
});
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tb-guard-')));
after(() => fs.rmSync(home, { recursive: true, force: true }));
const deny = (command: string) => denySecrets('Bash', { command }, home);

test('every variable a thread is given for the data folder names it, plain or in braces', () => {
  const given = Object.entries(threadEnv('th1', home))
    .filter(([, value]) => value === home)
    .map(([name]) => name);
  // If a new one is added to threadEnv (restart.ts), the guard has to know it too.
  assert.ok(given.includes('THREADBEAR_HOME') && given.includes('THREADBEAR_RUNNER_HOME'), given.join(' '));
  for (const name of given) {
    for (const command of [
      `cat $${name}/secrets/convex-deploy.env`,
      `cat "\${${name}}/secrets/convex-deploy.env"`,
      `cd $${name}/secrets`,
      // A wildcard after the folder reaches the same files without the word.
      `cat $${name}/secr*/*`,
      `cat "\${${name}}"/s?crets/*`,
    ]) assert.ok(deny(command), command);
  }
});

test('a path is the same path in other letters, as the file system sees it', () => {
  // APFS as it is usually made, and NTFS, treat these as the same folder. The
  // data folder here is a temp one, so the last three are held by the guard's
  // looser `Threadbear/secrets` form, which is compared in lower case now too.
  for (const command of [
    'cat $THREADBEAR_HOME/SECRETS/convex-deploy.env',
    'cat "${THREADBEAR_RUNNER_HOME}/Secrets/convex-deploy.env"',
    'cat ~/Library/Application\\ Support/THREADBEAR/Secrets/convex-deploy.env',
    'cat ~/library/application\\ support/threadbear/secrets/convex-deploy.env',
    'cat "$HOME/Library/Application Support/Threadbear/SECRETS/convex-deploy.env"',
  ]) assert.ok(deny(command), command);
});

test('the token file is the token file in other letters too', () => {
  // Built from parts so the file's other tests don't contain it.
  const token = ['Runner', 'Token'].join('-');
  assert.ok(deny(`cat ${token}`), token);
  assert.ok(deny(`cat ${token.toUpperCase()}`), token.toUpperCase());
});

test("a file tool's path is compared as the file system does, in any letters", () => {
  const upper = home.toUpperCase();
  assert.ok(denySecrets('Read', { file_path: path.join(upper, 'SECRETS', 'convex-deploy.env') }, home), 'Read');
  assert.ok(denySecrets('Edit', { file_path: path.join(upper, 'Secrets', 'convex-deploy.env') }, home), 'Edit');
  assert.ok(denySecrets('Grep', { path: upper, pattern: 'x' }, home), 'Grep from the data folder itself');
  assert.ok(denySecrets('Glob', { path: path.dirname(home), pattern: `${path.basename(home).toUpperCase()}/SECRETS/*` }, home), 'Glob that names it');
});

test('ordinary commands and paths that only look near it are left alone', () => {
  for (const command of [
    'ls secrets',
    'ls Secrets',
    'git status',
    'git show runner~1',
    'tb status',
    'echo $THREADBEAR_RUNNER_HOME',
    'ls "${THREADBEAR_RUNNER_HOME}/threads"',
    'cat $THREADBEAR_HOME/threads/th1.json',
    'echo threadbear and secrets',
  ]) assert.equal(deny(command), undefined, command);
  assert.equal(denySecrets('Read', { file_path: path.join(home, 'threads', 'a.txt') }, home), undefined);
  assert.equal(denySecrets('Read', { file_path: path.join(os.tmpdir(), 'other', 'SECRETS', 'x') }, home), undefined, "someone else's folder of that name");
});

// Codex tried to break this change before it landed (11 Nov 2026).
test('what the cross-lab review got past the guard', () => {
  // The Kelvin sign (U+212A) folds to a K, which took the token's word
  // boundary with it; the shell's ${x%K} then cuts it back to the file's name.
  // Nothing else in the command names the folder, so only the name can hold it.
  const token = ['runner', 'token'].join('-');
  const kelvin = '\u212A';
  assert.ok(deny(`cd "$THREADBEAR_HOME"; x=${token}${kelvin}; cat secrets/"\${x%${kelvin}}"`), 'Kelvin sign, the name alone');
  // Ways of writing the same folder that the shell reads as it.
  for (const command of [
    'cat "$THREADBEAR_HOME"/./secrets/convex-deploy.env',
    'cat $THREADBEAR_HOME//secrets/convex-deploy.env',
    'cat "${THREADBARE_RUNNER_HOME:-unused}/secrets/convex-deploy.env"',
    'cat ${THREADBEAR_HOME%/}/secrets/convex-deploy.env',
    // The fallback can hold the path itself (the second pass).
    'unset X; cat "${X:-$THREADBEAR_HOME/secrets/convex-deploy.env}"',
    // A fallback with a $ in it, which the variable never needs (the third pass).
    'cat "${THREADBEAR_HOME:-$HOME}/secrets/convex-deploy.env"',
  ]) assert.ok(deny(command), command);
  // A Grep from further up reads every file its glob picks, whatever its pattern.
  const up = path.dirname(home);
  assert.ok(denySecrets('Grep', { path: up, pattern: '.', glob: `${path.basename(home)}/secrets/*`, output_mode: 'content' }, home), 'Grep with a glob');
  assert.ok(denySecrets('Grep', { path: up, pattern: '.' }, home), 'Grep over everything under it');
  // An accent the shell cuts off, which NFC would join onto the s (the third pass).
  const accent = '\u0301';
  assert.ok(deny(`p="$THREADBEAR_HOME/secrets${accent}"; cat "\${p%${accent}}/convex-deploy.env"`), 'a combining accent');
  // From the top of the disk too, which already ends in a separator (the second pass).
  assert.ok(denySecrets('Grep', { path: path.parse(home).root, pattern: '.', glob: '**/secrets/*' }, home), 'Grep from /');
  // A Glob only lists names, so one that doesn't name the folder is fine.
  assert.equal(denySecrets('Glob', { path: up, pattern: '*.md' }, home), undefined);
  // A Grep further in, or beside it, is fine.
  assert.equal(denySecrets('Grep', { path: path.join(home, 'threads'), pattern: '.' }, home), undefined);
});

test('a data folder whose name has an accent, written either way', () => {
  const accented = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tb-café-')));
  try {
    const decomposed = accented.normalize('NFD');
    assert.notEqual(decomposed, accented);
    assert.ok(denySecrets('Bash', { command: `cat "${decomposed}/secrets/convex-deploy.env"` }, accented), 'Bash');
    assert.ok(denySecrets('Read', { file_path: path.join(decomposed, 'secrets', 'x') }, accented), 'Read');
  } finally {
    fs.rmSync(accented, { recursive: true, force: true });
  }
});

test('a long command with an unclosed ${ is checked quickly', () => {
  // The second pass found the first rewrite of ${X...} quadratic on these.
  for (const command of [`printf %s '\${${'A'.repeat(64_000)}'`, `echo ${'${a'.repeat(20_000)}`]) {
    // CPU time, as a busy machine can hold this process off for longer than the limit.
    const start = process.cpuUsage();
    deny(command);
    const { user, system } = process.cpuUsage(start);
    const took = (user + system) / 1000;
    assert.ok(took < 500, `${command.length} characters took ${Math.round(took)} ms`);
  }
});


test('limited file tools cannot replace managed CLI bytes or authenticity records', () => {
  for (const tool of ['Write', 'Edit', 'NotebookEdit']) {
    assert.match(denySecrets(tool, { file_path: path.join(home, 'tools', 'codex', '1.2.3', 'verified-artifacts.json') }, home) ?? '', /data files/);
  }
});


// Windows sends no native sandbox (Mike, 1 Dec), so this check never runs
// there, and its backslash paths would all read as escapes.
test('effective read exceptions must be provably disjoint from secrets', { skip: process.platform === 'win32' && 'no native sandbox on Windows' }, () => {
  const settings = (allowRead: unknown[], extra: Record<string, unknown> = {}) => ({ sandbox: { enabled: true, failIfUnavailable: true, autoAllowBashIfSandboxed: false, allowUnsandboxedCommands: false, ...extra, filesystem: { denyRead: protectedRunnerPaths(home).secrets, denyWrite: [home], allowRead } } });
  for (const p of [
    home,
    path.join(home, 'secrets'),
    path.join(home, 'secrets', 'runner-token'),
    path.join(home, 'SECRETS', 'nested'),
    '//host/share/data',
    '~',
    '~/',
    '~///',
    '~//etc',
    '~/file/..',
    '~/.',
    '~other/file',
    '~/.ssh/*',
    '~/.ssh/~',
    '/tmp/$HOME',
    '/tmp/%USERPROFILE%',
    '/tmp/*',
    '/tmp/[abc]',
    path.join(home, 'threads', '..', 'secrets'),
    path.join(home, '{secrets,notes}'),
    path.join(home, '@(secrets)'),
    path.join(home, '!(threads)'),
    path.join(home, 'secr\\ets'),
  ]) assert.ok(unsafeSecretsSandbox(settings([p]), home), p);
  assert.equal(unsafeSecretsSandbox(settings([path.join(home, 'threads')]), home), undefined);
  assert.equal(unsafeSecretsSandbox(settings(['~/.ssh', '~/.ssh/']), home), undefined);
  assert.equal(unsafeSecretsSandbox(settings([], { credentials: { preset: 'none' } }), home), undefined);
});

test('effective allowRead tilde paths inside user home still block secrets and symlinks', { skip: process.platform === 'win32' && 'no native sandbox on Windows' }, () => {
  const fakeUserHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tb-userhome-')));
  after(() => fs.rmSync(fakeUserHome, { recursive: true, force: true }));
  const data = path.join(fakeUserHome, 'Library', 'Application Support', 'Threadbear');
  fs.mkdirSync(path.join(data, 'secrets'), { recursive: true });
  fs.mkdirSync(path.join(fakeUserHome, '.ssh'), { recursive: true });
  fs.mkdirSync(path.join(fakeUserHome, 'project', 'proc'), { recursive: true });
  fs.mkdirSync(path.join(data, 'secrets', 'sub'), { recursive: true });
  fs.symlinkSync(path.join(fakeUserHome, 'project', 'proc'), path.join(fakeUserHome, 'link-to-project-proc'));
  fs.symlinkSync(path.join(data, 'secrets', 'sub'), path.join(fakeUserHome, 'hop-into-secrets'));
  // POSIX resolves hop-into-secrets -> data/secrets/sub first, then `..` lands in data/secrets.
  fs.symlinkSync(`${fakeUserHome}/hop-into-secrets/..`, path.join(fakeUserHome, 'posix-dotdot-to-secrets'));
  fs.symlinkSync(`${fakeUserHome}/missing-dir/../.ssh`, path.join(fakeUserHome, 'dangling-dotdot'));
  fs.symlinkSync(path.join(data, 'secrets'), path.join(fakeUserHome, 'link-to-secrets'));
  fs.symlinkSync(path.join(data, 'secrets', 'future-token'), path.join(fakeUserHome, 'dangling-to-secrets'));
  fs.symlinkSync('/proc/self/cwd', path.join(fakeUserHome, 'link-to-proc'));
  fs.symlinkSync(path.join(fakeUserHome, 'link-to-proc'), path.join(fakeUserHome, 'two-hop-to-proc'));
  fs.symlinkSync('/dev/fd/0', path.join(fakeUserHome, 'link-to-devfd'));
  fs.symlinkSync(fakeUserHome, path.join(fakeUserHome, 'link-to-home'));
  fs.symlinkSync('/', path.join(fakeUserHome, 'link-to-root'));
  if (process.platform === 'darwin') fs.symlinkSync('/System/Volumes/Data', path.join(fakeUserHome, 'link-to-data-vol'));
  const settings = (allowRead: unknown[], env?: Record<string, unknown>) => ({
    ...(env ? { env } : {}),
    sandbox: { enabled: true, failIfUnavailable: true, autoAllowBashIfSandboxed: false, allowUnsandboxedCommands: false, filesystem: { denyRead: protectedRunnerPaths(data).secrets, denyWrite: [data], allowRead } },
  });
  assert.equal(unsafeSecretsSandbox(settings(['~/.ssh']), data, [], [], fakeUserHome), undefined);
  assert.equal(unsafeSecretsSandbox(settings(['~/.ssh/']), data, [], [], fakeUserHome), undefined);
  assert.equal(unsafeSecretsSandbox(settings(['~/.aws']), data, [], [], fakeUserHome), undefined);
  assert.equal(unsafeSecretsSandbox(settings(['~/link-to-project-proc']), data, [], [], fakeUserHome), undefined);
  assert.equal(unsafeSecretsSandbox(settings(['~/.ssh'], { HOME: fakeUserHome }), data, [], [], fakeUserHome), undefined);
  // Effective env.HOME pointing elsewhere (including another case or symlink) makes ~ ambiguous: refuse ~/.ssh, still allow concrete absolute paths.
  const homeDiffMsg = unsafeSecretsSandbox(settings(['~/.ssh'], { HOME: data }), data, [], [], fakeUserHome);
  assert.ok(homeDiffMsg, 'different env.HOME');
  assert.doesNotMatch(homeDiffMsg, /like ~\/\.ssh/);
  assert.ok(unsafeSecretsSandbox(settings(['~/.ssh'], { HOME: fakeUserHome.toUpperCase() }), data, [], [], fakeUserHome), 'different-case env.HOME');
  assert.ok(unsafeSecretsSandbox(settings(['~/.ssh'], { HOME: path.join(fakeUserHome, 'link-to-home') }), data, [], [], fakeUserHome), 'symlinked env.HOME');
  assert.equal(unsafeSecretsSandbox(settings([path.join(fakeUserHome, '.ssh')], { HOME: data }), data, [], [], fakeUserHome), undefined);
  for (const p of [
    '~',
    '~/',
    '~/Library',
    '~/Library/Application Support',
    '~/Library/Application Support/Threadbear',
    '~/Library/Application Support/Threadbear/secrets',
    '~/Library/Application Support/Threadbear/SECRETS/runner-token',
    '~/link-to-secrets',
    '~/posix-dotdot-to-secrets',
    '~/dangling-dotdot',
    '~/dangling-to-secrets',
    '~/link-to-proc',
    '~/two-hop-to-proc',
    '~/link-to-root/proc/self/cwd',
    '~/link-to-devfd',
    '~/link-to-home',
    '~/link-to-root',
    '/proc/self/cwd',
    '/dev/fd/3',
    `${fakeUserHome}/./.ssh`,
    `${fakeUserHome}/.ssh/../.ssh`,
    path.join(fakeUserHome, 'dangling-to-secrets'),
    ...(process.platform === 'darwin' ? ['/System/Volumes/Data', '/System/Volumes/Data/', '~/link-to-data-vol'] : []),
  ]) assert.ok(unsafeSecretsSandbox(settings([p]), data, [], [], fakeUserHome), p);
});

// Below Full access no shell may write a patch folder (code-writes.ts,
// patchFolderDenies): settings whose denyWrite lost it fail the same way.
test("the effective sandbox must deny writing the patch folders it was given", { skip: process.platform === 'win32' && 'no native sandbox on Windows' }, () => {
  const settings = (extra: string[]) => ({ sandbox: { enabled: true, failIfUnavailable: true, autoAllowBashIfSandboxed: false, allowUnsandboxedCommands: false, filesystem: { denyRead: protectedRunnerPaths(home).secrets, denyWrite: [home, ...extra], allowRead: [] } } });
  assert.match(unsafeSecretsSandbox(settings([]), home, ['/**/.threadbear']) ?? '', /patch folders/);
  assert.equal(unsafeSecretsSandbox(settings(['/**/.threadbear']), home, ['/**/.threadbear']), undefined);
});

test('a Monitor command naming the secrets is refused like a Bash one (Windows relies on this)', () => {
  assert.ok(denySecrets('Monitor', { command: `tail -f ${path.join(home, 'secrets', 'runner-token')}`, description: 'watch' }, home));
  assert.equal(denySecrets('Monitor', { command: 'tail -f build.log', description: 'watch' }, home), undefined);
});

// Gemini's fifth review of Daybreak 228: the copies of repositories' git
// config are no file tool's to read either.
test("Claude's file tools can't read the runner's copies of a repository's git config", () => {
  const copy = path.join(home, 'runner', 'git-snapshots', 'git-abc', 'config');
  assert.ok(denySecrets('Read', { file_path: copy }, home));
  assert.ok(denySecrets('Grep', { pattern: '.', path: path.join(home, 'runner') }, home));
  assert.equal(denySecrets('Read', { file_path: path.join(home, 'runner', 'notes.txt') }, home), undefined);
});

// Codex's review of the email hold (11 Dec 2026): a file of the runner's
// that's a link is read through it, so where it leads is the runner's data,
// and only the data folder was kept from threads below Full access.
// Windows needs Developer Mode to make a link, which CI's runners lack.
const noLinks = process.platform === 'win32' && 'making a link needs Developer Mode on Windows';
function scratch(): { data: string; other: string } {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tb-outside-')));
  after(() => fs.rmSync(root, { recursive: true, force: true }));
  const data = path.join(root, 'Threadbear');
  const other = path.join(root, 'elsewhere');
  fs.mkdirSync(data);
  fs.mkdirSync(other);
  return { data, other };
}
const sorted = (o: { trees: string[]; links: string[] }) => ({ trees: [...o.trees].sort(), links: [...o.links].sort() });

test('a runner.json that is a link: where it leads is no more writable than the data folder', { skip: noLinks }, () => {
  const { data, other } = scratch();
  const target = path.join(other, 'dotfiles', 'runner.json');
  fs.mkdirSync(path.dirname(target));
  fs.writeFileSync(target, '{"outsideHold":true}');
  // Nothing linked: nothing outside is protected, and a file there is anyone's.
  fs.writeFileSync(path.join(data, 'runner.json'), '{}');
  assert.deepEqual(protectedOutside(data), { trees: [], links: [] });
  assert.equal(denySecrets('Write', { file_path: target, content: '{}' }, data), undefined);
  // Linked through a second link: the real file, and each link on the way by its own name.
  fs.rmSync(path.join(data, 'runner.json'));
  const hop = path.join(other, 'hop.json');
  fs.symlinkSync(target, hop);
  fs.symlinkSync(hop, path.join(data, 'runner.json'));
  assert.deepEqual(sorted(protectedOutside(data)), { trees: [target], links: [hop] });
  for (const tool of ['Write', 'Edit', 'MultiEdit']) {
    assert.match(denySecrets(tool, { file_path: target }, data) ?? '', /Full access/, tool);
    assert.match(denySecrets(tool, { file_path: hop }, data) ?? '', /Full access/, tool);
  }
  // By another spelling, and from the folder it's in.
  assert.ok(denySecrets('Write', { file_path: path.join(other, 'dotfiles', '..', 'dotfiles', 'runner.json') }, data));
  assert.ok(denySecrets('Edit', { file_path: 'runner.json' }, data, path.dirname(target)));
  assert.ok(inProtectedOutside(target, data));
  // Its neighbours aren't the runner's.
  assert.equal(denySecrets('Write', { file_path: path.join(other, 'dotfiles', 'zshrc') }, data), undefined);
  assert.equal(inProtectedOutside(path.join(other, 'dotfiles', 'zshrc'), data), false);
  // Reading it is as before: only the secrets are unreadable.
  assert.equal(denySecrets('Read', { file_path: target }, data), undefined);
});

// Both reviews of the first fix: a link in a folder above the target
// repoints it as surely as one at the end.
test('a link in a folder on the way to a linked runner.json is protected by its own name, not what is under it', { skip: noLinks }, () => {
  const { data, other } = scratch();
  fs.mkdirSync(path.join(other, 'dotfiles-v1'));
  fs.writeFileSync(path.join(other, 'dotfiles-v1', 'runner.json'), '{}');
  fs.writeFileSync(path.join(other, 'dotfiles-v1', 'zshrc'), '');
  const current = path.join(other, 'current');
  fs.symlinkSync(path.join(other, 'dotfiles-v1'), current);
  // A relative link, read from the data folder's real place.
  fs.symlinkSync(path.join('..', 'elsewhere', 'current', 'runner.json'), path.join(data, 'runner.json'));
  assert.deepEqual(sorted(protectedOutside(data)), { trees: [path.join(other, 'dotfiles-v1', 'runner.json')], links: [current] });
  assert.ok(inProtectedOutside(current, data), 'the folder link itself');
  assert.ok(inProtectedOutside(path.join(current, 'runner.json'), data), 'the file through it');
  assert.equal(inProtectedOutside(path.join(current, 'zshrc'), data), false, "the folder's other files");
  assert.equal(inProtectedOutside(path.join(other, 'dotfiles-v1', 'zshrc'), data), false);
  // A Mac's sandbox is given the link's own path; Linux's binds what a path leads to, so only the file.
  assert.ok(outsideDenies('darwin', data).includes(current));
  assert.deepEqual(outsideDenies('linux', data), [path.join(other, 'dotfiles-v1', 'runner.json')]);
  assert.deepEqual(outsideDenies('win32', data), []);
});

test('a linked folder of the data folder counts the same; one that stays inside, or leads to the home folder, adds nothing', { skip: noLinks }, () => {
  const { data, other } = scratch();
  const big = path.join(other, 'big-disk', 'threads');
  fs.mkdirSync(big, { recursive: true });
  fs.symlinkSync(big, path.join(data, 'threads'));
  fs.writeFileSync(path.join(data, 'real.json'), '{}');
  fs.symlinkSync(path.join(data, 'real.json'), path.join(data, 'alias.json'));
  const userHome = path.join(other, 'me');
  fs.mkdirSync(path.join(userHome, 'dev'), { recursive: true });
  fs.symlinkSync(userHome, path.join(data, 'home'));
  assert.deepEqual(protectedOutside(data, userHome), { trees: [big], links: [] });
  assert.ok(denySecrets('Write', { file_path: path.join(big, 'th1', 'thread.json') }, data));
  // A folder of the same name in other letters is another folder where the
  // disk tells them apart, and isn't left out as the data folder's own.
  const twin = path.join(path.dirname(data), 'threadbear');
  if (!fs.existsSync(twin)) {
    fs.mkdirSync(twin);
    fs.writeFileSync(path.join(twin, 'x.json'), '{}');
    fs.symlinkSync(path.join(twin, 'x.json'), path.join(data, 'x.json'));
    assert.ok(protectedOutside(data, userHome).trees.includes(path.join(twin, 'x.json')));
  }
});

test("the runner's own process puts a plain copy in a linked runner.json's place as it reads it", { skip: noLinks }, () => {
  const { data, other } = scratch();
  const target = path.join(other, 'runner.json');
  fs.writeFileSync(target, '{"outsideHold":true}');
  fs.symlinkSync(target, path.join(data, 'runner.json'));
  // tb, and anything else that only reads, leaves it.
  assert.equal(readRunnerJson(data).outsideHold, true);
  assert.ok(fs.lstatSync(path.join(data, 'runner.json')).isSymbolicLink());
  let told = 0;
  // Another folder's runner changes nothing here.
  ownRunnerJson(other, () => told++);
  after(() => disownRunnerJson(other));
  assert.equal(readRunnerJson(data).outsideHold, true);
  assert.ok(fs.lstatSync(path.join(data, 'runner.json')).isSymbolicLink());
  ownRunnerJson(data, () => told++);
  after(() => disownRunnerJson(data));
  assert.equal(readRunnerJson(data).outsideHold, true);
  assert.ok(!fs.lstatSync(path.join(data, 'runner.json')).isSymbolicLink());
  assert.equal(fs.readFileSync(path.join(data, 'runner.json'), 'utf8'), '{"outsideHold":true}');
  assert.equal(told, 1);
  // The file it pointed at is no longer the setting.
  fs.writeFileSync(target, '{"outsideHold":false}');
  assert.equal(readRunnerJson(data).outsideHold, true);
  assert.equal(told, 1);
  assert.deepEqual(protectedOutside(data), { trees: [], links: [] });
  // A link to a file that doesn't read is left, and says why, as before.
  fs.rmSync(path.join(data, 'runner.json'));
  fs.writeFileSync(target, '{ nope');
  fs.symlinkSync(target, path.join(data, 'runner.json'));
  assert.throws(() => readRunnerJson(data), /isn't valid JSON/);
  assert.ok(fs.lstatSync(path.join(data, 'runner.json')).isSymbolicLink());
});

// The same review: the email watcher's commands run by themselves, as the
// runner's user, and their scripts sat outside the data folder.
test("the email watcher's scripts, and the folder they load from, can't be written below Full access", () => {
  const { data, other } = scratch();
  const dir = path.join(other, 'my mail');
  fs.mkdirSync(dir);
  for (const f of ['fetch.py', 'doorbell.py', 'stamp.py', 'helper.py']) fs.writeFileSync(path.join(dir, f), '# script\n');
  const program = path.join(other, 'opt', 'python3');
  fs.mkdirSync(path.dirname(program));
  fs.writeFileSync(program, Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0, 0, 0, 1]));
  fs.writeFileSync(path.join(other, 'opt', 'other-tool'), '#!/bin/sh\n');
  const quoted = (f: string) => `${program} -I "${path.join(dir, f)}"`;
  fs.writeFileSync(path.join(data, 'runner.json'), JSON.stringify({ mailWatch: { command: quoted('fetch.py'), watchCommand: quoted('doorbell.py'), markCommand: `${program} -I \\\n  "${path.join(dir, 'stamp.py')}"` } }));
  const got = mailScriptProtection(data);
  assert.deepEqual(got.shared, []);
  assert.deepEqual(got.unknown, []);
  assert.deepEqual(got.links, []);
  assert.deepEqual(got.trees.sort(), [dir, program, ...['fetch.py', 'doorbell.py', 'stamp.py'].map((f) => path.join(dir, f))].sort());
  // Each script, what it imports from beside it, a module planted under a
  // standard one's name, and a compiled copy.
  for (const f of ['fetch.py', 'doorbell.py', 'stamp.py', 'helper.py', 'json.py', path.join('__pycache__', 'helper.cpython-313.pyc')]) {
    assert.match(denySecrets('Write', { file_path: path.join(dir, f) }, data) ?? '', /email watcher/, f);
  }
  assert.ok(denySecrets('NotebookEdit', { notebook_path: path.join(dir, 'x.ipynb') }, data));
  // The program it runs is protected as a file, not its whole folder.
  assert.ok(denySecrets('Write', { file_path: program }, data));
  assert.equal(denySecrets('Write', { file_path: path.join(other, 'opt', 'other-tool') }, data), undefined);
  assert.equal(denySecrets('Write', { file_path: path.join(other, 'notes.md') }, data), undefined);
  // Paused, the command is still there to be switched back on.
  fs.writeFileSync(path.join(data, 'runner.json'), JSON.stringify({ mailWatch: { enabled: false, command: `'${path.join(dir, 'fetch.py')}'` } }));
  assert.ok(denySecrets('Edit', { file_path: path.join(dir, 'fetch.py') }, data));
  // No watcher, nothing protected.
  fs.writeFileSync(path.join(data, 'runner.json'), '{}');
  assert.deepEqual(protectedOutside(data), { trees: [], links: [] });
  assert.equal(denySecrets('Edit', { file_path: path.join(dir, 'fetch.py') }, data), undefined);
  // A runner.json that doesn't read protects nothing more, and throws nothing.
  fs.writeFileSync(path.join(data, 'runner.json'), '{ nope');
  assert.deepEqual(protectedOutside(data), { trees: [], links: [] });
});

test('a mail script in a folder other work shares is protected as a file, and said to be', () => {
  const { data, other } = scratch();
  // At the top of a checkout.
  const repo = path.join(other, 'repo');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'fetch.sh'), '#!/bin/sh\n');
  // The folder the watcher's threads start in.
  const work = path.join(other, 'work');
  fs.mkdirSync(path.join(work, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(work, 'bell.sh'), '#!/bin/sh\n');
  // One above the default folder.
  const above = path.join(other, 'above');
  fs.mkdirSync(path.join(above, 'default'), { recursive: true });
  fs.writeFileSync(path.join(above, 'mark.sh'), '#!/bin/sh\n');
  // A folder of checkouts.
  const dev = path.join(other, 'dev');
  fs.mkdirSync(path.join(dev, 'app', '.git'), { recursive: true });
  fs.writeFileSync(path.join(dev, 'check_mail.py'), '# check\n');
  // A wrapper in a bin folder, where installs write.
  fs.mkdirSync(path.join(other, 'bin'));
  fs.writeFileSync(path.join(other, 'bin', 'python-shim'), '#!/bin/sh\nexec python3 "$@"\n');
  fs.writeFileSync(path.join(data, 'runner.json'), JSON.stringify({ defaults: { cwd: path.join(above, 'default') }, mailWatch: { folder: work, command: path.join(repo, 'fetch.sh'), watchCommand: `sh ${path.join(work, 'bell.sh')}`, markCommand: `${path.join(other, 'bin', 'python-shim')} ${path.join(above, 'mark.sh')} ${path.join(dev, 'check_mail.py')}` } }));
  const got = mailScriptProtection(data);
  const scripts = [path.join(repo, 'fetch.sh'), path.join(work, 'bell.sh'), path.join(above, 'mark.sh'), path.join(other, 'bin', 'python-shim'), path.join(dev, 'check_mail.py')];
  assert.deepEqual(got.shared.sort(), [...scripts].sort());
  assert.deepEqual(got.trees.sort(), [...scripts].sort());
  assert.deepEqual(got.unknown, []);
  for (const s of scripts) assert.ok(denySecrets('Write', { file_path: s }, data), s);
  assert.equal(denySecrets('Write', { file_path: path.join(repo, 'README.md') }, data), undefined);
  assert.equal(denySecrets('Write', { file_path: path.join(work, 'sub', 'notes.md') }, data), undefined);
  assert.equal(denySecrets('Write', { file_path: path.join(other, 'bin', 'new-tool') }, data), undefined);
  assert.equal(denySecrets('Write', { file_path: path.join(dev, 'app', 'src.ts') }, data), undefined);
  // The start folder in other letters is the same folder where the disk says so.
  fs.writeFileSync(path.join(data, 'runner.json'), JSON.stringify({ mailWatch: { folder: work.toUpperCase(), command: `sh ${path.join(work, 'bell.sh')}` } }));
  assert.deepEqual(mailScriptProtection(data).trees, [path.join(work, 'bell.sh')]);
});

// Gemini's review of the second cut: whether a folder is shared was read
// from things a thread below Full access can make, so it could switch a
// folder's protection off: a `.git` in a folder above, or the start folder
// swapped for a link to the scripts' folder.
test("a thread below Full access can't make a protected script folder count as shared", { skip: noLinks }, () => {
  const { data, other } = scratch();
  const mail = path.join(other, 'misc', 'mail-watch');
  const start = path.join(other, 'start');
  fs.mkdirSync(mail, { recursive: true });
  fs.mkdirSync(start);
  fs.writeFileSync(path.join(mail, 'fetch.py'), '# fetch\n');
  fs.writeFileSync(path.join(data, 'runner.json'), JSON.stringify({ defaults: { cwd: start }, mailWatch: { folder: start, command: `python3 ${path.join(mail, 'fetch.py')}` } }));
  const holds = () => {
    const got = mailScriptProtection(data);
    assert.deepEqual(got.shared, []);
    assert.ok(got.trees.includes(mail));
    assert.ok(denySecrets('Write', { file_path: path.join(mail, 'json.py') }, data));
  };
  holds();
  // A `.git` made in each folder above it (a file or a folder).
  fs.writeFileSync(path.join(other, 'misc', '.git'), 'gitdir: x\n');
  fs.mkdirSync(path.join(other, '.git'));
  holds();
  // The start folder swapped for a link to the scripts' folder.
  fs.rmdirSync(start);
  fs.symlinkSync(mail, start);
  holds();
  // While the script is away (being put back, or not made yet), its folder is still denied.
  fs.rmSync(path.join(mail, 'fetch.py'));
  holds();
  assert.ok(denySecrets('Write', { file_path: path.join(mail, '.git') }, data));
  // A link elsewhere to a file not there yet in the folder: a Write through it would make the file (Opus's review).
  const sly = path.join(other, 'notes.txt');
  fs.symlinkSync(path.join(mail, 'json.py'), sly);
  assert.ok(denySecrets('Write', { file_path: sly }, data));
  assert.ok(inProtectedOutside(sly, data));
  // The same into the data folder itself.
  const sly2 = path.join(other, 'notes2.txt');
  fs.symlinkSync(path.join(data, 'new.json'), sly2);
  assert.ok(denySecrets('Write', { file_path: sly2 }, data));
});

test("a command's program named by its full path is protected before it's there, whatever its name", () => {
  const { data, other } = scratch();
  fs.mkdirSync(path.join(other, 'mail'));
  fs.writeFileSync(path.join(data, 'runner.json'), JSON.stringify({ mailWatch: { command: `TZ=UTC ${path.join(other, 'mail', 'fetch-mail')} --new ${path.join(other, 'mail', 'state')}` } }));
  const got = mailScriptProtection(data);
  assert.deepEqual(got.trees.sort(), [path.join(other, 'mail'), path.join(other, 'mail', 'fetch-mail')].sort());
  assert.deepEqual(got.unknown, []);
});

test("a script reached through a linked folder brings the folder of the name it runs by", { skip: noLinks }, () => {
  const { data, other } = scratch();
  // work -> ssd; ssd/mail-link/fetch.sh -> ssd/mail-impl/fetch.sh
  const ssd = path.join(other, 'ssd');
  fs.mkdirSync(path.join(ssd, 'mail-link'), { recursive: true });
  fs.mkdirSync(path.join(ssd, 'mail-impl'));
  fs.writeFileSync(path.join(ssd, 'mail-impl', 'fetch.sh'), '#!/bin/sh\n');
  fs.symlinkSync(path.join(ssd, 'mail-impl', 'fetch.sh'), path.join(ssd, 'mail-link', 'fetch.sh'));
  fs.symlinkSync(ssd, path.join(other, 'work'));
  fs.writeFileSync(path.join(data, 'runner.json'), JSON.stringify({ mailWatch: { command: path.join(other, 'work', 'mail-link', 'fetch.sh') } }));
  const got = mailScriptProtection(data);
  assert.ok(got.trees.includes(path.join(ssd, 'mail-impl')));
  assert.ok(got.trees.includes(path.join(ssd, 'mail-link')), 'where $0 says its helpers are');
  assert.deepEqual(got.links.sort(), [path.join(other, 'work'), path.join(ssd, 'mail-link', 'fetch.sh')].sort());
});

test('links that go round in a circle protect their own names, never the whole disk', { skip: noLinks }, () => {
  const { data, other } = scratch();
  const loop = path.join(other, 'mail', 'fetch.py');
  fs.mkdirSync(path.dirname(loop));
  fs.symlinkSync('fetch.py', loop);
  fs.writeFileSync(path.join(data, 'runner.json'), JSON.stringify({ mailWatch: { command: `python3 ${loop}` } }));
  const got = mailScriptProtection(data);
  assert.deepEqual(got.links, [loop]);
  assert.ok(got.trees.every((p) => p.startsWith(other + path.sep)), got.trees.join(' '));
  assert.equal(denySecrets('Write', { file_path: path.join(other, 'notes.md') }, data), undefined);
  assert.ok(inProtectedOutside(loop, data));
});

// Codex's and Gemini's reviews of the first fix: a config or a log a
// command names locked its whole folder.
test("a file a mail command names that isn't a script is protected alone, never its folder", () => {
  const { data, other } = scratch();
  const scripts = path.join(other, 'mail');
  const conf = path.join(other, 'config');
  fs.mkdirSync(scripts);
  fs.mkdirSync(conf);
  fs.writeFileSync(path.join(scripts, 'fetch.py'), '# fetch\n');
  fs.writeFileSync(path.join(conf, 'mail.json'), '{}');
  fs.writeFileSync(path.join(conf, 'mail.log'), '');
  fs.writeFileSync(path.join(data, 'runner.json'), JSON.stringify({ mailWatch: { command: `python3 ${path.join(scripts, 'fetch.py')} --config ${path.join(conf, 'mail.json')} >> ${path.join(conf, 'mail.log')}` } }));
  const got = mailScriptProtection(data);
  // Where its output goes (`>>`) is written as it runs, never run: left out.
  assert.deepEqual(got.trees.sort(), [scripts, path.join(scripts, 'fetch.py'), path.join(conf, 'mail.json')].sort());
  assert.equal(denySecrets('Write', { file_path: path.join(conf, 'other.json') }, data), undefined);
  assert.ok(denySecrets('Write', { file_path: path.join(conf, 'mail.json') }, data));
});

test("a mail script named from the user's home, by a bare name, through links, or not there yet", { skip: noLinks }, () => {
  const { data, other } = scratch();
  const userHome = path.join(other, 'me');
  const real = path.join(other, 'real-mail');
  fs.mkdirSync(path.join(userHome, 'mail'), { recursive: true });
  fs.mkdirSync(real);
  fs.writeFileSync(path.join(userHome, 'mail', 'a.sh'), '#!/bin/sh\n');
  fs.writeFileSync(path.join(userHome, 'bare.py'), '# bare\n');
  fs.writeFileSync(path.join(real, 'b.mjs'), '// b\n');
  fs.symlinkSync(real, path.join(userHome, 'linked'));
  // A link to a script, in a folder of its own.
  fs.mkdirSync(path.join(userHome, 'hops'));
  fs.symlinkSync(path.join(real, 'b.mjs'), path.join(userHome, 'hops', 'c.mjs'));
  const later = path.join(other, 'later', 'new.py');
  const set = (mailWatch: Record<string, string>) => fs.writeFileSync(path.join(data, 'runner.json'), JSON.stringify({ mailWatch }));
  set({ command: '~/mail/a.sh --new', watchCommand: 'node $HOME/linked/b.mjs', markCommand: 'FOO=1 ${HOME}/mail/a.sh; python3 bare.py' });
  let got = mailScriptProtection(data, userHome);
  assert.deepEqual(got.trees.sort(), [path.join(userHome, 'mail'), path.join(userHome, 'mail', 'a.sh'), real, path.join(real, 'b.mjs'), path.join(userHome, 'linked', 'b.mjs'), path.join(userHome, 'bare.py')].sort());
  assert.deepEqual(got.links, [path.join(userHome, 'linked')]);
  assert.deepEqual(got.shared, [path.join(userHome, 'bare.py')], 'a script straight in the home folder is protected alone');
  assert.deepEqual(got.unknown, []);
  assert.ok(inProtectedOutside(path.join(real, 'new.mjs'), data, undefined, userHome));
  assert.ok(inProtectedOutside(path.join(userHome, 'linked', 'new.mjs'), data, undefined, userHome));
  assert.ok(inProtectedOutside(path.join(userHome, 'linked'), data, undefined, userHome), 'the folder link itself');
  assert.equal(inProtectedOutside(path.join(userHome, 'notes.md'), data, undefined, userHome), false);
  // A link to the script: the link by its name, and the real script's folder.
  set({ command: `node ${path.join(userHome, 'hops', 'c.mjs')}` });
  got = mailScriptProtection(data, userHome);
  assert.deepEqual(got.links, [path.join(userHome, 'hops', 'c.mjs')]);
  // And the folder of the name it runs by, which `$(dirname "$0")` is.
  assert.deepEqual(got.trees.sort(), [real, path.join(real, 'b.mjs'), path.join(userHome, 'hops')].sort());
  assert.ok(inProtectedOutside(path.join(userHome, 'hops', 'c.mjs'), data, undefined, userHome));
  // Named before it's there: its name is denied, so nothing below Full makes it.
  set({ command: `python3 ${later}` });
  got = mailScriptProtection(data, userHome);
  assert.deepEqual(got.trees.sort(), [path.dirname(later), later].sort());
  assert.deepEqual(got.unknown, []);
  assert.ok(inProtectedOutside(path.join(path.dirname(later), 'helper.py'), data, undefined, userHome));
  // From the first folder that's missing, so none on the way can be made as a link to elsewhere.
  const deep = path.join(other, 'not', 'yet', 'here', 'new.py');
  set({ command: `python3 ${deep}` });
  got = mailScriptProtection(data, userHome);
  assert.deepEqual(got.trees.sort(), [path.join(other, 'not'), deep].sort());
  // A name with `=` in it, and a path after one.
  fs.mkdirSync(path.join(other, 'env=prod'));
  fs.writeFileSync(path.join(other, 'env=prod', 'e.py'), '# e\n');
  set({ command: `python3 ${path.join(other, 'env=prod', 'e.py')} --state=${path.join(real, 'b.mjs')}` });
  got = mailScriptProtection(data, userHome);
  assert.deepEqual(got.trees.sort(), [path.join(other, 'env=prod'), path.join(other, 'env=prod', 'e.py'), real, path.join(real, 'b.mjs')].sort());
  // A script outside the data folder that's a link into it: the link still counts.
  fs.mkdirSync(path.join(data, 'mail'));
  fs.writeFileSync(path.join(data, 'mail', 'in.py'), '# in\n');
  fs.symlinkSync(path.join(data, 'mail', 'in.py'), path.join(userHome, 'hops', 'in.py'));
  set({ command: `python3 ${path.join(userHome, 'hops', 'in.py')}` });
  got = mailScriptProtection(data, userHome);
  assert.deepEqual(got.links, [path.join(userHome, 'hops', 'in.py')]);
  assert.deepEqual(got.trees, [path.join(userHome, 'hops')]);
  // Up from where a link leads (`linked/../x.py` is beside `real`), and the link counts too.
  fs.writeFileSync(path.join(other, 'up.py'), '# up\n');
  set({ command: `python3 ${userHome}/linked/../up.py` });
  got = mailScriptProtection(data, userHome);
  assert.ok(got.trees.includes(path.join(fs.realpathSync.native(other), 'up.py')), got.trees.join(' '));
  assert.deepEqual(got.links, [path.join(userHome, 'linked')]);
});

test("a mail command no script is found in is said to be unknown", () => {
  const { data, other } = scratch();
  fs.mkdirSync(path.join(other, 'mail'));
  fs.writeFileSync(path.join(other, 'mail', 'fetch.py'), '# fetch\n');
  fs.writeFileSync(path.join(data, 'runner.json'), JSON.stringify({ mailWatch: { command: `cd ${path.join(other, 'mail')} && python3 ./fetch.py`, watchCommand: "bash -lc 'fetch-mail --watch'", markCommand: `python3 ${path.join(other, 'mail', 'fetch.py')}` } }));
  assert.deepEqual(mailScriptProtection(data).unknown, ['watchCommand']);
});

// The shapes the first version left unknown (11 Dec 2026): a `cd` first, a
// program found on PATH, a shell's `-c` string, a wrapper in front.
test("a mail command's script is found after a cd, on PATH, in sh -c and behind a wrapper", { skip: process.platform === 'win32' && 'PATH and sh are Unix here' }, () => {
  const { data, other } = scratch();
  const userHome = path.join(other, 'me');
  const mail = path.join(other, 'mail');
  const bin = path.join(other, 'tools');
  const early = path.join(other, 'early');
  for (const d of [userHome, mail, bin, early]) fs.mkdirSync(d);
  fs.writeFileSync(path.join(mail, 'fetch.py'), '# fetch\n');
  fs.writeFileSync(path.join(mail, 'bell.py'), '# bell\n');
  fs.writeFileSync(path.join(bin, 'fetch-mail'), '#!/bin/sh\n', { mode: 0o755 });
  const set = (mailWatch: Record<string, string>) => fs.writeFileSync(path.join(data, 'runner.json'), JSON.stringify({ mailWatch }));
  const envPath = [early, path.join(other, 'not-made', 'bin'), bin].join(path.delimiter);
  // A cd first: the bare name and ./ are from where it went.
  set({ command: `cd ${mail} && python3 ./fetch.py`, watchCommand: `cd ${mail}; exec /usr/bin/env -i python3 bell.py` });
  let got = mailScriptProtection(data, userHome, '');
  assert.deepEqual(got.unknown, []);
  assert.deepEqual(got.trees.sort(), [mail, path.join(mail, 'bell.py'), path.join(mail, 'fetch.py'), '/usr/bin/env'].sort(), 'a wrapper named by its path runs too');
  // `env -C` moves only its own command.
  fs.writeFileSync(path.join(userHome, 'two.py'), '# two\n');
  set({ command: `env -C ${mail} python3 fetch.py; python3 two.py` });
  got = mailScriptProtection(data, userHome, '');
  assert.ok(got.trees.includes(path.join(mail, 'fetch.py')) && got.trees.includes(path.join(userHome, 'two.py')), got.trees.join(' '));
  // A program found on PATH: that file, and its name in the PATH folders before it.
  set({ command: 'FOO=1 nice -n 5 fetch-mail --json' });
  got = mailScriptProtection(data, userHome, envPath);
  assert.deepEqual(got.unknown, []);
  assert.ok(got.trees.includes(path.join(bin, 'fetch-mail')), got.trees.join(' '));
  assert.ok(got.trees.includes(path.join(early, 'fetch-mail')), 'a copy made earlier on PATH would run instead');
  assert.ok(got.trees.includes(path.join(other, 'not-made', 'bin', 'fetch-mail')), 'so would one in a PATH folder made later');
  assert.ok(got.trees.includes(bin), 'a script found on PATH brings its folder, as any script');
  // A shell's -c string, a level down, with its own cd.
  set({ command: `bash -lc 'cd ${mail} && python3 fetch.py'`, watchCommand: `sh -c "timeout 30 sh -ec 'python3 ${path.join(mail, 'bell.py')}'"` });
  got = mailScriptProtection(data, userHome, '');
  assert.deepEqual(got.unknown, []);
  assert.deepEqual(got.trees.sort(), [mail, path.join(mail, 'bell.py'), path.join(mail, 'fetch.py')].sort());
  assert.match(denySecrets('Write', { file_path: path.join(mail, 'helper.py') }, data) ?? '', /email watcher/);
  // An option with a word of its own before -c, a group's cd, and a script not there yet after a cd.
  set({ command: `bash -o pipefail -c 'python3 ${path.join(mail, 'fetch.py')}'`, watchCommand: `(cd ${mail} && python3 bell.py); python3 two.py`, markCommand: `cd ${mail} && python3 later.py` });
  fs.writeFileSync(path.join(userHome, 'two.py'), '# two\n');
  got = mailScriptProtection(data, userHome, '');
  assert.deepEqual(got.unknown, []);
  for (const f of [path.join(mail, 'fetch.py'), path.join(mail, 'bell.py'), path.join(userHome, 'two.py'), path.join(mail, 'later.py')]) assert.ok(got.trees.includes(f), f);
  assert.ok(!got.trees.includes(path.join(mail, 'two.py')), "the group's cd ends with it");
  // Flags joined up (`-eo pipefail`), a capital C that isn't -c, a brace group's cd, `env -C/dir`.
  set({ command: `sh -C -eo pipefail -c 'python3 ${path.join(mail, 'fetch.py')}' 2>&1`, watchCommand: `{ cd ${mail}; python3 bell.py; }; python3 two.py`, markCommand: `env -C${mail} python3 later.py` });
  got = mailScriptProtection(data, userHome, '');
  assert.deepEqual(got.unknown, []);
  for (const f of [path.join(mail, 'fetch.py'), path.join(mail, 'bell.py'), path.join(mail, 'two.py'), path.join(mail, 'later.py')]) assert.ok(got.trees.includes(f), f);
  assert.ok(!got.trees.includes(path.join(userHome, 'two.py')), "a brace group's cd holds after it, as in a shell");
  // Input from a file runs it; output to one doesn't.
  set({ command: `/bin/sh < ${path.join(mail, 'fetch.sh')} > ${path.join(userHome, 'out.log')}` });
  fs.writeFileSync(path.join(mail, 'fetch.sh'), 'echo hi\n');
  got = mailScriptProtection(data, userHome, '');
  assert.ok(got.trees.includes(path.join(mail, 'fetch.sh')) && !got.trees.includes(path.join(userHome, 'out.log')), got.trees.join(' '));
  fs.rmSync(path.join(mail, 'fetch.sh'));
  // A builtin isn't looked for on PATH; a relative PATH entry is from where the command runs.
  set({ command: `set -e; cd ${mail} && PATH=./bin:$PATH fetch-mail` });
  got = mailScriptProtection(data, userHome, path.join(userHome, 'nothing-here'));
  assert.ok(!got.trees.some((t) => path.basename(t) === 'set'), got.trees.join(' '));
  assert.ok(got.trees.includes(path.join(mail, 'bin', 'fetch-mail')), got.trees.join(' '));
  // An empty PATH entry is where the command runs; a PATH folder that's a link denies the name where it leads too.
  set({ command: 'fetch-mail' });
  got = mailScriptProtection(data, userHome, `:${bin}`);
  assert.ok(got.trees.includes(path.join(userHome, 'fetch-mail')), got.trees.join(' '));
  const dots = path.join(other, 'dotfiles-bin');
  fs.mkdirSync(dots);
  fs.symlinkSync(dots, path.join(other, 'linked-bin'));
  got = mailScriptProtection(data, userHome, [path.join(other, 'linked-bin'), bin].join(path.delimiter));
  assert.ok(got.trees.includes(path.join(fs.realpathSync.native(dots), 'fetch-mail')), got.trees.join(' '));
  assert.ok(got.links.includes(path.join(other, 'linked-bin')), got.links.join(' '));
  // A PATH set to nothing is the command's own folder; a shadow that's a link to the home folder never denies it whole.
  set({ command: "PATH='' fetch-mail" });
  got = mailScriptProtection(data, userHome, bin);
  assert.ok(got.trees.includes(path.join(userHome, 'fetch-mail')), got.trees.join(' '));
  fs.symlinkSync(userHome, path.join(early, 'fetch-mail-home'));
  fs.writeFileSync(path.join(bin, 'fetch-mail-home'), '#!/bin/sh\n', { mode: 0o755 });
  set({ command: 'fetch-mail-home' });
  got = mailScriptProtection(data, userHome, [early, bin].join(path.delimiter));
  assert.ok(!got.trees.some((t) => t === userHome || t === fs.realpathSync.native(userHome)), got.trees.join(' '));
  // A PATH entry that can't run now (not executable) is a name that's protected too.
  fs.writeFileSync(path.join(early, 'fetch-mail'), 'not yet\n', { mode: 0o644 });
  set({ command: 'PATH=$HOME/nothing:$PATH fetch-mail' });
  got = mailScriptProtection(data, userHome, envPath);
  assert.ok(got.trees.includes(path.join(early, 'fetch-mail')) && got.trees.includes(path.join(bin, 'fetch-mail')), got.trees.join(' '));
  assert.ok(got.trees.includes(path.join(userHome, 'nothing', 'fetch-mail')), "the command's own PATH is searched first");
  // Nothing found anywhere is still unknown.
  set({ command: "bash -lc 'not-installed --watch'" });
  assert.deepEqual(mailScriptProtection(data, userHome, envPath).unknown, ['command']);
});

// The files of standing decisions say what the watcher may do with an email
// by itself (runner.json `mailWatch.decisions`).
test("the watcher's standing decisions can't be written below Full access, each file alone", () => {
  const { data, other } = scratch();
  const userHome = path.join(other, 'me');
  const memory = path.join(userHome, '.claude', 'projects', 'x', 'memory');
  fs.mkdirSync(memory, { recursive: true });
  fs.writeFileSync(path.join(memory, 'MEMORY.md'), '- archive receipts\n');
  fs.writeFileSync(path.join(userHome, '.claude', 'CLAUDE.md'), '# rules\n');
  fs.writeFileSync(path.join(data, 'runner.json'), JSON.stringify({ mailWatch: { command: '', decisions: ['~/.claude/projects/x/memory/MEMORY.md', '~/.claude/CLAUDE.md', path.join(other, 'not', 'yet', 'rules.md')] } }));
  const got = protectedOutside(data, userHome);
  assert.deepEqual(got.trees.sort(), [path.join(memory, 'MEMORY.md'), path.join(userHome, '.claude', 'CLAUDE.md'), path.join(other, 'not', 'yet', 'rules.md'), path.join(other, 'not')].sort());
  assert.ok(inProtectedOutside(path.join(memory, 'MEMORY.md'), data, undefined, userHome));
  assert.equal(inProtectedOutside(path.join(memory, 'other-note.md'), data, undefined, userHome), false, 'the rest of the memory folder is ordinary work');
  assert.ok(inProtectedOutside(path.join(other, 'not', 'yet'), data, undefined, userHome), 'nor can a folder on the way be made as a link');
});

test('the effective sandbox must deny writing what the runner runs outside its folder', { skip: process.platform === 'win32' && 'no native sandbox on Windows' }, () => {
  const { data, other } = scratch();
  const script = path.join(other, 'mail', 'fetch.sh');
  fs.mkdirSync(path.dirname(script));
  fs.writeFileSync(script, '#!/bin/sh\n');
  fs.writeFileSync(path.join(data, 'runner.json'), JSON.stringify({ mailWatch: { command: script } }));
  const outside = outsideDenies(process.platform, data);
  assert.deepEqual([...outside].sort(), [path.dirname(script), script].sort());
  const settings = (extra: string[]) => ({ sandbox: { enabled: true, failIfUnavailable: true, autoAllowBashIfSandboxed: false, allowUnsandboxedCommands: false, filesystem: { denyRead: protectedRunnerPaths(data).secrets, denyWrite: [data, ...extra], allowRead: [] } } });
  assert.match(unsafeSecretsSandbox(settings([]), data, [], outside) ?? '', /email watcher/);
  assert.equal(unsafeSecretsSandbox(settings(outside), data, [], outside), undefined);
  // A CLI that folds a file into the folder above it still denies it.
  assert.equal(unsafeSecretsSandbox(settings([path.dirname(script)]), data, [], outside), undefined);
  assert.ok(unsafeSecretsSandbox(settings([script]), data, [], outside));
});

test('the effective sandbox must deny a link on the way by its own name, not only where it leads', { skip: noLinks }, () => {
  const { data, other } = scratch();
  fs.mkdirSync(path.join(other, 'v1'));
  fs.writeFileSync(path.join(other, 'v1', 'fetch.sh'), '#!/bin/sh\n');
  const current = path.join(other, 'current');
  fs.symlinkSync(path.join(other, 'v1'), current);
  fs.writeFileSync(path.join(data, 'runner.json'), JSON.stringify({ mailWatch: { command: path.join(current, 'fetch.sh') } }));
  const outside = outsideDenies('darwin', data);
  assert.ok(outside.includes(current));
  const settings = (deny: string[]) => ({ sandbox: { enabled: true, failIfUnavailable: true, autoAllowBashIfSandboxed: false, allowUnsandboxedCommands: false, filesystem: { denyRead: protectedRunnerPaths(data).secrets, denyWrite: [data, ...deny], allowRead: [] } } });
  assert.equal(unsafeSecretsSandbox(settings(outside), data, [], outside), undefined);
  assert.ok(unsafeSecretsSandbox(settings(outside.filter((p) => p !== current)), data, [], outside), 'the folder it leads to being denied is not enough');
});

// Opus's review, 11 Dec 2026: nothing turns a Mac's /System/Volumes/Data/Users/me
// into /Users/me, so a file tool's path written that way went past every check.
test("a Mac's data volume by its other name is the same folder to the file tools", { skip: process.platform !== 'darwin' && 'only a Mac has it' }, () => {
  const mine = fs.realpathSync(fs.mkdtempSync(path.join(os.homedir(), '.tb-guard-data-')));
  after(() => fs.rmSync(mine, { recursive: true, force: true }));
  fs.mkdirSync(path.join(mine, 'secrets'));
  fs.writeFileSync(path.join(mine, 'secrets', 'runner-token'), 'x');
  const other = (p: string) => '/System/Volumes/Data' + p;
  assert.ok(fs.existsSync(other(path.join(mine, 'secrets', 'runner-token'))), 'the same file by its other name');
  assert.ok(denySecrets('Read', { file_path: other(path.join(mine, 'secrets', 'runner-token')) }, mine));
  assert.ok(denySecrets('Write', { file_path: other(path.join(mine, 'runner.json')) }, mine));
  assert.ok(denySecrets('Edit', { file_path: 'runner.json' }, mine, other(mine)), 'from a folder named that way');
  assert.ok(denySecrets('Grep', { pattern: '.', path: other(mine) }, mine));
  assert.ok(denySecrets('Read', { file_path: '/system/volumes/data' + path.join(mine, 'secrets', 'runner-token') }, mine), 'in other letters');
  assert.equal(denySecrets('Read', { file_path: other(path.join(os.homedir(), 'notes.txt')) }, mine), undefined);
});
