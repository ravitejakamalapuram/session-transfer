// Transfer code, on by default with a "Skip the code" opt-out (APP-315 Problem 2 / APP-317 plan §6). Two separate browser profiles:
// `h` sends, `b` receives. The fixture site is the same origin for both.
import { test, expect, Page } from './fixtures';

const SETTING = 'settings.skipTransferCode';
const READY = 'transfer-done-button'; // present on both Ready screens
const FAST = 'ls=3&ss=3&idb=5&cache=2';
const MARKER = () => `marker-${Math.random().toString(36).slice(2)}`;

/** Puts a unique value in the sender's localStorage and a cookie, to prove it arrives. */
async function mark(site: Page, value: string) {
  await site.evaluate((v) => {
    localStorage.setItem('marker', v);
    document.cookie = `marker=${v}; path=/; max-age=3600`;
  }, value);
}
const lsMarker = (site: Page) => site.evaluate(() => localStorage.getItem('marker'));
const cookieMarker = async (b: { context: import('@playwright/test').BrowserContext }, origin: string) =>
  (await b.context.cookies(origin)).find((c) => c.name === 'marker')?.value ?? null;

async function exportSession(popup: Page) {
  await popup.getByTestId('transfer-session-button').click();
  await expect(popup.getByTestId(READY)).toBeVisible({ timeout: 30_000 });
}
const clipboard = (popup: Page) => popup.evaluate(() => navigator.clipboard.readText());

/** Chooses the plain ("skip the code") mode for later sends and reopens the popup. */
async function skipCode(a: { site: Page; popup: Page }) {
  await a.popup.evaluate(() => chrome.storage.local.set({ 'settings.skipTransferCode': true }));
  await a.site.bringToFront();
  await a.popup.reload();
}

/** Receiver: Receive Session -> paste -> Continue. */
async function pasteAndContinue(popup: Page, text: string) {
  await popup.getByTestId('receive-session-button').click();
  await popup.getByTestId('package-textarea').fill(text);
  await popup.getByTestId('inspect-button').click();
}
/** Import; if the destination already has data, replace it (the fixture always seeds some). */
async function importIt(popup: Page) {
  await popup.getByTestId('import-session-button').click();
  const conflict = popup.getByTestId('conflict-replace');
  const done = popup.getByTestId('verification-status');
  await expect(conflict.or(done)).toBeVisible({ timeout: 30_000 });
  if (await conflict.isVisible()) {
    await conflict.click();
    await popup.getByTestId('conflict-continue-button').click();
  }
  await expect(done).toBeVisible({ timeout: 30_000 });
}

test('1. encrypted with a code by default; "Skip the code" gives a plain package; the choice persists', async ({ h }) => {
  const a = await h.openPopup(FAST);
  expect(await a.popup.evaluate((k) => chrome.storage.local.get(k), SETTING)).toEqual({});
  await exportSession(a.popup);
  await expect(a.popup.getByTestId('transfer-code')).toHaveText(/^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  await a.popup.getByTestId('copy-package-button').click();
  expect(JSON.parse(await clipboard(a.popup))).toMatchObject({ version: 2, keyMode: 'code', alg: 'AES-256-GCM' });
  // The "Plain file" tab makes a fresh export and remembers the choice. Done must still clear the earlier copy.
  await a.popup.getByTestId('mode-plain').click();
  await expect(a.popup.getByTestId('embedded-warning')).toBeVisible({ timeout: 30_000 });
  expect(await a.popup.evaluate((k) => chrome.storage.local.get(k), SETTING)).toEqual({ [SETTING]: true });
  await expect(a.popup.getByText('Done clears your clipboard.')).toBeVisible();
  await a.popup.getByTestId('copy-package-button').click();
  await a.popup.getByTestId('download-package-button').click();
  await a.popup.getByTestId('transfer-done-button').click();
  await a.site.bringToFront();
  await a.popup.reload();
  await exportSession(a.popup); // survives reopening
  await expect(a.popup.getByTestId('embedded-warning')).toContainText(/Anyone with this can use your login until \d\d?:\d\d/);
  await expect(a.popup.getByTestId('transfer-code')).toHaveCount(0);
  await expect(a.popup.getByTestId('download-package-button')).toBeVisible();
  await a.popup.getByTestId('copy-package-button').click();
  expect(JSON.parse(await clipboard(a.popup))).toMatchObject({ version: 2, keyMode: 'none', alg: 'none' });
});

test('2. skip the code: copy text -> receiver sees no code field -> session restored', async ({ h, b }) => {
  const a = await h.openPopup(FAST);
  await skipCode(a);
  const value = MARKER();
  await mark(a.site, value);
  await exportSession(a.popup);
  await a.popup.getByTestId('copy-package-button').click();
  const text = await clipboard(a.popup);
  expect(JSON.parse(text)).toMatchObject({ version: 2, keyMode: 'none' });

  const r = await b.openPopup(FAST);
  // verifier: the receiver does NOT have the sender's data before the import
  expect(await lsMarker(r.site)).toBeNull();
  expect(await cookieMarker(b, h.fixture.origin)).toBeNull();

  await pasteAndContinue(r.popup, text);
  await expect(r.popup.getByTestId('import-session-button')).toBeVisible({ timeout: 30_000 });
  await expect(r.popup.getByTestId('code-input')).toHaveCount(0);
  await importIt(r.popup);
  await expect.poll(() => lsMarker(r.site), { timeout: 15_000 }).toBe(value);
  expect(await cookieMarker(b, h.fixture.origin)).toBe(value);
});

test('3. skip the code: download file -> load the file in the receiver -> session restored', async ({ h, b }) => {
  const a = await h.openPopup(FAST);
  await skipCode(a);
  const value = MARKER();
  await mark(a.site, value);
  await exportSession(a.popup);
  const [download] = await Promise.all([
    a.popup.waitForEvent('download'),
    a.popup.getByTestId('download-package-button').click(),
  ]);
  const file = await download.path();
  expect(download.suggestedFilename()).toMatch(/\.stpkg$/);

  const r = await b.openPopup(FAST);
  expect(await lsMarker(r.site)).toBeNull();
  // File loading happens in a full tab (the popup closes when the file picker opens).
  const tab = await b.context.newPage();
  await tab.goto(`chrome-extension://${b.extId}/index.html#receive`);
  await tab.getByTestId('package-file-input').setInputFiles(file);
  await expect(tab.getByTestId('package-textarea')).not.toBeEmpty();
  await r.site.bringToFront();
  await tab.getByTestId('inspect-button').click();
  await expect(tab.getByTestId('import-session-button')).toBeVisible({ timeout: 30_000 });
  await expect(tab.getByTestId('code-input')).toHaveCount(0);
  await importIt(tab);
  await expect.poll(() => lsMarker(r.site), { timeout: 15_000 }).toBe(value);
});

test('4. code (default): two-step screen, code asked, wrong code writes nothing, right code restores', async ({ h, b }) => {
  const a = await h.openPopup(FAST);

  const value = MARKER();
  await mark(a.site, value);
  await exportSession(a.popup);
  await expect(a.popup.getByTestId('need-both')).toBeVisible();
  const code = (await a.popup.getByTestId('transfer-code').innerText()).trim();
  expect(code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  await a.popup.getByTestId('copy-package-button').click();
  const text = await clipboard(a.popup);
  expect(JSON.parse(text)).toMatchObject({ version: 2, keyMode: 'code' });
  expect(JSON.parse(text).key).toBeUndefined();

  const r = await b.openPopup(FAST);
  expect(await lsMarker(r.site)).toBeNull();
  await pasteAndContinue(r.popup, text);
  await expect(r.popup.getByTestId('code-input')).toBeVisible({ timeout: 30_000 }); // code asked
  await expect(r.popup.getByTestId('import-session-button')).toHaveCount(0);

  await r.popup.getByTestId('code-input').fill('AAAA-AAAA-AAAA');
  await r.popup.getByTestId('inspect-button').click();
  await expect(r.popup.getByTestId('error-message')).toContainText('Incorrect code');
  expect(await lsMarker(r.site)).toBeNull();
  expect(await cookieMarker(b, h.fixture.origin)).toBeNull();

  // Back returns to Receive with the pasted package and the typed code kept.
  await r.popup.getByTestId('error-back').click();
  await expect(r.popup.getByTestId('package-textarea')).toHaveValue(text);
  await expect(r.popup.getByTestId('code-input')).toHaveValue('AAAA-AAAA-AAAA');
  await r.popup.getByTestId('code-input').fill(code);
  await r.popup.getByTestId('inspect-button').click();
  await expect(r.popup.getByTestId('import-session-button')).toBeVisible({ timeout: 30_000 });
  await importIt(r.popup);
  await expect.poll(() => lsMarker(r.site), { timeout: 15_000 }).toBe(value);
  expect(await cookieMarker(b, h.fixture.origin)).toBe(value);
});

for (const requireCode of [false, true]) {
  test(`5. an expired package is refused with a clear message and nothing is written (code ${requireCode ? 'ON' : 'OFF'})`, async ({ h, b }) => {
    const a = await h.openPopup(FAST);
    if (!requireCode) await skipCode(a);
    await mark(a.site, MARKER());
    await exportSession(a.popup);
    await a.popup.getByTestId('copy-package-button').click();
    const pkg = JSON.parse(await clipboard(a.popup));
    expect(pkg.keyMode).toBe(requireCode ? 'code' : 'none');
    // A real package, moved into the past (expiry is checked before anything is decrypted).
    pkg.createdAt -= 10 * 60_000;
    pkg.expiresAt -= 10 * 60_000;

    const r = await b.openPopup(FAST);
    await pasteAndContinue(r.popup, JSON.stringify(pkg));
    // refused at the first step, before a code is even asked for
    await expect(r.popup.getByTestId('error-message')).toContainText('This package has expired. Start a new transfer on the other browser.');
    await expect(r.popup.getByTestId('code-input')).toHaveCount(0);
    expect(await lsMarker(r.site)).toBeNull();
    expect(await cookieMarker(b, h.fixture.origin)).toBeNull();
  });
}

test('6. Done clears the clipboard after a copy', async ({ h }) => {
  const a = await h.openPopup(FAST);
  await exportSession(a.popup);
  await expect(a.popup.getByTestId('transfer-done-button')).toHaveText('Done'); // nothing copied yet
  await a.popup.getByTestId('copy-package-button').click();
  expect((await clipboard(a.popup)).length).toBeGreaterThan(100); // verifier: it did hold the package
  await expect(a.popup.getByText('Done clears your clipboard.')).toBeVisible();
  await a.popup.getByTestId('transfer-done-button').click();
  await expect(a.popup.getByTestId('transfer-session-button')).toBeVisible(); // back on Home
  expect(await clipboard(a.popup)).toBe('');
});
