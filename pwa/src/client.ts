/** WebSocket client for the relay server, with pairing, reconnects and command round-trips. */
import {
  EMPTY_STATE,
  PROTOCOL_VERSION,
  WS_PATH,
  parseFrame,
  type AuthFailure,
  type DeckInfo,
  type ImageVersions,
  type PresentationState,
  type RemoteCommand,
  type RemoteToServer,
  type ServerToRemote,
} from '../../shared/src/protocol.js';

export interface Credentials {
  sessionId: string;
  token: string;
}

export type LinkStatus = 'connecting' | 'online' | 'offline';

export interface ClientState {
  link: LinkStatus;
  /** Set once the server has accepted us (a snapshot arrived). */
  synced: boolean;
  presenterOnline: boolean;
  presentation: PresentationState;
  deck: DeckInfo | null;
  images: ImageVersions;
}

export interface CommandOutcome {
  ok: boolean;
  error?: string;
}

const CREDS_KEY = 'slides-remote:credentials';
const PING_MS = 15_000;
/** No frame for this long means the socket is dead (phones drop them silently). */
const STALE_MS = 40_000;
const COMMAND_TIMEOUT_MS = 12_000;

export function loadCredentials(): Credentials | null {
  try {
    const v = JSON.parse(localStorage.getItem(CREDS_KEY) ?? 'null') as Credentials | null;
    return v && typeof v.sessionId === 'string' && typeof v.token === 'string' ? v : null;
  } catch {
    return null;
  }
}

export function saveCredentials(c: Credentials | null): void {
  if (c) localStorage.setItem(CREDS_KEY, JSON.stringify(c));
  else localStorage.removeItem(CREDS_KEY);
}

export class RemoteClient {
  state: ClientState = {
    link: 'offline',
    synced: false,
    presenterOnline: false,
    presentation: { ...EMPTY_STATE },
    deck: null,
    images: {},
  };
  credentials: Credentials | null = loadCredentials();

  /** Called after any state change. */
  onChange: () => void = () => {};
  /** Pairing or authentication failed; credentials were cleared if they were rejected. */
  onAuthFailed: (reason: AuthFailure) => void = () => {};
  /** A pairing code was accepted. */
  onPaired: () => void = () => {};

  private ws: WebSocket | null = null;
  private pendingPairCode: string | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private lastFrameAt = 0;
  private attempt = 0;
  private seq = 0;
  private readonly pending = new Map<string, { resolve: (r: CommandOutcome) => void; timer: ReturnType<typeof setTimeout> }>();

  constructor() {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') this.checkAlive();
    });
    addEventListener('online', () => this.checkAlive());
    addEventListener('pageshow', () => this.checkAlive());
  }

  /** Pairs with a 6-digit code from the extension popup. */
  pair(code: string): void {
    this.pendingPairCode = code;
    this.reconnectNow();
  }

  start(): void {
    if (this.credentials) this.reconnectNow();
  }

  unpair(): void {
    this.credentials = null;
    saveCredentials(null);
    this.pendingPairCode = null;
    this.close();
    this.resetState();
    this.onChange();
  }

  send(command: RemoteCommand): Promise<CommandOutcome> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.state.synced) {
      return Promise.resolve({ ok: false, error: 'Not connected to the server.' });
    }
    const commandId = `c${++this.seq}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(commandId);
        resolve({ ok: false, error: 'No answer from the server.' });
      }, COMMAND_TIMEOUT_MS);
      this.pending.set(commandId, { resolve, timer });
      this.raw({ type: 'command', commandId, command });
    });
  }

  // ---------------------------------------------------------------------------

  private checkAlive(): void {
    if (!this.credentials && !this.pendingPairCode) return;
    const ws = this.ws;
    const stale = Date.now() - this.lastFrameAt > STALE_MS;
    if (!ws || ws.readyState > WebSocket.OPEN || (ws.readyState === WebSocket.OPEN && stale)) this.reconnectNow();
  }

  private reconnectNow(): void {
    this.attempt = 0;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.close();
    this.open();
  }

  private open(): void {
    const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${WS_PATH}`;
    this.setLink('connecting');
    const ws = new WebSocket(url);
    this.ws = ws;
    this.lastFrameAt = Date.now();

    ws.onopen = () => {
      if (this.ws !== ws) return;
      const hello: RemoteToServer = this.pendingPairCode
        ? { type: 'remote-hello', protocol: PROTOCOL_VERSION, pairCode: this.pendingPairCode }
        : { type: 'remote-hello', protocol: PROTOCOL_VERSION, sessionId: this.credentials!.sessionId, token: this.credentials!.token };
      this.raw(hello);
      this.pingTimer = setInterval(() => {
        if (Date.now() - this.lastFrameAt > STALE_MS) return this.reconnectNow();
        this.raw({ type: 'ping' });
      }, PING_MS);
    };
    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      this.lastFrameAt = Date.now();
      const msg = parseFrame(ev.data) as ServerToRemote | null;
      if (msg) this.onMessage(msg);
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.close();
      this.setLink('offline');
      this.scheduleRetry();
    };
    ws.onerror = () => {
      /* onclose follows */
    };
  }

  private onMessage(msg: ServerToRemote): void {
    switch (msg.type) {
      case 'paired':
        this.pendingPairCode = null;
        this.credentials = { sessionId: msg.sessionId, token: msg.token };
        saveCredentials(this.credentials);
        this.onPaired();
        return;
      case 'auth-failed': {
        const hadCode = this.pendingPairCode !== null;
        this.pendingPairCode = null;
        if (!hadCode && (msg.reason === 'invalid-token' || msg.reason === 'unpaired' || msg.reason === 'bad-request')) {
          this.credentials = null;
          saveCredentials(null);
        }
        this.close();
        this.resetState();
        this.setLink('offline');
        this.onAuthFailed(msg.reason);
        // Keep using stored credentials after a failed attempt with a new code.
        if (this.credentials && hadCode) this.scheduleRetry();
        return;
      }
      case 'snapshot':
        this.attempt = 0;
        this.state = {
          link: 'online',
          synced: true,
          presenterOnline: msg.presenterOnline,
          presentation: msg.state,
          deck: msg.deck,
          images: msg.images,
        };
        break;
      case 'presenter-status':
        this.state.presenterOnline = msg.online;
        break;
      case 'state':
        this.state.presentation = msg.state;
        break;
      case 'deck':
        this.state.deck = msg.deck;
        if (!msg.deck) this.state.images = {};
        break;
      case 'image-ready':
        if (this.state.images[msg.slideId] === msg.version) return;
        this.state.images = { ...this.state.images, [msg.slideId]: msg.version };
        break;
      case 'command-result': {
        const p = this.pending.get(msg.commandId);
        if (!p) return;
        clearTimeout(p.timer);
        this.pending.delete(msg.commandId);
        p.resolve(msg.error ? { ok: msg.ok, error: msg.error } : { ok: msg.ok });
        return;
      }
      case 'pong':
        return;
    }
    this.onChange();
  }

  private scheduleRetry(): void {
    if (this.retryTimer || (!this.credentials && !this.pendingPairCode)) return;
    const delay = Math.min(10_000, 500 * 2 ** this.attempt) * (0.8 + Math.random() * 0.4);
    this.attempt = Math.min(this.attempt + 1, 8);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.open();
    }, delay);
  }

  private close(): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
    const ws = this.ws;
    this.ws = null;
    if (ws && ws.readyState <= WebSocket.OPEN) ws.close(1000);
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.resolve({ ok: false, error: 'Connection lost.' });
    }
    this.pending.clear();
    this.state.synced = false;
  }

  private resetState(): void {
    this.state = { ...this.state, synced: false, presenterOnline: false, presentation: { ...EMPTY_STATE }, deck: null, images: {} };
  }

  private setLink(link: LinkStatus): void {
    if (this.state.link === link) return;
    this.state.link = link;
    this.onChange();
  }

  private raw(msg: RemoteToServer): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }
}
