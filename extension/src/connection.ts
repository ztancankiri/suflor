/** WebSocket link from the extension service worker to the relay server. */
import {
  PROTOCOL_VERSION,
  WS_PATH,
  parseFrame,
  type PresenterToServer,
  type ServerToPresenter,
} from '../../shared/src/protocol.js';
import type { ConnectionStatus } from './messages.js';

export type Welcome = Extract<ServerToPresenter, { type: 'welcome' }>;

export interface ConnectionHooks {
  credentials(): Promise<{ sessionId: string; secret: string } | null>;
  onWelcome(welcome: Welcome): void;
  onMessage(msg: ServerToPresenter): void;
  onStatus(status: ConnectionStatus, error: string | null): void;
}

/** Chrome keeps an extension service worker alive while its WebSocket has traffic at least every 30 s. */
const KEEPALIVE_MS = 20_000;
const MAX_BACKOFF_MS = 30_000;

export function toWebSocketUrl(serverUrl: string): string {
  const u = new URL(serverUrl);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('Server URL must start with http:// or https://');
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  u.pathname = u.pathname.replace(/\/+$/, '') + WS_PATH;
  u.search = '';
  u.hash = '';
  return u.href;
}

export class ServerConnection {
  private ws: WebSocket | null = null;
  private url: string | null = null;
  private attempt = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private keepalive: ReturnType<typeof setInterval> | null = null;
  status: ConnectionStatus = 'disabled';
  error: string | null = null;

  constructor(private readonly hooks: ConnectionHooks) {}

  /** Connects to `serverUrl` (no-op if already connected or connecting there). */
  start(serverUrl: string): void {
    let url: string;
    try {
      url = toWebSocketUrl(serverUrl);
    } catch (err) {
      this.stop();
      this.setStatus('offline', (err as Error).message);
      return;
    }
    if (this.url === url && this.ws && this.ws.readyState <= WebSocket.OPEN) return;
    this.stop();
    this.url = url;
    this.open();
  }

  stop(): void {
    this.url = null;
    this.attempt = 0;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.closeSocket();
    this.setStatus('disabled', null);
  }

  /** Re-checks the link now, e.g. on a keepalive alarm after the worker restarted. */
  ensure(serverUrl: string): void {
    if (!this.ws || this.ws.readyState > WebSocket.OPEN) {
      if (this.retryTimer) clearTimeout(this.retryTimer);
      this.retryTimer = null;
      this.url = null;
    }
    this.start(serverUrl);
  }

  send(msg: PresenterToServer): boolean {
    if (this.status !== 'online' || this.ws?.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(msg));
    return true;
  }

  private open(): void {
    const url = this.url;
    if (!url) return;
    this.setStatus('connecting', this.error);
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch (err) {
      this.setStatus('offline', (err as Error).message);
      return this.scheduleRetry();
    }
    this.ws = ws;

    ws.onopen = async () => {
      const creds = await this.hooks.credentials();
      if (this.ws !== ws) return;
      const hello: PresenterToServer = { type: 'presenter-hello', protocol: PROTOCOL_VERSION, ...(creds ?? {}) };
      ws.send(JSON.stringify(hello));
      this.keepalive = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'ping' } satisfies PresenterToServer));
      }, KEEPALIVE_MS);
    };

    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      const msg = parseFrame(ev.data) as ServerToPresenter | null;
      if (!msg) return;
      if (msg.type === 'welcome') {
        this.attempt = 0;
        this.setStatus('online', null);
        this.hooks.onWelcome(msg);
        return;
      }
      if (msg.type === 'error') console.warn('[slides-remote] server:', msg.message);
      this.hooks.onMessage(msg);
    };

    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.closeSocket();
      if (!this.url) return;
      const reason =
        ev.code === 4001
          ? 'Another browser connected with this session.'
          : ev.code === 4002
            ? 'Server and extension versions do not match.'
            : `Cannot reach the server at ${this.url.replace(/^ws/, 'http').replace(/\/ws$/, '')}.`;
      this.setStatus('offline', reason);
      // A newer connection replaced us: do not fight over the session.
      if (ev.code !== 4001) this.scheduleRetry();
    };

    ws.onerror = () => {
      /* onclose follows with the details */
    };
  }

  private scheduleRetry(): void {
    if (this.retryTimer || !this.url) return;
    const delay = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** this.attempt) * (0.75 + Math.random() * 0.5);
    this.attempt = Math.min(this.attempt + 1, 10);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.open();
    }, delay);
  }

  private closeSocket(): void {
    if (this.keepalive) clearInterval(this.keepalive);
    this.keepalive = null;
    const ws = this.ws;
    this.ws = null;
    if (ws && ws.readyState <= WebSocket.OPEN) {
      try {
        ws.close(1000);
      } catch {
        /* ignore */
      }
    }
  }

  private setStatus(status: ConnectionStatus, error: string | null): void {
    if (this.status === status && this.error === error) return;
    this.status = status;
    this.error = error;
    this.hooks.onStatus(status, error);
  }
}
