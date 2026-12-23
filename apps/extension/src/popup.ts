import qrcode from 'qrcode-generator';
import { presentationIdFromUrl } from './slides-dom.js';
import type { BackgroundBroadcast, PopupStatus, PopupToBackground, Settings } from './messages.js';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

const el = {
  status: $('status'),
  offline: $('offline'),
  offlineMessage: $('offline-message'),
  pairing: $('pairing'),
  qr: $('qr'),
  remoteUrl: $<HTMLAnchorElement>('remote-url'),
  pairCode: $('pair-code'),
  remotes: $('remotes'),
  unpair: $<HTMLButtonElement>('unpair'),
  unpairConfirm: $('unpair-confirm'),
  unpairCancel: $<HTMLButtonElement>('unpair-cancel'),
  unpairYes: $<HTMLButtonElement>('unpair-yes'),
  unpairDone: $('unpair-done'),
  httpsHint: $('https-hint'),
  noDeck: $('no-deck'),
  deck: $('deck'),
  deckTitle: $('deck-title'),
  deckMeta: $('deck-meta'),
  deckError: $('deck-error'),
  deckAssets: $('deck-assets'),
  refresh: $<HTMLButtonElement>('refresh'),
  attach: $<HTMLButtonElement>('attach'),
  form: $<HTMLFormElement>('settings'),
  serverUrl: $<HTMLInputElement>('server-url'),
  enabled: $<HTMLInputElement>('enabled'),
  fullscreen: $<HTMLInputElement>('fullscreen'),
};

let current: PopupStatus | null = null;
let activeSlidesTabId: number | null = null;
let qrFor = '';

function send<T = PopupStatus>(msg: PopupToBackground): Promise<T> {
  return chrome.runtime.sendMessage(msg) as Promise<T>;
}

async function refreshStatus(): Promise<void> {
  render(await send({ kind: 'popup-status' }));
}

function render(s: PopupStatus): void {
  const first = current === null;
  current = s;

  const labels: Record<PopupStatus['connection'], string> = {
    online: 'Connected',
    connecting: 'Connecting…',
    offline: 'Offline',
    disabled: 'Off',
  };
  el.status.textContent = labels[s.connection];
  el.status.dataset.state = s.connection;

  el.offline.hidden = s.connection !== 'offline';
  el.offlineMessage.textContent = s.connectionError ?? 'Cannot reach the server.';

  const paired = s.connection === 'online' && s.pairCode && s.remoteUrl;
  el.pairing.hidden = !paired;
  if (paired) {
    const link = `${s.remoteUrl}/#pair=${s.pairCode}`;
    if (link !== qrFor) {
      qrFor = link;
      const qr = qrcode(0, 'M');
      qr.addData(link);
      qr.make();
      el.qr.innerHTML = qr.createSvgTag({ cellSize: 4, margin: 0, scalable: true });
    }
    el.remoteUrl.textContent = s.remoteUrl!.replace(/^https?:\/\//, '');
    el.remoteUrl.href = link;
    el.pairCode.textContent = `${s.pairCode!.slice(0, 3)} ${s.pairCode!.slice(3)}`;
    el.remotes.textContent =
      s.remotes === 0 ? 'No phone connected' : `${s.remotes} phone${s.remotes === 1 ? '' : 's'} connected`;
    el.unpair.hidden = false;
    el.httpsHint.hidden = s.remoteUrl!.startsWith('https://');
  }

  const hasDeck = s.attachedTabId !== null;
  el.noDeck.hidden = hasDeck;
  el.deck.hidden = !hasDeck;
  if (hasDeck) {
    el.deckTitle.textContent = s.title || 'Untitled presentation';
    const where = s.currentIndex !== null && s.slideCount ? `Slide ${s.currentIndex + 1} of ${s.slideCount}` : s.slideCount ? `${s.slideCount} slides` : '';
    el.deckMeta.textContent = [where, s.presenting ? 'Slideshow running' : 'Not presenting'].filter(Boolean).join(' · ');
    el.deckError.hidden = s.deckStatus !== 'error';
    el.deckError.textContent =
      s.deckLoadedAt !== null
        ? `Could not refresh the notes: ${s.deckError ?? 'unknown error'} Showing the copy read at ${clock(s.deckLoadedAt)}.`
        : (s.deckError ?? '');
    el.deckAssets.textContent =
      s.deckStatus === 'loading'
        ? 'Reading notes…'
        : s.deckStatus === 'ready' || s.deckLoadedAt !== null
          ? `Notes ready · ${s.imagesReady}/${s.slideCount} previews`
          : '';
    el.refresh.disabled = s.deckStatus === 'loading';
  }
  el.attach.hidden = activeSlidesTabId === null || activeSlidesTabId === s.attachedTabId;

  if (first || document.activeElement !== el.serverUrl) el.serverUrl.value = s.settings.serverUrl;
  el.enabled.checked = s.settings.enabled;
  el.fullscreen.checked = s.settings.fullscreenWindow;
}

function clock(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function readSettings(): Settings {
  return { serverUrl: el.serverUrl.value, enabled: el.enabled.checked, fullscreenWindow: el.fullscreen.checked };
}

el.form.addEventListener('submit', async (e) => {
  e.preventDefault();
  render(await send({ kind: 'popup-save-settings', settings: readSettings() }));
});
for (const box of [el.enabled, el.fullscreen]) {
  box.addEventListener('change', async () => render(await send({ kind: 'popup-save-settings', settings: readSettings() })));
}
el.refresh.addEventListener('click', async () => {
  el.refresh.disabled = true;
  render(await send({ kind: 'popup-refresh-deck' }));
});
// Confirmed inside the popup: a confirm() dialog makes Chrome close the popup, so the click did nothing.
function showUnpairConfirm(open: boolean): void {
  el.unpairConfirm.hidden = !open;
  el.unpair.disabled = open;
  if (open) {
    el.unpairDone.hidden = true;
    el.unpairCancel.focus();
  }
}
el.unpair.addEventListener('click', () => showUnpairConfirm(true));
el.unpairCancel.addEventListener('click', () => showUnpairConfirm(false));
el.unpairYes.addEventListener('click', async () => {
  el.unpairYes.disabled = true;
  const before = current?.pairCode ?? null;
  try {
    let s = await send({ kind: 'popup-reset-pairing' });
    // The server answers with a new code; wait briefly for it so the popup shows the code that works.
    for (let i = 0; i < 20 && s.pairCode === before && s.connection === 'online'; i++) {
      await new Promise((r) => setTimeout(r, 100));
      s = await send({ kind: 'popup-status' });
    }
    render(s);
    showUnpairConfirm(false);
    el.unpairDone.hidden = s.pairCode === before;
  } finally {
    el.unpairYes.disabled = false;
  }
});
el.attach.addEventListener('click', async () => {
  if (activeSlidesTabId !== null) render(await send({ kind: 'popup-attach-tab', tabId: activeSlidesTabId }));
});

chrome.runtime.onMessage.addListener((msg: BackgroundBroadcast) => {
  if (msg.kind === 'status-changed') void refreshStatus();
});

void (async () => {
  const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
  // tab.url is only visible for sites we have host permission for, i.e. Google Slides.
  if (active?.id !== undefined && active.url && presentationIdFromUrl(active.url)) activeSlidesTabId = active.id;
  await refreshStatus();
})();
