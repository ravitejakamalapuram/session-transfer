import { useCallback, useEffect, useRef, useState } from 'react';
import { runOp } from './port';
import { COLLECT_TIMEOUT_MS, DRAFT_TTL_MS } from '../core/limits';
import { parseExtraDomains } from '../core/storage-state';
import {
  ALL_COMPONENTS,
  Button,
  COMPONENT_LABEL,
  ComponentRow,
  expiresIn,
  hostOf,
  StatusIcon,
  timeAgo,
} from './components/ui';
import { ReviewAsk } from './review-ask';
import { clearReadyResult, Collected, collectionWarning, loadReadyResult, needsDoneGuard, Ready, saveReadyResult, Saved } from './ready';
import {
  ConflictStrategy,
  PayloadSummary,
  TransferComponent,
  TransferStatus,
  VerificationReport,
} from '../core/types';
import { DetectInfo, LiveResponse, OpResponse } from '../core/messages';
import { formatLiveCode, generateRoomId, LIVE_MAX_CHARS, parseLiveCode } from '../core/live';
import { SIGNAL_URL } from '../core/signal-client';
import { attachLive, runLive } from './live-port';

type View =
  | 'loading'
  | 'home'
  | 'ready'
  | 'live-send'
  | 'receive'
  | 'inspecting'
  | 'inspect-ready'
  | 'origin-mismatch'
  | 'conflict'
  | 'restoring'
  | 'restored'
  | 'error';

type ProgressMap = Partial<Record<TransferComponent, { status: TransferStatus; itemCount?: number }>>;

// Large sessions take ~1 minute to encrypt; past this the flow is treated as stuck.
const COLLECT_TIMEOUT_MESSAGE =
  'Collecting the session took too long and was stopped. The page may hold a very large amount of data. Please try again.';

const NOTHING_SAVED: Saved = { package: false, code: false };

// "Skip the code" setting. Per profile (storage.local), absent = OFF, so packages are encrypted with a code.
// A new key: the old opt-in 'settings.requireTransferCode' is ignored, so every profile starts encrypted.
const SETTING_KEY = 'settings.skipTransferCode';
async function loadRequireCode(): Promise<boolean> {
  try {
    return (await chrome.storage.local.get(SETTING_KEY))[SETTING_KEY] !== true;
  } catch {
    return true;
  }
}

const LOGO = chrome.runtime.getURL('icons/icon48.png');
const FEEDBACK_URL = 'https://chromewebstore.google.com/detail/fnfmlchbfofjdfeibgdkcibfjjlfcefc/reviews';

// The popup closes whenever it loses focus (switching windows to copy the package or
// code, or opening the file picker), which used to wipe the Receive form. The form is
// kept in chrome.storage.session (memory only, extension-only) until it is used or
// abandoned, and file loading happens in a full tab where the picker can't close it.
const DRAFT_KEY = 'receiveDraft';
const IS_RECEIVE_TAB = location.hash === '#receive';
// A package this big is not shown in (or drafted from) the textarea: rendering and
// serialising tens of MB on every change froze the receiver tab.
const LARGE_PACKAGE_CHARS = 2 * 1024 * 1024;
const CODE_PATTERN = /^[A-Za-z0-9]{4}[-\s]?[A-Za-z0-9]{4}[-\s]?[A-Za-z0-9]{4}$/;

interface ReceiveDraft {
  packageText: string;
  code: string;
  fileName: string;
  savedAt: number;
}

async function loadDraft(): Promise<ReceiveDraft | null> {
  try {
    const draft = (await chrome.storage.session.get(DRAFT_KEY))[DRAFT_KEY] as ReceiveDraft | undefined;
    if (!draft || Date.now() - draft.savedAt > DRAFT_TTL_MS) return null;
    return draft;
  } catch {
    return null;
  }
}

function saveDraft(draft: Omit<ReceiveDraft, 'savedAt'>): void {
  chrome.storage.session.set({ [DRAFT_KEY]: { ...draft, savedAt: Date.now() } }).catch(() => undefined);
}

function clearDraft(): void {
  chrome.storage.session.remove(DRAFT_KEY).catch(() => undefined);
}

export default function App() {
  const [view, setView] = useState<View>('loading');
  const [detect, setDetect] = useState<DetectInfo | null>(null);
  const [progress, setProgress] = useState<ProgressMap>({});
  const [collected, setCollected] = useState<Collected | null>(null);
  const [showDetails, setShowDetails] = useState(false);
  const [copied, setCopied] = useState<'code' | 'package' | null>(null);
  const [saved, setSaved] = useState<Saved>(NOTHING_SAVED);
  const [guard, setGuard] = useState(false);
  const [requireCode, setRequireCode] = useState(true);
  const [extraDomains, setExtraDomains] = useState('');
  const [exportNote, setExportNote] = useState('');
  const [exporting, setExporting] = useState(false);
  const exportInProgress = useRef(false);
  const [codeNeeded, setCodeNeeded] = useState(false);
  const savedRef = useRef<Saved>(NOTHING_SAVED);
  savedRef.current = saved;

  const [packageText, setPackageTextRaw] = useState('');
  const setPackageText = (v: string) => {
    setPackageTextRaw(v);
    setCodeNeeded(false);
  };
  const [code, setCode] = useState('');
  const [fileName, setFileName] = useState('');

  const [summary, setSummary] = useState<PayloadSummary | null>(null);
  const [mismatch, setMismatch] = useState<{ packageOrigin: string; destOrigin: string } | null>(null);
  const [conflict, setConflict] = useState<{ destOrigin: string; counts: Record<TransferComponent, number> } | null>(null);
  const [strategy, setStrategy] = useState<ConflictStrategy>('cancel');
  const [report, setReport] = useState<{ report: VerificationReport; tabId: number } | null>(null);
  const [errorMsg, setErrorMsg] = useState('');
  const [collecting, setCollecting] = useState(false);
  const [retry, setRetry] = useState<(() => void) | null>(null);
  const [receiveError, setReceiveError] = useState(false);
  const [liveSend, setLiveSend] = useState<LiveSendState | null>(null);
  const [liveStage, setLiveStage] = useState('');
  const [readyNote, setReadyNote] = useState('');

  const restoreOpts = useRef<{ confirmOriginMismatch?: boolean; conflict?: ConflictStrategy }>({});
  const cleanup = useRef<(() => void) | null>(null);
  // Bumped whenever a live transfer starts or the user leaves one, so a stale one cannot touch the UI.
  const liveAttempt = useRef(0);
  const liveCancel = useRef<(() => void) | null>(null);
  // Set when tab detection failed, so leaving a recovered live send shows that error, not Home.
  const detectFailed = useRef(false);
  const endLive = () => {
    liveAttempt.current++;
    liveCancel.current?.();
    liveCancel.current = null;
    setLiveStage('');
  };

  useEffect(() => {
    let stop: (() => void) | undefined;
    let cancelled = false;
    Promise.all([loadDraft(), IS_RECEIVE_TAB ? null : loadReadyResult(), loadRequireCode()]).then(async ([draft, ready, req]) => {
      if (cancelled) return;
      setRequireCode(req);
      if (ready) {
        setCollected(ready.collected);
        setSaved(ready.saved);
      }
      if (draft) {
        setPackageText(draft.packageText);
        setCode(draft.code);
        setFileName(draft.fileName);
      }
      if (IS_RECEIVE_TAB) {
        setView('receive');
        return;
      }
      // A live send keeps running after the popup closes, so pick it up again (even if the Ready
      // result was lost or expired, so it can still be seen and cancelled).
      const live = await resumeLiveSend();
      if (cancelled) return;
      // Show the recovered send at once; tab detection must not then replace the user's screen.
      if (live) setView('live-send');
      stop = runOp({ type: 'detect' }, (msg) => {
        // After a recovered send, only a user who already left it for Home (now Loading) moves on.
        if (msg.type === 'detected') {
          setDetect(msg.info);
          if (!live) setView(ready ? 'ready' : draft ? 'receive' : 'home');
          else setView((v) => (v === 'loading' ? 'home' : v));
        } else if (msg.type === 'error') {
          detectFailed.current = true;
          setErrorMsg(msg.message);
          setView((v) => (!live || v === 'loading' ? 'error' : v));
        }
      });
    });
    return () => {
      cancelled = true;
      stop?.();
    };
  }, []);

  useEffect(() => {
    if (view === 'receive' && (packageText || code || fileName) && packageText.length <= LARGE_PACKAGE_CHARS) saveDraft({ packageText, code, fileName });
    if (view === 'restored') clearDraft();
  }, [view, packageText, code, fileName]);

  useEffect(() => {
    if ((view === 'ready' || view === 'live-send') && collected) saveReadyResult({ collected, saved });
  }, [view, collected, saved]);

  // The live screen offers the file only while the export is still accepted; re-render at expiry.
  const fileUsable = !!collected && Date.now() < collected.pkg.expiresAt;
  const [, setExpiryTick] = useState(0);
  useEffect(() => {
    if (view !== 'live-send' || !collected) return;
    const ms = collected.pkg.expiresAt - Date.now();
    if (ms <= 0) {
      setExpiryTick((n) => n + 1);
      return;
    }
    const t = setTimeout(() => setExpiryTick((n) => n + 1), ms);
    return () => clearTimeout(t);
  }, [view, collected]);

  const toError = (m: string, onRetry: (() => void) | null = null, fromReceive = false) => {
    setErrorMsg(m);
    setRetry(onRetry ? () => onRetry : null);
    setReceiveError(fromReceive);
    setView('error');
  };

  // ---------------------------------------------------------------- collect
  // Progress is shown on the Home screen the user pressed the button on (no separate screen).
  const startCollect = useCallback((live = false) => {
    setProgress(Object.fromEntries(ALL_COMPONENTS.map((c) => [c, { status: 'pending' as TransferStatus }])));
    setCollecting(true);
    setView('home');
    cleanup.current?.();
    const chunks: string[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      clearTimeout(timer);
      setCollecting(false);
    };
    const fail = (message: string) => {
      cleanup.current?.();
      finish();
      toError(message, () => startCollect(live));
    };
    timer = setTimeout(() => fail(COLLECT_TIMEOUT_MESSAGE), COLLECT_TIMEOUT_MS);
    cleanup.current = runOp({ type: 'collect', requireCode, live, extraDomains: parseExtraDomains(extraDomains).domains }, (msg: OpResponse) => {
      if (msg.type === 'progress') {
        setProgress((p) => ({ ...p, [msg.component]: { status: msg.status, itemCount: msg.itemCount } }));
      } else if (msg.type === 'ciphertextChunk') {
        chunks.push(msg.data);
      } else if (msg.type === 'collected') {
        finish();
        const next: Collected = {
          pkg: { ...msg.pkg, ciphertext: chunks.join('') },
          code: msg.code,
          results: msg.results,
          unsupported: msg.unsupported,
          sizeBytes: msg.sizeBytes,
        };
        setCollected(next);
        setSaved(NOTHING_SAVED);
        setGuard(false);
        if (live && next.code) startLiveSend(next.code, JSON.stringify(next.pkg));
        else setView('ready');
      } else if (msg.type === 'error') {
        fail(msg.message);
      }
    });
  }, [requireCode, extraDomains]);

  // ---------------------------------------------------------------- inspect
  const inspectWith = (text: string, codeText: string) => {
    setView('inspecting');
    cleanup.current?.();
    cleanup.current = runOp({ type: 'inspect', packageText: text, code: codeText.trim() || undefined }, (msg) => {
      if (msg.type === 'inspected') {
        setSummary(msg.summary);
        setView('inspect-ready');
      } else if (msg.type === 'codeRequired') {
        setCodeNeeded(true);
        setView('receive');
      } else if (msg.type === 'error') {
        toError(msg.message, null, true);
      }
    });
  };
  const startInspect = useCallback(() => inspectWith(packageText, code), [packageText, code]);

  // ---------------------------------------------------------------- live transfer (beta)
  // The secret half of the live code is the package's transfer code, so the file fallback
  // on the Ready screen works with the same code.
  const startLiveSend = (secret: string, text: string) => {
    if (text.length > LIVE_MAX_CHARS) {
      setLiveSend(null);
      setReadyNote('This session is too large for live transfer. Use the file instead.');
      setView('ready');
      return;
    }
    const liveCode = formatLiveCode(generateRoomId(), secret);
    const { roomId } = parseLiveCode(liveCode)!;
    setLiveSend({ code: liveCode, stage: LIVE_SETUP_STAGE });
    setView('live-send');
    const attempt = ++liveAttempt.current;
    const update = (m: LiveResponse) => {
      if (attempt === liveAttempt.current) setLiveSend((s) => s && { ...s, ...liveSendUpdate(m) });
    };
    runLive({ type: 'send', roomId, secret, packageText: text }, update, () => attempt === liveAttempt.current)
      .then((stop) => {
        if (attempt !== liveAttempt.current) return stop(true);
        cleanup.current = stop;
        liveCancel.current = () => stop(true);
      })
      .catch((e: Error) => update({ type: 'error', message: e.message }));
  };

  // Shows a send that is still running in the offscreen document, with its code, status and cancel.
  const resumeLiveSend = async (): Promise<boolean> => {
    const attempt = ++liveAttempt.current;
    const update = (m: LiveResponse) => {
      if (attempt === liveAttempt.current) setLiveSend((s) => s && { ...s, ...liveSendUpdate(m) });
    };
    const live = await attachLive(update).catch(() => null);
    if (!live) return false;
    setLiveSend({ code: formatLiveCode(live.roomId, live.secret), stage: LIVE_SETUP_STAGE, ...(live.last && liveSendUpdate(live.last)) });
    cleanup.current = live.stop;
    liveCancel.current = () => live.stop(true);
    return true;
  };

  const startLiveReceive = (liveCode: string) => {
    const parsed = parseLiveCode(liveCode);
    if (!parsed) return;
    cleanup.current?.();
    const attempt = ++liveAttempt.current;
    setLiveStage('Connecting to the other computer…');
    const fail = (message: string) => {
      if (attempt !== liveAttempt.current) return;
      setLiveStage('');
      toError(message, null, true);
    };
    runLive({ type: 'receive', ...parsed }, (m) => {
      if (attempt !== liveAttempt.current) return;
      if (m.type === 'status') setLiveStage(m.stage === 'receiving' ? 'Receiving…' : 'Connecting to the other computer…');
      else if (m.type === 'received') {
        setLiveStage('');
        setPackageText(m.packageText);
        setCode(parsed.secret);
        inspectWith(m.packageText, parsed.secret);
      } else if (m.type === 'timeout') fail(LIVE_TIMEOUT_MESSAGE);
      else if (m.type === 'error') fail(m.message);
    }, () => attempt === liveAttempt.current)
      .then((stop) => {
        if (attempt !== liveAttempt.current) return stop(true);
        cleanup.current = stop;
        liveCancel.current = () => stop(true);
      })
      .catch((e: Error) => fail(e.message));
  };

  // ---------------------------------------------------------------- restore
  const runRestore = useCallback(
    (extra: { confirmOriginMismatch?: boolean; conflict?: ConflictStrategy }) => {
      restoreOpts.current = { ...restoreOpts.current, ...extra };
      setView('restoring');
      cleanup.current?.();
      cleanup.current = runOp(
        { type: 'restore', packageText, code: code.trim() || undefined, ...restoreOpts.current },
        (msg) => {
          if (msg.type === 'originMismatch') {
            setMismatch({ packageOrigin: msg.packageOrigin, destOrigin: msg.destOrigin });
            setView('origin-mismatch');
          } else if (msg.type === 'conflict') {
            setConflict({ destOrigin: msg.destOrigin, counts: msg.counts });
            setView('conflict');
          } else if (msg.type === 'codeRequired') {
            setCodeNeeded(true);
            setView('receive');
          } else if (msg.type === 'restored') {
            setReport({ report: msg.report, tabId: msg.tabId });
            setView('restored');
          } else if (msg.type === 'error') {
            toError(msg.message, null, true);
          }
        },
      );
    },
    [packageText, code],
  );

  // ---------------------------------------------------------------- export for Playwright
  const exportState = () => {
    if (exportInProgress.current) return; // one export at a time: no duplicate downloads
    exportInProgress.current = true;
    setExporting(true);
    setExportNote('');
    let stop: (() => void) | undefined;
    let finished = false;
    const finish = () => {
      finished = true;
      exportInProgress.current = false;
      setExporting(false);
      stop?.();
    };
    stop = runOp({ type: 'exportState', extraDomains: parseExtraDomains(extraDomains).domains }, (msg: OpResponse) => {
      if (msg.type === 'stateExported') {
        const blob = new Blob([msg.json], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `storageState-${msg.host}.json`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 2000);
        setExportNote(
          `Saved storageState-${msg.host}.json: ${msg.cookies} cookies, ${msg.localStorage} localStorage items` +
            (msg.skippedPartitioned ? `, ${msg.skippedPartitioned} partitioned cookies left out` : '') +
            '. It holds live logins: treat it like a password.',
        );
        finish();
      } else if (msg.type === 'error') {
        setExportNote(msg.message);
        finish();
      }
    });
    if (finished) stop(); // runOp answered before it returned
  };

  // ---------------------------------------------------------------- helpers
  const downloadPackage = () => {
    if (!collected) return;
    const host = hostOf(collected.pkg.origin);
    const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 16);
    const blob = new Blob([JSON.stringify(collected.pkg, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `session-${host}-${stamp}.stpkg`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    setSaved((s) => ({ ...s, package: true }));
  };

  const copy = async (what: 'code' | 'package') => {
    if (!collected) return;
    const text = what === 'code' ? collected.code ?? '' : JSON.stringify(collected.pkg);
    const ok = await navigator.clipboard.writeText(text).then(() => true, () => false);
    if (!ok) return;
    setSaved((s) => ({ ...s, [what]: true, copied: true }));
    setCopied(what);
    setTimeout(() => setCopied(null), 1500);
  };

  const onFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      setFileName(file.name);
      setPackageText(String(reader.result ?? ''));
    };
    reader.onerror = () => toError('Could not read the file.', null, true);
    reader.readAsText(file);
  };

  const openReceiveTab = () => {
    if (packageText.length <= LARGE_PACKAGE_CHARS) saveDraft({ packageText, code, fileName });
    chrome.tabs.create({ url: chrome.runtime.getURL('index.html#receive') });
    window.close();
  };

  // Done overwrites the clipboard (we cannot read it to check it still holds our text; that
  // needs clipboardRead). Needs a user gesture, so it is best-effort when the popup timer fires.
  const clearClipboard = () => {
    if (savedRef.current.copied) navigator.clipboard.writeText('').catch(() => undefined);
  };

  const finishTransfer = () => {
    clearClipboard();
    clearReadyResult();
    setReadyNote('');
    setCollected(null);
    setSaved(NOTHING_SAVED);
    setGuard(false);
    reset();
  };

  const onDone = () => {
    const expired = collected != null && Date.now() >= collected.pkg.expiresAt;
    if (!expired && needsDoneGuard(saved)) setGuard(true);
    else finishTransfer();
  };

  const onExpired = useCallback(() => {
    if (savedRef.current.copied) navigator.clipboard.writeText('').catch(() => undefined);
    clearReadyResult();
  }, []);

  // Home needs tab detection, which may still be running (or failed) after a recovered live send.
  const homeView = (): View => (detect ? 'home' : detectFailed.current ? 'error' : 'loading');

  const reset = () => {
    endLive();
    cleanup.current?.();
    clearDraft();
    if (IS_RECEIVE_TAB) {
      window.close();
      return;
    }
    setView(homeView());
    setSummary(null);
    setMismatch(null);
    setConflict(null);
    setReport(null);
    restoreOpts.current = {};
  };

  // A receive error goes back to the Receive screen with the pasted package and code kept.
  const backToReceive = () => {
    endLive();
    cleanup.current?.();
    setSummary(null);
    setMismatch(null);
    setConflict(null);
    restoreOpts.current = {};
    setView('receive');
  };

  // One live region stays mounted, so screen readers announce each new message (a region that
  // mounts with its text already inside is often not read).
  const announcement =
    view === 'error'
      ? errorMsg
      : view === 'restored' && report
        ? `Verification: ${report.report.passed ? 'Passed' : 'Partial'}`
        : view === 'ready' && collected
          ? (collectionWarning(collected.results) ?? 'Collected. Ready to transfer.')
          : view === 'inspecting'
            ? 'Decrypting and validating'
            : view === 'restoring'
              ? 'Restoring and verifying'
              : '';

  // ================================================================ render
  return (
    <div className="app">
      <div className="sr-only" aria-live="polite" data-testid="announcer">
        {announcement}
      </div>
      <header className="header">
        <img className="logo" src={LOGO} alt="" />
        <div>
          <div className="title">Session Transfer</div>
          <div className="sub">Move a logged-in session</div>
        </div>
      </header>

      <main className="body">
        {view === 'loading' && <Loading />}

        {view === 'home' && detect && (
          <Home
            detect={detect}
            requireCode={requireCode}
            onRequireCode={(v) => {
              setRequireCode(v);
              try {
                chrome.storage.local.set({ [SETTING_KEY]: !v }).catch(() => undefined);
              } catch {
                // storage unavailable: the choice lasts until the popup closes
              }
            }}
            collecting={collecting}
            progress={progress}
            onTransfer={() => startCollect()}
            onLiveSend={SIGNAL_URL ? () => startCollect(true) : undefined}
            extraDomains={extraDomains}
            setExtraDomains={setExtraDomains}
            onExportState={exportState}
            exportNote={exportNote}
            exporting={exporting}
            onReceive={() => {
              clearDraft();
              setPackageText('');
              setCode('');
              setFileName('');
              setView('receive');
            }}
          />
        )}

        {view === 'ready' && collected && (
          <Ready
            collected={collected}
            showDetails={showDetails}
            setShowDetails={setShowDetails}
            saved={saved}
            guard={guard}
            copied={copied}
            onCopyCode={() => copy('code')}
            onCopyPackage={() => copy('package')}
            onDownload={downloadPackage}
            onDone={onDone}
            onGoBack={() => setGuard(false)}
            onLeave={finishTransfer}
            onExpired={onExpired}
            note={readyNote}
          />
        )}

        {view === 'live-send' && liveSend && (
          <LiveSend
            state={liveSend}
            hasFile={fileUsable}
            onCopy={() => navigator.clipboard.writeText(liveSend.code).then(() => setLiveSend((s) => s && { ...s, copied: true }), () => undefined)}
            onFallback={() => {
              endLive();
              cleanup.current?.();
              setView(fileUsable ? 'ready' : homeView());
            }}
            onDone={finishTransfer}
          />
        )}

        {view === 'receive' && (
          <Receive
            packageText={packageText}
            setPackageText={setPackageText}
            code={code}
            setCode={setCode}
            codeNeeded={codeNeeded}
            fileName={fileName}
            onFile={onFile}
            onOpenTab={IS_RECEIVE_TAB ? undefined : openReceiveTab}
            onInspect={startInspect}
            onLiveReceive={SIGNAL_URL ? startLiveReceive : undefined}
            liveStage={liveStage}
            onBack={reset}
          />
        )}

        {view === 'inspecting' && <Loading label="Decrypting &amp; validating…" />}

        {view === 'inspect-ready' && summary && (
          <InspectReady summary={summary} onImport={() => runRestore({})} onBack={reset} />
        )}

        {view === 'origin-mismatch' && mismatch && (
          <div className="gap fade-in">
            <div className="big-check warn">!</div>
            <div className="center">
              <div className="section-title">Origin check</div>
            </div>
            <div className="callout warn">
              This package is for <b>{hostOf(mismatch.packageOrigin)}</b>, but your active tab is{' '}
              <b>{hostOf(mismatch.destOrigin)}</b>. The session will be restored into a{' '}
              {hostOf(mismatch.packageOrigin)} tab — never into a different origin.
            </div>
            <Button testid="mismatch-continue" onClick={() => runRestore({ confirmOriginMismatch: true })}>
              Continue to {hostOf(mismatch.packageOrigin)}
            </Button>
            <Button testid="mismatch-cancel" variant="ghost" onClick={reset}>
              Cancel
            </Button>
          </div>
        )}

        {view === 'conflict' && conflict && (
          <Conflict
            conflict={conflict}
            strategy={strategy}
            setStrategy={setStrategy}
            onContinue={() =>
              runRestore({ conflict: strategy, confirmOriginMismatch: true })
            }
            onCancel={reset}
          />
        )}

        {view === 'restoring' && <Loading label="Restoring &amp; verifying…" />}

        {view === 'restored' && report && <Restored data={report} onOpen={() => openSite(report.tabId)} onDone={reset} />}

        {view === 'error' && (
          <div className="gap fade-in">
            <div className="big-check warn">✗</div>
            <div className="callout danger" data-testid="error-message">
              {errorMsg}
            </div>
            {retry && (
              <Button testid="error-retry" onClick={retry}>
                Retry
              </Button>
            )}
            <Button testid="error-back" variant="ghost" onClick={receiveError ? backToReceive : reset}>
              Back
            </Button>
          </div>
        )}
      </main>

      <footer className="footer">
        <span className="lock">{view === 'live-send' || liveStage ? '🔒 End-to-end encrypted' : '🔒 Local only · No server'}</span>
        <a className="footer-link" href={FEEDBACK_URL} target="_blank" rel="noopener noreferrer" data-testid="feedback-link">
          Rate or report a problem
        </a>
        <span className="lock">v{chrome.runtime.getManifest().version}</span>
      </footer>
    </div>
  );
}

// Shows the restored site. The tab was restored in the background so the popup could show the report.
async function openSite(tabId: number) {
  try {
    const tab = await chrome.tabs.update(tabId, { active: true });
    if (tab?.windowId != null) await chrome.windows.update(tab.windowId, { focused: true });
  } catch {
    /* tab was closed meanwhile: nothing to show */
  }
  if (!IS_RECEIVE_TAB) window.close();
}

// ---------------------------------------------------------------- subviews
function Loading({ label }: { label?: string }) {
  return (
    <div className="center fade-in" style={{ marginTop: 40 }}>
      <span className="spinner" style={{ width: 22, height: 22 }} />
      <div className="hint" dangerouslySetInnerHTML={{ __html: label ?? 'Reading active tab…' }} />
    </div>
  );
}

function Home({
  detect,
  requireCode,
  onRequireCode,
  collecting,
  progress,
  onTransfer,
  onLiveSend,
  extraDomains,
  setExtraDomains,
  onExportState,
  exportNote,
  exporting,
  onReceive,
}: {
  detect: DetectInfo;
  requireCode: boolean;
  onRequireCode: (v: boolean) => void;
  collecting: boolean;
  progress: ProgressMap;
  onTransfer: () => void;
  /** Set when a signalling server is configured. */
  onLiveSend?: () => void;
  extraDomains: string;
  setExtraDomains: (v: string) => void;
  onExportState: () => void;
  exportNote: string;
  exporting: boolean;
  onReceive: () => void;
}) {
  const extra = parseExtraDomains(extraDomains);
  const blocked = !detect.supported || collecting || extra.invalid.length > 0;
  return (
    <div className="gap fade-in">
      <div className="origin-card" data-testid="origin-card">
        {detect.supported ? (
          <>
            <div className="origin-host" data-testid="origin-host">
              {hostOf(detect.origin)}
            </div>
            <div className="origin-sub">{detect.origin}</div>
            {detect.hasSession ? (
              <span className="badge ok" data-testid="session-badge">
                <span className="dot ok" /> Session detected
              </span>
            ) : (
              <span className="badge none" data-testid="session-badge">
                <span className="dot none" /> No session data found
              </span>
            )}
          </>
        ) : (
          <>
            <div className="origin-host">Not available here</div>
            <div className="origin-sub">{detect.reason}</div>
          </>
        )}
      </div>

      {detect.supported && (
        <div className="details-grid" data-testid="detect-counts">
          {ALL_COMPONENTS.map((c) => (
            <Frag key={c} k={COMPONENT_LABEL[c]} v={String(detect.counts[c])} muted={detect.counts[c] === 0} />
          ))}
        </div>
      )}

      <div className="spacer" />

      <Button testid="transfer-session-button" onClick={onTransfer} disabled={blocked}>
        {collecting ? (
          <>
            <span className="spinner" /> Collecting session…
          </>
        ) : (
          'Transfer Session'
        )}
      </Button>
      {collecting ? (
        <div className="rows" aria-live="polite" data-testid="collect-progress">
          {ALL_COMPONENTS.map((c) => (
            <ComponentRow
              key={c}
              component={c}
              status={progress[c]?.status ?? 'pending'}
              value={progress[c]?.itemCount != null ? String(progress[c]?.itemCount) : ''}
            />
          ))}
        </div>
      ) : (
        <div className="hint" data-testid="transfer-hint">
          {requireCode
            ? 'Creates 2 things: an encrypted file and a transfer code. You need both on the other browser.'
            : 'Creates one package to copy or download. It is not encrypted, so treat it like a password.'}
        </div>
      )}
      <div className="gap-sm">
        <label className="check-row" data-testid="skip-code-toggle">
          <input
            type="checkbox"
            checked={!requireCode}
            disabled={collecting}
            onChange={(e) => onRequireCode(!e.target.checked)}
            data-testid="skip-code-checkbox"
            aria-describedby="skip-code-hint"
          />
          Skip the code (same computer only)
        </label>
        <div id="skip-code-hint" className="check-hint">Anyone who sees a plain package can use the login.</div>
      </div>
      <Button testid="receive-session-button" variant="ghost" onClick={onReceive} disabled={collecting}>
        Receive Session
      </Button>
      <details className="more" data-testid="more-options">
        <summary>More options</summary>
        <div className="gap-sm">
          {onLiveSend && (
            <>
              <Button testid="live-send-button" variant="ghost" onClick={onLiveSend} disabled={blocked}>
                Send to another computer (beta)
              </Button>
              <div className="hint">
                Sends the session straight to Chrome on another computer, encrypted end to end. A small server pairs
                the two browsers and never sees the session.
              </div>
            </>
          )}
          <label className="hint" htmlFor="extra-domains">
            Also include cookies from other sites (for sign-in pages), e.g. accounts.example.com. Up to 5 host names.
          </label>
          <input
            id="extra-domains"
            className="input"
            data-testid="extra-domains-input"
            value={extraDomains}
            placeholder="accounts.example.com, login.example.org"
            onChange={(e) => setExtraDomains(e.target.value)}
          />
          {extra.invalid.length > 0 && (
            <div className="callout danger" data-testid="extra-domains-error">
              Not a plain host name: {extra.invalid.join(', ')}
            </div>
          )}
          <Button testid="export-state-button" variant="ghost" onClick={onExportState} disabled={blocked || exporting}>
            Export for Playwright (.json)
          </Button>
          <div className="hint">Saves this site's cookies and localStorage as a Playwright storageState file for tests.</div>
          {exportNote && (
            <div className="callout info" data-testid="export-note">
              {exportNote}
            </div>
          )}
        </div>
      </details>
      <div className="hint">Cookies, storage, IndexedDB &amp; caches are captured for this origin only.</div>
    </div>
  );
}

function Frag({ k, v, muted }: { k: string; v: string; muted?: boolean }) {
  return (
    <>
      <span className={`k ${muted ? 'muted' : ''}`}>{k}</span>
      <span className={`v ${muted ? 'muted' : ''}`}>{v}</span>
    </>
  );
}

function Receive({
  packageText,
  setPackageText,
  code,
  setCode,
  codeNeeded,
  fileName,
  onFile,
  onOpenTab,
  onInspect,
  onLiveReceive,
  liveStage,
  onBack,
}: {
  packageText: string;
  setPackageText: (v: string) => void;
  code: string;
  setCode: (v: string) => void;
  /** The package asked for a transfer code (code mode / older packages). */
  codeNeeded: boolean;
  fileName: string;
  onFile: (e: React.ChangeEvent<HTMLInputElement>) => void;
  /** Set in the popup: file loading moves to a full tab, where the picker can't close it. */
  onOpenTab?: () => void;
  onInspect: () => void;
  /** Set when a signalling server is configured. */
  onLiveReceive?: (liveCode: string) => void;
  liveStage: string;
  onBack: () => void;
}) {
  const [liveCode, setLiveCode] = useState('');
  const fileInput = useRef<HTMLInputElement>(null);
  const hasPackage = packageText.trim().length > 20;
  const hasCode = code.trim().length >= 8;
  const showCode = codeNeeded || hasCode;
  const ready = hasPackage && (!codeNeeded || hasCode);
  const missing = !hasPackage
    ? 'Add the package: load the .stpkg file or paste the text above.'
    : codeNeeded && !hasCode
      ? 'This package needs a transfer code. Enter the code from the sending device.'
      : '';

  // Route pasted content to the right field: people often paste the code into the
  // package box, or the package into the code box.
  // A live code also fills the transfer code (its secret half), so the file fallback works with it.
  const takeLiveCode = (v: string) => {
    const parsed = parseLiveCode(v);
    if (!parsed) return false;
    if (onLiveReceive) setLiveCode(v.trim());
    setCode(parsed.secret);
    return true;
  };
  const onPackageChange = (v: string) => {
    if (takeLiveCode(v)) return;
    if (CODE_PATTERN.test(v.trim())) setCode(v.trim());
    else setPackageText(v);
  };
  const onCodeChange = (v: string) => {
    if (v.trim().startsWith('{')) setPackageText(v.trim());
    else if (!takeLiveCode(v)) setCode(v);
  };

  return (
    <div className="gap fade-in">
      <div className="section-title">Receive session</div>

      {onLiveReceive && (
        <details className="more" data-testid="live-receive" open={!!liveCode || !!liveStage}>
          <summary>Live code from another computer (beta)</summary>
          <div className="gap-sm">
            <input
              className="input live-code"
              placeholder="abc234-ABCD-…"
              value={liveCode}
              onChange={(e) => {
                setLiveCode(e.target.value);
                const parsed = parseLiveCode(e.target.value);
                if (parsed) setCode(parsed.secret);
              }}
              data-testid="live-code-input"
              aria-label="Live code"
            />
            <Button testid="live-connect-button" onClick={() => onLiveReceive(liveCode)} disabled={!parseLiveCode(liveCode) || !!liveStage}>
              {liveStage ? (
                <>
                  <span className="spinner" /> {liveStage}
                </>
              ) : (
                'Connect'
              )}
            </Button>
          </div>
        </details>
      )}

      <div className="section-title" data-testid="receive-step-package">
        Package {hasPackage && <span className="step-check">✓</span>}
      </div>
      {onOpenTab ? (
        <button className="btn ghost" onClick={onOpenTab} data-testid="load-file-label">
          {fileName ? `📄 ${fileName}` : '📁 Load package file (.stpkg)'}
        </button>
      ) : (
        // The input is hidden, so the label takes keyboard focus and opens the picker itself.
        <label
          className="btn ghost"
          style={{ cursor: 'pointer' }}
          role="button"
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key !== 'Enter' && e.key !== ' ') return;
            e.preventDefault();
            fileInput.current?.click();
          }}
          data-testid="load-file-label"
        >
          {fileName ? `📄 ${fileName}` : '📁 Load package file (.stpkg)'}
          <input ref={fileInput} type="file" accept=".stpkg,.json,application/json" style={{ display: 'none' }} onChange={onFile} data-testid="package-file-input" />
        </label>
      )}

      {packageText.length > LARGE_PACKAGE_CHARS ? (
        <div className="callout info" data-testid="package-loaded-large">
          Large package loaded ({(packageText.length / 1024 / 1024).toFixed(0)} MB). It is not shown here.
        </div>
      ) : (
        <textarea
          className="textarea"
          rows={4}
          placeholder="…or paste the package here"
          aria-label="Package"
          value={packageText}
          onChange={(e) => onPackageChange(e.target.value)}
          data-testid="package-textarea"
        />
      )}

      {showCode && (
        <div className="gap-sm">
          <div className="section-title" data-testid="receive-step-code">
            ② Transfer code {hasCode && <span className="step-check">✓</span>}
          </div>
          <input
            className="input code-input"
            placeholder="ABC7-K9P2-WXYZ"
            aria-label="Transfer code"
            value={code}
            onChange={(e) => onCodeChange(e.target.value)}
            data-testid="code-input"
          />
        </div>
      )}

      <div className="spacer" />
      {missing && (
        <div className="callout info" data-testid="receive-missing-hint">
          {missing}
        </div>
      )}
      <Button testid="inspect-button" onClick={onInspect} disabled={!ready}>
        Continue
      </Button>
      <Button testid="receive-back-button" variant="ghost" onClick={onBack}>
        Back
      </Button>
    </div>
  );
}

function InspectReady({ summary, onImport, onBack }: { summary: PayloadSummary; onImport: () => void; onBack: () => void }) {
  return (
    <div className="gap fade-in">
      <div className="origin-card">
        <div className="section-title">Session available</div>
        <div className="origin-host" data-testid="inspect-origin">
          {hostOf(summary.origin)}
        </div>
        <div className="origin-sub">
          Created {timeAgo(summary.createdAt)} · expires in {expiresIn(summary.expiresAt)}
        </div>
      </div>

      <div className="details-grid" data-testid="inspect-counts">
        {ALL_COMPONENTS.map((c) => (
          <Frag key={c} k={COMPONENT_LABEL[c]} v={String(summary.counts[c])} muted={summary.counts[c] === 0} />
        ))}
      </div>

      {summary.unsupported.length > 0 && (
        <div className="callout warn">
          Not restored (by design): WebAuthn / passkeys, hardware credentials, TLS state.
        </div>
      )}

      <div className="spacer" />
      <Button testid="import-session-button" onClick={onImport}>
        Import Session
      </Button>
      <Button testid="inspect-back-button" variant="ghost" onClick={onBack}>
        Back
      </Button>
    </div>
  );
}

function Conflict({
  conflict,
  strategy,
  setStrategy,
  onContinue,
  onCancel,
}: {
  conflict: { destOrigin: string; counts: Record<TransferComponent, number> };
  strategy: ConflictStrategy;
  setStrategy: (s: ConflictStrategy) => void;
  onContinue: () => void;
  onCancel: () => void;
}) {
  const opts: { key: ConflictStrategy; title: string; desc: string }[] = [
    { key: 'cancel', title: 'Cancel', desc: 'Leave the destination untouched (default).' },
    { key: 'replace', title: 'Replace destination session', desc: 'Clear existing state, then restore.' },
    { key: 'merge', title: 'Merge supported state', desc: 'Overwrite matching keys, keep the rest.' },
  ];
  return (
    <div className="gap fade-in">
      <div className="section-title">A session already exists</div>
      <div className="callout warn" data-testid="conflict-message">
        <b>{hostOf(conflict.destOrigin)}</b> already has session data. Choose how to proceed — nothing is overwritten
        silently.
      </div>

      <div className="radio-list" data-testid="conflict-options">
        {opts.map((o) => (
          <label key={o.key} className={`radio ${strategy === o.key ? 'sel' : ''}`} data-testid={`conflict-${o.key}`}>
            <input type="radio" name="strategy" checked={strategy === o.key} onChange={() => setStrategy(o.key)} />
            <div>
              <div className="r-title">{o.title}</div>
              <div className="r-desc">{o.desc}</div>
            </div>
          </label>
        ))}
      </div>

      <div className="spacer" />
      <Button testid="conflict-continue-button" onClick={onContinue} disabled={strategy === 'cancel'}>
        Continue
      </Button>
      <Button testid="conflict-cancel-button" variant="ghost" onClick={onCancel}>
        Cancel
      </Button>
    </div>
  );
}

function Restored({ data, onOpen, onDone }: { data: { report: VerificationReport; tabId: number }; onOpen: () => void; onDone: () => void }) {
  const { report } = data;
  return (
    <div className="gap fade-in">
      <div className="center">
        <div className={`big-check ${report.passed ? '' : 'warn'}`}>{report.passed ? '✓' : '!'}</div>
        <div className="section-title">{report.passed ? 'Session restored' : 'Restored with warnings'}</div>
      </div>

      <div className="rows" data-testid="verification-report">
        {report.lines.map((l) => (
          <div className="row" key={l.component} data-testid={`verify-${l.component}`}>
            <span className="name">
              <StatusIcon status={l.ok ? 'success' : l.expected === 0 ? 'unsupported' : 'partial'} />
              {COMPONENT_LABEL[l.component]}
            </span>
            <span className="val">
              {l.actual} / {l.expected}
            </span>
          </div>
        ))}
      </div>

      <div className={`callout ${report.passed ? 'ok' : 'warn'}`} data-testid="verification-status">
        Verification: {report.passed ? 'Passed' : 'Partial'} · {report.reloaded ? 'page reloaded' : 'reload manually'}
      </div>

      {report.passed && <ReviewAsk url={FEEDBACK_URL} />}

      <div className="callout warn">
        Some state can never be transferred (WebAuthn / passkeys, hardware credentials). You may still need to verify
        those on this device.
      </div>

      <div className="spacer" />
      <Button testid="open-website-button" onClick={onOpen}>
        Open Website
      </Button>
      <Button testid="restored-done-button" variant="ghost" onClick={onDone}>
        Done
      </Button>
    </div>
  );
}

// ---------------------------------------------------------------- live send (beta)
interface LiveSendState {
  code: string;
  stage: string;
  pct?: number;
  copied?: boolean;
  done?: boolean;
  /** Set when the live path failed; the file fallback is offered. */
  failed?: string;
}

const LIVE_SETUP_STAGE = 'Setting up the connection…';

const LIVE_TIMEOUT_MESSAGE =
  "Couldn't connect the two computers. Some office networks block direct connections. Use the file transfer instead: it works with the same code.";

function liveSendUpdate(m: LiveResponse): Partial<LiveSendState> {
  switch (m.type) {
    case 'status':
      return {
        stage:
          m.stage === 'waiting'
            ? 'Waiting for the other computer. Keep this browser open.'
            : m.stage === 'connecting'
              ? 'Connecting…'
              : `Sending… ${m.pct ?? 0}%`,
      };
    case 'sent':
      return { stage: 'Sent. Finish on the other computer.', done: true };
    case 'timeout':
      return { failed: LIVE_TIMEOUT_MESSAGE };
    case 'error':
      return { failed: m.message };
    default:
      return {};
  }
}

function LiveSend({
  state,
  hasFile,
  onCopy,
  onFallback,
  onDone,
}: {
  state: LiveSendState;
  /** False when the export is gone or expired, so there is no file to fall back to. */
  hasFile: boolean;
  onCopy: () => void;
  onFallback: () => void;
  onDone: () => void;
}) {
  const fallbackLabel = hasFile ? 'Use the file instead' : 'Cancel and start over';
  return (
    <div className="gap fade-in" data-testid="live-send">
      <div className="section-title">Send to another computer (beta)</div>
      <div className="hint">
        On the other computer, open Session Transfer, choose Receive Session and paste this live code. Send it through
        a channel you trust; anyone with it can take the login.
      </div>
      <div className="step-code live-code" data-testid="live-code">
        {state.code}
      </div>
      <Button testid="live-copy-button" variant="ghost" onClick={onCopy}>
        {state.copied ? 'Copied ✓' : 'Copy live code'}
      </Button>
      {state.failed ? (
        <>
          <div className="callout warn" data-testid="live-failed" role="alert">
            {state.failed}
            {!hasFile && ' This export has expired, so start over to get a new code.'}
          </div>
          <Button testid="live-fallback-button" onClick={onFallback}>
            {fallbackLabel}
          </Button>
        </>
      ) : (
        <div className="callout info" data-testid="live-status" role="status" aria-live="polite">
          {!state.done && <span className="spinner" />} {state.stage}
        </div>
      )}
      {state.done ? (
        <Button testid="live-done-button" onClick={onDone}>
          Done
        </Button>
      ) : (
        !state.failed && (
          <Button testid="live-fallback-button" variant="ghost" onClick={onFallback}>
            {fallbackLabel}
          </Button>
        )
      )}
    </div>
  );
}
