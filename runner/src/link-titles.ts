// Real titles for the Links in a thread's Highlights (highlights.ts). The
// runner finds a link with no title of its own: a PR shows as
// "convex/workflow#353" and a page as its address, which Seth asked to
// replace with the title (26 Nov 2026). A PR's title comes from
// `gh pr view --json title`, so private repos work; a page's from the
// <title> (or og:title) of its HTML, read with one GET.
//
// The GET is left out for addresses that could do something when opened or
// that only this Mac can reach: anything with a query string (sign-in and
// unsubscribe links carry their tokens there), localhost, .local names and
// private or loopback IP addresses.
import { gh as realGh, type Gh } from './land-gate.ts';
import { parsePrUrl } from './github-pr.ts';
import os from 'node:os';

export type LinkTitleLookup = (item: { kind: 'pr' | 'link'; url: string }) => Promise<string | undefined>;

const FETCH_TIMEOUT_MS = 8000;
// The <title> is in the <head>: no need to read a whole page for it.
const HEAD_BYTES = 256 * 1024;
const TITLE_MAX = 200;

export function linkTitles(opts: { gh?: Gh; fetch?: typeof fetch } = {}): LinkTitleLookup {
  const gh = opts.gh ?? realGh;
  const get = opts.fetch ?? fetch;
  return async ({ kind, url }) => {
    if (kind === 'pr') return prTitle(url, gh);
    return pageTitle(url, get);
  };
}

async function prTitle(url: string, gh: Gh): Promise<string | undefined> {
  const ref = parsePrUrl(url);
  if (!ref) return undefined;
  // -R and the temp folder, as github-pr.ts does, so no checkout's git
  // config or hooks run.
  const out = await gh(['pr', 'view', String(ref.number), '-R', `${ref.owner}/${ref.repo}`, '--json', 'title'], os.tmpdir());
  if (!out.ok) return undefined;
  try {
    return tidy(String(JSON.parse(out.stdout).title ?? ''));
  } catch {
    return undefined;
  }
}

export function fetchable(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
  if (u.search || u.username || u.password) return false;
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return false;
  if (!host.includes('.') && !host.includes(':')) return false; // a bare machine name
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    const [a, b] = host.split('.').map(Number);
    if (a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)) return false;
  }
  if (host.includes(':')) return false; // IPv6 literals: rarely a page anyone names
  return true;
}

async function pageTitle(url: string, get: typeof fetch): Promise<string | undefined> {
  if (!fetchable(url)) return undefined;
  try {
    const res = await get(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), redirect: 'follow', headers: { 'User-Agent': 'Mozilla/5.0 (compatible; threadbear-runner)', Accept: 'text/html' } });
    if (!res.ok || !/text\/html|application\/xhtml/i.test(res.headers.get('content-type') ?? '')) {
      await res.body?.cancel();
      return undefined;
    }
    return titleIn(await readHead(res));
  } catch {
    return undefined;
  }
}

async function readHead(res: Response): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (size < HEAD_BYTES) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.length;
  }
  await reader.cancel().catch(() => {});
  return Buffer.concat(chunks).toString('utf8');
}

// og:title first: sites like GitHub put the bare page name there and
// " · GitHub" or a site name after the <title>.
export function titleIn(html: string): string | undefined {
  const og = /<meta\b[^>]*\bproperty\s*=\s*["']og:title["'][^>]*>/i.exec(html)?.[0];
  const ogContent = og && /\bcontent\s*=\s*("([^"]*)"|'([^']*)')/i.exec(og);
  const fromOg = ogContent ? tidy(decodeEntities(ogContent[2] ?? ogContent[3] ?? '')) : undefined;
  if (fromOg) return fromOg;
  const t = /<title\b[^>]*>([\s\S]{0,2000}?)<\/title>/i.exec(html)?.[1];
  return t ? tidy(decodeEntities(t)) : undefined;
}

function tidy(s: string): string | undefined {
  const t = s.replace(/\s+/g, ' ').trim();
  if (!t) return undefined;
  return t.length > TITLE_MAX ? `${t.slice(0, TITLE_MAX - 1)}…` : t;
}

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', middot: '·', hellip: '…', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“' };

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
    }
    return NAMED[e.toLowerCase()] ?? m;
  });
}
