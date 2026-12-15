/**
 * Runs in the page's MAIN world (see manifest "world": "MAIN").
 *
 * Google Slides reads the legacy `keyCode` of keyboard events. A content script
 * cannot set it: it lives in an isolated world, and properties it defines on an
 * event are invisible to the page. So the isolated content script asks this
 * script, via DOM CustomEvents, to create and dispatch the events here.
 */
import {
  BRIDGE_COMMAND_EVENT,
  BRIDGE_RESULT_EVENT,
  type BridgeCommand,
  type BridgeResult,
  type CommandResult,
  type TabCommand,
} from './messages.js';
import { SEL, presentationDocument, slideshowRunning } from './slides-dom.js';

const KEYS = {
  ArrowRight: 39,
  ArrowLeft: 37,
  Escape: 27,
  Home: 36,
  F5: 116,
} as const;
type KeyName = keyof typeof KEYS;

interface Modifiers {
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function sendKey(target: EventTarget, key: KeyName, mods: Modifiers = {}): void {
  const keyCode = KEYS[key];
  for (const type of ['keydown', 'keyup'] as const) {
    const ev = new KeyboardEvent(type, { key, code: key, bubbles: true, cancelable: true, composed: true, ...mods });
    Object.defineProperty(ev, 'keyCode', { get: () => keyCode });
    Object.defineProperty(ev, 'which', { get: () => keyCode });
    target.dispatchEvent(ev);
  }
}

/** Closure-library buttons react to mousedown/mouseup; send the whole sequence. */
function clickElement(el: Element): void {
  const r = el.getBoundingClientRect();
  const init: MouseEventInit = {
    bubbles: true,
    cancelable: true,
    composed: true,
    view: window,
    button: 0,
    clientX: r.left + Math.min(10, r.width / 2),
    clientY: r.top + r.height / 2,
  };
  el.dispatchEvent(new PointerEvent('pointerdown', { ...init, pointerType: 'mouse', isPrimary: true }));
  el.dispatchEvent(new MouseEvent('mousedown', init));
  el.dispatchEvent(new PointerEvent('pointerup', { ...init, pointerType: 'mouse', isPrimary: true }));
  el.dispatchEvent(new MouseEvent('mouseup', init));
  el.dispatchEvent(new MouseEvent('click', init));
}

/** Where Slides listens for slideshow keys: the focused element of the slideshow document. */
function slideshowTarget(doc: Document): EventTarget {
  return doc.activeElement ?? doc.body ?? doc;
}

/** The focused element in the editor, descending into focused same-origin iframes. */
function editorTarget(): EventTarget {
  let el: Element | null = document.activeElement;
  for (let i = 0; i < 5 && el instanceof HTMLIFrameElement; i++) {
    let inner: Element | null = null;
    try {
      inner = el.contentDocument?.activeElement ?? null;
    } catch {
      break;
    }
    if (!inner || inner === el) break;
    el = inner;
  }
  return el ?? document.body;
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (predicate()) return true;
    await sleep(100);
  }
  return predicate();
}

const isPresenting = () => slideshowRunning();
/** The slideshow is up and rendering a slide (ready for keys). */
const isShowingSlide = () => presentationDocument()?.querySelector(SEL.presentedSlide) != null;

async function startSlideshow(fromBeginning: boolean): Promise<CommandResult> {
  if (isPresenting()) {
    if (fromBeginning) {
      // The slideshow frame may still be loading its document.
      await waitFor(isShowingSlide, 3000);
      const doc = presentationDocument();
      if (doc) sendKey(slideshowTarget(doc), 'Home');
    }
    return { ok: true };
  }
  if (fromBeginning) {
    // Ctrl+Shift+F5 = "Present from beginning".
    sendKey(editorTarget(), 'F5', { ctrlKey: true, shiftKey: true });
    if (await waitFor(isShowingSlide, 1500)) return { ok: true };
  }
  const button = document.querySelector(SEL.startButton);
  if (button) clickElement(button);
  else sendKey(editorTarget(), 'F5', { ctrlKey: true });
  if (!(await waitFor(isShowingSlide, 4000))) {
    return { ok: false, error: 'Google Slides did not start the slideshow. Is the presentation open in the editor?' };
  }
  if (fromBeginning) {
    await sleep(300);
    const doc = presentationDocument();
    if (doc) sendKey(slideshowTarget(doc), 'Home');
  }
  return { ok: true };
}

async function stopSlideshow(): Promise<CommandResult> {
  const doc = presentationDocument();
  if (!doc) return { ok: true };
  sendKey(slideshowTarget(doc), 'Escape');
  if (await waitFor(() => !isPresenting(), 2000)) return { ok: true };
  // Second Escape: the first one may only have left fullscreen.
  const again = presentationDocument();
  if (again) sendKey(slideshowTarget(again), 'Escape');
  if (await waitFor(() => !isPresenting(), 2000)) return { ok: true };
  return { ok: false, error: 'Google Slides did not exit the slideshow.' };
}

async function step(direction: 'next' | 'prev'): Promise<CommandResult> {
  if (!isPresenting()) return { ok: false, error: 'The slideshow is not running. Start it first.' };
  // Right after the start, the slideshow frame may still be loading its document.
  if (!presentationDocument()) await waitFor(isShowingSlide, 2000);
  const doc = presentationDocument();
  if (!doc) return { ok: false, error: 'The slideshow is still starting. Try again.' };
  // Arrow keys behave like a clicker: they also step through animations.
  sendKey(slideshowTarget(doc), direction === 'next' ? 'ArrowRight' : 'ArrowLeft');
  return { ok: true };
}

async function run(command: TabCommand): Promise<CommandResult> {
  switch (command) {
    case 'next':
    case 'prev':
      return step(command);
    case 'start':
      return startSlideshow(false);
    case 'startFromBeginning':
      return startSlideshow(true);
    case 'stop':
      return stopSlideshow();
  }
}

const FLAG = '__slidesRemoteBridge';
const w = window as unknown as Record<string, unknown>;
if (!w[FLAG]) {
  w[FLAG] = true;
  document.addEventListener(BRIDGE_COMMAND_EVENT, (e) => {
    let req: BridgeCommand;
    try {
      req = JSON.parse(String((e as CustomEvent).detail)) as BridgeCommand;
    } catch {
      return;
    }
    run(req.command)
      .catch((err: unknown): CommandResult => ({ ok: false, error: String((err as Error)?.message ?? err) }))
      .then((result) => {
        const detail: BridgeResult = { id: req.id, ...result };
        document.dispatchEvent(new CustomEvent(BRIDGE_RESULT_EVENT, { detail: JSON.stringify(detail) }));
      });
  });
}
