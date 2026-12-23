/**
 * Wire protocol shared by the Chrome extension ("presenter"), the PWA ("remote")
 * and the relay server. Everything travels as JSON text frames over one WebSocket
 * per client; slide images are uploaded over the same socket (base64) and
 * downloaded by the PWA over plain HTTP so the browser can cache them.
 */

export const PROTOCOL_VERSION = 1;
export const WS_PATH = '/ws';

/** Largest WebSocket frame the server accepts (a slide image is ~50-300 KB). */
export const MAX_FRAME_BYTES = 4 * 1024 * 1024;

export const REMOTE_COMMANDS = [
  'start', // start the slideshow from the current slide
  'startFromBeginning', // start the slideshow from slide 1
  'stop', // exit the slideshow
  'next', // next slide / next animation step
  'prev', // previous slide / previous animation step
  'refresh', // reload notes and slide images from Google Slides
] as const;
export type RemoteCommand = (typeof REMOTE_COMMANDS)[number];

export function isRemoteCommand(value: unknown): value is RemoteCommand {
  return typeof value === 'string' && (REMOTE_COMMANDS as readonly string[]).includes(value);
}

export interface SlideInfo {
  /** Google Slides page object id, e.g. "g2a1b3c4d5e_0_12" or "p". */
  id: string;
  /** Plain-text speaker notes (paragraphs separated by "\n"). */
  notes: string;
  /** "Skip slide" is set: the slideshow does not show it. */
  skipped: boolean;
}

export interface DeckInfo {
  presentationId: string;
  title: string;
  slides: SlideInfo[];
  /** Epoch millis when the deck was read. */
  loadedAt: number;
}

export type DeckStatus = 'idle' | 'loading' | 'ready' | 'error';

export interface PresentationState {
  /** The extension is attached to a Google Slides tab. */
  attached: boolean;
  presentationId: string | null;
  title: string | null;
  /** The slideshow is running in the attached tab. */
  presenting: boolean;
  /** Object id of the slide on screen (or selected in the editor). */
  currentSlideId: string | null;
  deckStatus: DeckStatus;
  deckError: string | null;
}

export const EMPTY_STATE: Readonly<PresentationState> = Object.freeze({
  attached: false,
  presentationId: null,
  title: null,
  presenting: false,
  currentSlideId: null,
  deckStatus: 'idle',
  deckError: null,
});

/** slideId -> content version (hash) of the image the server holds. */
export type ImageVersions = Record<string, string>;

// ---------------------------------------------------------------------------
// Presenter (extension) <-> server
// ---------------------------------------------------------------------------

export type PresenterToServer =
  | { type: 'presenter-hello'; protocol: number; sessionId?: string; secret?: string }
  | { type: 'state'; state: PresentationState }
  | { type: 'deck'; deck: DeckInfo | null }
  | { type: 'slide-image'; presentationId: string; slideId: string; mime: string; data: string }
  | { type: 'command-result'; commandId: string; ok: boolean; error?: string }
  | { type: 'reset-pairing' }
  | { type: 'ping' };

export type ServerToPresenter =
  | {
      type: 'welcome';
      sessionId: string;
      secret: string;
      pairCode: string;
      /** URL the phone should open (encoded in the pairing QR code). */
      remoteUrl: string;
      remotes: number;
      /** Presentation the server's cached images belong to, and which slides it has. */
      imagesPresentationId: string | null;
      images: ImageVersions;
    }
  | { type: 'remotes'; count: number }
  | { type: 'command'; commandId: string; command: RemoteCommand }
  | { type: 'error'; message: string }
  | { type: 'pong' };

// ---------------------------------------------------------------------------
// Remote (PWA) <-> server
// ---------------------------------------------------------------------------

export type RemoteToServer =
  | { type: 'remote-hello'; protocol: number; pairCode: string }
  | { type: 'remote-hello'; protocol: number; sessionId: string; token: string }
  | { type: 'command'; commandId: string; command: RemoteCommand }
  | { type: 'ping' };

export type AuthFailure = 'invalid-code' | 'invalid-token' | 'unpaired' | 'rate-limited' | 'bad-request';

export type ServerToRemote =
  /** Sent once after pairing with a code: store these to reconnect later. */
  | { type: 'paired'; sessionId: string; token: string }
  | { type: 'auth-failed'; reason: AuthFailure }
  /** Full state, sent after (re)connecting and when the presenter comes back. */
  | {
      type: 'snapshot';
      presenterOnline: boolean;
      state: PresentationState;
      deck: DeckInfo | null;
      images: ImageVersions;
    }
  | { type: 'presenter-status'; online: boolean }
  | { type: 'state'; state: PresentationState }
  | { type: 'deck'; deck: DeckInfo | null }
  | { type: 'image-ready'; slideId: string; version: string }
  | { type: 'command-result'; commandId: string; ok: boolean; error?: string }
  | { type: 'pong' };

/** HTTP path of a slide image; `token` authorizes the remote. */
export function slideImagePath(sessionId: string, slideId: string, version: string, token: string): string {
  return (
    `/api/sessions/${encodeURIComponent(sessionId)}/slides/${encodeURIComponent(slideId)}/image` +
    `?v=${encodeURIComponent(version)}&t=${encodeURIComponent(token)}`
  );
}

/** Parses a text frame into an object with a string `type`, or returns null. */
export function parseFrame(raw: unknown): ({ type: string } & Record<string, unknown>) | null {
  if (typeof raw !== 'string') return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (value && typeof value === 'object' && typeof (value as { type?: unknown }).type === 'string') {
      return value as { type: string } & Record<string, unknown>;
    }
  } catch {
    /* not JSON */
  }
  return null;
}

/**
 * Slides the slideshow actually visits, in order (skipped slides removed).
 * The current slide is kept even if it is marked skipped (e.g. it is selected
 * in the editor), so prev/next previews still make sense.
 */
export function visibleSlides(deck: DeckInfo, currentSlideId: string | null): SlideInfo[] {
  return deck.slides.filter((s) => !s.skipped || s.id === currentSlideId);
}
