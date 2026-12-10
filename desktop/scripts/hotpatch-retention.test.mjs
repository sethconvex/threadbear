import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const script = path.join(import.meta.dirname, 'hotpatch-retention.mjs');

function put(file, contents, modified) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
  fs.utimesSync(file, modified, modified);
}

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'threadbear-hotpatch-retention-'));
  const slotA = path.join(root, 'src');
  const slotB = path.join(root, 'src-b');
  const live = slotA;
  const target = slotB;
  const profile = path.join(target, 'desktop', 'target', 'aarch64-apple-darwin', 'hotpatch');
  const liveProfile = path.join(live, 'desktop', 'target', 'aarch64-apple-darwin', 'hotpatch');
  const baseline = path.join(root, 'hotpatch-retention-baseline-src-b.json');
  const old = new Date('2026-12-01T12:00:00Z');
  const current = new Date('2026-12-02T12:00:00Z');

  for (const slot of [slotA, slotB]) {
    fs.mkdirSync(path.join(slot, 'desktop', 'target'), { recursive: true });
    fs.writeFileSync(path.join(slot, '.git'), 'gitdir: fixture\n');
  }
  fs.writeFileSync(path.join(root, 'live'), `${live}\n`);

  // The live slot is rollback protection. Retention must never touch it.
  put(path.join(liveProfile, 'deps', 'threadbear_gpui-aaaaaaaaaaaaaaaa.d'), 'live d', current);
  put(path.join(liveProfile, 'deps', 'threadbear_gpui-aaaaaaaaaaaaaaaa.live.rcgu.bc'), 'live saved temp', current);

  // The standby already has old compiler batches. Cargo reuses the same
  // metadata hash on later builds and adds new CGU names beneath it.
  put(path.join(profile, 'deps', 'threadbear_gpui-1111111111111111.d'), 'old hash d', old);
  put(path.join(profile, 'deps', 'threadbear_gpui-1111111111111111.old-hash.rcgu.bc'), 'old hash temp', old);
  put(path.join(profile, 'deps', 'threadbear_gpui-3333333333333333.d'), 'reused hash d', old);
  put(path.join(profile, 'deps', 'threadbear_gpui-3333333333333333.old-a.rcgu.bc'), 'old app temp a', old);
  put(path.join(profile, 'deps', 'threadbear_gpui-3333333333333333.old-b.rcgu.o'), 'old app temp b', old);
  put(path.join(profile, 'deps', 'threadbear_core-09e1f778e420a430.d'), 'core d', old);
  put(path.join(profile, 'deps', 'threadbear_core-09e1f778e420a430.old.rcgu.o'), 'old core temp', old);
  put(path.join(profile, 'deps', 'threadbear_dock-4e9a796d956fe327.d'), 'dock d', old);
  put(path.join(profile, 'deps', 'threadbear_dock-4e9a796d956fe327.untouched.rcgu.o'), 'untouched crate temp', old);
  put(path.join(profile, 'deps', 'some_dependency-deadbeef.rlib'), 'dependency', old);

  put(path.join(profile, 'incremental', 'threadbear_gpui-old-state', 'work-products.bin'), 'old incremental', old);
  put(path.join(profile, 'incremental', 'threadbear_gpui-current-state', 'work-products.bin'), 'current incremental', current);
  put(path.join(profile, 'incremental', 'threadbear_core-current', 'work-products.bin'), 'other crate', old);

  put(path.join(profile, 'libdeps-11111111.a'), 'old archive', old);
  put(path.join(profile, 'rlibs-11111111.txt'), 'old list', old);
  put(path.join(profile, 'libdeps-33333333.a'), 'current archive', current);
  put(path.join(profile, 'rlibs-33333333.txt'), 'current list', current);

  put(path.join(profile, 'build', 'threadbear-gpui-1111111111111111', 'out', 'native.a'), 'old legacy build', old);
  put(path.join(profile, 'build', 'threadbear-gpui-3333333333333333', 'out', 'native.a'), 'current legacy build', current);
  put(path.join(profile, 'build', 'threadbear-gpui', '1111111111111111', 'out', 'native.a'), 'old build-dir build', old);
  put(path.join(profile, 'build', 'threadbear-gpui', '3333333333333333', 'out', 'native.a'), 'current build-dir build', current);

  return { baseline, root, slotA, slotB, live, target, profile, liveProfile };
}

function baseArgs(f) {
  return [
    '--root', f.root,
    '--slot-a', f.slotA,
    '--slot-b', f.slotB,
    '--target', f.target,
  ];
}

function runArgs(args, env = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

function run(f, extra = []) {
  return runArgs([...baseArgs(f), '--baseline', f.baseline, ...extra]);
}

function snapshot(f, extra = []) {
  return run(f, ['--snapshot', ...extra]);
}

function acquire(f, purpose = 'test', env = {}) {
  return runArgs(['--root', f.root, '--acquire-lock', '--owner-pid', String(process.pid), '--purpose', purpose], env);
}

function release(f, token) {
  return runArgs(['--root', f.root, '--release-lock', token]);
}

function completeBuild(f, name, modified) {
  put(path.join(f.profile, 'deps', 'threadbear_gpui-3333333333333333.d'), `${name} d`, modified);
  put(path.join(f.profile, 'deps', `threadbear_gpui-3333333333333333.${name}.rcgu.bc`), `${name} app temp`, modified);
  put(path.join(f.profile, 'deps', `threadbear_core-09e1f778e420a430.${name}.rcgu.o`), `${name} core temp`, modified);
}

function exists(...parts) {
  return fs.existsSync(path.join(...parts));
}

test('dry-run sees stale same-hash app and workspace temps without changing either slot', () => {
  const f = fixture();
  let result = snapshot(f);
  assert.equal(result.status, 0, result.stderr);
  completeBuild(f, 'current', new Date('2026-12-03T12:00:00Z'));

  const lock = path.join(f.root, 'hotpatch-retention.lock');
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid }));
  result = run(f, ['--dry-run']);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /mode=dry-run/);
  assert.match(result.stdout, /saved_temp_pruned_crates=.*threadbear_core/);
  assert.match(result.stdout, /saved_temp_pruned_crates=.*threadbear_gpui/);
  assert.match(result.stdout, /remove_files=[1-9][0-9]*/);
  assert.ok(exists(f.profile, 'deps', 'threadbear_gpui-3333333333333333.old-a.rcgu.bc'));
  assert.ok(exists(f.profile, 'deps', 'threadbear_core-09e1f778e420a430.old.rcgu.o'));
  assert.ok(exists(f.liveProfile, 'deps', 'threadbear_gpui-aaaaaaaaaaaaaaaa.live.rcgu.bc'));
  assert.ok(fs.existsSync(lock), 'dry-run must not write or replace the real cache lock');
});

test('apply keeps only the newest repeated same-hash batch and remains bounded next cycle', () => {
  const f = fixture();
  let guard = acquire(f, 'build');
  assert.equal(guard.status, 0, guard.stderr);
  const token = guard.stdout.trim();
  let result = snapshot(f, ['--lock-token', token]);
  assert.equal(result.status, 0, result.stderr);

  completeBuild(f, 'current', new Date('2026-12-03T12:00:00Z'));
  fs.linkSync(
    path.join(f.profile, 'deps', 'threadbear_gpui-3333333333333333.old-b.rcgu.o'),
    path.join(f.profile, 'deps', 'threadbear_gpui-3333333333333333.current-shared.rcgu.o'),
  );
  const log = path.join(f.root, 'retention.log');
  result = run(f, ['--apply', '--lock-token', token, '--log', log]);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /mode=apply/);
  assert.match(result.stdout, /shared_bytes_not_counted=[1-9][0-9]*/);
  assert.match(fs.readFileSync(log, 'utf8'), /mode=apply/);
  assert.ok(!exists(f.profile, 'deps', 'threadbear_gpui-1111111111111111.d'));
  assert.ok(!exists(f.profile, 'deps', 'threadbear_gpui-3333333333333333.old-a.rcgu.bc'));
  assert.ok(!exists(f.profile, 'deps', 'threadbear_gpui-3333333333333333.old-b.rcgu.o'));
  assert.ok(exists(f.profile, 'deps', 'threadbear_gpui-3333333333333333.current.rcgu.bc'));
  assert.ok(exists(f.profile, 'deps', 'threadbear_gpui-3333333333333333.current-shared.rcgu.o'));
  assert.ok(!exists(f.profile, 'deps', 'threadbear_core-09e1f778e420a430.old.rcgu.o'));
  assert.ok(exists(f.profile, 'deps', 'threadbear_core-09e1f778e420a430.current.rcgu.o'));
  assert.ok(exists(f.profile, 'deps', 'threadbear_dock-4e9a796d956fe327.untouched.rcgu.o'));
  assert.ok(exists(f.profile, 'deps', 'some_dependency-deadbeef.rlib'));
  assert.ok(!exists(f.profile, 'incremental', 'threadbear_gpui-old-state'));
  assert.ok(exists(f.profile, 'incremental', 'threadbear_gpui-current-state'));
  assert.ok(exists(f.profile, 'incremental', 'threadbear_core-current'));
  assert.ok(!exists(f.profile, 'libdeps-11111111.a'));
  assert.ok(exists(f.profile, 'libdeps-33333333.a'));
  assert.ok(!exists(f.profile, 'build', 'threadbear-gpui-1111111111111111'));
  assert.ok(exists(f.profile, 'build', 'threadbear-gpui-3333333333333333'));
  assert.ok(exists(f.liveProfile, 'deps', 'threadbear_gpui-aaaaaaaaaaaaaaaa.live.rcgu.bc'));

  result = release(f, token);
  assert.equal(result.status, 0, result.stderr);

  guard = acquire(f, 'next-build');
  assert.equal(guard.status, 0, guard.stderr);
  const nextToken = guard.stdout.trim();
  result = snapshot(f, ['--lock-token', nextToken]);
  assert.equal(result.status, 0, result.stderr);
  completeBuild(f, 'next', new Date('2026-12-04T12:00:00Z'));
  result = run(f, ['--apply', '--lock-token', nextToken]);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!exists(f.profile, 'deps', 'threadbear_gpui-3333333333333333.current.rcgu.bc'));
  assert.ok(exists(f.profile, 'deps', 'threadbear_gpui-3333333333333333.next.rcgu.bc'));
  assert.ok(!exists(f.profile, 'deps', 'threadbear_core-09e1f778e420a430.current.rcgu.o'));
  assert.ok(exists(f.profile, 'deps', 'threadbear_core-09e1f778e420a430.next.rcgu.o'));
  result = release(f, nextToken);
  assert.equal(result.status, 0, result.stderr);
});

test('a held transition guard blocks apply and a reused pid does not strand the lock', () => {
  const f = fixture();
  let guard = acquire(f, 'swap');
  assert.equal(guard.status, 0, guard.stderr);
  const token = guard.stdout.trim();

  let result = snapshot(f, ['--lock-token', token]);
  assert.equal(result.status, 0, result.stderr);
  completeBuild(f, 'current', new Date('2026-12-03T12:00:00Z'));
  result = run(f, ['--apply']);
  assert.equal(result.status, 75);
  assert.match(result.stderr, /retention lock is held/);
  assert.ok(exists(f.profile, 'deps', 'threadbear_gpui-3333333333333333.old-a.rcgu.bc'));

  result = release(f, token);
  assert.equal(result.status, 0, result.stderr);
  // The first version recorded only pid and time. After a reboot, an
  // unrelated process can reuse that pid; the legacy lock must not stick.
  fs.writeFileSync(path.join(f.root, 'hotpatch-retention.lock'), JSON.stringify({
    pid: process.pid,
    target: f.target,
    startedAt: '2026-01-01T00:00:00.000Z',
  }));
  guard = acquire(f, 'after-reboot');
  assert.equal(guard.status, 0, guard.stderr);
  result = release(f, guard.stdout.trim());
  assert.equal(result.status, 0, result.stderr);

  // Version 2 records the exact process identity. A different identity with
  // the same pid is stale and must be replaced too.
  guard = acquire(f, 'identity-owner');
  assert.equal(guard.status, 0, guard.stderr);
  const versionTwo = JSON.parse(fs.readFileSync(path.join(f.root, 'hotpatch-retention.lock'), 'utf8'));
  result = release(f, guard.stdout.trim());
  assert.equal(result.status, 0, result.stderr);
  versionTwo.identity = 'a different process with a reused pid';
  fs.writeFileSync(path.join(f.root, 'hotpatch-retention.lock'), JSON.stringify(versionTwo));
  guard = acquire(f, 'after-version-two-reuse');
  assert.equal(guard.status, 0, guard.stderr);
  result = release(f, guard.stdout.trim());
  assert.equal(result.status, 0, result.stderr);
});

test('a version 2 lock stays owned when the checking time zone changes', () => {
  const f = fixture();
  const guard = acquire(f, 'timezone-build', { TZ: 'America/Los_Angeles' });
  assert.equal(guard.status, 0, guard.stderr);
  const token = guard.stdout.trim();

  const result = runArgs(
    [...baseArgs(f), '--baseline', f.baseline, '--snapshot', '--lock-token', token],
    { TZ: 'America/New_York' },
  );
  assert.equal(result.status, 0, result.stderr);
  const released = release(f, token);
  assert.equal(released.status, 0, released.stderr);
});

test('a live version 1 lock stays owned west of UTC', () => {
  const f = fixture();
  const lock = path.join(f.root, 'hotpatch-retention.lock');
  fs.writeFileSync(lock, JSON.stringify({
    pid: process.pid,
    target: f.target,
    startedAt: new Date().toISOString(),
  }));

  const result = acquire(f, 'legacy-timezone', { TZ: 'America/Los_Angeles' });
  assert.equal(result.status, 75, result.stderr);
  assert.match(result.stderr, /retention lock is held/);
  fs.unlinkSync(lock);
});

test('apply refuses the live slot, an unknown slot, and symlinked targets', () => {
  const liveFixture = fixture();
  liveFixture.target = liveFixture.live;
  liveFixture.baseline = path.join(liveFixture.root, 'hotpatch-retention-baseline-src.json');
  let result = snapshot(liveFixture);
  assert.equal(result.status, 0, result.stderr);
  result = run(liveFixture, ['--apply']);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /target is the live slot/);

  const unknownFixture = fixture();
  const unknown = path.join(unknownFixture.root, 'src-c');
  fs.cpSync(unknownFixture.slotB, unknown, { recursive: true });
  unknownFixture.target = unknown;
  result = snapshot(unknownFixture);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /target is not slot A or slot B/);

  const symlinkFixture = fixture();
  const realTarget = path.join(symlinkFixture.target, 'desktop', 'real-target');
  fs.renameSync(path.join(symlinkFixture.target, 'desktop', 'target'), realTarget);
  fs.symlinkSync(realTarget, path.join(symlinkFixture.target, 'desktop', 'target'));
  result = snapshot(symlinkFixture);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /target directory is a symlink/);
});
