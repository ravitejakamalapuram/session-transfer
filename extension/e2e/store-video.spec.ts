// Records the store demo video from the real popup:
//   npm run build && STORE_VIDEO=1 npx playwright test e2e/store-video.spec.ts && node scripts/store-video.mjs
// Skipped in normal runs. Frames go to test-results/store-video/, the MP4 too (promo-video.mp4).
// Upload the MP4 to YouTube (Unlisted); never commit it.
// Every popup screen in the video is the real extension; only the captions, title and end cards are drawn here.
import fs from 'node:fs';
import path from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { test, expect, Harness } from './fixtures';

test.skip(!process.env.STORE_VIDEO, 'set STORE_VIDEO=1 to record the store demo video');

const OUT = path.resolve(import.meta.dirname, '../test-results/store-video');
const ICON = fs.readFileSync(path.resolve(import.meta.dirname, '../icons/icon128.png')).toString('base64');
const SITE = 'https://staging.example.com';
const SEED = 'ls=18&ss=4&idb=120&cache=6';
const W = 1920, H = 1080;

/** Serve the local fixture under a fixed https host, cookies included (same as store-shots.spec.ts). */
async function underFixedHost(real: string, h: Harness) {
  await h.context.route(`${SITE}/**`, async (route) => {
    const u = new URL(route.request().url());
    const res = await fetch(real + u.pathname + u.search);
    const headers: Record<string, string> = { 'content-type': res.headers.get('content-type') ?? 'text/html' };
    const cookies = res.headers.getSetCookie();
    if (cookies.length) headers['set-cookie'] = cookies.join('\n');
    await route.fulfill({ status: res.status, headers, body: Buffer.from(await res.arrayBuffer()) });
  });
}

/** Wrap the popup in a 1080p stage: caption on the left, the real popup (zoomed 1.5x) on the right, a fake cursor. */
async function stage(popup: Page) {
  await popup.setViewportSize({ width: W, height: H });
  await popup.addStyleTag({ content: `
    html,body{width:${W}px!important;height:${H}px!important;min-height:0!important;overflow:hidden;
      background:radial-gradient(1300px 620px at 80% -5%,rgba(16,185,129,.14),transparent 60%),radial-gradient(1000px 560px at -5% 108%,rgba(34,211,238,.09),transparent 55%),#080b11!important}
    #root{position:fixed;right:170px;top:50%;zoom:1.5;transform:translateY(-50%);border-radius:14px;overflow:hidden;
      border:1px solid rgba(16,185,129,.5);box-shadow:0 30px 80px rgba(0,0,0,.6),0 0 50px rgba(16,185,129,.12)}
    [data-testid="review-ask"]{display:none!important}
    #v-brand{position:fixed;top:70px;left:100px;display:flex;align-items:center;gap:18px;font:800 28px ui-monospace,"Liberation Mono",monospace;color:#f3f4f6}
    #v-brand img{width:50px;height:50px;border-radius:12px}
    #v-cap{position:fixed;left:100px;top:300px;width:760px;color:#f3f4f6;transition:opacity .25s}
    #v-cap .e{font:700 18px ui-monospace,"Liberation Mono",monospace;letter-spacing:.18em;color:#10b981}
    #v-cap h1{font:800 62px/1.12 ui-monospace,"Liberation Mono",monospace;margin:20px 0 0;letter-spacing:-1px}
    #v-cap h1 em{font-style:normal;color:#10b981}
    #v-cap p{margin-top:26px;font:400 25px/1.55 "Liberation Sans",system-ui,sans-serif;color:#9ca3af}
    #v-cap code{display:block;margin-top:26px;padding:22px 26px;border-radius:12px;background:#05070b;border:1px solid rgba(16,185,129,.35);font:500 19px/1.5 ui-monospace,"Liberation Mono",monospace;color:#34d399;white-space:pre}
    #v-card{position:fixed;inset:0;display:none;flex-direction:column;align-items:center;justify-content:center;text-align:center;gap:26px;background:#080b11;color:#f3f4f6;z-index:20}
    #v-card h1{font:800 76px/1.15 ui-monospace,"Liberation Mono",monospace;margin:0;letter-spacing:-1px}
    #v-card h1 em{font-style:normal;color:#10b981}
    #v-card p{margin:0;font:400 32px/1.5 "Liberation Sans",system-ui,sans-serif;color:#9ca3af;max-width:1300px}
    #v-card img{width:120px;height:120px;border-radius:26px}
    #v-cursor{position:fixed;left:${W / 2}px;top:${H + 40}px;width:34px;height:34px;z-index:30;pointer-events:none;transform-origin:0 0;
      filter:drop-shadow(0 3px 6px rgba(0,0,0,.6));transition:left .55s ease-in-out,top .55s ease-in-out,transform .12s}
    #v-cursor.down{transform:scale(.7)}
  ` });
  await popup.evaluate((icon) => {
    const el = (id: string, html = '') => { const d = document.createElement('div'); d.id = id; d.innerHTML = html; document.body.appendChild(d); return d; };
    el('v-brand', `<img src="data:image/png;base64,${icon}">Session Transfer`);
    el('v-cap'); el('v-card');
    el('v-cursor', '<svg viewBox="0 0 24 24" width="34" height="34"><path d="M3 2l7 19 2.6-7.4L20 11z" fill="#fff" stroke="#080b11" stroke-width="1.4" stroke-linejoin="round"/></svg>');
    // Fit the popup in the frame: 1.5x unless a screen is too tall for that.
    const root = document.getElementById('root')!;
    const fit = () => {
      const z = Number(root.style.zoom || 1.5);
      const want = Math.min(1.5, 1020 / (root.getBoundingClientRect().height / z));
      if (Math.abs(want - z) > 0.01) root.style.zoom = String(want);
    };
    new ResizeObserver(fit).observe(root);
    fit();
  }, ICON);
}

async function caption(p: Page, eyebrow: string, title: string, text = '', code = '') {
  await p.evaluate(({ eyebrow, title, text, code }) => {
    const c = document.getElementById('v-cap')!;
    c.innerHTML = `<div class="e">${eyebrow}</div><h1>${title}</h1>${text ? `<p>${text}</p>` : ''}${code ? `<code>${code}</code>` : ''}`;
  }, { eyebrow, title, text, code });
}

async function card(p: Page, html: string | null) {
  await p.evaluate((html) => {
    const c = document.getElementById('v-card')!;
    c.style.display = html ? 'flex' : 'none';
    if (html) c.innerHTML = html;
  }, html);
}

/** Move the fake cursor onto the element, press, then really click it. */
async function click(p: Page, target: Locator) {
  const box = (await target.boundingBox())!;
  await p.evaluate(({ x, y }) => { const c = document.getElementById('v-cursor')!; c.style.left = x + 'px'; c.style.top = y + 'px'; }, { x: box.x + box.width / 2, y: box.y + box.height / 2 });
  await p.waitForTimeout(650);
  await p.evaluate(() => document.getElementById('v-cursor')!.classList.add('down'));
  await p.waitForTimeout(130);
  await p.evaluate(() => document.getElementById('v-cursor')!.classList.remove('down'));
  await target.click();
}

/** CDP screencast of one page at a time; frames are JPEGs named in recording order with wall-clock times. */
class Recorder {
  frames: { file: string; t: number }[] = [];
  private stopCurrent: (() => Promise<void>) | null = null;
  async use(p: Page) {
    await this.stopCurrent?.();
    const cdp = await p.context().newCDPSession(p);
    cdp.on('Page.screencastFrame', async (f: { data: string; sessionId: number }) => {
      const file = path.join(OUT, `f${String(this.frames.length).padStart(5, '0')}.jpg`);
      fs.writeFileSync(file, Buffer.from(f.data, 'base64'));
      this.frames.push({ file, t: Date.now() });
      await cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {});
    });
    await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 92, maxWidth: W, maxHeight: H, everyNthFrame: 1 });
    this.stopCurrent = async () => { await cdp.send('Page.stopScreencast').catch(() => {}); await cdp.detach().catch(() => {}); };
  }
  async done() {
    await this.stopCurrent?.();
    this.frames.push({ file: this.frames.at(-1)!.file, t: Date.now() }); // closes the last frame's duration
    fs.writeFileSync(path.join(OUT, 'frames.json'), JSON.stringify(this.frames));
  }
}

test('record the store demo video from the real popup', async ({ h, b }) => {
  test.setTimeout(240_000);
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });
  await underFixedHost(h.fixture.origin, h);
  await underFixedHost(h.fixture.origin, b);
  h.fixture.origin = SITE; // h and b share this object; openPopup reads it

  const a = await h.openPopup(SEED);
  const r = await b.openPopup(SEED);
  const sp = a.popup, rp = r.popup;
  await stage(sp);
  await stage(rp);
  await expect(sp.getByTestId('origin-card')).toBeVisible();
  const rec = new Recorder();

  // Hook
  await card(sp, `<h1>Signed in to staging.<br>MFA done. <em>Again.</em></h1><p>Need that same session in a clean profile, another browser or a Playwright test?</p>`);
  await rec.use(sp);
  await sp.waitForTimeout(3500);

  // Send
  await caption(sp, 'STEP 1 · SOURCE BROWSER', 'Open the site.<br>Press <em>Transfer</em>.', 'Cookies (HttpOnly too), localStorage, sessionStorage, IndexedDB and Cache Storage.');
  await card(sp, null);
  await sp.waitForTimeout(1800);
  await click(sp, sp.getByTestId('transfer-session-button'));
  await expect(sp.getByTestId('transfer-code')).toBeVisible({ timeout: 30_000 });
  const code = (await sp.getByTestId('transfer-code').textContent())!.trim();
  await caption(sp, 'STEP 2 · ENCRYPTED BY DEFAULT', 'Copy the package.<br>Send the <em>code</em> separately.', 'AES-256-GCM, keyed by the transfer code. The package expires in 5 minutes.');
  await sp.waitForTimeout(1200);
  await click(sp, sp.getByTestId('copy-package-button'));
  const text = await sp.evaluate(() => navigator.clipboard.readText());
  await sp.waitForTimeout(1600);

  // Receive (second browser profile)
  await caption(rp, 'STEP 3 · OTHER BROWSER', 'Paste it.<br>Enter the <em>code</em>.', 'A package restores only into the site it came from.');
  await rec.use(rp);
  await rp.waitForTimeout(900);
  await click(rp, rp.getByTestId('receive-session-button'));
  await rp.waitForTimeout(400);
  await rp.getByTestId('package-textarea').fill(text);
  await rp.waitForTimeout(500);
  await click(rp, rp.getByTestId('inspect-button'));
  await rp.getByTestId('code-input').pressSequentially(code, { delay: 70 });
  await click(rp, rp.getByTestId('inspect-button'));
  await expect(rp.getByTestId('import-session-button')).toBeVisible({ timeout: 30_000 });
  await caption(rp, 'STEP 3 · OTHER BROWSER', 'See <em>what moves</em>.<br>Then restore.', 'If the browser already has a session, you choose Replace, Merge or Cancel.');
  await rp.waitForTimeout(1500);
  await click(rp, rp.getByTestId('import-session-button'));
  await click(rp, rp.getByTestId('conflict-replace'));
  await click(rp, rp.getByTestId('conflict-continue-button'));
  await expect(rp.getByTestId('verification-status')).toContainText('Passed', { timeout: 30_000 });
  await caption(rp, 'DONE · CHECKED', 'Signed in.<br><em>No login, no MFA.</em>', 'The extension reads every value back and reports what matched.');
  await rp.waitForTimeout(2600);

  // Playwright export, back in the source browser
  await click(sp, sp.getByTestId('transfer-done-button')).catch(() => {}); // cursor move is recorded only once sp is live again
  await caption(sp, 'FOR QA · MORE OPTIONS', 'Export for <em>Playwright</em>.', 'Save the login as a storageState file, so tests start signed in.',
    `await browser.newContext({\n  storageState: 'storageState-staging.example.com.json',\n});`);
  await rec.use(sp);
  await sp.waitForTimeout(700);
  await click(sp, sp.getByTestId('more-options').locator('summary'));
  await sp.waitForTimeout(500);
  const dl = sp.waitForEvent('download');
  await click(sp, sp.getByTestId('export-state-button'));
  await dl;
  await expect(sp.getByTestId('export-note')).toBeVisible();
  await sp.waitForTimeout(3000);

  // End card
  await card(sp, `<img src="data:image/png;base64,${ICON}"><h1>Session <em>Transfer</em></h1><p>Encrypted by default · Stays on your device · No account</p><p style="color:#10b981">Free on the Chrome Web Store</p>`);
  await sp.waitForTimeout(3500);
  await rec.done();
});
