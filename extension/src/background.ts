/**
 * Extension service worker: the hub between the Google Slides tab (content
 * script), the relay server (WebSocket) and the popup.
 *
 * MV3 workers can be stopped at any time; everything needed to resume lives in
 * chrome.storage, and all listeners are registered synchronously at top level.
 */
import {
  visibleSlides,
  type DeckInfo,
  type DeckStatus,
  type PresentationState,
  type RemoteCommand,
  type ServerToPresenter,
} from '../../shared/src/protocol.js';
import { ServerConnection, type Welcome } from './connection.js';
import { fetchDeck } from './deck.js';
import { ExportError } from './google-export.js';
import { ImageSync } from './images.js';
import {
  DEFAULT_SETTINGS,
  type BackgroundBroadcast,
  type BackgroundToContent,
  type CommandResult,
  type ContentToBackground,
  type PopupStatus,
  type PopupToBackground,
  type Settings,
  type TabState,
} from './messages.js';

const SLIDES_URL_PATTERN = 'https://docs.google.com/presentation/*';
/** Re-read notes and images when a slideshow starts if the copy is older than this. */
const STALE_DECK_MS = 60_000;

let settings: Settings = { ...DEFAULT_SETTINGS };
let attachedTabId: number | null = null;
let tab: TabState | null = null;
let deck: DeckInfo | null = null;
let deckStatus: DeckStatus = 'idle';
let deckError: string | null = null;
let deckLoadSeq = 0;
let lastAutoReload = 0;
let welcome: Welcome | null = null;
let remotes = 0;
let lastSentState = '';
/** Window state to restore after a slideshow we made fullscreen. */
type RestorableState = 'normal' | 'maximized' | 'minimized';
let fullscreenRestore: { windowId: number; state: RestorableState } | null = null;

const images = new ImageSync({
  upload: (presentationId, slideId, image) =>
    conn.send({ type: 'slide-image', presentationId, slideId, mime: image.mime, data: image.data }),
  changed: () => notifyPopup(),
});

const conn = new ServerConnection({
  credentials: async () => {
    const { credentials } = await chrome.storage.local.get('credentials');
    return (credentials as { sessionId: string; secret: string } | undefined) ?? null;
  },
  onWelcome: (w) => {
    welcome = w;
    remotes = w.remotes;
    void chrome.storage.local.set({ credentials: { sessionId: w.sessionId, secret: w.secret } });
    // Deck first, then images: the server drops images that do not belong to its deck.
    if (deck && deck.presentationId === tab?.presentationId) conn.send({ type: 'deck', deck });
    else if (!tab) conn.send({ type: 'deck', deck: null });
    pushState(true);
    images.onServerImages(w.imagesPresentationId, Object.keys(w.images));
    notifyPopup();
  },
  onMessage: (msg: ServerToPresenter) => {
    if (msg.type === 'remotes') {
      remotes = msg.count;
      notifyPopup();
    } else if (msg.type === 'command') {
      void handleCommand(msg.commandId, msg.command);
    }
  },
  onStatus: (status) => {
    if (status !== 'online') images.setOffline();
    notifyPopup();
  },
});

// ---------------------------------------------------------------------------
// Startup

const ready = init();

async function init(): Promise<void> {
  const local = await chrome.storage.local.get('settings');
  settings = sanitizeSettings({ ...DEFAULT_SETTINGS, ...(local.settings as Partial<Settings> | undefined) });
  const session = await chrome.storage.session.get(['attachedTabId', 'deck', 'fullscreenRestore']);
  attachedTabId = typeof session.attachedTabId === 'number' ? session.attachedTabId : null;
  deck = (session.deck as DeckInfo | undefined) ?? null;
  deckStatus = deck ? 'ready' : 'idle';
  fullscreenRestore = (session.fullscreenRestore as typeof fullscreenRestore) ?? null;

  if (settings.enabled) conn.start(settings.serverUrl);
  await chrome.alarms.create('keepalive', { periodInMinutes: 0.5 });
  // Content scripts only report changes: ask the open Slides tabs where they are.
  await scanSlidesTabs();
}

async function scanSlidesTabs(): Promise<void> {
  const tabs = await chrome.tabs.query({ url: SLIDES_URL_PATTERN });
  if (attachedTabId !== null && !tabs.some((t) => t.id === attachedTabId)) await detach();
  // The attached tab first, so it keeps its attachment.
  tabs.sort((a, b) => Number(b.id === attachedTabId) - Number(a.id === attachedTabId));
  for (const t of tabs) {
    if (t.id === undefined) continue;
    const state = await requestTabState(t.id);
    if (state) onTabState(t.id, state);
  }
}

async function requestTabState(tabId: number): Promise<TabState | null> {
  try {
    return ((await sendToTab(tabId, { kind: 'get-state' })) as TabState | undefined) ?? null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Event listeners (top level, synchronous registration)

chrome.runtime.onInstalled.addListener(async () => {
  await ready;
  // Tabs opened before the extension was installed or updated have no content script yet.
  for (const t of await chrome.tabs.query({ url: SLIDES_URL_PATTERN })) {
    if (t.id !== undefined) await injectContentScripts(t.id).catch(() => {});
  }
  await scanSlidesTabs();
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== 'keepalive') return;
  await ready;
  if (settings.enabled) conn.ensure(settings.serverUrl);
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  await ready;
  if (tabId !== attachedTabId) return;
  await detach();
  await scanSlidesTabs();
});

chrome.runtime.onMessage.addListener((msg: ContentToBackground | PopupToBackground, sender, sendResponse) => {
  if (msg.kind === 'tab-state') {
    const tabId = sender.tab?.id;
    if (tabId !== undefined) void ready.then(() => onTabState(tabId, msg.state));
    return false;
  }
  void ready
    .then(() => onPopupMessage(msg))
    .then(sendResponse, (err: unknown) => sendResponse({ error: String((err as Error)?.message ?? err) }));
  return true;
});

// ---------------------------------------------------------------------------
// Tab tracking

function onTabState(tabId: number, state: TabState): void {
  if (attachedTabId === null) {
    void attach(tabId);
  } else if (tabId !== attachedTabId) {
    // Follow the Slides tab you are working in, but never leave a running slideshow.
    if (!state.focused || tab?.presenting) return;
    void attach(tabId);
  }

  const prev = tab;
  tab = state;

  if (prev?.presentationId !== state.presentationId) {
    if (state.presentationId) void loadDeck('cached');
    else {
      deck = null;
      deckStatus = 'idle';
      deckError = null;
      images.clear();
      void chrome.storage.session.remove('deck');
      conn.send({ type: 'deck', deck: null });
    }
  }

  if (prev && !prev.presenting && state.presenting) void onSlideshowStarted();
  if (prev?.presenting && !state.presenting) void onSlideshowEnded();

  images.focus(state.currentSlideId);

  // A slide we do not know about: slides were added since the deck was read.
  if (
    deck &&
    deckStatus === 'ready' &&
    state.currentSlideId &&
    deck.presentationId === state.presentationId &&
    !deck.slides.some((s) => s.id === state.currentSlideId) &&
    Date.now() - lastAutoReload > 15_000
  ) {
    lastAutoReload = Date.now();
    void loadDeck('notes');
  }

  pushState();
  notifyPopup();
}

async function attach(tabId: number): Promise<void> {
  if (attachedTabId === tabId) return;
  attachedTabId = tabId;
  tab = null;
  await chrome.storage.session.set({ attachedTabId: tabId });
}

async function detach(): Promise<void> {
  attachedTabId = null;
  tab = null;
  await chrome.storage.session.remove('attachedTabId');
  await onSlideshowEnded();
  pushState();
  notifyPopup();
}

// ---------------------------------------------------------------------------
// Deck (notes, slide order) and images

/**
 * - 'cached': use the deck already read for this presentation, if any.
 * - 'notes':  read notes and slide list again; fetch images only for new slides.
 * - 'all':    read everything again, images included (explicit "Reload").
 */
type DeckLoadMode = 'cached' | 'notes' | 'all';
let deckRetryTimer: ReturnType<typeof setTimeout> | null = null;
let deckRetries = 0;

async function loadDeck(mode: DeckLoadMode): Promise<void> {
  const t = tab;
  if (!t?.presentationId) return;
  const presentationId = t.presentationId;
  if (deckRetryTimer) clearTimeout(deckRetryTimer);
  deckRetryTimer = null;
  if (mode === 'cached' && deck?.presentationId === presentationId && deckStatus === 'ready') {
    images.setDeck(presentationId, t.authUser, deck.slides.map((s) => s.id), false);
    conn.send({ type: 'deck', deck });
    return;
  }
  const seq = ++deckLoadSeq;
  deckStatus = 'loading';
  deckError = null;
  pushState();
  notifyPopup();
  try {
    const loaded = await fetchDeck(presentationId, t.title, t.authUser, t.filmstripIds);
    if (seq !== deckLoadSeq) return;
    deck = loaded;
    deckStatus = 'ready';
    void chrome.storage.session.set({ deck: loaded });
    conn.send({ type: 'deck', deck: loaded });
    images.setDeck(presentationId, t.authUser, loaded.slides.map((s) => s.id), mode === 'all');
    deckRetries = 0;
  } catch (err) {
    if (seq !== deckLoadSeq) return;
    console.warn('[slides-remote] deck load failed:', err);
    deckStatus = 'error';
    deckError = (err as Error).message;
    if (deck?.presentationId !== presentationId) deck = null;
    // Rate limits and timeouts pass: try again by itself a few times.
    const transient = err instanceof ExportError && (err.kind === 'rate-limited' || err.kind === 'timeout' || err.kind === 'network');
    if (transient && deckRetries < 3) {
      deckRetries++;
      deckRetryTimer = setTimeout(() => {
        deckRetryTimer = null;
        if (tab?.presentationId === presentationId) void loadDeck(mode === 'cached' ? 'notes' : mode);
      }, 30_000 * deckRetries);
    }
  }
  pushState();
  notifyPopup();
}

// ---------------------------------------------------------------------------
// Slideshow window handling

async function onSlideshowStarted(): Promise<void> {
  // Notes may have been edited since they were read; images are refreshed only on "Reload".
  if (deck && Date.now() - deck.loadedAt > STALE_DECK_MS) void loadDeck('notes');
  if (!settings.fullscreenWindow || attachedTabId === null) return;
  // Slides asks for fullscreen itself; it is refused when the start came from the phone
  // (no user gesture). Then fill the screen with the browser window instead.
  await new Promise((r) => setTimeout(r, 1500));
  if (!tab?.presenting || tab.documentFullscreen || attachedTabId === null) return;
  try {
    const t = await chrome.tabs.get(attachedTabId);
    const win = await chrome.windows.get(t.windowId);
    // Leave fullscreen and kiosk ("locked-fullscreen") windows alone.
    if (win.id === undefined || (win.state !== 'normal' && win.state !== 'maximized' && win.state !== 'minimized')) return;
    fullscreenRestore = { windowId: win.id, state: win.state };
    await chrome.storage.session.set({ fullscreenRestore });
    await chrome.windows.update(win.id, { state: 'fullscreen' });
  } catch (err) {
    console.warn('[slides-remote] could not make the window fullscreen:', err);
  }
}

async function onSlideshowEnded(): Promise<void> {
  const restore = fullscreenRestore;
  if (!restore) return;
  fullscreenRestore = null;
  await chrome.storage.session.remove('fullscreenRestore');
  try {
    await chrome.windows.update(restore.windowId, { state: restore.state === 'minimized' ? 'normal' : restore.state });
  } catch {
    /* window closed */
  }
}

// ---------------------------------------------------------------------------
// Commands from the phone

async function handleCommand(commandId: string, command: RemoteCommand): Promise<void> {
  await ready;
  let result: CommandResult;
  try {
    result = await runCommand(command);
  } catch (err) {
    result = { ok: false, error: String((err as Error)?.message ?? err) };
  }
  conn.send({ type: 'command-result', commandId, ok: result.ok, ...(result.error ? { error: result.error } : {}) });
}

async function runCommand(command: RemoteCommand): Promise<CommandResult> {
  if (command === 'refresh') {
    if (!tab?.presentationId) return { ok: false, error: 'No Google Slides presentation is open.' };
    await loadDeck('all');
    return deckStatus === 'error' ? { ok: false, error: deckError ?? 'Reload failed.' } : { ok: true };
  }
  const tabId = attachedTabId;
  if (tabId === null || !tab?.presentationId) return { ok: false, error: 'No Google Slides presentation is open in Chrome.' };
  if (command === 'start' || command === 'startFromBeginning') {
    // Bring the presentation to the front before the slideshow covers the screen.
    const t = await chrome.tabs.update(tabId, { active: true });
    if (t?.windowId !== undefined) await chrome.windows.update(t.windowId, { focused: true });
  }
  const res = (await sendToTab(tabId, { kind: 'run-command', command })) as CommandResult | undefined;
  return res ?? { ok: false, error: 'The Google Slides tab did not answer. Reload it.' };
}

async function sendToTab(tabId: number, msg: BackgroundToContent): Promise<unknown> {
  try {
    return await chrome.tabs.sendMessage(tabId, msg);
  } catch {
    // No content script (tab predates the extension, or the extension was reloaded).
    await injectContentScripts(tabId);
    return await chrome.tabs.sendMessage(tabId, msg);
  }
}

async function injectContentScripts(tabId: number): Promise<void> {
  await chrome.scripting.executeScript({ target: { tabId }, files: ['page-bridge.js'], world: 'MAIN' });
  await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
}

// ---------------------------------------------------------------------------
// State for the server / popup

function publicState(): PresentationState {
  return {
    attached: attachedTabId !== null && tab !== null,
    presentationId: tab?.presentationId ?? null,
    title: tab?.title || deck?.title || null,
    presenting: tab?.presenting ?? false,
    currentSlideId: tab?.currentSlideId ?? null,
    deckStatus,
    deckError,
  };
}

function pushState(force = false): void {
  const state = publicState();
  const json = JSON.stringify(state);
  if (!force && json === lastSentState) return;
  lastSentState = conn.send({ type: 'state', state }) ? json : '';
}

async function onPopupMessage(msg: PopupToBackground): Promise<unknown> {
  switch (msg.kind) {
    case 'popup-status':
      return popupStatus();
    case 'popup-save-settings': {
      settings = sanitizeSettings(msg.settings);
      await chrome.storage.local.set({ settings });
      if (settings.enabled) conn.start(settings.serverUrl);
      else conn.stop();
      notifyPopup();
      return popupStatus();
    }
    case 'popup-attach-tab': {
      await attach(msg.tabId);
      const state = await requestTabState(msg.tabId);
      if (state) onTabState(msg.tabId, state);
      return popupStatus();
    }
    case 'popup-reset-pairing':
      conn.send({ type: 'reset-pairing' });
      return popupStatus();
    case 'popup-refresh-deck':
      await loadDeck('all');
      return popupStatus();
  }
}

function popupStatus(): PopupStatus {
  const online = conn.status === 'online';
  let currentIndex: number | null = null;
  let slideCount = 0;
  if (deck) {
    const slides = visibleSlides(deck, tab?.currentSlideId ?? null);
    slideCount = slides.length;
    const i = slides.findIndex((s) => s.id === tab?.currentSlideId);
    currentIndex = i >= 0 ? i : null;
  }
  return {
    settings,
    connection: conn.status,
    connectionError: conn.error,
    pairCode: online ? (welcome?.pairCode ?? null) : null,
    remoteUrl: online ? (welcome?.remoteUrl ?? null) : null,
    remotes: online ? remotes : 0,
    attachedTabId: tab ? attachedTabId : null,
    title: publicState().title,
    presenting: tab?.presenting ?? false,
    slideCount,
    currentIndex,
    imagesReady: images.readyCount,
    deckStatus,
    deckError,
    deckLoadedAt: deck && deck.presentationId === tab?.presentationId ? deck.loadedAt : null,
  };
}

let notifyTimer: ReturnType<typeof setTimeout> | null = null;
function notifyPopup(): void {
  if (notifyTimer) return;
  notifyTimer = setTimeout(() => {
    notifyTimer = null;
    updateBadge();
    const msg: BackgroundBroadcast = { kind: 'status-changed' };
    chrome.runtime.sendMessage(msg).catch(() => {
      /* popup not open */
    });
  }, 100);
}

function updateBadge(): void {
  const enabled = settings.enabled;
  const online = conn.status === 'online';
  const text = !enabled ? '' : !online ? '!' : remotes > 0 ? String(remotes) : '';
  void chrome.action.setBadgeText({ text });
  void chrome.action.setBadgeBackgroundColor({ color: online ? '#2f9e6b' : '#d9534f' });
  void chrome.action.setTitle({
    title: !enabled
      ? 'Slides Remote (off)'
      : online
        ? `Slides Remote: ${remotes} phone${remotes === 1 ? '' : 's'} connected`
        : `Slides Remote: ${conn.error ?? 'connecting...'}`,
  });
}

function sanitizeSettings(s: Settings): Settings {
  let serverUrl = String(s.serverUrl ?? '').trim() || DEFAULT_SETTINGS.serverUrl;
  if (!/^https?:\/\//i.test(serverUrl)) serverUrl = `http://${serverUrl}`;
  try {
    const u = new URL(serverUrl);
    serverUrl = `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}`;
  } catch {
    serverUrl = DEFAULT_SETTINGS.serverUrl;
  }
  return { serverUrl, enabled: Boolean(s.enabled), fullscreenWindow: Boolean(s.fullscreenWindow) };
}
