import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pigletToOpen } from '../../src/piglet.ts';

test('Piglet opens with the runner when installed, unless it was quit', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'piglet-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  assert.equal(pigletToOpen(home, 'darwin'), undefined);
  const app = path.join(home, 'Applications/Piglet.app');
  fs.mkdirSync(app, { recursive: true });
  assert.equal(pigletToOpen(home, 'darwin'), app);
  assert.equal(pigletToOpen(home, 'linux'), undefined);
  const support = path.join(home, 'Library/Application Support/Piglet');
  fs.mkdirSync(support, { recursive: true });
  fs.writeFileSync(path.join(support, 'quit'), '');
  assert.equal(pigletToOpen(home, 'darwin'), undefined);
});
