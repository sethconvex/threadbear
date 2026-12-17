import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Logger } from './log.ts';

// Piglet's own Quit writes the "quit" file, and opening it again removes it.
export function pigletToOpen(home: string, platform: NodeJS.Platform = process.platform): string | undefined {
  const app = path.join(home, 'Applications/Piglet.app');
  if (platform !== 'darwin' || !fs.existsSync(app)) return undefined;
  return fs.existsSync(path.join(home, 'Library/Application Support/Piglet/quit')) ? undefined : app;
}

export function openPiglet(log: Logger, home = os.homedir()): void {
  const app = pigletToOpen(home);
  if (!app) return;
  // `open` hands its environment to the app, so it gets none of the runner's.
  execFile('/usr/bin/open', ['-g', app], { env: { HOME: home, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' }, timeout: 30_000 }, (e) => {
    if (e) log.warn('could not open Piglet', { error: String(e) });
  });
}
