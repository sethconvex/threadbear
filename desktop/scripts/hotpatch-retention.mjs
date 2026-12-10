#!/usr/bin/env node
// Bounds dx/Cargo's hot-patch output after a successful standby build.
// Dry-run is the default. Applying requires both named slots, a live marker
// pointing at the other slot, an exclusive lock, and exact generated names.
// It never visits dependency artifacts that do not belong to threadbear-gpui.
import fs from 'node:fs';
import path from 'node:path';

const options = {
  apply: false,
  dryRun: false,
  log: '',
  root: '',
  slotA: '',
  slotB: '',
  target: '',
};

function usage() {
  return `usage: hotpatch-retention.mjs --root DIR --slot-a DIR --slot-b DIR --target DIR [--dry-run | --apply] [--log FILE]

Plans bounded retention by default. --apply removes only superseded
threadbear-gpui generations from the named standby slot.`;
}

function parseArgs() {
  for (let i = 2; i < process.argv.length; i += 1) {
    const arg = process.argv[i];
    if (arg === '--apply') {
      if (options.dryRun) fail('--apply and --dry-run cannot be used together');
      options.apply = true;
      continue;
    }
    if (arg === '--dry-run') {
      if (options.apply) fail('--apply and --dry-run cannot be used together');
      options.dryRun = true;
      continue;
    }
    if (arg === '-h' || arg === '--help') {
      console.log(usage());
      process.exit(0);
    }
    const key = new Map([
      ['--log', 'log'],
      ['--root', 'root'],
      ['--slot-a', 'slotA'],
      ['--slot-b', 'slotB'],
      ['--target', 'target'],
    ]).get(arg);
    if (!key || i + 1 >= process.argv.length) fail(`unknown or incomplete argument: ${arg}`);
    options[key] = process.argv[++i];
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

function acquireLock(root) {
  const lock = path.join(root, 'hotpatch-retention.lock');
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(lock, 'wx', 0o600);
      fs.writeFileSync(fd, `${JSON.stringify({ pid: process.pid, target: options.target, startedAt: new Date().toISOString() })}\n`);
      return { fd, lock, stat: fs.fstatSync(fd) };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }

    // Reclaim only a well-formed lock whose owner no longer exists. The
    // inode comparison keeps two reclaimers from unlinking a new lock.
    let fd;
    try {
      const lockStat = fs.lstatSync(lock);
      if (lockStat.isSymbolicLink() || !lockStat.isFile()) fail('retention lock is not a regular file');
      fd = fs.openSync(lock, 'r');
      const stat = fs.fstatSync(fd);
      const body = fs.readFileSync(fd, 'utf8');
      const pid = JSON.parse(body).pid;
      if (!Number.isInteger(pid) || pid <= 0) fail('retention lock is malformed');
      try {
        process.kill(pid, 0);
        fail(`retention lock is held by pid ${pid}`);
      } catch (error) {
        if (error.message.startsWith('retention lock is held')) throw error;
        if (error.code !== 'ESRCH') fail(`retention lock owner ${pid} cannot be checked`);
      }
      const current = fs.lstatSync(lock);
      if (!sameInode(stat, current)) fail('retention lock changed while it was checked');
      fs.unlinkSync(lock);
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }
  fail('could not acquire retention lock');
}

function releaseLock(lock) {
  try {
    const current = fs.lstatSync(lock.lock);
    if (!sameInode(lock.stat, current)) fail('retention lock changed before release');
    fs.unlinkSync(lock.lock);
  } finally {
    fs.closeSync(lock.fd);
  }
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

function planProfile(profile) {
  const candidates = [];
  const detail = { profile: path.basename(path.dirname(profile)), keepDeps: '-', removeDeps: [] };
  const deps = directoryEntries(path.join(profile, 'deps'));
  const groups = new Map();
  for (const entry of deps) {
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

function main() {
  const root = absoluteDirectory('root', options.root);
  const slotA = absoluteDirectory('slot A', options.slotA);
  const slotB = absoluteDirectory('slot B', options.slotB);
  const target = absoluteDirectory('target', options.target);
  if (slotA === slotB) fail('slot A and slot B must be different');
  if (target !== slotA && target !== slotB) fail('target is not slot A or slot B');

  // A dry-run is strictly read-only, including in the cache root. Apply uses
  // the lock that the hotpatch swap observes before it changes live slots.
  const lock = options.apply ? acquireLock(root) : null;
  try {
    const live = currentLive(root, slotA, slotB);
    if (options.apply && target === live) fail('target is the live slot');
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

    const plans = profiles.map(planProfile);
    const candidates = plans.flatMap((plan) => plan.candidates);
    const inodes = new Map();
    const totals = candidates.reduce((sum, candidate) => {
      const profile = profiles.find((entry) => candidate.path.startsWith(`${entry}${path.sep}`));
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
      // Directories cannot be hard-linked by these generated trees. A file
      // counts only when every hard link is in the removal plan; otherwise
      // deleting the candidate names does not give its blocks back.
      if (inode.directory || inode.candidateLinks >= inode.links) reclaimableBytes += bytes;
      else sharedBytes += bytes;
    }

    // Re-read the marker after the potentially long scan. A read-only plan
    // is discarded if it raced a swap; apply additionally holds the lock
    // that the patched hotpatch swap observes.
    if (currentLive(root, slotA, slotB) !== live) fail('live slot changed while retention was planned');
    if (options.apply) {
      for (const candidate of candidates) {
        const current = fs.lstatSync(candidate.path);
        if (!sameInode(candidate.stat, current)) fail(`generated entry changed before removal: ${candidate.path}`);
        if (candidate.kind === 'directory') fs.rmSync(candidate.path, { recursive: true });
        else fs.unlinkSync(candidate.path);
      }
    }

    const detail = plans.map((plan) => `profile=${plan.detail.profile} keep_deps=${plan.detail.keepDeps} remove_deps=${plan.detail.removeDeps.join(',') || '-'}`);
    output([
      `hotpatch-retention mode=${options.apply ? 'apply' : 'dry-run'} target=${path.basename(target)} profiles=${profiles.length} remove_files=${totals.files} remove_dirs=${totals.directories} reclaimable_bytes_estimate=${reclaimableBytes} shared_bytes_not_counted=${sharedBytes}`,
      ...detail,
    ]);
  } finally {
    if (lock) releaseLock(lock);
  }
}

try {
  parseArgs();
  main();
} catch (error) {
  const line = `hotpatch-retention refused: ${error.message}`;
  process.stderr.write(`${line}\n`);
  if (options.log) {
    try {
      fs.appendFileSync(options.log, `${new Date().toISOString()} ${line}\n`);
    } catch {}
  }
  process.exitCode = 2;
}
