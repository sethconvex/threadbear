import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import {
  ARTIFACT_CSP,
  ARTIFACT_TICKET_COOKIE,
  MAX_ARTIFACT_BYTES,
  artifactPage,
  artifactSlug,
  artifactTicketCookie,
  clearArtifactTicketCookie,
  injectBridge,
  type ArtifactDataConfig,
  privateArtifactGate,
  readArtifactTicket,
  slugFromUrl,
} from '../../../convex/artifactPage.ts';

const slug = '8fd09e30f5903a93471048c1c6c32d33';
const ticket = 'a'.repeat(48);

test('the public route takes exactly one artifact slug', () => {
  assert.equal(artifactSlug(`/a/${slug}`), slug);
  assert.equal(slugFromUrl(`https://threadbear.example/a/${slug}#cost`), slug);
  assert.equal(slugFromUrl('not-a-url'), null);
  for (const path of ['/a/', '/a/auth', '/s/' + slug, `/a/${slug}/more`, `/a/${slug}/`, '/a/%ff', '/a/Trip']) {
    assert.equal(artifactSlug(path), null, path);
  }
});

test('artifacts allow up to 10 MiB and run authored scripts inside an opaque offline sandbox', async () => {
  assert.equal(MAX_ARTIFACT_BYTES, 10 * 1024 * 1024);
  const html = '<!doctype html><title>Interactive</title><script>window.ok = true;</script><p>Hi</p>';
  const response = artifactPage(html);
  assert.equal(response.status, 200);
  const page = await response.text();
  assert.ok(!page.includes(html));
  assert.match(page, /sandbox="allow-scripts allow-forms allow-downloads"/);
  const encoded = [...page.matchAll(/parts.push\("([A-Za-z0-9+/=]+)"\)/g)].map((m) => Buffer.from(m[1], 'base64'));
  assert.equal(Buffer.concat(encoded).toString('utf8'), html);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(response.headers.get('x-frame-options'), 'DENY');
  const policy = response.headers.get('content-security-policy') ?? '';
  assert.equal(policy, ARTIFACT_CSP);
  assert.match(policy, /(?:^|; )frame-src 'none'(?:;|$)/);
  assert.doesNotMatch(policy, /allow-same-origin/);
  assert.match(policy, /(?:^|; )default-src 'none'(?:;|$)/);
  assert.match(policy, /(?:^|; )connect-src 'none'(?:;|$)/);
  assert.match(policy, /(?:^|; )form-action 'none'(?:;|$)/);
  assert.match(policy, /(?:^|; )frame-ancestors 'none'(?:;|$)/);
  assert.match(policy, /(?:^|; )base-uri about:(?:;|$)/);
  assert.match(policy, /(?:^|; )script-src 'unsafe-inline' 'unsafe-eval' blob: data:(?:;|$)/);
  assert.match(policy, /(?:^|; )media-src data: blob:(?:;|$)/);
});

test('artifactPage streams stored Blob content as inert base64 for the viewer', async () => {
  const blob = new Blob(['<h1>Stored</h1>'], { type: 'application/octet-stream' });
  const response = artifactPage(blob, { 'Set-Cookie': clearArtifactTicketCookie(slug, true) });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8');
  const text = await response.text();
  assert.ok(text.includes(Buffer.from('<h1>Stored</h1>').toString('base64')));
  assert.ok(!text.includes('<h1>Stored</h1>'));
  assert.match(response.headers.get('set-cookie') ?? '', /Max-Age=0/);
});

test('private artifact gate uses a fresh nonce CSP and never embeds authored HTML', async () => {
  const a = privateArtifactGate(slug);
  const b = privateArtifactGate(slug);
  assert.equal(a.status, 200);
  assert.equal(a.headers.get('cache-control'), 'no-store');
  const policyA = a.headers.get('content-security-policy') ?? '';
  const policyB = b.headers.get('content-security-policy') ?? '';
  const nonceA = policyA.match(/script-src 'nonce-([+/a-zA-Z0-9=]+)'/)?.[1];
  assert.ok(nonceA);
  assert.equal(Buffer.from(nonceA, 'base64').length, 16);
  assert.notEqual(policyA, policyB);
  assert.match(policyA, /(?:^|; )connect-src 'self'(?:;|$)/);
  assert.match(policyA, /(?:^|; )frame-ancestors 'none'(?:;|$)/);
  const html = await a.text();
  assert.ok(html.includes(`<script nonce="${nonceA}">`));
  assert.ok(html.includes("localStorage.getItem('threadbear.token')"));
  assert.ok(html.includes('"/a/auth"'));
  // Same specificity, so the dark rules only win if they come after the light card.
  assert.ok(html.indexOf('@media (prefers-color-scheme: dark)') > html.indexOf('.card {'));
});

test('ticket cookie helpers format, parse, skip malformed values, and clear cleanly', () => {
  const cookie = artifactTicketCookie(slug, ticket, true);
  assert.match(cookie, new RegExp(`^${ARTIFACT_TICKET_COOKIE}=${ticket}; Path=/a/${slug}; HttpOnly; SameSite=Lax; Max-Age=30; Secure$`));
  assert.equal(readArtifactTicket(`other=1; ${ARTIFACT_TICKET_COOKIE}=bad; ${ARTIFACT_TICKET_COOKIE}=${ticket}`), ticket);
  assert.equal(readArtifactTicket(`${ARTIFACT_TICKET_COOKIE}=not-hex`), null);
  assert.equal(readArtifactTicket(null), null);
  assert.match(clearArtifactTicketCookie(slug, false), new RegExp(`^${ARTIFACT_TICKET_COOKIE}=; Path=/a/${slug}; HttpOnly; SameSite=Lax; Max-Age=0$`));
});

test('missing and unpublished links return an uncached 404', async () => {
  const response = artifactPage(null);
  assert.equal(response.status, 404);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(await response.text(), 'This artifact is unavailable.');
});

test('artifact viewer streams stop cleanly on a reader cancellation', async () => {
  const response = artifactPage(new Blob(['x'.repeat(MAX_ARTIFACT_BYTES)]));
  const reader = response.body!.getReader();
  assert.equal((await reader.read()).done, false);
  await reader.cancel();
  const tooBig = artifactPage(new Blob(['x'.repeat(MAX_ARTIFACT_BYTES + 1)]), { 'Set-Cookie': 'cleared' });
  assert.equal(tooBig.status, 413);
  assert.equal(tooBig.headers.get('set-cookie'), 'cleared');
});

type Listener = (event: Record<string, unknown>) => void;
function fakeWindow<T extends object>(extra: T) {
  const listeners = new Map<string, Listener[]>();
  return {
    ...extra,
    addEventListener(type: string, fn: Listener) { listeners.set(type, [...(listeners.get(type) ?? []), fn]); },
    removeEventListener(type: string, fn: Listener) { listeners.set(type, (listeners.get(type) ?? []).filter((l) => l !== fn)); },
    dispatch(type: string, event: Record<string, unknown> = {}) { for (const fn of listeners.get(type) ?? []) fn(event); },
  };
}

// location as a browser has it (hash reads "" for both no fragment and a
// bare "#"); a fragment navigation queues a hashchange, replaceState doesn't.
function fakeLocation(href: string, queue: (task: () => void) => void, win: () => { dispatch(type: string): void }) {
  const url = new URL(href);
  const navigations: string[] = [];
  const location = {
    get href() { return url.href; },
    get hash() { return url.hash; },
    get pathname() { return url.pathname; },
    get search() { return url.search; },
    replace(value: string) {
      const before = url.href;
      url.href = new URL(value, url.href).href;
      navigations.push(url.href);
      if (url.href !== before) queue(() => win().dispatch('hashchange'));
    },
  };
  const history = { state: null, replaceState(_: unknown, __: string, value: string) { url.href = new URL(value, url.href).href; } };
  return { location, history, navigations };
}

// The real viewer script and the real frame bridge, joined by one ordered task queue.
async function artifactInBrowser(href: string, data?: ArtifactDataConfig) {
  const page = await artifactPage('<h2 id="cost">Cost</h2>', undefined, 'T', data).text();
  const finish = page.slice(page.lastIndexOf('<script>(()=>{') + 8, page.lastIndexOf('</script>'));
  const tasks: (() => void)[] = [];
  const queue = (task: () => void) => tasks.push(task);
  const flush = () => { while (tasks.length) tasks.shift()!(); };

  const top = fakeLocation(href, queue, () => viewer);
  const inner = fakeLocation('about:srcdoc', queue, () => frame);
  const sent: { seq: number }[] = [];
  const contentWindow = { postMessage(data: unknown, origin: string) {
    assert.equal(origin, '*');
    const copy = structuredClone(data);
    sent.push(copy as { seq: number });
    queue(() => frame.dispatch('message', { source: parent, data: copy }));
  } };
  const parent = { postMessage(data: unknown, origin: string) {
    assert.equal(origin, '*');
    const copy = structuredClone(data);
    queue(() => viewer.dispatch('message', { source: contentWindow, data: copy }));
  } };
  const iframe = fakeWindow({ contentWindow, srcdoc: '' });
  const elements = new Map<string, { hidden: boolean; textContent: string; href: string }>();
  const element = (id: string) => elements.get(id) ?? elements.set(id, { hidden: true, textContent: '', href: '', removeAttribute() {}, set onclick(_: unknown) {} } as never).get(id)!;
  const viewer = fakeWindow({
    location: top.location, history: top.history,
    document: { querySelector: () => iframe, getElementById: element },
    parts: [...page.matchAll(/parts.push\("([^"]+)"\)/g)].map((m) => m[1]),
    TextDecoder, atob, Uint8Array, URL,
  });
  const frame = fakeWindow({ parent, location: inner.location, history: inner.history, URL, Element: class {}, HTMLFormElement: class {}, window: {} });
  runInNewContext(finish, viewer);
  // The frame parses its srcdoc: the bridge's script runs before anything authored.
  assert.match(iframe.srcdoc, /^<base href="about:srcdoc"><script>/);
  runInNewContext(iframe.srcdoc.slice(iframe.srcdoc.indexOf('<script>') + 8, iframe.srcdoc.indexOf('</script>')), frame);
  // A #link clicked in the frame: a native jump within its about:srcdoc.
  const follow = (hash: string) => inner.location.replace('about:srcdoc' + hash);
  const load = () => { iframe.dispatch('load'); flush(); };
  const typeHash = (value: string) => { top.location.replace(value); flush(); };
  return { top: top.location, inner: inner.location, scrolls: inner.navigations, viewer, frame, contentWindow, follow, load, flush, typeHash, element, srcdoc: iframe.srcdoc, seq: () => sent.at(-1)!.seq };
}

test('a #section in the link scrolls the page there, and #links in the page move the address bar', async () => {
  const at = await artifactInBrowser('https://threadbear.example/a/x#cost');
  // The page's own scripts already see the hash; the frame scrolls there once it has loaded.
  assert.equal(at.inner.href, 'about:srcdoc#cost');
  at.load();
  assert.deepEqual(at.scrolls, ['about:srcdoc#cost']);
  assert.equal(at.top.href, 'https://threadbear.example/a/x#cost');

  // A #link in the page: the address bar follows, "#" (the top) included.
  at.follow('#hint-ignored');
  at.flush();
  assert.equal(at.top.href, 'https://threadbear.example/a/x#hint-ignored');
  at.follow('#');
  at.flush();
  assert.equal(at.top.href, 'https://threadbear.example/a/x#');
  at.follow('#café');
  at.flush();
  assert.equal(at.top.href, 'https://threadbear.example/a/x#caf%C3%A9');

  // A hash typed in the address bar (or Back to one) scrolls the page.
  at.typeHash('#cost');
  assert.equal(at.inner.href, 'about:srcdoc#cost');
  // Back to the bare link, with a report from before it still on its way up (WebKit): it stays bare.
  at.follow('#hint-ignored');
  at.top.replace('https://threadbear.example/a/x');
  at.flush();
  assert.equal(at.top.href, 'https://threadbear.example/a/x');
  assert.equal(at.inner.href, 'about:srcdoc#');

  // Only the frame, only a fragment, only a current report.
  const report = (hash: unknown, source: unknown, seq: number) =>
    at.viewer.dispatch('message', { source, data: { type: 'threadbear.artifact.hash', hash, seq } });
  for (const [hash, source, seq] of [['#elsewhere', {}, at.seq()], ['https://evil.example/', at.contentWindow, at.seq()], ['/other', at.contentWindow, at.seq()], [7, at.contentWindow, at.seq()], ['#cost', at.contentWindow, at.seq() - 1]] as const) {
    report(hash, source, seq);
  }
  assert.equal(at.top.href, 'https://threadbear.example/a/x');
  report('#cost', at.contentWindow, at.seq());
  assert.equal(at.top.href, 'https://threadbear.example/a/x#cost');
  at.top.replace('https://threadbear.example/a/x');
  at.flush();
  assert.equal(at.top.href, 'https://threadbear.example/a/x');
});

test('an oversized hash in the address bar leaves later #links working', async () => {
  const at = await artifactInBrowser('https://threadbear.example/a/x');
  at.load();
  at.typeHash('#' + 'x'.repeat(20000));
  assert.equal(at.inner.href, 'about:srcdoc');
  at.follow('#cost');
  at.flush();
  assert.equal(at.top.href, 'https://threadbear.example/a/x#cost');
});

test('a hash the page sets for itself stays unless the link asked for one', async () => {
  // Opened bare: the page picks its own hash while it loads, and the address bar shows it once loaded.
  const bare = await artifactInBrowser('https://threadbear.example/a/x');
  assert.equal(bare.inner.href, 'about:srcdoc');
  bare.follow('#overview');
  bare.flush();
  assert.equal(bare.top.href, 'https://threadbear.example/a/x');
  bare.load();
  assert.equal(bare.top.href, 'https://threadbear.example/a/x#overview');
  assert.equal(bare.inner.href, 'about:srcdoc#overview');

  // Opened at #cost: a page that moves away while loading still ends up at #cost.
  const deep = await artifactInBrowser('https://threadbear.example/a/x#cost');
  deep.follow('#overview');
  deep.load();
  assert.equal(deep.top.href, 'https://threadbear.example/a/x#cost');
  assert.equal(deep.inner.href, 'about:srcdoc#cost');
});

test('outside links still reach the Open link bar under the about:srcdoc base', async () => {
  for (const data of [undefined, { endpoint: `https://threadbear.example/a/${slug}/data`, mode: 'public' as const, tables: [] }]) {
    const at = await artifactInBrowser(`https://threadbear.example/a/${slug}?owner=1#cost`, data);
    // The base comes before any authored markup, so a page's own base can't come first.
    const html = injectBridge('<!doctype html><base href="https://evil.example/"><a href="#cost">', at.srcdoc.slice(0, at.srcdoc.indexOf('</script>') + 9));
    assert.ok(html.indexOf('about:srcdoc') < html.indexOf('evil.example'));

    // Links resolve against the viewer's URL as they would without the base; #links stay in the page.
    const click = (raw: string) => {
      let prevented = false;
      // Under the base a.href can't resolve a relative link, so the bridge must not use it.
      const anchor = { href: raw.startsWith('#') ? 'about:srcdoc' + raw : raw, getAttribute: () => raw };
      at.frame.dispatch('click', { target: { closest: () => anchor }, preventDefault() { prevented = true; } });
      at.flush();
      const shown = at.element('destination').textContent;
      at.element('link').hidden = true;
      return prevented ? shown : null;
    };
    assert.equal(click(' #cost'), null);
    assert.equal(click('https://example.com/'), 'https://example.com/');
    assert.equal(click('//example.org/x'), 'https://example.org/x');
    assert.equal(click('/a/other'), 'https://threadbear.example/a/other');
    assert.equal(click('next'), 'https://threadbear.example/a/next');
    assert.equal(click(''), `https://threadbear.example/a/${slug}?owner=1`);
    assert.equal(click('?tab=2'), `https://threadbear.example/a/${slug}?tab=2`);
    assert.equal(click('javascript:alert(1)'), null);
  }
});
