// Live transfer beta: two browser profiles move a session over WebRTC, paired by a local copy
// of the signalling Worker. `h` sends, `b` receives.
import { test, expect } from './fixtures';
import { startSignal } from './signal-server';

// WebRTC here reaches a public STUN server, so CI runner networking can stall ICE once in a while
// (main failed this way on 2026-11-10 and passed 3/3 locally on the same commit). One retry keeps
// that noise from blocking releases; a real break still fails both attempts.
test.describe.configure({ retries: 1 });

test('live transfer moves the session; the server never sees the secret or the package', async ({ h, b }) => {
  const signal = await startSignal();
  try {
    const a = await h.openPopup('ls=3&ss=3&idb=5&cache=2');
    const marker = `marker-${Math.random().toString(36).slice(2)}`;
    await a.site.evaluate((v) => localStorage.setItem('marker', v), marker);

    await a.popup.getByTestId('transfer-session-button').click();
    await a.popup.getByTestId('mode-live').click();
    const codeEl = a.popup.getByTestId('live-code');
    await expect(codeEl).toHaveText(/^[a-z2-7]{6}(-[A-Z2-9]{4}){7}$/, { timeout: 30_000 });
    const liveCode = (await codeEl.textContent())!;
    await expect(a.popup.getByTestId('live-status')).toContainText('Waiting', { timeout: 15_000 });

    // Closing and reopening the popup picks the running send back up, with the same code and status.
    await a.popup.reload();
    await expect(codeEl).toHaveText(liveCode, { timeout: 15_000 });
    await expect(a.popup.getByTestId('live-status')).toContainText('Waiting');
    // It comes back even when the saved Ready result is gone (a failed write or an expired result).
    await a.popup.evaluate(() => chrome.storage.session.remove('readyResult'));
    await a.popup.reload();
    await expect(codeEl).toHaveText(liveCode, { timeout: 15_000 });
    await expect(a.popup.getByTestId('live-status')).toContainText('Waiting');
    // With no export left there is no file to fall back to, so the button says so.
    await expect(a.popup.getByTestId('live-fallback-button')).toHaveText('Cancel and start over');

    const r = await b.openPopup('ls=0&ss=0&idb=0&cache=0');
    await r.popup.getByTestId('receive-session-button').click();
    // Typed key by key, so the box holds a growing prefix until the code is complete.
    await r.popup.getByTestId('package-textarea').pressSequentially(liveCode);
    // A live code hides the file fields; "Change" brings them back.
    await expect(r.popup.getByTestId('package-textarea')).toHaveCount(0);
    await r.popup.getByTestId('live-change-button').click();
    await expect(r.popup.getByTestId('package-textarea')).toHaveValue('');
    await expect(r.popup.getByTestId('inspect-button')).toHaveCount(0);
    await r.popup.getByTestId('package-textarea').fill(liveCode);
    await r.popup.getByTestId('live-connect-button').click();
    await expect(r.popup.getByTestId('import-session-button')).toBeVisible({ timeout: 60_000 });
    await expect(a.popup.getByTestId('live-done-button')).toBeVisible({ timeout: 15_000 });
    // The outcome survives a reopen until the user leaves it.
    await a.popup.reload();
    await expect(a.popup.getByTestId('live-done-button')).toBeVisible({ timeout: 15_000 });

    await r.popup.getByTestId('import-session-button').click();
    const conflict = r.popup.getByTestId('conflict-replace');
    const done = r.popup.getByTestId('verification-status');
    await expect(conflict.or(done)).toBeVisible({ timeout: 30_000 });
    if (await conflict.isVisible()) {
      await conflict.click();
      await r.popup.getByTestId('conflict-continue-button').click();
    }
    await expect(done).toBeVisible({ timeout: 30_000 });
    expect(await r.site.evaluate(() => localStorage.getItem('marker'))).toBe(marker);

    const secret = liveCode.slice(7);
    const seen = signal.requests.join('\n');
    expect(seen).not.toContain(secret);
    expect(seen).not.toContain(secret.replace(/-/g, ''));
    expect(seen).not.toContain(marker);
    expect(signal.requests.filter((x) => x.startsWith('PUT')).length).toBe(2);
  } finally {
    await signal.close();
  }
});

// "Cancel and start over" on a recovered send must not land on a blank Home while tab detection
// is still running or after it failed.
test('leaving a recovered live send waits for or reports tab detection', async ({ h }) => {
  const signal = await startSignal();
  const startSend = async (popup: import('@playwright/test').Page) => {
    await popup.getByTestId('transfer-session-button').click();
    await popup.getByTestId('mode-live').click();
    await expect(popup.getByTestId('live-code')).toHaveText(/^[a-z2-7]{6}-/, { timeout: 30_000 });
    await popup.evaluate(() => chrome.storage.session.remove('readyResult'));
  };
  const setDetect = (mode: 'fail' | 'hang' | 'real') =>
    h.sw.evaluate((m) => {
      const g = globalThis as unknown as { __query?: typeof chrome.tabs.query };
      g.__query ??= chrome.tabs.query.bind(chrome.tabs);
      (chrome.tabs as { query: unknown }).query =
        m === 'fail' ? () => Promise.reject(new Error('no tabs')) : m === 'hang' ? () => new Promise(() => {}) : g.__query;
    }, mode);
  try {
    const { popup } = await h.openPopup('ls=1&ss=0&idb=0&cache=0');
    const fallback = popup.getByTestId('live-fallback-button');

    await startSend(popup);
    await setDetect('fail');
    await popup.reload();
    await expect(fallback).toHaveText('Cancel and start over', { timeout: 15_000 });
    await fallback.click();
    await expect(popup.getByTestId('error-message')).toBeVisible();

    await setDetect('real');
    await popup.reload();
    await startSend(popup);
    await setDetect('hang');
    await popup.reload();
    await expect(fallback).toHaveText('Cancel and start over', { timeout: 15_000 });
    await fallback.click();
    await expect(popup.getByText('Reading active tab…')).toBeVisible();
    await expect(popup.getByTestId('transfer-session-button')).toHaveCount(0);
  } finally {
    await setDetect('real').catch(() => undefined);
    await signal.close();
  }
});
