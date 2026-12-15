import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import type { WebSocket } from 'ws';
import {
  EMPTY_STATE,
  type DeckInfo,
  type ImageVersions,
  type PresentationState,
} from '../../shared/src/protocol.js';
import { SESSION_ID_RE } from './validate.js';

export interface StoredImage {
  mime: string;
  data: Buffer;
  version: string;
}

/** Per-session cap on cached slide images. */
const MAX_IMAGE_BYTES_PER_SESSION = 200 * 1024 * 1024;
const MAX_SESSIONS = 1000;

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * One presenter (a Chrome profile running the extension) and any number of
 * paired remotes (phones). The presenter proves ownership with `secret`; remotes
 * hold a token derived from it, so tokens survive a server restart as soon as
 * the presenter reconnects with the same session id and secret.
 */
export class Session {
  presenter: WebSocket | null = null;
  readonly remotes = new Set<WebSocket>();
  state: PresentationState = { ...EMPTY_STATE };
  deck: DeckInfo | null = null;
  readonly images = new Map<string, StoredImage>();
  private imageBytes = 0;
  /** Presentation the cached images belong to. */
  private imagesFor: string | null = null;

  get imagesPresentationId(): string | null {
    return this.imagesFor;
  }
  lastSeen = Date.now();

  constructor(
    readonly id: string,
    public secret: string,
    public pairCode: string,
  ) {}

  get remoteToken(): string {
    return createHmac('sha256', this.secret).update(`remote:${this.id}`).digest('base64url');
  }

  checkSecret(secret: string): boolean {
    return safeEqual(secret, this.secret);
  }

  checkRemoteToken(token: string): boolean {
    return safeEqual(token, this.remoteToken);
  }

  get presenterOnline(): boolean {
    return this.presenter !== null;
  }

  setDeck(deck: DeckInfo | null): void {
    this.deck = deck;
    if (deck && deck.presentationId !== this.imagesFor) this.clearImages(deck.presentationId);
  }

  /** Stores an image; returns its version, or null if it was rejected. */
  putImage(presentationId: string, slideId: string, mime: string, data: Buffer): string | null {
    if (presentationId !== this.imagesFor) {
      // Images for a different deck than the one we hold: start over for that deck
      // only if it is the deck the presenter has open now.
      if (this.deck && this.deck.presentationId !== presentationId) return null;
      this.clearImages(presentationId);
    }
    const version = createHash('sha256').update(data).digest('base64url').slice(0, 16);
    const prev = this.images.get(slideId);
    const nextBytes = this.imageBytes - (prev?.data.length ?? 0) + data.length;
    if (nextBytes > MAX_IMAGE_BYTES_PER_SESSION) return null;
    this.images.set(slideId, { mime, data, version });
    this.imageBytes = nextBytes;
    return version;
  }

  imageVersions(): ImageVersions {
    const out: ImageVersions = {};
    for (const [id, img] of this.images) out[id] = img.version;
    return out;
  }

  private clearImages(presentationId: string | null): void {
    this.images.clear();
    this.imageBytes = 0;
    this.imagesFor = presentationId;
  }
}

export class SessionManager {
  private readonly sessions = new Map<string, Session>();
  private readonly byCode = new Map<string, Session>();

  get size(): number {
    return this.sessions.size;
  }

  get(id: string): Session | undefined {
    return this.sessions.get(id);
  }

  byPairCode(code: string): Session | undefined {
    return this.byCode.get(code);
  }

  /**
   * Resumes the session if id+secret match, re-creates it with the same
   * credentials if the server does not know it (e.g. after a restart), and
   * otherwise creates a brand new session.
   */
  createOrResume(sessionId?: string, secret?: string): Session {
    if (sessionId && secret && SESSION_ID_RE.test(sessionId) && SESSION_ID_RE.test(secret)) {
      const existing = this.sessions.get(sessionId);
      if (existing) {
        if (existing.checkSecret(secret)) return existing;
      } else {
        return this.add(new Session(sessionId, secret, this.newPairCode()));
      }
    }
    return this.add(new Session(randomBytes(16).toString('base64url'), randomBytes(32).toString('base64url'), this.newPairCode()));
  }

  /** New secret and pairing code: every paired phone must pair again. */
  resetPairing(session: Session): void {
    this.byCode.delete(session.pairCode);
    session.secret = randomBytes(32).toString('base64url');
    session.pairCode = this.newPairCode();
    this.byCode.set(session.pairCode, session);
  }

  /** Forgets sessions that have had no connected client for `ttlMs`. */
  sweep(ttlMs: number, now = Date.now()): number {
    let removed = 0;
    for (const s of this.sessions.values()) {
      if (s.presenter || s.remotes.size > 0) continue;
      if (now - s.lastSeen > ttlMs) {
        this.remove(s);
        removed++;
      }
    }
    return removed;
  }

  private add(session: Session): Session {
    if (this.sessions.size >= MAX_SESSIONS) {
      // Evict the longest-idle session without connected clients.
      let oldest: Session | null = null;
      for (const s of this.sessions.values()) {
        if (s.presenter || s.remotes.size > 0) continue;
        if (!oldest || s.lastSeen < oldest.lastSeen) oldest = s;
      }
      if (!oldest) throw new Error('Too many active sessions');
      this.remove(oldest);
    }
    this.sessions.set(session.id, session);
    this.byCode.set(session.pairCode, session);
    return session;
  }

  private remove(session: Session): void {
    this.sessions.delete(session.id);
    if (this.byCode.get(session.pairCode) === session) this.byCode.delete(session.pairCode);
  }

  private newPairCode(): string {
    for (;;) {
      const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
      if (!this.byCode.has(code)) return code;
    }
  }
}
