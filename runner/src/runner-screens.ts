// Runner screens (experiment runnerScreens): the owner lists a web address
// for a runner's screen in this runner's runner.json, such as a Voxl stream
// on that machine, and runners.list passes it on as that runner's
// `screenUrl`, so the app's Runners panel can offer to open it in the
// browser. Nothing here starts, reaches or checks the screen itself, and
// nothing goes to the backend: the addresses stay in this Mac's runner.json.
//
//   "screens": { "studio": "https://studio.example.ts.net:6901/" }
//
// Keyed by a runner's name (any case) or id. Only https addresses, or http
// on this Mac's own loopback, are passed on.
import { peekRunnerJson } from './config.ts';
import { experimentOn } from './experiments.ts';

export const SCREENS_EXPERIMENT = 'runnerScreens';

// A web address the app may open, or undefined.
export function screenUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.length > 2000) return undefined;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return undefined;
  }
  if (url.username || url.password) return undefined;
  const loopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
  if (url.protocol === 'https:' || (url.protocol === 'http:' && loopback)) return url.href;
  return undefined;
}

// Each runner with the screen address runner.json gives it, while the
// experiment is on; the list as it was otherwise.
export function withScreens<T extends { id: string; name: string }>(home: string, runners: T[]): (T & { screenUrl?: string })[] {
  if (!experimentOn(home, SCREENS_EXPERIMENT)) return runners;
  const screens = peekRunnerJson(home).screens;
  if (!screens || typeof screens !== 'object' || Array.isArray(screens)) return runners;
  const byKey = new Map<string, string>();
  for (const [key, value] of Object.entries(screens)) {
    const url = screenUrl(value);
    if (url) byKey.set(key.trim().toLowerCase(), url);
  }
  return runners.map((r) => {
    const url = byKey.get(r.id.toLowerCase()) ?? byKey.get(r.name.trim().toLowerCase());
    return url ? { ...r, screenUrl: url } : r;
  });
}
