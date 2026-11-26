import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchable, linkTitles, titleIn } from '../../src/link-titles.ts';
import { makeHarness, tick, tmpDir } from '../helpers/fakes.ts';
import { FakeClock } from '../../src/clock.ts';
import { nullLogger } from '../../src/log.ts';
import { placeholderLinkTitle, Projects } from '../../src/projects.ts';

test('a page title comes from og:title first, then <title>, with entities decoded', () => {
  assert.equal(titleIn('<head><title>Fix retries · Pull Request #3 · GitHub</title><meta property="og:title" content="Fix retries &amp; backoff"></head>'), 'Fix retries & backoff');
  assert.equal(titleIn('<title>\n  Usage &#8211; Claude\n</title>'), 'Usage – Claude');
  assert.equal(titleIn('<p>no title</p>'), undefined);
  assert.equal(titleIn('<title>   </title>'), undefined);
});

test('only public addresses with no query string are fetched', () => {
  assert.ok(fetchable('https://claude.ai/admin-settings/usage'));
  assert.ok(fetchable('http://example.com/a#b'));
  for (const url of ['https://example.com/login?token=abc', 'http://localhost:5173', 'http://127.0.0.1:8080/x', 'http://192.168.1.4/', 'http://10.0.0.2', 'http://mac.local/', 'http://devbox/', 'ftp://example.com/f', 'http://[::1]:3000/']) {
    assert.equal(fetchable(url), false, url);
  }
});

test('a PR title is read with gh pr view in the temp folder; a page with one GET', async () => {
  const calls: string[][] = [];
  const lookup = linkTitles({
    gh: async (args) => {
      calls.push(args);
      return { ok: true, stdout: JSON.stringify({ title: 'Retry workflow steps on timeout' }), stderr: '' };
    },
    fetch: (async (url: string) => {
      assert.equal(url, 'https://example.com/docs');
      return new Response('<html><head><title>Example Docs</title></head></html>', { headers: { 'content-type': 'text/html; charset=utf-8' } });
    }) as typeof fetch,
  });
  assert.equal(await lookup({ kind: 'pr', url: 'https://github.com/convex/workflow/pull/353' }), 'Retry workflow steps on timeout');
  assert.deepEqual(calls, [['pr', 'view', '353', '-R', 'convex/workflow', '--json', 'title']]);
  assert.equal(await lookup({ kind: 'link', url: 'https://example.com/docs' }), 'Example Docs');
  assert.equal(await lookup({ kind: 'link', url: 'https://example.com/docs?token=1' }), undefined, 'not fetched');
});

test('the runner gives address-named links their real title once, and keeps a markdown link text', async () => {
  const asked: string[] = [];
  const h = makeHarness(undefined, {}, {
    linkTitles: async ({ url }) => {
      asked.push(url);
      return url.includes('/pull/') ? 'Retry workflow steps on timeout' : undefined;
    },
  });
  const { thread } = h.runner.create({ text: 'Open a PR', accountId: 'claude-3', cwd: '/tmp' });
  const s = h.adapter.last;
  s.init();
  s.text('m1', 'Made https://github.com/convex/workflow/pull/353, see [the usage page](https://claude.ai/admin-settings/usage) and https://example.com/broken.');
  s.result('completed');
  const before = h.runner.get(thread.id).highlightsAt;
  h.runner.highlights(thread.id);
  await tick();
  const titles = Object.fromEntries(h.runner.highlights(thread.id).highlights.map((x) => [x.id, x.title]));
  assert.equal(titles['pr:https://github.com/convex/workflow/pull/353'], 'Retry workflow steps on timeout');
  assert.equal(titles['link:https://claude.ai/admin-settings/usage'], 'the usage page', 'the reply named it');
  assert.equal(titles['link:https://example.com/broken'], 'example.com/broken', 'no title found: the address stays');
  assert.notEqual(h.runner.get(thread.id).highlightsAt, before, 'clients are told to fetch again');
  assert.deepEqual(asked.sort(), ['https://example.com/broken', 'https://github.com/convex/workflow/pull/353'], 'each asked once');
});

test('a project link titled only by its PR number or host gets the real title; a chosen one is kept', async () => {
  const home = tmpDir();
  const asked: string[] = [];
  const projects = new Projects({
    home,
    clock: new FakeClock(),
    log: nullLogger,
    linkTitles: async ({ kind, url }) => {
      asked.push(url);
      return kind === 'pr' ? 'Live patching for the GPUI app' : 'Example Docs';
    },
  });
  const h = makeHarness(home, {}, { projects });
  projects.start(h.runner);
  assert.ok(placeholderLinkTitle({ title: 'PR #84', url: 'https://github.com/mikecann/threadbear/pull/84' }));
  assert.ok(placeholderLinkTitle({ title: 'mikecann/threadbear#84', url: 'https://github.com/mikecann/threadbear/pull/84' }));
  assert.ok(!placeholderLinkTitle({ title: 'Live patching PR', url: 'https://github.com/mikecann/threadbear/pull/84' }));
  const p = projects.create({
    title: 'Live patching',
    by: 'mike',
    links: [
      { title: 'PR #84', url: 'https://github.com/mikecann/threadbear/pull/84' },
      { url: 'https://example.com/docs' },
      { title: 'Dashboard', url: 'https://dash.example.com/' },
    ],
  });
  await tick();
  const links = projects.get(p.id).project.links;
  assert.deepEqual(links.map((l) => l.title), ['Live patching for the GPUI app', 'Example Docs', 'Dashboard']);
  assert.deepEqual(asked.sort(), ['https://example.com/docs', 'https://github.com/mikecann/threadbear/pull/84']);
});
