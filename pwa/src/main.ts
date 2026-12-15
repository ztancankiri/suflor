import './styles.css';
import { slideImagePath, visibleSlides, type AuthFailure, type RemoteCommand, type SlideInfo } from '../../shared/src/protocol.js';
import { RemoteClient } from './client.js';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

const ui = {
  pairScreen: $('screen-pair'),
  pairForm: $<HTMLFormElement>('pair-form'),
  pairCode: $<HTMLInputElement>('pair-code'),
  pairSubmit: $<HTMLButtonElement>('pair-submit'),
  pairError: $('pair-error'),

  remoteScreen: $('screen-remote'),
  title: $('title'),
  statusDot: $('status-dot'),
  statusText: $('status-text'),
  timer: $<HTMLButtonElement>('timer'),
  timerTotal: $('timer-total'),
  timerSlide: $('timer-slide'),
  menuBtn: $<HTMLButtonElement>('menu-btn'),
  menu: $('menu'),
  banner: $('banner'),

  current: $('current'),
  currentImg: $<HTMLImageElement>('current-img'),
  currentPh: $('current-ph'),
  currentCap: $('current-cap'),
  prev: $('prev'),
  next: $('next'),
  notes: $('notes'),
  fontDown: $<HTMLButtonElement>('font-down'),
  fontUp: $<HTMLButtonElement>('font-up'),

  controlsLive: $('controls-live'),
  controlsIdle: $('controls-idle'),
  btnPrev: $<HTMLButtonElement>('btn-prev'),
  btnNext: $<HTMLButtonElement>('btn-next'),
  btnStart: $<HTMLButtonElement>('btn-start'),
  btnStartBegin: $<HTMLButtonElement>('btn-start-begin'),
  btnStop: $<HTMLButtonElement>('btn-stop'),
  mSwipe: $<HTMLButtonElement>('m-swipe'),
  mBegin: $<HTMLButtonElement>('m-begin'),
  mRefresh: $<HTMLButtonElement>('m-refresh'),
  mUnpair: $<HTMLButtonElement>('m-unpair'),
  toast: $('toast'),
};

const client = new RemoteClient();
let pairing = false;

// ---------------------------------------------------------------------------
// Rendering

function render(): void {
  const s = client.state;
  const paired = client.credentials !== null;
  ui.pairScreen.hidden = paired && !pairing;
  ui.remoteScreen.hidden = !ui.pairScreen.hidden;
  if (!ui.pairScreen.hidden) return;

  const p = s.presentation;
  const deck = s.deck && s.deck.presentationId === p.presentationId ? s.deck : null;
  const slides = deck ? visibleSlides(deck, p.currentSlideId) : [];
  const index = slides.findIndex((x) => x.id === p.currentSlideId);
  const cur: SlideInfo | null = index >= 0 ? slides[index]! : null;
  const live = s.synced && s.presenterOnline && p.attached;

  ui.title.textContent = (live && p.title) || 'Slides Remote';
  document.title = live && p.title ? `${p.title} · Remote` : 'Slides Remote';

  // Status line
  let tone: 'ok' | 'live' | 'wait' | 'bad' = 'wait';
  let status: string;
  if (s.link !== 'online' || !s.synced) {
    status = s.link === 'connecting' ? 'Connecting…' : 'Reconnecting…';
  } else if (!s.presenterOnline) {
    tone = 'bad';
    status = 'Computer offline';
  } else if (!p.attached) {
    status = 'No presentation open';
  } else {
    tone = p.presenting ? 'live' : 'ok';
    const pos = index >= 0 ? `Slide ${index + 1} of ${slides.length}` : slides.length ? `${slides.length} slides` : '';
    status = [p.presenting ? 'Presenting' : 'Not presenting', pos].filter(Boolean).join(' · ');
  }
  ui.statusDot.dataset.tone = tone;
  ui.statusText.textContent = status;

  // Banner
  let banner = '';
  if (s.synced && !s.presenterOnline) {
    banner = 'Waiting for your computer. Make sure Chrome is running and the Slides Remote extension says "Connected".';
  } else if (s.synced && !p.attached) {
    banner = 'Open your presentation in Google Slides in Chrome on your computer.';
  } else if (live && p.deckStatus === 'loading' && !deck) {
    banner = 'Reading speaker notes…';
  } else if (live && p.deckStatus === 'error') {
    banner = deck
      ? `Notes may be out of date. ${p.deckError ?? ''}`.trim()
      : (p.deckError ?? 'Could not read the presentation.');
  }
  ui.banner.hidden = banner === '';
  ui.banner.textContent = banner;

  // Slides
  const sessionId = client.credentials!.sessionId;
  const token = client.credentials!.token;
  const imageUrl = (slide: SlideInfo | null | undefined): string | null => {
    const v = slide && s.images[slide.id];
    return slide && v ? slideImagePath(sessionId, slide.id, v, token) : null;
  };

  setSlide(ui.current, imageUrl(cur), cur ? String(index + 1) : '', cur ? '' : live ? (p.currentSlideId ? 'Loading…' : '') : '');
  ui.currentCap.textContent = cur ? `${index + 1} / ${slides.length}` : '';

  const prevSlide = index > 0 ? slides[index - 1] : null;
  const nextSlide = index >= 0 && index < slides.length - 1 ? slides[index + 1] : null;
  setSlide(ui.prev, imageUrl(prevSlide), prevSlide ? String(index) : '', prevSlide ? '' : cur ? 'First slide' : '');
  setCaption(ui.prev, prevSlide ? `Previous · ${index}` : 'Previous');
  setSlide(ui.next, imageUrl(nextSlide), nextSlide ? String(index + 2) : '', nextSlide ? '' : cur ? 'Last slide' : '');
  setCaption(ui.next, nextSlide ? `Next · ${index + 2}` : 'Next');

  // Preload the slide after next so swiping ahead feels instant.
  const ahead = imageUrl(index >= 0 ? slides[index + 2] : null);
  if (ahead) preload(ahead);

  // Notes
  const notes = cur?.notes ?? '';
  const notesKey = `${p.presentationId}:${cur?.id ?? ''}:${notes}`;
  if (ui.notes.dataset.key !== notesKey) {
    ui.notes.dataset.key = notesKey;
    ui.notes.textContent = notes;
    ui.notes.classList.toggle('empty', notes === '');
    if (notes === '') ui.notes.textContent = cur ? 'No speaker notes for this slide.' : '';
    ui.notes.scrollTop = 0;
  }

  // Controls
  ui.controlsLive.hidden = !p.presenting;
  ui.controlsIdle.hidden = p.presenting;
  ui.btnStop.hidden = !p.presenting;
  for (const b of [ui.btnPrev, ui.btnNext, ui.btnStart, ui.btnStartBegin, ui.btnStop, ui.mBegin]) b.disabled = !live;
  ui.mRefresh.disabled = !live;

  updateTimer(p.presenting, p.currentSlideId);
  updateWakeLock(live);
}

function setSlide(fig: HTMLElement, url: string | null, number: string, fallback: string): void {
  const img = fig.querySelector('img')!;
  const ph = fig.querySelector<HTMLElement>('.ph')!;
  if (url) {
    if (img.dataset.src !== url) {
      img.dataset.src = url;
      img.src = url;
    }
    img.hidden = false;
    ph.hidden = true;
  } else {
    img.hidden = true;
    img.removeAttribute('src');
    delete img.dataset.src;
    ph.hidden = false;
    ph.textContent = number || fallback;
    ph.classList.toggle('number', Boolean(number));
  }
  fig.classList.toggle('blank', !url && !number);
}

function setCaption(fig: HTMLElement, text: string): void {
  fig.querySelector('.cap')!.textContent = text;
}

const preloaded = new Set<string>();
function preload(url: string): void {
  if (preloaded.has(url)) return;
  preloaded.add(url);
  const img = new Image();
  img.decoding = 'async';
  img.src = url;
}

// Use the real slide aspect ratio (decks can be 16:9, 4:3, 16:10 ...).
ui.currentImg.addEventListener('load', () => {
  const { naturalWidth: w, naturalHeight: h } = ui.currentImg;
  if (w && h) {
    document.documentElement.style.setProperty('--ar-w', String(w));
    document.documentElement.style.setProperty('--ar-h', String(h));
  }
});

// ---------------------------------------------------------------------------
// Commands

async function command(cmd: RemoteCommand, button?: HTMLButtonElement): Promise<void> {
  navigator.vibrate?.(12);
  button?.classList.add('busy');
  const res = await client.send(cmd);
  button?.classList.remove('busy');
  if (!res.ok) {
    navigator.vibrate?.([30, 60, 30]);
    toast(res.error ?? 'That did not work.');
  } else if (cmd === 'refresh') {
    toast('Notes and previews reloaded.');
  }
}

ui.btnNext.addEventListener('click', () => command('next', ui.btnNext));
ui.btnPrev.addEventListener('click', () => command('prev', ui.btnPrev));
ui.btnStart.addEventListener('click', () => command('start', ui.btnStart));
ui.btnStartBegin.addEventListener('click', () => command('startFromBeginning', ui.btnStartBegin));

// Stop needs a second tap, so a stray touch cannot end the talk.
let stopArmed: ReturnType<typeof setTimeout> | null = null;
ui.btnStop.addEventListener('click', () => {
  const label = ui.btnStop.querySelector('span')!;
  if (!stopArmed) {
    navigator.vibrate?.(12);
    ui.btnStop.classList.add('armed');
    label.textContent = 'Tap again to stop';
    stopArmed = setTimeout(disarmStop, 3000);
    return;
  }
  disarmStop();
  void command('stop', ui.btnStop);
});
function disarmStop(): void {
  if (stopArmed) clearTimeout(stopArmed);
  stopArmed = null;
  ui.btnStop.classList.remove('armed');
  ui.btnStop.querySelector('span')!.textContent = 'Stop slideshow';
}

// Swipe on the current slide: left = next, right = previous. Can be turned off in the menu.
const SWIPE_KEY = 'slides-remote:swipe';
let swipeEnabled = localStorage.getItem(SWIPE_KEY) !== 'off';
function applySwipe(): void {
  ui.mSwipe.setAttribute('aria-checked', String(swipeEnabled));
  ui.current.classList.toggle('swipe', swipeEnabled);
  localStorage.setItem(SWIPE_KEY, swipeEnabled ? 'on' : 'off');
}
ui.mSwipe.addEventListener('click', () => {
  swipeEnabled = !swipeEnabled;
  applySwipe();
  toast(swipeEnabled ? 'Swipe on the slide to change slides: on' : 'Swipe on the slide to change slides: off');
});
applySwipe();

let touchStart: { x: number; y: number; t: number } | null = null;
ui.current.addEventListener(
  'touchstart',
  (e) => {
    const t = e.changedTouches[0];
    if (t && swipeEnabled) touchStart = { x: t.clientX, y: t.clientY, t: Date.now() };
  },
  { passive: true },
);
ui.current.addEventListener(
  'touchend',
  (e) => {
    const t = e.changedTouches[0];
    const start = touchStart;
    touchStart = null;
    if (!t || !start || !swipeEnabled || !client.state.presentation.presenting) return;
    const dx = t.clientX - start.x;
    const dy = t.clientY - start.y;
    if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5 && Date.now() - start.t < 800) {
      void command(dx < 0 ? 'next' : 'prev');
    }
  },
  { passive: true },
);

// Bluetooth keyboards and presentation clickers paired with the phone.
addEventListener('keydown', (e) => {
  if (ui.remoteScreen.hidden || e.target instanceof HTMLInputElement || e.repeat) return;
  if (!client.state.presentation.presenting) return;
  if (['ArrowRight', 'ArrowDown', 'PageDown', ' '].includes(e.key)) {
    e.preventDefault();
    void command('next');
  } else if (['ArrowLeft', 'ArrowUp', 'PageUp'].includes(e.key)) {
    e.preventDefault();
    void command('prev');
  }
});

// Menu
function setMenu(open: boolean): void {
  ui.menu.hidden = !open;
  ui.menuBtn.setAttribute('aria-expanded', String(open));
  if (open) ui.menu.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
}
ui.menuBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  setMenu(Boolean(ui.menu.hidden));
});
document.addEventListener('click', (e) => {
  if (!ui.menu.hidden && !ui.menu.contains(e.target as Node)) setMenu(false);
});
addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !ui.menu.hidden) {
    setMenu(false);
    ui.menuBtn.focus();
  }
});
ui.mBegin.addEventListener('click', () => {
  setMenu(false);
  void command('startFromBeginning');
});
ui.mRefresh.addEventListener('click', () => {
  setMenu(false);
  void command('refresh');
});
ui.mUnpair.addEventListener('click', () => {
  setMenu(false);
  if (!confirm('Unpair this phone? You will need a new code from the extension to pair again.')) return;
  client.unpair();
  showPair('');
});

// Notes font size
const FONT_KEY = 'slides-remote:notes-font';
let fontSize = Number(localStorage.getItem(FONT_KEY)) || 20;
function applyFont(): void {
  fontSize = Math.min(44, Math.max(13, fontSize));
  document.documentElement.style.setProperty('--notes-size', `${fontSize}px`);
  localStorage.setItem(FONT_KEY, String(fontSize));
}
ui.fontDown.addEventListener('click', () => {
  fontSize -= 2;
  applyFont();
});
ui.fontUp.addEventListener('click', () => {
  fontSize += 2;
  applyFont();
});
applyFont();

// ---------------------------------------------------------------------------
// Timers: "Total" counts from the moment the slideshow starts (every start resets it);
// "Slide" counts time on the current slide and restarts at each slide change.
// Both stop when the slideshow ends. Tap twice to reset.

const TIMER_KEY = 'slides-remote:timers';
interface TimerState {
  startedAt: number | null;
  stoppedAt: number | null;
  slideId: string | null;
  slideStartedAt: number | null;
}
const NO_TIMER: TimerState = { startedAt: null, stoppedAt: null, slideId: null, slideStartedAt: null };
let timer: TimerState = (() => {
  try {
    const t = JSON.parse(sessionStorage.getItem(TIMER_KEY) ?? 'null') as TimerState | null;
    return t && 'slideStartedAt' in t ? t : NO_TIMER;
  } catch {
    return NO_TIMER;
  }
})();
let timerResetArmed = false;

function saveTimer(): void {
  sessionStorage.setItem(TIMER_KEY, JSON.stringify(timer));
}

function updateTimer(presenting: boolean, slideId: string | null): void {
  const s = client.state;
  // Only trust what the computer reports while it is connected.
  if (!s.synced || !s.presenterOnline) return paintTimer();
  const now = Date.now();
  const running = timer.startedAt !== null && timer.stoppedAt === null;
  if (presenting && !running) {
    timer = { startedAt: now, stoppedAt: null, slideId, slideStartedAt: now };
    saveTimer();
  } else if (presenting && slideId !== timer.slideId) {
    timer = { ...timer, slideId, slideStartedAt: now };
    saveTimer();
  } else if (!presenting && running) {
    timer = { ...timer, stoppedAt: now };
    saveTimer();
  }
  paintTimer();
}

function formatDuration(from: number | null, to: number): string {
  const total = from === null ? 0 : Math.max(0, Math.floor((to - from) / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(sec)}` : `${pad(m)}:${pad(sec)}`;
}

function paintTimer(): void {
  if (timerResetArmed) return;
  const end = timer.stoppedAt ?? Date.now();
  ui.timerTotal.textContent = formatDuration(timer.startedAt, end);
  ui.timerSlide.textContent = formatDuration(timer.slideStartedAt, end);
  ui.timer.classList.toggle('running', timer.startedAt !== null && timer.stoppedAt === null);
}
setInterval(paintTimer, 1000);

ui.timer.addEventListener('click', () => {
  if (!timerResetArmed) {
    timerResetArmed = true;
    ui.timerTotal.textContent = 'Reset?';
    ui.timerSlide.textContent = 'tap';
    setTimeout(() => {
      timerResetArmed = false;
      paintTimer();
    }, 2500);
    return;
  }
  timerResetArmed = false;
  const p = client.state.presentation;
  const now = Date.now();
  timer = p.presenting ? { startedAt: now, stoppedAt: null, slideId: p.currentSlideId, slideStartedAt: now } : NO_TIMER;
  saveTimer();
  paintTimer();
});

// ---------------------------------------------------------------------------
// Keep the phone awake while connected to a presentation.

let wakeLock: WakeLockSentinel | null = null;
let wantWake = false;
function updateWakeLock(want: boolean): void {
  wantWake = want;
  if (want && !wakeLock && document.visibilityState === 'visible' && 'wakeLock' in navigator) {
    navigator.wakeLock
      .request('screen')
      .then((lock) => {
        wakeLock = lock;
        lock.addEventListener('release', () => {
          wakeLock = null;
        });
        if (!wantWake) void lock.release();
      })
      .catch(() => {
        /* not allowed (e.g. battery saver) */
      });
  } else if (!want && wakeLock) {
    void wakeLock.release();
    wakeLock = null;
  }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') updateWakeLock(wantWake);
});

// ---------------------------------------------------------------------------
// Toast

let toastTimer: ReturnType<typeof setTimeout> | null = null;
function toast(text: string): void {
  ui.toast.textContent = text;
  ui.toast.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    ui.toast.hidden = true;
  }, 3500);
}

// ---------------------------------------------------------------------------
// Pairing

const AUTH_MESSAGES: Record<AuthFailure, string> = {
  'invalid-code': 'That code is not valid. Check the code in the extension popup.',
  'invalid-token': 'This phone was unpaired. Enter the code from the extension to pair again.',
  unpaired: 'All phones were unpaired from the computer. Enter the new code to pair again.',
  'rate-limited': 'Too many wrong codes. Wait a few minutes and try again.',
  'bad-request': 'The server could not read the request. Reload this page.',
};

function showPair(error: string): void {
  pairing = false;
  ui.pairScreen.hidden = false;
  ui.remoteScreen.hidden = true;
  ui.pairError.hidden = error === '';
  ui.pairError.textContent = error;
  ui.pairSubmit.disabled = false;
  ui.pairSubmit.textContent = 'Pair';
}

function submitCode(raw: string): void {
  const code = raw.replace(/\D/g, '');
  if (code.length !== 6) {
    showPair('The code has 6 digits.');
    return;
  }
  pairing = true;
  ui.pairError.hidden = true;
  ui.pairSubmit.disabled = true;
  ui.pairSubmit.textContent = 'Pairing…';
  client.pair(code);
}

ui.pairCode.addEventListener('input', () => {
  const digits = ui.pairCode.value.replace(/\D/g, '').slice(0, 6);
  ui.pairCode.value = digits.length > 3 ? `${digits.slice(0, 3)} ${digits.slice(3)}` : digits;
  if (digits.length === 6) submitCode(digits);
});
ui.pairForm.addEventListener('submit', (e) => {
  e.preventDefault();
  submitCode(ui.pairCode.value);
});

client.onPaired = () => {
  pairing = false;
  ui.pairCode.value = '';
  render();
};
client.onAuthFailed = (reason) => {
  if (client.credentials) {
    // A new code failed but the old pairing is still valid.
    pairing = false;
    toast(AUTH_MESSAGES[reason]);
    render();
  } else {
    showPair(AUTH_MESSAGES[reason]);
  }
};
client.onChange = render;

// iOS lets pinch-zoom move the whole app around even when it is pinned to the
// screen; the notes have their own text size buttons instead.
document.addEventListener('gesturestart', (e) => e.preventDefault());

// ---------------------------------------------------------------------------
// Boot

const hashCode = /[#&]pair=(\d{6})/.exec(location.hash)?.[1];
if (hashCode) {
  history.replaceState(null, '', location.pathname + location.search);
  submitCode(hashCode);
} else if (client.credentials) {
  client.start();
  render();
} else {
  showPair('');
}

if ('serviceWorker' in navigator && isSecureContext) {
  void navigator.serviceWorker.register('/sw.js').catch(() => {
    /* not fatal */
  });
}
