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

  // A completed old generation, an unfinished orphan, and the newest
  // completed build in the standby slot.
  put(path.join(profile, 'deps', 'threadbear_gpui-1111111111111111.d'), 'old d', old);
  put(path.join(profile, 'deps', 'threadbear_gpui-1111111111111111.old.rcgu.bc'), 'old saved temp', old);
  put(path.join(profile, 'deps', 'threadbear_gpui-2222222222222222.partial.rcgu.bc'), 'partial saved temp', old);
  put(path.join(profile, 'deps', 'threadbear_gpui-3333333333333333.d'), 'current d', current);
  put(path.join(profile, 'deps', 'threadbear_gpui-3333333333333333.current.rcgu.bc'), 'current saved temp', current);
  fs.linkSync(
    path.join(profile, 'deps', 'threadbear_gpui-1111111111111111.old.rcgu.bc'),
    path.join(profile, 'deps', 'threadbear_gpui-3333333333333333.shared.rcgu.bc'),
  );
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

  return { root, slotA, slotB, live, target, profile, liveProfile };
}

function run(f, extra = []) {
  return spawnSync(process.execPath, [
    script,
    '--root', f.root,
    '--slot-a', f.slotA,
    '--slot-b', f.slotB,
    '--target', f.target,
    ...extra,
  ], { encoding: 'utf8' });
}

function exists(...parts) {
  return fs.existsSync(path.join(...parts));
}

test('dry-run reports bounded retention without changing either slot', () => {
  const f = fixture();
  const lock = path.join(f.root, 'hotpatch-retention.lock');
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid }));
  const result = run(f, ['--dry-run']);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /mode=dry-run/);
  assert.match(result.stdout, /keep_deps=3333333333333333/);
  assert.match(result.stdout, /remove_files=[1-9][0-9]*/);
  assert.match(result.stdout, /shared_bytes_not_counted=[1-9][0-9]*/);
  assert.ok(exists(f.profile, 'deps', 'threadbear_gpui-1111111111111111.old.rcgu.bc'));
  assert.ok(exists(f.profile, 'deps', 'threadbear_gpui-2222222222222222.partial.rcgu.bc'));
  assert.ok(exists(f.liveProfile, 'deps', 'threadbear_gpui-aaaaaaaaaaaaaaaa.live.rcgu.bc'));
  assert.ok(fs.existsSync(lock), 'dry-run must not write or replace the real cache lock');
});

test('apply removes only old standby generations and stays bounded on the next cycle', () => {
  const f = fixture();
  const log = path.join(f.root, 'retention.log');
  let result = run(f, ['--apply', '--log', log]);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /mode=apply/);
  assert.match(fs.readFileSync(log, 'utf8'), /mode=apply/);
  assert.ok(!exists(f.profile, 'deps', 'threadbear_gpui-1111111111111111.d'));
  assert.ok(!exists(f.profile, 'deps', 'threadbear_gpui-2222222222222222.partial.rcgu.bc'));
  assert.ok(exists(f.profile, 'deps', 'threadbear_gpui-3333333333333333.current.rcgu.bc'));
  assert.ok(exists(f.profile, 'deps', 'some_dependency-deadbeef.rlib'));
  assert.ok(!exists(f.profile, 'incremental', 'threadbear_gpui-old-state'));
  assert.ok(exists(f.profile, 'incremental', 'threadbear_gpui-current-state'));
  assert.ok(exists(f.profile, 'incremental', 'threadbear_core-current'));
  assert.ok(!exists(f.profile, 'libdeps-11111111.a'));
  assert.ok(!exists(f.profile, 'rlibs-11111111.txt'));
  assert.ok(exists(f.profile, 'libdeps-33333333.a'));
  assert.ok(exists(f.profile, 'rlibs-33333333.txt'));
  assert.ok(!exists(f.profile, 'build', 'threadbear-gpui-1111111111111111'));
  assert.ok(exists(f.profile, 'build', 'threadbear-gpui-3333333333333333'));
  assert.ok(!exists(f.profile, 'build', 'threadbear-gpui', '1111111111111111'));
  assert.ok(exists(f.profile, 'build', 'threadbear-gpui', '3333333333333333'));
  assert.ok(exists(f.liveProfile, 'deps', 'threadbear_gpui-aaaaaaaaaaaaaaaa.live.rcgu.bc'));

  const next = new Date('2026-12-03T12:00:00Z');
  put(path.join(f.profile, 'deps', 'threadbear_gpui-4444444444444444.d'), 'next d', next);
  put(path.join(f.profile, 'deps', 'threadbear_gpui-4444444444444444.next.rcgu.bc'), 'next saved temp', next);
  result = run(f, ['--apply']);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!exists(f.profile, 'deps', 'threadbear_gpui-3333333333333333.current.rcgu.bc'));
  assert.ok(exists(f.profile, 'deps', 'threadbear_gpui-4444444444444444.next.rcgu.bc'));
});

test('apply refuses the live slot, an unknown slot, symlinked targets, and a held lock', () => {
  const liveFixture = fixture();
  liveFixture.target = liveFixture.live;
  let result = run(liveFixture);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /mode=dry-run target=src /);
  assert.ok(exists(liveFixture.liveProfile, 'deps', 'threadbear_gpui-aaaaaaaaaaaaaaaa.live.rcgu.bc'));
  result = run(liveFixture, ['--apply']);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /target is the live slot/);

  const unknownFixture = fixture();
  const unknown = path.join(unknownFixture.root, 'src-c');
  fs.cpSync(unknownFixture.slotB, unknown, { recursive: true });
  unknownFixture.target = unknown;
  result = run(unknownFixture, ['--apply']);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /target is not slot A or slot B/);

  const symlinkFixture = fixture();
  const realTarget = path.join(symlinkFixture.target, 'desktop', 'real-target');
  fs.renameSync(path.join(symlinkFixture.target, 'desktop', 'target'), realTarget);
  fs.symlinkSync(realTarget, path.join(symlinkFixture.target, 'desktop', 'target'));
  result = run(symlinkFixture, ['--apply']);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /target directory is a symlink/);

  const lockFixture = fixture();
  fs.writeFileSync(path.join(lockFixture.root, 'hotpatch-retention.lock'), JSON.stringify({ pid: process.pid }));
  result = run(lockFixture, ['--apply']);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /retention lock is held/);
  assert.ok(exists(lockFixture.profile, 'deps', 'threadbear_gpui-1111111111111111.d'));
});
