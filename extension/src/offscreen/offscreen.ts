// Offscreen document (reason WEB_RTC) that owns the RTCPeerConnection for live transfer. The
// service worker has no WebRTC and the popup closes when it loses focus, so a sender can paste
// the code into chat on another window while this page keeps waiting.

import { LIVE_WAIT_MS, LiveChannel, receivePackage, sendPackage } from '../core/live';
import { LIVE_PORT_NAME, LiveRequest, LiveResponse } from '../core/messages';
import { SignalClient } from '../core/signal-client';

// STUN only: it tells each browser its public address. No TURN relay in v1 (see the plan).
const ICE_SERVERS: RTCIceServer[] = [{ urls: 'stun:stun.cloudflare.com:3478' }];
const GATHER_MS = 5000;
const CONNECT_MS = 20_000;
const HIGH_WATER = 1024 * 1024;
/** How long a finished send's outcome waits for a popup: the 5 minutes a package is accepted for. */
const RESULT_KEEP_MS = 5 * 60_000;

function gathered(pc: RTCPeerConnection): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(t);
      pc.removeEventListener('icegatheringstatechange', check);
      resolve();
    };
    const check = () => pc.iceGatheringState === 'complete' && done();
    const t = setTimeout(done, GATHER_MS);
    pc.addEventListener('icegatheringstatechange', check);
  });
}

function opened(dc: RTCDataChannel, ms: number): Promise<void> {
  if (dc.readyState === 'open') return Promise.resolve();
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), ms);
    dc.onopen = () => (clearTimeout(t), resolve());
  });
}

function channel(dc: RTCDataChannel, abort: AbortSignal): LiveChannel {
  const closedError = () => new Error('The connection closed before the transfer finished.');
  const queue: string[] = [];
  const waiters: Array<{ ok: (s: string) => void; fail: (e: Error) => void }> = [];
  const draining: Array<(e: Error) => void> = [];
  let closed = false;
  // Cancelling closes the peer connection, which does not reliably fire the channel's close event,
  // so cancellation settles pending reads and drains itself.
  const shut = () => {
    if (closed) return;
    closed = true;
    for (const w of waiters.splice(0)) w.fail(closedError());
    for (const fail of draining.splice(0)) fail(closedError());
  };
  dc.bufferedAmountLowThreshold = HIGH_WATER / 2;
  dc.onmessage = (e) => (waiters.length ? waiters.shift()!.ok(String(e.data)) : queue.push(String(e.data)));
  dc.onclose = shut;
  abort.addEventListener('abort', shut, { once: true });
  if (abort.aborted) shut();
  return {
    send: (s) => dc.send(s),
    next: () =>
      queue.length
        ? Promise.resolve(queue.shift()!)
        : closed
          ? Promise.reject(closedError())
          : new Promise((ok, fail) => waiters.push({ ok, fail })),
    drain: () => {
      if (closed) return Promise.reject(closedError());
      if (dc.bufferedAmount < HIGH_WATER) return Promise.resolve();
      return new Promise<void>((ok, fail) => {
        const onLow = () => {
          draining.splice(draining.indexOf(fail), 1);
          ok();
        };
        draining.push(fail);
        dc.addEventListener('bufferedamountlow', onLow, { once: true });
      });
    },
  };
}

async function runSend(req: Extract<LiveRequest, { type: 'send' }>, post: (m: LiveResponse) => void, abort: AbortSignal) {
  const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
  abort.addEventListener('abort', () => pc.close());
  try {
    const dc = pc.createDataChannel('package', { ordered: true });
    await pc.setLocalDescription(await pc.createOffer());
    await gathered(pc);
    const offerSdp = pc.localDescription!.sdp;
    const signal = new SignalClient(req.roomId);
    await signal.put('offer', offerSdp);
    post({ type: 'status', stage: 'waiting' });
    const answerSdp = await signal.wait('answer', Date.now() + LIVE_WAIT_MS, abort);
    if (abort.aborted) return;
    if (!answerSdp) return post({ type: 'timeout' });
    post({ type: 'status', stage: 'connecting' });
    await pc.setRemoteDescription({ type: 'answer', sdp: answerSdp });
    try {
      await opened(dc, CONNECT_MS);
    } catch {
      return post({ type: 'timeout' });
    }
    post({ type: 'status', stage: 'sending', pct: 0 });
    await sendPackage(channel(dc, abort), { role: 'sender', roomId: req.roomId, secret: req.secret, offerSdp, answerSdp }, req.packageText, (n, total) =>
      post({ type: 'status', stage: 'sending', pct: Math.round((n / total) * 100) }),
    );
    post({ type: 'sent' });
  } finally {
    pc.close();
  }
}

async function runReceive(req: Extract<LiveRequest, { type: 'receive' }>, post: (m: LiveResponse) => void, abort: AbortSignal) {
  const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
  abort.addEventListener('abort', () => pc.close());
  try {
    const dcPromise = new Promise<RTCDataChannel>((r) => (pc.ondatachannel = (e) => r(e.channel)));
    const signal = new SignalClient(req.roomId);
    post({ type: 'status', stage: 'connecting' });
    // The sender may still be gathering candidates when the code arrives, so wait briefly.
    const offerSdp = await signal.wait('offer', Date.now() + 15_000, abort);
    if (abort.aborted) return;
    if (!offerSdp) throw new Error('No transfer is waiting for this code. Start a new one on the other computer.');
    await pc.setRemoteDescription({ type: 'offer', sdp: offerSdp });
    await pc.setLocalDescription(await pc.createAnswer());
    await gathered(pc);
    const answerSdp = pc.localDescription!.sdp;
    await signal.put('answer', answerSdp);
    const dc = await Promise.race([
      dcPromise,
      new Promise<never>((_, no) => setTimeout(() => no(new Error('timeout')), CONNECT_MS)),
    ]).catch(() => null);
    if (!dc) return post({ type: 'timeout' });
    const ch = channel(dc, abort);
    try {
      await opened(dc, CONNECT_MS);
    } catch {
      return post({ type: 'timeout' });
    }
    post({ type: 'status', stage: 'receiving' });
    const packageText = await receivePackage(ch, { role: 'receiver', roomId: req.roomId, secret: req.secret, offerSdp, answerSdp });
    post({ type: 'received', packageText });
  } finally {
    pc.close();
  }
}

/**
 * The one live operation in progress. A send outlives the popup that started it, so a reopened
 * popup can attach to see its status and cancel it. A receive ends with its popup, since only that
 * popup can use the package.
 */
interface Active {
  kind: 'send' | 'receive';
  roomId: string;
  secret: string;
  abort: AbortController;
  /** The popup reporting this operation; null while none is open. */
  port: chrome.runtime.Port | null;
  /** The last message, so a popup that attaches sees where the send is (or how it ended). */
  last?: LiveResponse;
}
let active: Active | null = null;

function start(req: Extract<LiveRequest, { type: 'send' | 'receive' }>, port: chrome.runtime.Port) {
  // Only one transfer runs at a time, so a send left running cannot outlive a new one. A popup or
  // Receive tab still showing a running one is told it stopped; a finished one is left as it ended.
  if (active && (!active.last || active.last.type === 'status')) {
    active.port?.postMessage({ type: 'error', message: 'Another live transfer started, so this one stopped.' } satisfies LiveResponse);
    active.abort.abort();
  }
  const op: Active = { kind: req.type, roomId: req.roomId, secret: req.secret, abort: new AbortController(), port };
  active = op;
  const post = (m: LiveResponse) => {
    if (active !== op) return;
    op.last = m;
    op.port?.postMessage(m);
    if (m.type === 'status') return;
    // A receive's popup takes its package now. A send's outcome stays until the popup leaves it
    // (Done or the file fallback cancels it), so a popup that closes first still sees it on reopen,
    // but no longer than a package is accepted for.
    if (op.kind === 'receive') active = null;
    else setTimeout(() => active === op && (active = null), RESULT_KEEP_MS);
  };
  const run = req.type === 'send' ? runSend(req, post, op.abort.signal) : runReceive(req, post, op.abort.signal);
  run.catch((e: Error) => op.abort.signal.aborted || post({ type: 'error', message: e.message }));
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== LIVE_PORT_NAME) return;
  port.onDisconnect.addListener(() => {
    if (active?.port !== port) return;
    active.port = null;
    if (active.kind === 'receive') {
      active.abort.abort();
      active = null;
    }
  });
  port.onMessage.addListener((req: LiveRequest) => {
    if (req.type === 'cancel') {
      // Only the popup reporting the operation can stop it, so a late cancel cannot stop a newer one.
      if (active?.port === port) {
        active.abort.abort();
        active = null;
      }
      return port.postMessage({ type: 'cancelled' } satisfies LiveResponse);
    }
    if (req.type === 'attach') {
      const op = active;
      if (op?.kind !== 'send') return port.postMessage({ type: 'idle' } satisfies LiveResponse);
      op.port = port;
      return port.postMessage({ type: 'active', roomId: op.roomId, secret: op.secret, last: op.last } satisfies LiveResponse);
    }
    start(req, port);
  });
});
