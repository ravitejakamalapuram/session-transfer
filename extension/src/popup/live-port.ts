import { LIVE_PORT_NAME, LiveRequest, LiveResponse } from '../core/messages';

const OFFSCREEN_URL = 'offscreen.html';

async function offscreenExists(): Promise<boolean> {
  const url = chrome.runtime.getURL(OFFSCREEN_URL);
  const existing = await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT], documentUrls: [url] });
  return existing.length > 0;
}

async function ensureOffscreen(): Promise<void> {
  if (await offscreenExists()) return;
  await chrome.offscreen.createDocument({
    url: OFFSCREEN_URL,
    reasons: [chrome.offscreen.Reason.WEB_RTC],
    justification: 'Holds the WebRTC connection for live transfer while the popup is closed.',
  });
}

/**
 * Starts a live send or receive in the offscreen document. Returns a disconnect function; pass
 * `cancel` to also stop the transfer (otherwise a send keeps going after the popup closes).
 * `shouldStart` is checked after the offscreen document is ready, so a cancelled attempt never connects.
 */
export async function runLive(
  request: LiveRequest,
  onMessage: (msg: LiveResponse) => void,
  shouldStart: () => boolean = () => true,
): Promise<(cancel?: boolean) => void> {
  await ensureOffscreen();
  if (!shouldStart()) return () => undefined;
  const port = chrome.runtime.connect({ name: LIVE_PORT_NAME });
  port.onMessage.addListener(onMessage);
  port.postMessage(request);
  return disconnecter(port, onMessage);
}

/**
 * Reconnects a reopened popup to a send still running (or just finished) in the offscreen
 * document. Resolves null when there is none; otherwise the send's live code parts, its last
 * message, and a disconnect function like runLive's.
 */
export async function attachLive(
  onMessage: (msg: LiveResponse) => void,
): Promise<{ roomId: string; secret: string; last?: LiveResponse; stop: (cancel?: boolean) => void } | null> {
  if (!(await offscreenExists())) return null;
  const port = chrome.runtime.connect({ name: LIVE_PORT_NAME });
  const reply = await new Promise<LiveResponse | null>((resolve) => {
    const first = (m: LiveResponse) => {
      port.onMessage.removeListener(first);
      resolve(m);
    };
    port.onMessage.addListener(first);
    port.onDisconnect.addListener(() => resolve(null));
    port.postMessage({ type: 'attach' } satisfies LiveRequest);
  });
  if (reply?.type !== 'active') {
    port.disconnect();
    return null;
  }
  port.onMessage.addListener(onMessage);
  return { roomId: reply.roomId, secret: reply.secret, last: reply.last, stop: disconnecter(port, onMessage) };
}

function disconnecter(port: chrome.runtime.Port, onMessage: (msg: LiveResponse) => void): (cancel?: boolean) => void {
  let connected = true;
  return (cancel = false) => {
    if (!connected) return;
    connected = false;
    port.onMessage.removeListener(onMessage);
    if (!cancel) return port.disconnect();
    // Disconnect only once the offscreen document confirms, so the cancel cannot be lost.
    port.onMessage.addListener((m: LiveResponse) => m.type === 'cancelled' && port.disconnect());
    port.postMessage({ type: 'cancel' } satisfies LiveRequest);
  };
}
