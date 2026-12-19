// Records the store demo video from the real popup, sender and receiver side by side:
//   npm run build && STORE_VIDEO=1 npx playwright test e2e/store-video.spec.ts && node scripts/store-video.mjs
// Skipped in normal runs. Frames go to video-out/store-video/, the MP4 too (promo-video.mp4).
// Upload the MP4 to YouTube (Unlisted); never commit it.
// The popups and the site thumbnails are the real extension and the real (fixture) site; only captions, labels,
// the title and end cards and a pointer are drawn here.
import fs from 'node:fs';
import path from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { test, expect, Harness } from './fixtures';

test.skip(!process.env.STORE_VIDEO, 'set STORE_VIDEO=1 to record the store demo video');

// Each test writes to its own folder; scripts/store-video.mjs takes the folder name as its argument.
let OUT = path.resolve(import.meta.dirname, '../video-out/store-video');
const ICON = fs.readFileSync(path.resolve(import.meta.dirname, '../icons/icon128.png')).toString('base64');
const SITE = 'https://staging.example.com';
const W = 960, H = 1080; // one half of the 1920x1080 frame

// A tiny "staging app" over the fixture page, so the thumbnail shows whether this browser is signed in.
const APP = `<style>body{margin:0;font:16px "Liberation Sans",system-ui,sans-serif;background:#f4f5f7;color:#111}
  .bar{background:#1f2937;color:#fff;padding:18px 28px;font-weight:700;font-size:20px}.bar span{opacity:.6;font-weight:400}
  main{}.main{padding:40px 28px}h2{font-size:40px;margin:0 0 14px}.muted{color:#6b7280;font-size:22px}
  .box{margin-top:30px;background:#fff;border:1px solid #e5e7eb;border-radius:10px;padding:26px;width:460px}
  .box input{display:block;width:100%;box-sizing:border-box;margin-top:12px;padding:14px;border:1px solid #d1d5db;border-radius:8px;font-size:18px}
  .ok{display:inline-block;margin-top:24px;background:#10b981;color:#fff;padding:10px 18px;border-radius:999px;font-weight:700;font-size:20px}</style>
  <div class="bar">Acme <span>· staging</span></div><div class="main" id="app"></div>
  <script>document.getElementById('app').innerHTML = document.cookie.includes('ck0=')
    ? '<h2>Welcome back, qa@acme.test</h2><div class="muted">Dashboard · 3 test runs today</div><div class="ok">Signed in</div>'
    : '<h2>Sign in</h2><div class="muted">Password, then a 6-digit MFA code.</div><div class="box">Email<input value="qa@acme.test">MFA code<input placeholder="••••••"></div>';</script>`;

/** Serve the fixture under a fixed https host with the app markup; the receiver gets no cookies from the server. */
async function underFixedHost(real: string, h: Harness, serverCookies: boolean) {
  await h.context.route(`${SITE}/**`, async (route) => {
    const u = new URL(route.request().url());
    const res = await fetch(real + u.pathname + u.search);
    const type = res.headers.get('content-type') ?? 'text/html';
    const headers: Record<string, string> = { 'content-type': type };
    const cookies = res.headers.getSetCookie();
    if (serverCookies && cookies.length) headers['set-cookie'] = cookies.join('\n');
    let body = Buffer.from(await res.arrayBuffer());
    if (type.startsWith('text/html')) {
      // The sender gets the seeded fixture; the receiver a clean page with no stored data.
      body = Buffer.from(serverCookies ? body.toString().replace('<body><h1>fixture</h1>', '<body>' + APP) : `<!doctype html><meta charset="utf-8"><title>ready</title><body>${APP}`);
    }
    await route.fulfill({ status: res.status, headers, body });
  });
}

/** Turn the popup page into one half of the frame: label, caption, site thumbnail, the real popup, a pointer. */
async function stage(popup: Page, label: string) {
  await popup.setViewportSize({ width: W, height: H });
  await popup.addStyleTag({ content: `
    html,body{width:${W}px!important;height:${H}px!important;min-height:0!important;overflow:hidden;background:#080b11!important}
    body{background:radial-gradient(800px 500px at 50% -10%,rgba(16,185,129,.12),transparent 60%),#080b11!important}
    #root{position:fixed;right:46px;top:300px;zoom:1.2;border-radius:14px;overflow:hidden;transition:opacity .3s;
      border:1px solid rgba(16,185,129,.5);box-shadow:0 30px 80px rgba(0,0,0,.6),0 0 50px rgba(16,185,129,.12)}
    [data-testid="review-ask"]{display:none!important}
    .idle #root,.idle #v-site{opacity:.4}
    #v-label{position:fixed;top:44px;left:46px;font:700 19px ui-monospace,"Liberation Mono",monospace;letter-spacing:.16em;color:#10b981}
    #v-cap{position:fixed;top:86px;left:46px;width:870px;color:#f3f4f6}
    #v-cap h1{font:800 44px/1.15 ui-monospace,"Liberation Mono",monospace;margin:0;letter-spacing:-.5px}
    #v-cap h1 em{font-style:normal;color:#10b981}
    #v-cap p{margin:12px 0 0;font:400 22px/1.45 "Liberation Sans",system-ui,sans-serif;color:#9ca3af}
    #v-site{position:fixed;left:46px;top:300px;width:400px;border-radius:10px;overflow:hidden;border:1px solid #374151;background:#111827;transition:opacity .3s}
    #v-site .url{font:500 14px ui-monospace,"Liberation Mono",monospace;color:#9ca3af;padding:9px 12px;border-bottom:1px solid #374151}
    #v-site img{display:block;width:400px}
    #v-chip{position:fixed;left:46px;top:620px;width:400px;display:none;padding:18px 20px;border-radius:12px;background:#0f1523;border:1px dashed #10b981;
      font:600 19px/1.5 "Liberation Sans",system-ui,sans-serif;color:#f3f4f6}
    #v-chip b{color:#10b981}
    #v-cursor{position:fixed;left:${W / 2}px;top:${H + 40}px;width:34px;height:34px;z-index:30;pointer-events:none;transform-origin:0 0;
      filter:drop-shadow(0 3px 6px rgba(0,0,0,.6));transition:left .55s ease-in-out,top .55s ease-in-out,transform .12s}
    #v-cursor.down{transform:scale(.7)}
  ` });
  await popup.evaluate((label) => {
    const el = (id: string, html = '') => { const d = document.createElement('div'); d.id = id; d.innerHTML = html; document.body.appendChild(d); return d; };
    el('v-label', label); el('v-cap');
    el('v-site', '<div class="url">staging.example.com</div><img>');
    el('v-chip');
    el('v-cursor', '<svg viewBox="0 0 24 24" width="34" height="34"><path d="M3 2l7 19 2.6-7.4L20 11z" fill="#fff" stroke="#080b11" stroke-width="1.4" stroke-linejoin="round"/></svg>');
    const root = document.getElementById('root')!; // 1.2x unless a screen is too tall for the space under the caption
    const fit = () => {
      const z = Number(root.style.zoom || 1.2);
      const want = Math.min(1.2, 740 / (root.getBoundingClientRect().height / z));
      if (Math.abs(want - z) > 0.01) root.style.zoom = String(want);
    };
    new ResizeObserver(fit).observe(root);
    fit();
  }, label);
}

const caption = (p: Page, title: string, text = '') =>
  p.evaluate(({ title, text }) => { document.getElementById('v-cap')!.innerHTML = `<h1>${title}</h1>${text ? `<p>${text}</p>` : ''}`; }, { title, text });
const idle = (p: Page, on: boolean) => p.evaluate((on) => document.body.classList.toggle('idle', on), on);
const chip = (p: Page, html: string | null) =>
  p.evaluate((html) => { const c = document.getElementById('v-chip')!; c.style.display = html ? 'block' : 'none'; c.innerHTML = html ?? ''; }, html);

/** Show the real site tab as a thumbnail in the stage. */
async function thumb(p: Page, site: Page) {
  const png = (await site.screenshot()).toString('base64');
  await p.evaluate((src) => { (document.querySelector('#v-site img') as HTMLImageElement).src = src; }, `data:image/png;base64,${png}`);
}

/** Move the pointer onto the element, press, then really click it. */
async function click(p: Page, target: Locator) {
  const box = (await target.boundingBox())!;
  await p.evaluate(({ x, y }) => { const c = document.getElementById('v-cursor')!; c.style.left = x + 'px'; c.style.top = y + 'px'; }, { x: box.x + box.width / 2, y: box.y + box.height / 2 });
  await p.waitForTimeout(650);
  await p.evaluate(() => document.getElementById('v-cursor')!.classList.add('down'));
  await p.waitForTimeout(130);
  await p.evaluate(() => document.getElementById('v-cursor')!.classList.remove('down'));
  await target.click();
}

/** CDP screencast of one page; frames are JPEGs with wall-clock times. */
async function record(p: Page, name: string) {
  const frames: { file: string; t: number }[] = [];
  const cdp = await p.context().newCDPSession(p);
  cdp.on('Page.screencastFrame', async (f: { data: string; sessionId: number }) => {
    const file = path.join(OUT, `${name}-${String(frames.length).padStart(5, '0')}.jpg`);
    fs.writeFileSync(file, Buffer.from(f.data, 'base64'));
    frames.push({ file, t: Date.now() });
    await cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {});
  });
  await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 92, maxWidth: W, maxHeight: H, everyNthFrame: 1 });
  return async () => { await cdp.send('Page.stopScreencast').catch(() => {}); return frames; };
}

const TITLE = `<h1>Signed in on one computer.<br>Need it on <em>another</em>?</h1><p>Same staging login in a second browser, profile or machine, without the password and MFA again.</p>`;
const END = `<img src="data:image/png;base64,${ICON}"><h1>Session <em>Transfer</em></h1><p>Encrypted by default · Stays on your device · No account<br>Also exports a Playwright storageState</p><p style="color:#10b981">Free on the Chrome Web Store</p>`;

/** Full-frame title and end cards, rendered once as PNGs. */
async function cards(p: Page, title = TITLE, end = END) {
  const html = (body: string) => `<!doctype html><meta charset="utf-8"><style>
    body{margin:0;width:1920px;height:1080px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:28px;text-align:center;
      background:radial-gradient(1300px 620px at 80% -5%,rgba(16,185,129,.14),transparent 60%),#080b11;color:#f3f4f6}
    h1{font:800 76px/1.15 ui-monospace,"Liberation Mono",monospace;margin:0;letter-spacing:-1px}h1 em{font-style:normal;color:#10b981}
    p{margin:0;font:400 34px/1.5 "Liberation Sans",system-ui,sans-serif;color:#9ca3af;max-width:1400px}img{width:120px;height:120px;border-radius:26px}
  </style>${body}`;
  await p.setViewportSize({ width: 1920, height: 1080 });
  await p.setContent(html(title));
  await p.screenshot({ path: path.join(OUT, 'title.png') });
  // Caption for an optional hook clip (scripts/store-video.mjs): transparent, text over a dark band at the bottom.
  await p.setContent(`<!doctype html><meta charset="utf-8"><style>html,body{margin:0;width:1920px;height:1080px;background:transparent}
    div{position:absolute;left:0;right:0;bottom:0;padding:160px 110px 90px;background:linear-gradient(transparent,rgba(8,11,17,.92) 55%)}
    h1{font:800 66px/1.15 ui-monospace,"Liberation Mono",monospace;margin:0;letter-spacing:-1px;color:#f3f4f6}h1 em{font-style:normal;color:#10b981}
  </style><div><h1>Signed in on one computer.<br>Need it on <em>another</em>?</h1></div>`);
  await p.screenshot({ path: path.join(OUT, 'hook-text.png'), omitBackground: true });
  await p.setContent(html(end));
  await p.waitForFunction(() => [...document.images].every((i) => i.complete));
  await p.screenshot({ path: path.join(OUT, 'end.png') });
}

test('record the store demo video: sender and receiver side by side', async ({ h, b }) => {
  test.setTimeout(240_000);
  OUT = path.resolve(import.meta.dirname, '../video-out/store-video');
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });
  await underFixedHost(h.fixture.origin, h, true);
  await underFixedHost(h.fixture.origin, b, false);
  h.fixture.origin = SITE; // h and b share this object; openPopup reads it

  await cards(await h.context.newPage());
  const a = await h.openPopup('ls=18&ss=4&idb=120&cache=6');
  const r = await b.openPopup('ls=0&ss=0&idb=0&cache=0');
  const sp = a.popup, rp = r.popup;
  await stage(sp, 'COMPUTER A · SIGNED IN');
  await stage(rp, 'COMPUTER B · SIGNED OUT');
  for (const site of [a.site, r.site]) await site.setViewportSize({ width: 720, height: 450 }); // readable as a 400px thumbnail
  await thumb(sp, a.site);
  await thumb(rp, r.site);
  await expect(sp.getByTestId('origin-card')).toBeVisible();
  await caption(sp, 'Open the site.<br>Press <em>Transfer</em>.', 'Cookies, localStorage, sessionStorage, IndexedDB, Cache Storage.');
  await caption(rp, 'Not signed in here.', 'Would mean password + MFA again.');
  await idle(rp, true);

  const t0 = Date.now();
  const stopA = await record(sp, 'a');
  const stopB = await record(rp, 'b');
  for (const p of [sp, rp]) await p.evaluate(() => document.body.append(document.createElement('i'))); // first screencast frame after the captions

  await sp.waitForTimeout(1600);
  await click(sp, sp.getByTestId('transfer-session-button'));
  await expect(sp.getByTestId('transfer-code')).toBeVisible({ timeout: 30_000 });
  const code = (await sp.getByTestId('transfer-code').textContent())!.trim();
  await caption(sp, 'Copy the package.<br>Send the <em>code</em> apart.', 'Encrypted with AES-256-GCM. Expires in 5 minutes.');
  await sp.waitForTimeout(1300);
  await click(sp, sp.getByTestId('copy-package-button'));
  const text = await sp.evaluate(() => navigator.clipboard.readText());
  await sp.waitForTimeout(500);

  // Hand-off
  await chip(rp, `Arrived: the <b>package</b> (as a file or by chat) and the <b>code</b> (on another channel).`);
  await idle(sp, true);
  await idle(rp, false);
  await caption(rp, 'Press <em>Receive</em>.<br>Paste, enter the code.', 'A package restores only into the site it came from.');
  await rp.waitForTimeout(1200);
  await click(rp, rp.getByTestId('receive-session-button'));
  await rp.waitForTimeout(300);
  await rp.getByTestId('package-textarea').fill(text);
  await rp.waitForTimeout(400);
  await click(rp, rp.getByTestId('inspect-button'));
  await rp.getByTestId('code-input').pressSequentially(code, { delay: 60 });
  await click(rp, rp.getByTestId('inspect-button'));
  await expect(rp.getByTestId('import-session-button')).toBeVisible({ timeout: 30_000 });
  await rp.waitForTimeout(900);
  await click(rp, rp.getByTestId('import-session-button'));
  const replace = rp.getByTestId('conflict-replace');
  if (await replace.waitFor({ timeout: 4000 }).then(() => true, () => false)) {
    await click(rp, replace);
    await click(rp, rp.getByTestId('conflict-continue-button'));
  }
  await expect(rp.getByTestId('verification-status')).toContainText('Passed', { timeout: 30_000 });
  await expect(r.site.locator('#app')).toContainText('Welcome back', { timeout: 15_000 });
  await chip(rp, null);
  await thumb(rp, r.site);
  await rp.evaluate(() => { document.getElementById('v-label')!.textContent = 'COMPUTER B · SIGNED IN'; });
  await caption(rp, 'Signed in.<br><em>No password, no MFA.</em>', 'Every value is read back and checked.');
  await rp.waitForTimeout(3200);

  const tEnd = Date.now();
  const fa = await stopA(), fb = await stopB();
  fs.writeFileSync(path.join(OUT, 'frames.json'), JSON.stringify({ t0, tEnd, a: fa, b: fb }));
});

// Live transfer ("Send to another computer"). Needs a build with VITE_SIGNAL_URL set, for example the deployed Worker:
//   VITE_SIGNAL_URL=https://<worker> npm run build && STORE_VIDEO=1 STORE_VIDEO_LIVE=1 npx playwright test e2e/store-video.spec.ts -g live
//   node scripts/store-video.mjs store-video-live
test('record the live transfer demo video: sender and receiver side by side', async ({ h, b }) => {
  test.skip(!process.env.STORE_VIDEO_LIVE, 'needs a build with VITE_SIGNAL_URL; set STORE_VIDEO_LIVE=1');
  test.setTimeout(240_000);
  OUT = path.resolve(import.meta.dirname, '../video-out/store-video-live');
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });
  await underFixedHost(h.fixture.origin, h, true);
  await underFixedHost(h.fixture.origin, b, false);
  h.fixture.origin = SITE;

  await cards(await h.context.newPage(),
    `<h1>Live transfer.<br>No file, no <em>copy-paste</em>.</h1><p>Send a signed-in session straight to another computer with one code.</p>`,
    `<img src="data:image/png;base64,${ICON}"><h1>Session <em>Transfer</em></h1><p>Live transfer: browser to browser, encrypted with the code<br>The signalling server only pairs the two browsers</p>`);
  const a = await h.openPopup('ls=18&ss=4&idb=120&cache=6');
  const r = await b.openPopup('ls=0&ss=0&idb=0&cache=0');
  const sp = a.popup, rp = r.popup;
  for (const site of [a.site, r.site]) await site.setViewportSize({ width: 720, height: 450 });
  await stage(sp, 'COMPUTER A · SIGNED IN');
  await stage(rp, 'COMPUTER B · SIGNED OUT');
  await thumb(sp, a.site);
  await thumb(rp, r.site);
  await expect(sp.getByTestId('origin-card')).toBeVisible();
  await caption(sp, 'Open the site.<br>Press <em>Send to another computer</em>.', 'Under More options.');
  await caption(rp, 'Not signed in here.', 'Would mean password + MFA again.');
  await idle(rp, true);

  const t0 = Date.now();
  const stopA = await record(sp, 'a');
  const stopB = await record(rp, 'b');
  for (const p of [sp, rp]) await p.evaluate(() => document.body.append(document.createElement('i')));

  await sp.waitForTimeout(1300);
  await click(sp, sp.getByTestId('more-options').locator('summary'));
  await sp.waitForTimeout(400);
  await click(sp, sp.getByTestId('live-send-button'));
  const codeEl = sp.getByTestId('live-code');
  await expect(codeEl).toHaveText(/^[a-z2-7]{6}(-[A-Z2-9]{4}){7}$/, { timeout: 30_000 });
  const liveCode = (await codeEl.textContent())!;
  await expect(sp.getByTestId('live-status')).toContainText('Waiting', { timeout: 15_000 });
  await caption(sp, 'Share the <em>code</em>.<br>Keep this open.', 'Read it out or send it in chat.');
  await sp.waitForTimeout(1600);

  await chip(rp, 'Arrived: the <b>code</b>, by chat or read out. Nothing else to send.');
  await idle(sp, true);
  await idle(rp, false);
  await caption(rp, 'Press <em>Receive</em>.<br>Enter the code.', 'Under Live transfer.');
  await rp.waitForTimeout(1000);
  await click(rp, rp.getByTestId('receive-session-button'));
  await click(rp, rp.getByTestId('live-receive').locator('summary'));
  await rp.getByTestId('live-code-input').fill(liveCode);
  await rp.waitForTimeout(500);
  await click(rp, rp.getByTestId('live-connect-button'));
  await idle(sp, false);
  await caption(sp, 'Connected.<br>Sent <em>browser to browser</em>.', 'Encrypted end to end with the code.');
  await expect(rp.getByTestId('import-session-button')).toBeVisible({ timeout: 60_000 });
  await caption(rp, 'See <em>what moves</em>.<br>Then restore.', 'A session restores only into the site it came from.');
  await rp.waitForTimeout(900);
  await idle(sp, true);
  await click(rp, rp.getByTestId('import-session-button'));
  const replace = rp.getByTestId('conflict-replace');
  if (await replace.waitFor({ timeout: 4000 }).then(() => true, () => false)) {
    await click(rp, replace);
    await click(rp, rp.getByTestId('conflict-continue-button'));
  }
  await expect(rp.getByTestId('verification-status')).toContainText('Passed', { timeout: 30_000 });
  await expect(r.site.locator('#app')).toContainText('Welcome back', { timeout: 15_000 });
  await chip(rp, null);
  await thumb(rp, r.site);
  await rp.evaluate(() => { document.getElementById('v-label')!.textContent = 'COMPUTER B · SIGNED IN'; });
  await caption(rp, 'Signed in.<br><em>No password, no MFA.</em>', 'Every value is read back and checked.');
  await rp.waitForTimeout(3200);

  const tEnd = Date.now();
  const fa = await stopA(), fb = await stopB();
  fs.writeFileSync(path.join(OUT, 'frames.json'), JSON.stringify({ t0, tEnd, a: fa, b: fb }));
});
