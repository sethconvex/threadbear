#!/usr/bin/env node
// Bounds dx/Cargo's saved hot-patch output after a successful standby build.
// A baseline taken immediately before the build distinguishes the new compiler
// batch from stale files even when Cargo reuses the same metadata hash.
// Retention is dry-run by default; --apply is explicit and never targets live.
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const options = {
  acquireLock: false,
  apply: false,
  baseline: '',
  dryRun: false,
  lockToken: '',
  log: '',
  ownerPid: 0,
  purpose: '',
  releaseLock: '',
  root: '',
  slotA: '',
  slotB: '',
  snapshot: false,
  target: '',
};

class LockBusyError extends Error {}

function usage() {
  return `usage:
  hotpatch-retention.mjs --root DIR --acquire-lock --owner-pid PID --purpose NAME
  hotpatch-retention.mjs --root DIR --release-lock TOKEN
  hotpatch-retention.mjs --root DIR --slot-a DIR --slot-b DIR --target DIR \\
    --baseline FILE --snapshot [--lock-token TOKEN] [--log FILE]
  hotpatch-retention.mjs --root DIR --slot-a DIR --slot-b DIR --target DIR \\
    --baseline FILE [--dry-run | --apply] [--lock-token TOKEN] [--log FILE]

Snapshot immediately before a full standby build, then plan bounded retention
after it by default. --apply removes only superseded generated files. A shared
lock token lets the build or slot swap hold the transition lock throughout.`;
}

function parseArgs() {
  for (let i = 2; i < process.argv.length; i += 1) {
    const arg = process.argv[i];
    if (arg === '--acquire-lock') {
      options.acquireLock = true;
      continue;
    }
    if (arg === '--apply') {
      options.apply = true;
      continue;
    }
    if (arg === '--dry-run') {
      options.dryRun = true;
      continue;
    }
    if (arg === '--snapshot') {
      options.snapshot = true;
      continue;
    }
    if (arg === '-h' || arg === '--help') {
      console.log(usage());
      process.exit(0);
    }
    const key = new Map([
      ['--baseline', 'baseline'],
      ['--lock-token', 'lockToken'],
      ['--log', 'log'],
      ['--owner-pid', 'ownerPid'],
      ['--purpose', 'purpose'],
      ['--release-lock', 'releaseLock'],
      ['--root', 'root'],
      ['--slot-a', 'slotA'],
      ['--slot-b', 'slotB'],
      ['--target', 'target'],
    ]).get(arg);
    if (!key || i + 1 >= process.argv.length) fail(`unknown or incomplete argument: ${arg}`);
    options[key] = key === 'ownerPid' ? Number(process.argv[++i]) : process.argv[++i];
  }

  const commands = [options.acquireLock, Boolean(options.releaseLock), options.snapshot].filter(Boolean).length;
  if (commands > 1) fail('--acquire-lock, --release-lock, and --snapshot are mutually exclusive');
  if (options.apply && options.dryRun) fail('--apply and --dry-run cannot be used together');
  if (options.snapshot && (options.apply || options.dryRun)) fail('--snapshot cannot be combined with --apply or --dry-run');
  if ((options.acquireLock || options.releaseLock) && (options.apply || options.dryRun)) {
    fail('lock commands cannot be combined with retention commands');
  }
}

function output(lines) {
  const text = `${lines.join('\n')}\n`;
  process.stdout.write(text);
  if (options.log) fs.appendFileSync(options.log, `${new Date().toISOString()} ${text}`);
}

function fail(message) {
  throw new Error(message);
}

function absoluteDirectory(label, value, rejectLink = true) {
  if (!value) fail(`${label} is required`);
  if (!path.isAbsolute(value)) fail(`${label} must be an absolute path`);
  let stat;
  try {
    stat = fs.lstatSync(value);
  } catch {
    fail(`${label} does not exist: ${value}`);
  }
  if (rejectLink && stat.isSymbolicLink()) fail(`${label} is a symlink: ${value}`);
  if (!stat.isDirectory()) fail(`${label} is not a directory: ${value}`);
  return fs.realpathSync(value);
}

function sameInode(a, b) {
  return a.dev === b.dev && a.ino === b.ino;
}

function sameFileVersion(a, b) {
  return sameInode(a, b) && a.size === b.size && a.mtimeMs === b.mtimeMs;
}

function processIdentity(pid) {
  if (!Number.isInteger(pid) || pid <= 0) fail(`invalid lock owner pid: ${pid}`);
  const result = spawnSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='], {
    encoding: 'utf8',
    env: { ...process.env, TZ: 'UTC' },
  });
  if (result.error) fail(`could not inspect lock owner ${pid}: ${result.error.message}`);
  if (result.status === 1 && !result.stdout.trim()) return null;
  if (result.status !== 0) fail(`could not inspect lock owner ${pid}`);
  const identity = result.stdout.trim().replaceAll(/\s+/g, ' ');
  return identity || null;
}

function lockPath(root) {
  return path.join(root, 'hotpatch-retention.lock');
}

function readRegularJson(file, label) {
  const before = fs.lstatSync(file);
  if (before.isSymbolicLink() || !before.isFile()) fail(`${label} is not a regular file`);
  const fd = fs.openSync(file, 'r');
  try {
    const stat = fs.fstatSync(fd);
    const current = fs.lstatSync(file);
    if (!sameInode(stat, current)) fail(`${label} changed while it was opened`);
    let data;
    try {
      data = JSON.parse(fs.readFileSync(fd, 'utf8'));
    } catch {
      fail(`${label} is malformed`);
    }
    return { data, stat };
  } finally {
    fs.closeSync(fd);
  }
}

function readLock(root) {
  const lock = lockPath(root);
  const { data, stat } = readRegularJson(lock, 'retention lock');
  if (!Number.isInteger(data.pid) || data.pid <= 0) fail('retention lock has an invalid pid');
  // Version 1 had no token or process identity. acquireLock can still decide
  // whether its pid predates the lock, then replace it safely if it is stale.
  if (data.token !== undefined && (typeof data.token !== 'string' || !data.token)) {
    fail('retention lock has an invalid token');
  }
  return { data, lock, stat };
}

function lockOwnerActive(data) {
  const identity = processIdentity(data.pid);
  if (!identity) return false;
  if (typeof data.identity === 'string' && data.identity) return identity === data.identity;

  // Old locks did not record process identity. A same-pid process that
  // started after the lock was written is a reused pid, not its owner.
  // processIdentity forces ps to UTC; lstart has no zone suffix, so state it
  // explicitly instead of letting Date.parse reinterpret it as local time.
  const processStarted = Date.parse(`${identity} UTC`);
  const lockStarted = Date.parse(data.startedAt);
  if (Number.isFinite(processStarted) && Number.isFinite(lockStarted)) {
    return processStarted <= lockStarted + 2000;
  }
  return true;
}

function createCompleteLock(root, data) {
  const lock = lockPath(root);
  const temporary = path.join(root, `.hotpatch-retention-lock-${process.pid}-${data.token}.tmp`);
  let linked = false;
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, `${JSON.stringify(data)}\n`);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.linkSync(temporary, lock);
    linked = true;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  } finally {
    fs.unlinkSync(temporary);
  }
  return linked;
}

function acquireLock(root, ownerPid, purpose) {
  if (!purpose || !/^[A-Za-z0-9_-]+$/.test(purpose)) fail('lock purpose is required and must be a simple name');
  const identity = processIdentity(ownerPid);
  if (!identity) fail(`lock owner ${ownerPid} is not running`);
  const data = {
    version: 2,
    pid: ownerPid,
    identity,
    token: randomUUID(),
    purpose,
    startedAt: new Date().toISOString(),
  };

  for (let attempt = 0; attempt < 4; attempt += 1) {
    if (createCompleteLock(root, data)) return data.token;
    let existing;
    try {
      existing = readLock(root);
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    if (lockOwnerActive(existing.data)) {
      throw new LockBusyError(`retention lock is held by pid ${existing.data.pid}`);
    }
    const current = fs.lstatSync(existing.lock);
    if (!sameInode(existing.stat, current)) fail('retention lock changed while it was checked');
    fs.unlinkSync(existing.lock);
  }
  fail('could not acquire retention lock');
}

function assertHeldLock(root, token) {
  const lock = readLock(root);
  if (lock.data.token !== token) fail('retention lock token does not match');
  if (!lockOwnerActive(lock.data)) fail('retention lock owner is no longer running');
  return lock;
}

function releaseLock(root, token) {
  const lock = readLock(root);
  if (lock.data.token !== token) fail('retention lock token does not match');
  const current = fs.lstatSync(lock.lock);
  if (!sameInode(lock.stat, current)) fail('retention lock changed before release');
  fs.unlinkSync(lock.lock);
}

function assertPlainDirectory(label, directory) {
  const stat = fs.lstatSync(directory);
  if (stat.isSymbolicLink()) fail(`${label} is a symlink: ${directory}`);
  if (!stat.isDirectory()) fail(`${label} is not a directory: ${directory}`);
  return stat;
}

function newest(entries) {
  return [...entries].sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs || b.name.localeCompare(a.name))[0];
}

function directoryEntries(directory) {
  if (!fs.existsSync(directory)) return [];
  assertPlainDirectory('generated directory', directory);
  return fs.readdirSync(directory, { withFileTypes: true }).map((entry) => {
    const entryPath = path.join(directory, entry.name);
    const stat = fs.lstatSync(entryPath);
    if (stat.isSymbolicLink()) fail(`generated entry is a symlink: ${entryPath}`);
    return { name: entry.name, path: entryPath, stat };
  });
}

function savedTempInfo(name) {
  const match = /^([A-Za-z_][A-Za-z0-9_-]*)-([0-9a-f]{16})[.].+[.]rcgu[.](?:o|obj|(?:[A-Za-z0-9-]+[.])?bc)$/.exec(name);
  return match ? { crate: match[1], hash: match[2] } : null;
}

function currentLive(root, slotA, slotB) {
  const marker = path.join(root, 'live');
  let value;
  try {
    value = fs.readFileSync(marker, 'utf8').trim();
  } catch {
    fail(`live marker is missing or unreadable: ${marker}`);
  }
  const live = absoluteDirectory('live marker target', value);
  if (live !== slotA && live !== slotB) fail('live marker does not name slot A or slot B');
  return live;
}

function validateTarget() {
  const root = absoluteDirectory('root', options.root);
  const slotA = absoluteDirectory('slot A', options.slotA);
  const slotB = absoluteDirectory('slot B', options.slotB);
  const target = absoluteDirectory('target', options.target);
  if (slotA === slotB) fail('slot A and slot B must be different');
  if (path.dirname(slotA) !== root || path.dirname(slotB) !== root) {
    fail('slot A and slot B must be directly inside the cache root');
  }
  if (target !== slotA && target !== slotB) fail('target is not slot A or slot B');

  const gitMarker = path.join(target, '.git');
  if (!fs.existsSync(gitMarker)) fail('target is not a git checkout');
  const gitStat = fs.lstatSync(gitMarker);
  if (gitStat.isSymbolicLink() || (!gitStat.isFile() && !gitStat.isDirectory())) fail('target has an unsafe .git marker');
  const cargoTarget = path.join(target, 'desktop', 'target');
  const targetStat = fs.lstatSync(cargoTarget);
  if (targetStat.isSymbolicLink()) fail(`target directory is a symlink: ${cargoTarget}`);
  if (!targetStat.isDirectory()) fail(`target directory is not a directory: ${cargoTarget}`);

  const profiles = [];
  for (const entry of directoryEntries(cargoTarget)) {
    if (!entry.stat.isDirectory()) continue;
    const profile = path.join(entry.path, 'hotpatch');
    if (!fs.existsSync(profile)) continue;
    assertPlainDirectory('hotpatch profile', profile);
    profiles.push(profile);
  }
  return { live: currentLive(root, slotA, slotB), profiles, root, slotA, slotB, target };
}

function baselinePath(root, writing) {
  if (!options.baseline) fail('--baseline is required');
  if (!path.isAbsolute(options.baseline)) fail('--baseline must be an absolute path');
  const parent = fs.realpathSync(path.dirname(options.baseline));
  if (parent !== root) fail('--baseline must be directly inside the cache root');
  if (!/^hotpatch-retention-baseline-[A-Za-z0-9_-]+[.]json$/.test(path.basename(options.baseline))) {
    fail('--baseline has an unsafe name');
  }
  if (fs.existsSync(options.baseline)) {
    const stat = fs.lstatSync(options.baseline);
    if (stat.isSymbolicLink() || !stat.isFile()) fail('--baseline is not a regular file');
  } else if (!writing) {
    fail(`baseline does not exist: ${options.baseline}`);
  }
  return options.baseline;
}

function scanSavedTemps(profiles, target) {
  const temps = [];
  for (const profile of profiles) {
    const profileId = path.relative(target, profile);
    for (const entry of directoryEntries(path.join(profile, 'deps'))) {
      const info = savedTempInfo(entry.name);
      if (!info) continue;
      if (!entry.stat.isFile()) fail(`saved temp is not a file: ${entry.path}`);
      temps.push({
        ...entry,
        crate: info.crate,
        key: `${profileId}:${info.crate}`,
        relative: path.relative(target, entry.path),
      });
    }
  }
  return temps;
}

function writeBaseline(file, data) {
  const temporary = path.join(path.dirname(file), `.hotpatch-retention-baseline-${process.pid}-${randomUUID()}.tmp`);
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, `${JSON.stringify(data)}\n`);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(temporary, file);
  } catch (error) {
    fs.unlinkSync(temporary);
    throw error;
  }
}

function takeSnapshot(context) {
  const file = baselinePath(context.root, true);
  let ownedToken = '';
  const token = options.lockToken || (ownedToken = acquireLock(context.root, process.pid, 'snapshot'));
  try {
    assertHeldLock(context.root, token);
    const temps = scanSavedTemps(context.profiles, context.target);
    if (currentLive(context.root, context.slotA, context.slotB) !== context.live) {
      fail('live slot changed while the baseline was captured');
    }
    assertHeldLock(context.root, token);
    writeBaseline(file, {
      version: 2,
      target: context.target,
      live: context.live,
      createdAt: new Date().toISOString(),
      files: temps.map((entry) => [entry.relative, entry.stat.dev, entry.stat.ino, entry.stat.size, entry.stat.mtimeMs]),
    });
    output([`hotpatch-retention snapshot target=${path.basename(context.target)} saved_temp_files=${temps.length}`]);
  } finally {
    if (ownedToken) releaseLock(context.root, ownedToken);
  }
}

function readBaseline(context) {
  const file = baselinePath(context.root, false);
  const { data, stat } = readRegularJson(file, 'retention baseline');
  if (data.version !== 2 || data.target !== context.target || data.live !== context.live || !Array.isArray(data.files)) {
    fail('retention baseline does not match this target and live slot');
  }
  const deps = new Set(context.profiles.map((profile) => path.join(profile, 'deps')));
  const files = new Map();
  for (const record of data.files) {
    if (!Array.isArray(record) || record.length !== 5) fail('retention baseline has a malformed file record');
    const [relative, dev, ino, size, mtimeMs] = record;
    if (typeof relative !== 'string' || ![dev, ino, size, mtimeMs].every(Number.isFinite)) {
      fail('retention baseline has a malformed file record');
    }
    const absolute = path.resolve(context.target, relative);
    const back = path.relative(context.target, absolute);
    if (!back || back === '..' || back.startsWith(`..${path.sep}`) || path.isAbsolute(back)) {
      fail('retention baseline contains a path outside the target');
    }
    if (!deps.has(path.dirname(absolute)) || !savedTempInfo(path.basename(absolute))) {
      fail('retention baseline contains a non-temp path');
    }
    if (files.has(relative)) fail('retention baseline contains a duplicate path');
    files.set(relative, { dev, ino, mtimeMs, size });
  }
  return { file, files, stat };
}

function planSavedTemps(context, baseline) {
  const current = scanSavedTemps(context.profiles, context.target);
  const freshCrates = new Set();
  for (const entry of current) {
    const before = baseline.files.get(entry.relative);
    if (!before || !sameFileVersion(before, entry.stat)) freshCrates.add(entry.key);
  }
  const candidates = current
    .filter((entry) => {
      const before = baseline.files.get(entry.relative);
      return before && sameFileVersion(before, entry.stat) && freshCrates.has(entry.key);
    })
    .map((entry) => ({ ...entry, kind: 'file' }));
  return {
    candidates,
    freshCrates: [...freshCrates].map((key) => key.slice(key.lastIndexOf(':') + 1)).sort(),
    kept: current.length - candidates.length,
  };
}

function planProfile(profile) {
  const candidates = [];
  const detail = { profile: path.basename(path.dirname(profile)), keepDeps: '-', removeDeps: [] };
  const deps = directoryEntries(path.join(profile, 'deps'));
  const groups = new Map();
  for (const entry of deps) {
    if (savedTempInfo(entry.name)) continue;
    const match = /^threadbear_gpui-([0-9a-f]{16})(?:[.]|$)/.exec(entry.name);
    if (!match) continue;
    if (!entry.stat.isFile()) fail(`threadbear-gpui deps entry is not a file: ${entry.path}`);
    const group = groups.get(match[1]) ?? { hash: match[1], entries: [], sentinel: null };
    group.entries.push(entry);
    if (entry.name === `threadbear_gpui-${match[1]}.d`) group.sentinel = entry;
    groups.set(match[1], group);
  }
  const complete = [...groups.values()].filter((group) => group.sentinel);
  if (groups.size && !complete.length) fail(`no complete threadbear-gpui generation in ${path.join(profile, 'deps')}`);
  if (complete.length) {
    const keep = newest(complete.map((group) => ({ ...group, name: group.hash, stat: group.sentinel.stat })));
    detail.keepDeps = keep.hash;
    for (const group of groups.values()) {
      if (group.hash === keep.hash) continue;
      detail.removeDeps.push(group.hash);
      for (const entry of group.entries) candidates.push({ ...entry, kind: 'file' });
    }
  }

  const incremental = directoryEntries(path.join(profile, 'incremental')).filter((entry) => /^threadbear_gpui-[A-Za-z0-9_-]+$/.test(entry.name));
  if (incremental.length) {
    const keep = newest(incremental);
    for (const entry of incremental) {
      if (entry.path !== keep.path) candidates.push({ ...entry, kind: 'directory' });
    }
  }

  const profileEntries = directoryEntries(profile);
  const archives = profileEntries.filter((entry) => /^libdeps-[0-9a-f]{8}[.]a$/.test(entry.name));
  let keepArchive = null;
  if (archives.length) {
    keepArchive = newest(archives);
    for (const entry of archives) {
      if (entry.path !== keepArchive.path) candidates.push({ ...entry, kind: 'file' });
    }
  }
  const keepArchiveHash = keepArchive ? /^libdeps-([0-9a-f]{8})[.]a$/.exec(keepArchive.name)[1] : '';
  for (const entry of profileEntries) {
    const match = /^rlibs-([0-9a-f]{8})[.]txt$/.exec(entry.name);
    if (match && match[1] !== keepArchiveHash) candidates.push({ ...entry, kind: 'file' });
  }

  const build = path.join(profile, 'build');
  const buildEntries = directoryEntries(build);
  const legacy = buildEntries.filter((entry) => /^threadbear-gpui-[0-9a-f]{16}$/.test(entry.name));
  if (legacy.length) {
    const keep = newest(legacy);
    for (const entry of legacy) {
      if (entry.path !== keep.path) candidates.push({ ...entry, kind: 'directory' });
    }
  }
  const nested = path.join(build, 'threadbear-gpui');
  const nestedEntries = directoryEntries(nested).filter((entry) => /^[0-9a-f]{16}$/.test(entry.name));
  if (nestedEntries.length) {
    const keep = newest(nestedEntries);
    for (const entry of nestedEntries) {
      if (entry.path !== keep.path) candidates.push({ ...entry, kind: 'directory' });
    }
  }

  return { candidates, detail };
}

function measure(candidate, inodes) {
  const stat = fs.lstatSync(candidate.path);
  if (!sameInode(candidate.stat, stat)) fail(`generated entry changed while planning: ${candidate.path}`);
  const key = `${stat.dev}:${stat.ino}`;
  let files = 0;
  let directories = 0;
  const inode = inodes.get(key) ?? { blocks: stat.blocks, candidateLinks: 0, directory: stat.isDirectory(), links: stat.nlink };
  inode.candidateLinks += 1;
  inodes.set(key, inode);
  if (stat.isDirectory()) {
    directories += 1;
    for (const entry of directoryEntries(candidate.path)) {
      const child = measure({ ...entry, kind: entry.stat.isDirectory() ? 'directory' : 'file' }, inodes);
      files += child.files;
      directories += child.directories;
    }
  } else if (stat.isFile()) {
    files += 1;
  } else {
    fail(`generated entry has an unsupported type: ${candidate.path}`);
  }
  return { files, directories };
}

function ensureWithin(profile, candidate) {
  const relative = path.relative(profile, candidate.path);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    fail(`candidate escaped its profile: ${candidate.path}`);
  }
}

function retain(context) {
  const baseline = readBaseline(context);
  if (options.apply && context.target === context.live) fail('target is the live slot');
  let ownedToken = '';
  const token = options.apply
    ? (options.lockToken || (ownedToken = acquireLock(context.root, process.pid, 'apply')))
    : '';
  try {
    if (token) assertHeldLock(context.root, token);
    const savedTemps = planSavedTemps(context, baseline);
    const plans = context.profiles.map(planProfile);
    const candidates = [...new Map(
      [...savedTemps.candidates, ...plans.flatMap((plan) => plan.candidates)].map((candidate) => [candidate.path, candidate]),
    ).values()];
    const inodes = new Map();
    const totals = candidates.reduce((sum, candidate) => {
      const profile = context.profiles.find((entry) => candidate.path.startsWith(`${entry}${path.sep}`));
      if (!profile) fail(`candidate is outside a hotpatch profile: ${candidate.path}`);
      ensureWithin(profile, candidate);
      const measured = measure(candidate, inodes);
      sum.files += measured.files;
      sum.directories += measured.directories;
      return sum;
    }, { files: 0, directories: 0 });
    let reclaimableBytes = 0;
    let sharedBytes = 0;
    for (const inode of inodes.values()) {
      const bytes = inode.blocks * 512;
      if (inode.directory || inode.candidateLinks >= inode.links) reclaimableBytes += bytes;
      else sharedBytes += bytes;
    }

    if (currentLive(context.root, context.slotA, context.slotB) !== context.live) {
      fail('live slot changed while retention was planned');
    }
    const currentBaseline = fs.lstatSync(baseline.file);
    if (!sameFileVersion(baseline.stat, currentBaseline)) fail('retention baseline changed while planning');
    if (options.apply) {
      assertHeldLock(context.root, token);
      for (const candidate of candidates) {
        const current = fs.lstatSync(candidate.path);
        if (!sameInode(candidate.stat, current)) fail(`generated entry changed before removal: ${candidate.path}`);
        if (candidate.kind === 'directory') fs.rmSync(candidate.path, { recursive: true });
        else fs.unlinkSync(candidate.path);
      }
    }

    const detail = plans.map((plan) => `profile=${plan.detail.profile} keep_deps=${plan.detail.keepDeps} remove_deps=${plan.detail.removeDeps.join(',') || '-'}`);
    output([
      `hotpatch-retention mode=${options.apply ? 'apply' : 'dry-run'} target=${path.basename(context.target)} profiles=${context.profiles.length} remove_files=${totals.files} remove_dirs=${totals.directories} reclaimable_bytes_estimate=${reclaimableBytes} shared_bytes_not_counted=${sharedBytes} kept_saved_temp_files=${savedTemps.kept} saved_temp_pruned_crates=${savedTemps.freshCrates.join(',') || '-'}`,
      ...detail,
    ]);
  } finally {
    if (ownedToken) releaseLock(context.root, ownedToken);
  }
}

function main() {
  parseArgs();
  const root = absoluteDirectory('root', options.root);
  if (options.acquireLock) {
    if (!Number.isInteger(options.ownerPid) || options.ownerPid <= 0) fail('--owner-pid is required');
    process.stdout.write(`${acquireLock(root, options.ownerPid, options.purpose)}\n`);
    return;
  }
  if (options.releaseLock) {
    releaseLock(root, options.releaseLock);
    return;
  }
  const context = validateTarget();
  if (context.root !== root) fail('validated root changed');
  if (options.snapshot) takeSnapshot(context);
  else retain(context);
}

try {
  main();
} catch (error) {
  const line = `hotpatch-retention refused: ${error.message}`;
  process.stderr.write(`${line}\n`);
  if (options.log) {
    try {
      fs.appendFileSync(options.log, `${new Date().toISOString()} ${line}\n`);
    } catch {}
  }
  process.exitCode = error instanceof LockBusyError ? 75 : 2;
}
