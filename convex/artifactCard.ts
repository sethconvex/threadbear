import { escapeHtml } from './shareCard.ts';

export const CARD_WIDTH = 1200;
export const CARD_HEIGHT = 630;
export const CARD_VERSION = 1;
export const CARD_SUFFIX = '/card.png';
// <title>, meta tags and the first paragraph sit near the top of any page
// worth a card; past this we stop reading.
export const CARD_SCAN_BYTES = 128 * 1024;

export type PageCardText = { title?: string; description?: string };

const NAMED: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: '—', ndash: '–', hellip: '…',
  rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', middot: '·', bull: '•', rarr: '→', larr: '←', times: '×', copy: '©',
};

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
    }
    return NAMED[e.toLowerCase()] ?? m;
  });
}

function clean(s: string): string {
  return decodeEntities(s.replace(/<[^>]*>/g, ' '))
    .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function clip(s: string, max: number): string {
  const chars = Array.from(s);
  if (chars.length <= max) return s;
  const cut = chars.slice(0, max).join('');
  const space = cut.lastIndexOf(' ');
  return (space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,.;:–—-]+$/, '') + '…';
}

// Every search below moves forward with indexOf and stops at the first
// unclosed tag, so a page of 100k "<p" costs one pass, not one per tag.
const asciiLower = (s: string) => s.replace(/[A-Z]+/g, (m) => m.toLowerCase());
const INNER_MAX = 4096;

function* openTags(lower: string, name: string, from = 0): Generator<{ start: number; end: number }> {
  for (let at = lower.indexOf(`<${name}`, from); at !== -1; at = lower.indexOf(`<${name}`, at + 1)) {
    const after = lower.charCodeAt(at + name.length + 1);
    if (!(after === 62 || after === 47 || after <= 32)) continue;
    const gt = lower.indexOf('>', at);
    if (gt === -1) return;
    yield { start: at, end: gt + 1 };
    at = gt;
  }
}

function stripRaw(page: string): string {
  const lower = asciiLower(page);
  let out = '';
  let at = 0;
  const open = /<!--|<(script|style|template|noscript|svg|textarea)[\s/>]/g;
  for (let m = open.exec(lower); m; m = open.exec(lower)) {
    out += page.slice(at, m.index) + ' ';
    const close = m[1] ? `</${m[1]}` : '-->';
    const end = lower.indexOf(close, m.index + m[0].length);
    if (end === -1) return out;
    const gt = m[1] ? lower.indexOf('>', end) : end + 2;
    if (gt === -1) return out;
    at = gt + 1;
    open.lastIndex = at;
  }
  return out + page.slice(at);
}

function elementText(page: string, lower: string, name: string, from = 0): { text: string; next: number } | null {
  for (const tag of openTags(lower, name, from)) {
    const close = lower.indexOf(`</${name}`, tag.end);
    if (close === -1) return null;
    return { text: clean(page.slice(tag.end, Math.min(close, tag.end + INNER_MAX))), next: close };
  }
  return null;
}

function metaContent(page: string, lower: string, attr: 'name' | 'property', key: string): string | undefined {
  for (const tag of openTags(lower, 'meta')) {
    const raw = page.slice(tag.start, Math.min(tag.end, tag.start + INNER_MAX));
    const name = raw.match(new RegExp(`\\s${attr}\\s*=\\s*["']?([^"'\\s>]+)`, 'i'))?.[1];
    if (name?.toLowerCase() !== key) continue;
    const content = raw.match(/\scontent\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const value = clean(content?.[1] ?? content?.[2] ?? content?.[3] ?? '');
    if (value) return value;
  }
  return undefined;
}

export function pageCardText(html: string): PageCardText {
  const page = stripRaw(html);
  const lower = asciiLower(page);
  const title =
    metaContent(page, lower, 'property', 'og:title') ||
    elementText(page, lower, 'title')?.text ||
    elementText(page, lower, 'h1')?.text;
  let description = metaContent(page, lower, 'property', 'og:description') ?? metaContent(page, lower, 'name', 'description');
  for (let p = elementText(page, lower, 'p'), tries = 0; !description && p && tries < 200; p = elementText(page, lower, 'p', p.next), tries++) {
    if (p.text.length >= 40) description = p.text;
  }
  return {
    ...(title ? { title: clip(title, 120) } : {}),
    ...(description ? { description: clip(description, 220) } : {}),
  };
}

// A page published from index.html is titled "index" until its own
// <title> says otherwise.
export function displayTitle(stored: string, text: PageCardText): string {
  return text.title ?? stored;
}

export type Measure = (text: string, font: { size: number; weight: 400 | 700 }) => number;

function wrap(text: string, width: number, maxLines: number, measure: (s: string) => number): { lines: string[]; fits: boolean } {
  const words = text.split(' ');
  const lines: string[] = [];
  let line = '';
  for (let i = 0; i < words.length; i++) {
    const next = line ? `${line} ${words[i]}` : words[i]!;
    if (!line || measure(next) <= width) {
      line = next;
      continue;
    }
    lines.push(line);
    line = words[i]!;
    if (lines.length === maxLines) return { lines: ellipsize(lines, words.slice(i).join(' '), width, measure), fits: false };
  }
  if (line) lines.push(line);
  const fits = lines.length <= maxLines && lines.every((l) => measure(l) <= width);
  return { lines: fits ? lines : ellipsize(lines.slice(0, maxLines), '', width, measure), fits };
}

function ellipsize(lines: string[], rest: string, width: number, measure: (s: string) => number): string[] {
  let last = lines[lines.length - 1]! + (rest ? ' ' : '');
  while (last && measure(`${last.trimEnd()}…`) > width) last = last.slice(0, -1);
  lines[lines.length - 1] = `${last.replace(/[\s,.;:–—-]+$/, '')}…`;
  return lines;
}

export const CARD_FONTS = { title: 'Allo', brand: 'Caveat' } as const;

export function cardSvg(text: { title: string; description?: string }, measure: Measure, icon?: string): string {
  const left = 80;
  const textWidth = icon ? 650 : CARD_WIDTH - 2 * left;

  let titleSize = 76;
  let title = wrap(text.title, textWidth, 3, (s) => measure(s, { size: titleSize, weight: 700 }));
  while (!title.fits && titleSize > 52) {
    titleSize -= 4;
    title = wrap(text.title, textWidth, 3, (s) => measure(s, { size: titleSize, weight: 700 }));
  }
  const titleLead = Math.round(titleSize * 1.12);

  const descSize = 30;
  const descLead = 42;
  const descMax = title.lines.length >= 3 ? 2 : 3;
  const desc = text.description ? wrap(text.description, textWidth, descMax, (s) => measure(s, { size: descSize, weight: 400 })).lines : [];

  const blockHeight = title.lines.length * titleLead + (desc.length ? 28 + desc.length * descLead : 0);
  const top = 150;
  const bottom = CARD_HEIGHT - 70;
  let y = top + Math.max(0, (bottom - top - blockHeight) / 2) + titleSize * 0.82;

  const parts: string[] = [];
  for (const line of title.lines) {
    parts.push(`<text x="${left}" y="${y.toFixed(1)}" font-family="${CARD_FONTS.title}" font-weight="700" font-size="${titleSize}" fill="#f6f3ea">${escapeHtml(line)}</text>`);
    y += titleLead;
  }
  y += 28 - titleLead + descLead;
  for (const line of desc) {
    parts.push(`<text x="${left}" y="${y.toFixed(1)}" font-family="${CARD_FONTS.title}" font-weight="400" font-size="${descSize}" fill="#a7b4a9">${escapeHtml(line)}</text>`);
    y += descLead;
  }

  const bear = icon
    ? `<g filter="url(#glow)"><rect x="808" y="155" width="320" height="320" rx="64" fill="#1c2a1e"/></g>
  <image x="808" y="155" width="320" height="320" href="${icon}" clip-path="url(#round)" preserveAspectRatio="xMidYMid slice"/>
  <rect x="808.5" y="155.5" width="319" height="319" rx="64" fill="none" stroke="#ffffff" stroke-opacity=".12"/>`
    : '';

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${CARD_WIDTH}" height="${CARD_HEIGHT}" viewBox="0 0 ${CARD_WIDTH} ${CARD_HEIGHT}">
  <defs>
    <radialGradient id="bg" cx="0.85" cy="0.3" r="0.9">
      <stop offset="0" stop-color="#173322"/>
      <stop offset="0.55" stop-color="#0f1912"/>
      <stop offset="1" stop-color="#0b110d"/>
    </radialGradient>
    <clipPath id="round"><rect x="808" y="155" width="320" height="320" rx="64"/></clipPath>
    <filter id="glow" x="-40%" y="-40%" width="180%" height="180%"><feGaussianBlur stdDeviation="28"/></filter>
  </defs>
  <rect width="${CARD_WIDTH}" height="${CARD_HEIGHT}" fill="url(#bg)"/>
  <rect x="0" y="0" width="${CARD_WIDTH}" height="8" fill="#3fd16b"/>
  <text x="${left}" y="104" font-family="${CARD_FONTS.brand}" font-weight="700" font-size="52" fill="#6fe08f">Threadbear</text>
  ${parts.join('\n  ')}
  ${bear}
</svg>`;
}
