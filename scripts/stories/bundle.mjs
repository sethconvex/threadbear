#!/usr/bin/env node
// Builds a single self-contained HTML bundle from .stories/ (for sharing or viewing inline in Threadbear).
// Optionally downscales/converts screenshots via macOS `sips` so the bundle stays well under 10 MB.
//
// Usage:
//   node scripts/stories/bundle.mjs [--dir .stories] [--out .stories/gallery.html] [--max-px 1400] [--raw]
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadManifest } from './lib.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = fs.realpathSync(path.resolve(here, '../..'));

let dir = path.join(repoRoot, '.stories');
let outFile = '';
let maxPx = 1400;
let rawPng = false;

const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--dir') dir = path.resolve(argv[++i] ?? dir);
  else if (argv[i] === '--out') outFile = path.resolve(argv[++i] ?? '');
  else if (argv[i] === '--max-px') maxPx = Number(argv[++i] ?? maxPx);
  else if (argv[i] === '--raw') rawPng = true;
}
if (!outFile) outFile = path.join(dir, 'gallery.html');

const manifest = loadManifest(dir);
if (!manifest) {
  console.error(`No manifest.json in ${dir}; capture stories first.`);
  process.exit(1);
}

const viewerHtml = fs.readFileSync(path.join(here, 'viewer.html'), 'utf8');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-stories-bundle-'));
const hasSips = process.platform === 'darwin' && !rawPng && spawnSync('which', ['sips']).status === 0;

function encodeImage(relPath) {
  const src = path.join(dir, relPath);
  if (!fs.existsSync(src)) return null;
  if (hasSips) {
    const outJpg = path.join(tmpDir, `${relPath.replace(/[^a-zA-Z0-9._-]/g, '_')}.jpg`);
    const r = spawnSync('sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '80', '-Z', String(maxPx), src, '--out', outJpg], {
      encoding: 'utf8',
    });
    if (r.status === 0 && fs.existsSync(outJpg)) {
      return `data:image/jpeg;base64,${fs.readFileSync(outJpg).toString('base64')}`;
    }
  }
  return `data:image/png;base64,${fs.readFileSync(src).toString('base64')}`;
}

const assets = {};
try {
  for (const shot of Object.values(manifest.shots)) {
    const cur = encodeImage(shot.file);
    if (cur) assets[shot.file] = cur;
    if (shot.baselineFile && !assets[shot.baselineFile]) {
      const base = encodeImage(shot.baselineFile);
      if (base) assets[shot.baselineFile] = base;
    }
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

const payload = JSON.stringify({ manifest, assets }).replace(/<\/script/gi, '<\\/script');
const injected = viewerHtml.replace('</head>', `<script>window.__STORIES_BUNDLE__ = ${payload};</script>\n</head>`);

fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, injected);
const mb = (fs.statSync(outFile).size / (1024 * 1024)).toFixed(2);
console.log(`Wrote ${outFile} (${Object.keys(assets).length} images, ${mb} MB)`);
