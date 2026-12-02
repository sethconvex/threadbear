import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildCapturedShot,
  configuredBuildHosts,
  filterStories,
  loadCatalog,
  mergePlatformCaptures,
  parseThemes,
  readPngSize,
  resolveIosBundleId,
  saveBaseline,
  shotKey,
  shotRelativePath,
  validateCatalog,
} from '../../../scripts/stories/lib.ts';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

// Minimal valid 2x3 PNG (only signature + IHDR needed by readPngSize).
function makeFakePng(width: number, height: number, fillByte: number): Buffer {
  const buf = Buffer.alloc(32, fillByte);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

test('shared/stories/catalog.json is valid and references existing mock-runner fixtures', () => {
  const catalog = loadCatalog(REPO);
  assert.equal(catalog.version, 1);
  assert.ok(catalog.stories.length >= 10, 'expected at least 10 core UI stories');
  assert.deepEqual(
    catalog.platforms.map((p) => p.id),
    ['desktop', 'ios', 'android', 'web'],
  );
  // Every desktop story with an open step was checked against mock-runner/fixtures by loadCatalog.
  const desktopSupported = catalog.stories.filter((s) => s.platforms.desktop.status === 'supported');
  const iosSupported = catalog.stories.filter((s) => s.platforms.ios.status === 'supported');
  assert.ok(desktopSupported.length >= 9);
  assert.ok(iosSupported.length >= 10);
});

test('validateCatalog rejects unsafe ids, duplicate ids, missing fixtures, and unsupported without reason', () => {
  const bad = {
    version: 1,
    themes: ['dark', 'neon'],
    platforms: [
      { id: 'desktop', label: 'Mac', engine: 'GPUI', kind: 'desktop', defaultSize: '1280x820' },
      { id: 'ios', label: 'iPhone', engine: 'SwiftUI', kind: 'mobile', defaultSize: '1320x2868' },
      { id: 'android', label: 'Android', engine: 'Compose', kind: 'mobile', defaultSize: '1080x2400' },
      { id: 'web', label: 'Web', engine: 'React', kind: 'web', defaultSize: '1280x820' },
    ],
    stories: [
      {
        id: '../escape',
        group: 'Bad',
        title: 'Escape',
        description: 'Unsafe path',
        platforms: {
          desktop: { status: 'planned' },
          ios: { status: 'planned' },
          android: { status: 'planned' },
          web: { status: 'planned' },
        },
      },
      {
        id: 'thread/dup',
        group: 'Thread',
        title: 'First',
        description: 'Missing fixture',
        platforms: {
          desktop: { status: 'supported', steps: [{ cmd: 'open', id: 'does_not_exist_123' }] },
          ios: { status: 'planned' },
          android: { status: 'planned' },
          web: { status: 'unsupported', reason: '' },
        },
      },
      {
        id: 'thread/dup',
        group: 'Thread',
        title: 'Second',
        description: 'Duplicate id',
        platforms: {
          desktop: { status: 'planned' },
          ios: { status: 'planned' },
          android: { status: 'planned' },
          web: { status: 'planned' },
        },
      },
    ],
  };

  const { errors } = validateCatalog(bad, REPO);
  assert.ok(errors.some((e) => e.includes('unknown theme')));
  assert.ok(errors.some((e) => e.includes('invalid story id')));
  assert.ok(errors.some((e) => e.includes('duplicate story id')));
  assert.ok(errors.some((e) => e.includes('not found in mock-runner/fixtures')));
  assert.ok(errors.some((e) => e.includes('unsupported recipe needs a reason')));
});

test('shotRelativePath prevents path traversal and produces deterministic paths', () => {
  assert.equal(shotRelativePath('desktop', 'dark', 'thread/approval'), 'shots/desktop/dark/thread__approval.png');
  assert.equal(shotRelativePath('ios', 'light', 'inbox/empty', 'baseline'), 'baseline/ios/light/inbox__empty.png');
  assert.throws(() => shotRelativePath('desktop', 'dark', '../etc/passwd'));
  assert.throws(() => shotRelativePath('desktop', 'dark', 'a/b/c'));
});

test('manifest merge preserves other platforms and tracks baseline diffs', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-stories-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const catalog = loadCatalog(REPO);
  const macRel = shotRelativePath('desktop', 'dark', 'thread/approval');
  const macFull = path.join(dir, macRel);
  fs.mkdirSync(path.dirname(macFull), { recursive: true });
  fs.writeFileSync(macFull, makeFakePng(2560, 1640, 1));

  assert.deepEqual(readPngSize(macFull), { width: 2560, height: 1640 });

  const shot1 = buildCapturedShot(dir, 'desktop', 'dark', 'thread/approval', null, '2026-12-02T00:00:00Z');
  assert.equal(shot1.baselineDiff, 'no-baseline');
  mergePlatformCaptures(dir, catalog, 'desktop', {
    host: 'test-mac',
    themes: ['dark'],
    shots: [shot1],
    errors: [],
    capturedAt: '2026-12-02T00:00:00Z',
  });

  // Save baseline, then capture an iOS shot (new vs baseline) and modify the Mac shot (changed vs baseline).
  const baseline = saveBaseline(dir, '2026-12-02T00:01:00Z');
  assert.ok(baseline.shots[shotKey('desktop', 'dark', 'thread/approval')]);

  const iosRel = shotRelativePath('ios', 'dark', 'thread/approval');
  const iosFull = path.join(dir, iosRel);
  fs.mkdirSync(path.dirname(iosFull), { recursive: true });
  fs.writeFileSync(iosFull, makeFakePng(1320, 2868, 2));

  const iosShot = buildCapturedShot(dir, 'ios', 'dark', 'thread/approval', baseline, '2026-12-02T00:02:00Z');
  assert.equal(iosShot.baselineDiff, 'new');
  const afterIos = mergePlatformCaptures(dir, catalog, 'ios', {
    host: 'test-sim',
    themes: ['dark'],
    shots: [iosShot],
    errors: [],
    capturedAt: '2026-12-02T00:02:00Z',
  });

  // Desktop shot was preserved alongside iOS shot.
  assert.equal(afterIos.shots[shotKey('desktop', 'dark', 'thread/approval')]?.baselineDiff, 'unchanged');
  assert.equal(afterIos.shots[shotKey('ios', 'dark', 'thread/approval')]?.baselineDiff, 'new');

  // Now change desktop bytes and re-merge.
  fs.writeFileSync(macFull, makeFakePng(2560, 1640, 9));
  const shot2 = buildCapturedShot(dir, 'desktop', 'dark', 'thread/approval', baseline, '2026-12-02T00:03:00Z');
  assert.equal(shot2.baselineDiff, 'changed');
  assert.equal(shot2.baselineFile, 'baseline/desktop/dark/thread__approval.png');
});

test('filterStories, parseThemes, resolveIosBundleId and configuredBuildHosts behave cleanly', (t) => {
  const catalog = loadCatalog(REPO);
  assert.ok(filterStories(catalog, 'thread/').every((s) => s.id.startsWith('thread/')));
  assert.equal(filterStories(catalog, 'inbox/empty').length, 1);
  assert.deepEqual(parseThemes('dark'), ['dark']);
  assert.deepEqual(parseThemes('light,dark,light'), ['light', 'dark']);
  assert.throws(() => parseThemes('sepia'));

  assert.equal(resolveIosBundleId(REPO, {}), 'com.mikecann.threadbear');
  assert.equal(resolveIosBundleId(REPO, { TB_IOS_BUNDLE_ID: 'dev.fork.threadbear' }), 'dev.fork.threadbear');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-stories-cfg-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const cfg = path.join(tmp, 'runner.json');
  fs.writeFileSync(cfg, JSON.stringify({ updateBuildHosts: ['tinker-desk', 'bad host; rm -rf /', 'mac-2.local'] }));
  assert.deepEqual(configuredBuildHosts(cfg), ['tinker-desk', 'mac-2.local']);
  assert.deepEqual(configuredBuildHosts(path.join(tmp, 'missing.json')), []);
});
