import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cardSvg, displayTitle, pageCardText } from '../../../convex/artifactCard.ts';
import { artifactCardSlug, artifactPage } from '../../../convex/artifactPage.ts';

const slug = '8fd09e30f5903a93471048c1c6c32d33';

test('a page card takes its title from og:title, then <title>, then the first <h1>', () => {
  assert.equal(pageCardText('<title>How the Rust client works offline</title>').title, 'How the Rust client works offline');
  assert.equal(pageCardText('<meta property="og:title" content="Shared name"><title>Tab name</title>').title, 'Shared name');
  assert.equal(pageCardText('<title> </title><h1>Q3 <em>plan</em></h1>').title, 'Q3 plan');
  assert.equal(pageCardText('<title>Tom &amp; Jerry&#39;s &mdash; notes</title>').title, "Tom & Jerry's — notes");
  assert.equal(pageCardText('<script>document.title="<title>x</title>"</script><p>hi</p>').title, undefined);
});

test('a page card describes itself with its meta description or its first real paragraph', () => {
  assert.equal(pageCardText('<meta name="description" content="Short and set.">').description, 'Short and set.');
  const html = '<p>Hi</p><p>This paragraph is long enough to say what the page is about.</p>';
  assert.equal(pageCardText(html).description, 'This paragraph is long enough to say what the page is about.');
  const long = pageCardText(`<p>${'word '.repeat(100)}</p>`).description!;
  assert.ok(long.length <= 221 && long.endsWith('…'));
});

test('a page with no title of its own keeps the stored one', () => {
  assert.equal(displayTitle('index', {}), 'index');
  assert.equal(displayTitle('index', { title: 'Real' }), 'Real');
});

test('the card route takes one slug', () => {
  assert.equal(artifactCardSlug(`/a/${slug}/card.png`), slug);
  for (const path of [`/a/${slug}`, `/a/${slug}/card.jpg`, '/a/card.png', `/a/x${slug}/card.png`]) assert.equal(artifactCardSlug(path), null, path);
});

test('a public page carries its share card in the outer page', async () => {
  const card = { title: 'A "quoted" <title>', description: 'What it covers', image: `https://x.example/a/${slug}/card.png?v=1`, url: `https://x.example/a/${slug}` };
  const page = await artifactPage('<p>hi</p>', undefined, card.title, undefined, card).text();
  assert.match(page, /<title>A &quot;quoted&quot; &lt;title&gt;<\/title>/);
  assert.match(page, /<meta property="og:image" content="https:\/\/x\.example\/a\/[0-9a-f]+\/card\.png\?v=1">/);
  assert.match(page, /<meta name="twitter:card" content="summary_large_image">/);
  assert.match(page, /<meta property="og:description" content="What it covers">/);
  const plain = await artifactPage('<p>hi</p>', undefined, 'Private').text();
  assert.doesNotMatch(plain, /og:/);
});

test('the card wraps a long title into at most three lines and escapes it', () => {
  const measure = (s: string, f: { size: number }) => s.length * f.size * 0.55;
  const svg = cardSvg({ title: 'Why the workpool retries a job twice when the scheduler restarts mid-flight <and> how we fixed it for good' }, measure);
  const lines = [...svg.matchAll(/font-family="Allo" font-weight="700" font-size="(\d+)"[^>]*>([^<]*)</g)];
  assert.ok(lines.length >= 2 && lines.length <= 3, String(lines.length));
  assert.ok(lines.every(([, size, text]) => measure(text!.replace(/&[a-z]+;/g, 'x'), { size: Number(size) }) <= 1040));
  assert.doesNotMatch(svg, /<and>/);
});

test('a page card reads a hostile page in one pass', () => {
  for (const bad of ['<p'.repeat(60_000), '<p>'.repeat(40_000), '<meta '.repeat(20_000), '<script>'.repeat(30_000), '<title>x'.repeat(15_000)]) {
    const t0 = performance.now();
    pageCardText(bad);
    assert.ok(performance.now() - t0 < 500, bad.slice(0, 10));
  }
});

test('a page card skips scripts, styles and comments', () => {
  const html = '<!-- <title>no</title> --><style>p{}</style><script>let s="<p>not this paragraph, it is inside a script tag</p>"</script><TITLE>Yes</TITLE>';
  assert.deepEqual(pageCardText(html), { title: 'Yes' });
});
