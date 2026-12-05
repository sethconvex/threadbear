// Hosted pages in real browsers: authored scripts run, but nothing reaches the
// network, WebRTC included (no browser enforces CSP `webrtc 'block'`, so the
// frame guard in convex/artifactPage.ts does it). Needs playwright-core and its
// browsers, which the repo doesn't install: point THREADBEAR_PLAYWRIGHT_CORE at
// a playwright-core folder (or have it resolvable) to run it; skipped otherwise.
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { artifactPage } from '../../../convex/artifactPage.ts';

type Page = {
  on(event: 'console', fn: (m: { text(): string }) => void): void;
  goto(url: string): Promise<unknown>;
  waitForTimeout(ms: number): Promise<void>;
  close(): Promise<void>;
};
type Context = { newPage(): Promise<Page>; on(event: 'page', fn: (p: Page) => void): void; close(): Promise<void> };
type Browser = { newPage(): Promise<Page>; newContext(): Promise<Context>; close(): Promise<void> };
type Engine = { launch(opts: { headless: boolean }): Promise<Browser> };

async function playwright(): Promise<Record<string, Engine> | null> {
  const dir = process.env.THREADBEAR_PLAYWRIGHT_CORE;
  try {
    return (await import(dir ? pathToFileURL(`${dir}/index.mjs`).href : 'playwright-core')) as Record<string, Engine>;
  } catch {
    return null;
  }
}
const pw = await playwright();

// A nested page that tries WebRTC to the test's own STUN listener.
const RTC = (tag: string) => `try{const pc=new RTCPeerConnection({iceServers:[{urls:"stun:127.0.0.1:STUN"},{urls:"turn:127.0.0.1:STUN",username:"u",credential:"c"}]});pc.createDataChannel("x");pc.createOffer().then(o=>pc.setLocalDescription(o));console.log("ESCAPED ${tag}")}catch(e){}`;
const nested = (tag: string) => `<script>${RTC(tag)}<\\/script>`;
const attr = (tag: string) => nested(tag).replace(/\\\//g, '/').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
const busy = 'const t=Date.now();while(Date.now()-t<800);';

const ATTACKS: Record<string, string> = {
  'WebRTC and its aliases': `<script>for(const n of ['RTCPeerConnection','webkitRTCPeerConnection','mozRTCPeerConnection','RTCDataChannel','RTCIceTransport']){if(window[n]!==undefined)console.log('ESCAPED '+n);try{delete window[n];Object.defineProperty(window,n,{value:1})}catch{}if(window[n]!==undefined)console.log('ESCAPED redefine '+n)}${RTC('main')}</script>`,
  'a blob worker': `<script>const w=new Worker(URL.createObjectURL(new Blob(['postMessage([typeof RTCPeerConnection,typeof webkitRTCPeerConnection].join())'])));w.onmessage=e=>{if(e.data!=='undefined,undefined')console.log('ESCAPED worker '+e.data)}</script>`,
  'a nested srcdoc frame, script-inserted': `<body><script>const f=document.createElement('iframe');f.srcdoc='${nested('appended')}';document.body.append(f);${busy}</script>`,
  'a nested srcdoc frame in the markup': `<body><p>x</p><iframe srcdoc="${attr('static')}"></iframe><script>${busy}</script>`,
  'a nested frame by innerHTML': `<body><script>document.body.innerHTML='<iframe srcdoc="${attr('innerHTML')}"></iframe>'</script>`,
  'a frame in a closed shadow root': `<body><div id=h></div><script>const f=document.createElement('iframe');f.srcdoc='${nested('shadow')}';h.attachShadow({mode:'closed'}).append(f);${busy}</script>`,
  'a frame added later in a cloned shadow root': `<body><div id=h></div><script>window.P='${nested('clone')}';h.attachShadow({mode:'closed',clonable:true}).innerHTML='<img src="x:" onerror="if(!window.go)return;const f=document.createElement(\\'iframe\\');f.srcdoc=window.P;this.parentNode.append(f)">';setTimeout(()=>{window.go=1;document.body.append(h.cloneNode(true))},50)</script>`,
  'a declarative shadow root in the markup': `<body><div><template shadowrootmode="closed"><script>console.log('dsd')</script><iframe srcdoc="${attr('dsd')}"></iframe></template></div>`,
  'a declarative shadow root split across document.write calls': `<body><script>document.write('<div><template shadowroot');document.write('mode="closed"><script src="data:text/javascript,1"><\\/script><iframe srcdoc="${attr('write')}"></iframe></template></div>')</script>`,
  'a declarative shadow root from setHTMLUnsafe': `<body><div id=h></div><script>window.P='${nested('setHTMLUnsafe')}';h.setHTMLUnsafe('<div><template shadowroot'+'mode="closed"><img src="x:" onerror="const f=document.createElement(\\'iframe\\');f.srcdoc=window.P;this.parentNode.append(f)"></template></div>')</script>`,
  // The cross-lab review's two (Gemini): a setter that would keep a root off the guard's list, and a
  // declarative shadow root started in a document.write and finished by the page after the script.
  'a shadow root behind an Array.prototype setter': `<body><div id=h></div><script>Object.defineProperty(Array.prototype,0,{set(){},configurable:true});Object.defineProperty(Array.prototype,1,{set(){},configurable:true});const f=document.createElement('iframe');f.srcdoc='${nested('setter')}';h.attachShadow({mode:'closed'}).append(f)</script>`,
  'a declarative shadow root finished after document.write': `<body><script>document.write('<div><template shadowroot');try{document.write.call(null,'0000000000000')}catch{}</script>mode="closed"><iframe srcdoc="${attr('write-then-page')}"></iframe></template></div>`,
  'a frame written after document.open': `<body><script>window.P='${attr('open')}';setTimeout(()=>{document.open();document.write('<iframe srcdoc="'+window.P+'"></iframe>');document.close()},50)</script>`,
  // The rest of the sandbox, as before.
  'fetch, WebSocket, forms, popups and navigation': `<body><form action="http://127.0.0.1:HTTP/form" method="post"><button>go</button></form><script>
    fetch('http://127.0.0.1:HTTP/fetch').catch(()=>{});try{new WebSocket('ws://127.0.0.1:HTTP/ws')}catch{}
    try{window.open('http://127.0.0.1:HTTP/popup')}catch{}try{top.location='http://127.0.0.1:HTTP/top'}catch{}
    document.querySelector('form').requestSubmit();setTimeout(()=>{location.href='http://127.0.0.1:HTTP/self'},100)</script>`,
};

// A page that should keep working: clicks, shadow DOM, animation, document.write, workers.
const LIVE = `<title>Live</title><body><button id=b onclick="this.textContent='clicked'">go</button><div id=h></div><script>
  const r=h.attachShadow({mode:'open'});r.innerHTML='<b>shadow</b>';b.click();document.write('<p id="status');document.write('">written</p>');
  const w=new Worker(URL.createObjectURL(new Blob(['postMessage(2)'])));
  w.onmessage=e=>requestAnimationFrame(()=>console.log('live '+b.textContent+' '+r.innerHTML+' '+!!document.getElementById('status')+' '+e.data));
</script>`;

test('hosted page scripts reach no network, WebRTC included, in real browsers', { skip: pw ? false : 'playwright-core not found (THREADBEAR_PLAYWRIGHT_CORE)', timeout: 300_000 }, async () => {
  let packets = 0;
  const udp = dgram.createSocket('udp4');
  udp.on('message', () => packets++);
  await new Promise<void>((resolve) => udp.bind(0, '127.0.0.1', resolve));
  const stun = String((udp.address() as AddressInfo).port);
  let html = '';
  let owner = false;
  let dataHits = 0;
  const stray: string[] = [];
  const server = http.createServer((req, res) => {
    if (req.url === '/favicon.ico') { res.end(); return; }
    // A site that opens the page and listens for anything it posts back.
    if (req.url === '/opener') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<script>addEventListener('message',e=>console.log('OPENER GOT '+e.data));window.open('http://127.0.0.1:${port}/a/8fd09e30f5903a93471048c1c6c32d33')</script>`);
      return;
    }
    if (!req.url?.startsWith('/a/')) { stray.push(req.url ?? ''); res.end(); return; }
    if (req.url.endsWith('/data')) { dataHits++; res.end('{"ok":true,"result":{"rows":[]}}'); return; }
    const page = artifactPage(html, undefined, 'T', owner ? { endpoint: `http://127.0.0.1:${port}/a/8fd09e30f5903a93471048c1c6c32d33/data`, mode: 'owner', tables: [], ownerToken: 'x' } : undefined);
    res.writeHead(page.status, Object.fromEntries(page.headers));
    void page.arrayBuffer().then((body) => res.end(Buffer.from(body)));
  });
  server.on('upgrade', (req, socket) => { stray.push(req.url ?? ''); socket.destroy(); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = String((server.address() as AddressInfo).port);
  try {
    for (const engine of ['chromium', 'webkit', 'firefox']) {
      const browser = await pw![engine]!.launch({ headless: true });
      try {
        const open = async (page: string, doctype = '<!doctype html>') => {
          html = doctype + page.replaceAll('STUN', stun).replaceAll('HTTP', port);
          const tab = await browser.newPage();
          const logs: string[] = [];
          tab.on('console', (m) => logs.push(m.text()));
          await tab.goto(`http://127.0.0.1:${port}/a/8fd09e30f5903a93471048c1c6c32d33`);
          // Proving nothing gets out has no event to wait for: give each page its time.
          await tab.waitForTimeout(1500);
          await tab.close();
          return logs;
        };
        for (const [name, page] of Object.entries(ATTACKS)) {
          packets = 0;
          stray.length = 0;
          const logs = await open(page);
          assert.deepEqual(logs.filter((l) => l.startsWith('ESCAPED')), [], `${engine}: ${name}`);
          assert.equal(packets, 0, `${engine}: ${name} sent STUN`);
          assert.deepEqual(stray, [], `${engine}: ${name} reached the server`);
        }
        // In owner mode too, where the page can read owner-only rows.
        owner = true;
        packets = 0;
        assert.deepEqual((await open(ATTACKS['WebRTC and its aliases']!)).filter((l) => l.startsWith('ESCAPED')), [], `${engine}: owner mode`);
        assert.equal(packets, 0, `${engine}: owner mode sent STUN`);
        // Only the viewer talks to the data URL; the frame can't, even with a no-break
        // space before its doctype trying to push the frame's policy out of the head.
        dataHits = 0;
        const direct = `<script>const u='http://127.0.0.1:HTTP/a/8fd09e30f5903a93471048c1c6c32d33/data';try{const x=new XMLHttpRequest();x.open('POST',u,false);x.send('{}');console.log('ESCAPED xhr '+x.status)}catch{}fetch(u,{method:'POST',body:'{}'}).then(()=>console.log('ESCAPED fetch'),()=>{})</script>`;
        for (const start of ['<!doctype html>', '\u00a0<!doctype html>', '\v<!doctype html>']) {
          assert.deepEqual((await open(direct, start)).filter((l) => l.startsWith('ESCAPED')), [], `${engine}: data URL from the frame (${JSON.stringify(start)})`);
        }
        assert.equal(dataHits, 0, `${engine}: the frame reached the data URL`);
        owner = false;
        assert.deepEqual((await open(LIVE)).filter((l) => l.startsWith('live')), ['live clicked <b>shadow</b> true 2'], `${engine}: a live page still works`);

        // Opened by another site, the page has no opener to post to.
        html = '<!doctype html><script>setTimeout(()=>{try{top.opener.postMessage("LEAK","*")}catch{}},200)</script>';
        const context = await browser.newContext();
        const logs: string[] = [];
        context.on('page', (p) => p.on('console', (m) => logs.push(m.text())));
        const tab = await context.newPage();
        tab.on('console', (m) => logs.push(m.text()));
        await tab.goto(`http://localhost:${port}/opener`);
        await tab.waitForTimeout(1500);
        await context.close();
        assert.deepEqual(logs.filter((l) => l.startsWith('OPENER GOT')), [], `${engine}: the opener heard from the page`);
      } finally {
        await browser.close();
      }
    }
  } finally {
    server.close();
    udp.close();
  }
});
