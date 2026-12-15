/**
 * Content script for docs.google.com/presentation/*: reports what the tab shows
 * (presentation, slideshow running, current slide) to the service worker, and
 * forwards slideshow commands to page-bridge.ts in the page's MAIN world.
 */
import {
  BRIDGE_COMMAND_EVENT,
  BRIDGE_RESULT_EVENT,
  type BackgroundToContent,
  type BridgeResult,
  type CommandResult,
  type ContentToBackground,
  type TabCommand,
  type TabState,
} from './messages.js';
import {
  authUserFromUrl,
  deckTitle,
  filmstripSlideIds,
  presentationDocument,
  presentationIdFromUrl,
  presentedSlideId,
  slideshowRunning,
  urlSlideId,
} from './slides-dom.js';

const POLL_MS = 300;
const COMMAND_TIMEOUT_MS = 9000;

const FLAG = '__slidesRemoteContent';
const g = globalThis as unknown as Record<string, unknown>;

if (!g[FLAG]) {
  g[FLAG] = true;
  main();
}

function main(): void {
  let last = '';
  let timer: ReturnType<typeof setInterval> | null = null;
  // The filmstrip only backs up slide ids when reading the deck: scan it every few seconds, not every poll.
  let filmstripIds: string[] = [];
  let filmstripAt = 0;
  const filmstrip = () => {
    if (Date.now() - filmstripAt > 3000) {
      filmstripIds = filmstripSlideIds();
      filmstripAt = Date.now();
    }
    return filmstripIds;
  };

  const readState = (): TabState => {
    const presentDoc = presentationDocument();
    return {
      presentationId: presentationIdFromUrl(location.href),
      authUser: authUserFromUrl(location.href),
      title: deckTitle(),
      presenting: slideshowRunning(),
      currentSlideId: (presentDoc && presentedSlideId(presentDoc)) ?? urlSlideId(),
      documentFullscreen: document.fullscreenElement !== null,
      filmstripIds: filmstrip(),
      focused: document.visibilityState === 'visible' && document.hasFocus(),
    };
  };

  const report = (force = false) => {
    if (!extensionAlive()) return stop();
    const state = readState();
    const json = JSON.stringify(state);
    if (!force && json === last) return;
    last = json;
    const msg: ContentToBackground = { kind: 'tab-state', state };
    chrome.runtime.sendMessage(msg).catch(() => {
      /* service worker restarting; the next change or poll resends */
      last = '';
    });
  };

  const stop = () => {
    if (timer) clearInterval(timer);
    timer = null;
  };

  timer = setInterval(report, POLL_MS);
  addEventListener('hashchange', () => report());
  addEventListener('focus', () => report());
  addEventListener('blur', () => report());
  document.addEventListener('visibilitychange', () => report());
  document.addEventListener('fullscreenchange', () => report());
  report(true);

  chrome.runtime.onMessage.addListener((msg: BackgroundToContent, _sender, sendResponse) => {
    if (msg.kind === 'get-state') {
      last = '';
      sendResponse(readState());
      return false;
    }
    if (msg.kind === 'run-command') {
      runInPage(msg.command).then((result) => {
        sendResponse(result);
        report();
      });
      return true; // async response
    }
    return false;
  });
}

let seq = 0;
function runInPage(command: TabCommand): Promise<CommandResult> {
  return new Promise((resolve) => {
    const id = `${Date.now()}-${++seq}`;
    const onResult = (e: Event) => {
      let res: BridgeResult;
      try {
        res = JSON.parse(String((e as CustomEvent).detail)) as BridgeResult;
      } catch {
        return;
      }
      if (res.id !== id) return;
      cleanup();
      resolve(res.error ? { ok: res.ok, error: res.error } : { ok: res.ok });
    };
    const timeout = setTimeout(() => {
      cleanup();
      resolve({ ok: false, error: 'The page did not respond. Reload the Google Slides tab.' });
    }, COMMAND_TIMEOUT_MS);
    const cleanup = () => {
      clearTimeout(timeout);
      document.removeEventListener(BRIDGE_RESULT_EVENT, onResult);
    };
    document.addEventListener(BRIDGE_RESULT_EVENT, onResult);
    document.dispatchEvent(new CustomEvent(BRIDGE_COMMAND_EVENT, { detail: JSON.stringify({ id, command }) }));
  });
}

/** False once the extension was reloaded or removed (this script is then orphaned). */
function extensionAlive(): boolean {
  try {
    return Boolean(chrome.runtime?.id);
  } catch {
    return false;
  }
}
