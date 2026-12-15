import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { WebSocket, type RawData } from 'ws';
import {
  PROTOCOL_VERSION,
  isRemoteCommand,
  parseFrame,
  type AuthFailure,
  type ServerToPresenter,
  type ServerToRemote,
} from '../../shared/src/protocol.js';
import { RateLimiter } from './rate-limit.js';
import type { Session, SessionManager } from './sessions.js';
import {
  ALLOWED_IMAGE_MIME,
  PAIR_CODE_RE,
  PRESENTATION_ID_RE,
  SESSION_ID_RE,
  SLIDE_ID_RE,
  asDeck,
  asState,
} from './validate.js';

type Role =
  | { kind: 'unknown' }
  | { kind: 'presenter'; session: Session }
  | { kind: 'remote'; session: Session }
  /** A remote that knows a session id the server has not seen yet (server restarted). */
  | { kind: 'waiting'; sessionId: string; token: string };

interface PendingCommand {
  session: Session;
  remote: WebSocket;
  clientCommandId: string;
  timer: NodeJS.Timeout;
}

export interface HubOptions {
  remoteUrlFor(req: IncomingMessage): string;
  clientIp(req: IncomingMessage): string;
  log(message: string): void;
}

const HELLO_TIMEOUT_MS = 10_000;
const COMMAND_TIMEOUT_MS = 10_000;
const MAX_IMAGE_BYTES = 3 * 1024 * 1024;

// Application close codes (4000-4999).
export const CLOSE = {
  protocol: 4000,
  replaced: 4001,
  version: 4002,
  auth: 4003,
} as const;

export class Hub {
  private readonly roles = new Map<WebSocket, Role>();
  private readonly alive = new WeakMap<WebSocket, boolean>();
  /** Phone-facing URL, derived from how each presenter reached the server. */
  private readonly remoteUrls = new WeakMap<WebSocket, string>();
  private readonly waiting = new Map<string, Set<WebSocket>>();
  private readonly pending = new Map<string, PendingCommand>();
  /** Failed pairing attempts per IP: 6-digit codes must not be brute-forceable. */
  readonly pairingLimiter = new RateLimiter(10, 5 * 60_000);

  constructor(
    private readonly sessions: SessionManager,
    private readonly opts: HubOptions,
  ) {}

  get connectionCount(): number {
    return this.roles.size;
  }

  handleConnection(ws: WebSocket, req: IncomingMessage): void {
    this.roles.set(ws, { kind: 'unknown' });
    this.alive.set(ws, true);
    const helloTimer = setTimeout(() => {
      if (this.roles.get(ws)?.kind === 'unknown') ws.close(CLOSE.protocol, 'hello timeout');
    }, HELLO_TIMEOUT_MS);

    ws.on('pong', () => this.alive.set(ws, true));
    ws.on('message', (data: RawData, isBinary: boolean) => {
      this.alive.set(ws, true);
      if (isBinary) return ws.close(CLOSE.protocol, 'binary frames are not supported');
      const msg = parseFrame(rawToString(data));
      if (!msg) return;
      try {
        this.onMessage(ws, req, msg);
      } catch (err) {
        this.opts.log(`message handling failed: ${(err as Error).stack ?? err}`);
      }
    });
    ws.on('close', () => {
      clearTimeout(helloTimer);
      this.onClose(ws);
    });
    ws.on('error', () => {
      /* 'close' follows */
    });
  }

  /** Call periodically: drops sockets that stopped answering pings. */
  heartbeat(): void {
    for (const ws of this.roles.keys()) {
      if (this.alive.get(ws) === false) {
        ws.terminate();
        continue;
      }
      this.alive.set(ws, false);
      try {
        ws.ping();
      } catch {
        /* closing */
      }
    }
  }

  // -------------------------------------------------------------------------

  private onMessage(ws: WebSocket, req: IncomingMessage, msg: { type: string } & Record<string, unknown>): void {
    const role = this.roles.get(ws);
    if (!role) return;
    if (msg.type === 'ping') return send(ws, { type: 'pong' });

    switch (role.kind) {
      case 'unknown':
        if (msg.type === 'presenter-hello') return this.onPresenterHello(ws, req, msg);
        if (msg.type === 'remote-hello') return this.onRemoteHello(ws, req, msg);
        return ws.close(CLOSE.protocol, 'expected hello');
      case 'presenter':
        return this.onPresenterMessage(ws, role.session, msg);
      case 'remote':
        return this.onRemoteMessage(ws, role.session, msg);
      case 'waiting':
        return; // nothing but ping until the presenter is back
    }
  }

  private onPresenterHello(ws: WebSocket, req: IncomingMessage, msg: Record<string, unknown>): void {
    if (msg.protocol !== PROTOCOL_VERSION) {
      send(ws, { type: 'error', message: `Protocol mismatch: server speaks v${PROTOCOL_VERSION}. Update the extension.` });
      return ws.close(CLOSE.version, 'protocol version');
    }
    const session = this.sessions.createOrResume(str(msg.sessionId), str(msg.secret));
    const previous = session.presenter;
    if (previous && previous !== ws) {
      // Another browser window/profile reconnecting with the same session: newest wins.
      this.roles.set(previous, { kind: 'unknown' });
      previous.close(CLOSE.replaced, 'replaced by a newer connection');
    }
    session.presenter = ws;
    session.lastSeen = Date.now();
    this.roles.set(ws, { kind: 'presenter', session });
    this.remoteUrls.set(ws, this.opts.remoteUrlFor(req));
    this.sendWelcome(ws, session);
    this.opts.log(`presenter online  session=${short(session.id)} remotes=${session.remotes.size}`);

    for (const remote of session.remotes) this.sendSnapshot(remote, session);
    this.resolveWaiting(session);
  }

  private onRemoteHello(ws: WebSocket, req: IncomingMessage, msg: Record<string, unknown>): void {
    if (msg.protocol !== PROTOCOL_VERSION) {
      this.authFail(ws, 'bad-request');
      return;
    }
    const ip = this.opts.clientIp(req);
    const pairCode = str(msg.pairCode);
    if (pairCode !== undefined) {
      if (!this.pairingLimiter.allowed(ip)) return this.authFail(ws, 'rate-limited');
      const session = PAIR_CODE_RE.test(pairCode) ? this.sessions.byPairCode(pairCode) : undefined;
      if (!session) {
        this.pairingLimiter.hit(ip);
        return this.authFail(ws, 'invalid-code');
      }
      send(ws, { type: 'paired', sessionId: session.id, token: session.remoteToken });
      this.opts.log(`remote paired     session=${short(session.id)} ip=${ip}`);
      return this.attachRemote(ws, session);
    }

    const sessionId = str(msg.sessionId);
    const token = str(msg.token);
    if (!sessionId || !token || !SESSION_ID_RE.test(sessionId) || token.length > 128) {
      return this.authFail(ws, 'bad-request');
    }
    const session = this.sessions.get(sessionId);
    if (session) {
      if (!session.checkRemoteToken(token)) return this.authFail(ws, 'invalid-token');
      return this.attachRemote(ws, session);
    }
    // Unknown session: most likely the server restarted. Hold the socket until the
    // presenter reconnects and re-creates the session, then check the token.
    this.roles.set(ws, { kind: 'waiting', sessionId, token });
    let set = this.waiting.get(sessionId);
    if (!set) this.waiting.set(sessionId, (set = new Set()));
    set.add(ws);
    send(ws, { type: 'presenter-status', online: false });
  }

  private onPresenterMessage(ws: WebSocket, session: Session, msg: Record<string, unknown>): void {
    session.lastSeen = Date.now();
    switch (msg.type) {
      case 'state': {
        const state = asState(msg.state);
        if (!state) return send(ws, { type: 'error', message: 'invalid state' });
        session.state = state;
        return this.broadcast(session, { type: 'state', state });
      }
      case 'deck': {
        const deck = asDeck(msg.deck);
        if (deck === undefined) return send(ws, { type: 'error', message: 'invalid deck' });
        session.setDeck(deck);
        return this.broadcast(session, { type: 'deck', deck });
      }
      case 'slide-image': {
        const { presentationId, slideId, mime, data } = msg;
        if (
          typeof presentationId !== 'string' ||
          !PRESENTATION_ID_RE.test(presentationId) ||
          typeof slideId !== 'string' ||
          !SLIDE_ID_RE.test(slideId) ||
          typeof mime !== 'string' ||
          !ALLOWED_IMAGE_MIME.has(mime) ||
          typeof data !== 'string'
        ) {
          return send(ws, { type: 'error', message: 'invalid slide-image' });
        }
        const bytes = Buffer.from(data, 'base64');
        if (bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES) {
          return send(ws, { type: 'error', message: 'slide image too large or empty' });
        }
        const version = session.putImage(presentationId, slideId, mime, bytes);
        if (version) this.broadcast(session, { type: 'image-ready', slideId, version });
        return;
      }
      case 'command-result': {
        const commandId = str(msg.commandId);
        const p = commandId ? this.pending.get(commandId) : undefined;
        if (!p || p.session !== session) return;
        clearTimeout(p.timer);
        this.pending.delete(commandId!);
        const error = typeof msg.error === 'string' ? msg.error.slice(0, 500) : undefined;
        return send(p.remote, { type: 'command-result', commandId: p.clientCommandId, ok: msg.ok === true, ...(error ? { error } : {}) });
      }
      case 'reset-pairing': {
        this.sessions.resetPairing(session);
        for (const remote of session.remotes) {
          this.roles.set(remote, { kind: 'unknown' });
          send(remote, { type: 'auth-failed', reason: 'unpaired' });
          remote.close(CLOSE.auth, 'unpaired');
        }
        session.remotes.clear();
        this.opts.log(`pairing reset     session=${short(session.id)}`);
        return this.sendWelcome(ws, session);
      }
    }
  }

  private onRemoteMessage(ws: WebSocket, session: Session, msg: Record<string, unknown>): void {
    session.lastSeen = Date.now();
    if (msg.type !== 'command') return;
    const clientCommandId = str(msg.commandId);
    if (!clientCommandId || clientCommandId.length > 64 || !isRemoteCommand(msg.command)) return;
    const presenter = session.presenter;
    if (!presenter) {
      return send(ws, {
        type: 'command-result',
        commandId: clientCommandId,
        ok: false,
        error: 'The Chrome extension is offline.',
      });
    }
    const commandId = randomUUID();
    const timer = setTimeout(() => {
      this.pending.delete(commandId);
      send(ws, { type: 'command-result', commandId: clientCommandId, ok: false, error: 'No answer from the browser.' });
    }, COMMAND_TIMEOUT_MS);
    this.pending.set(commandId, { session, remote: ws, clientCommandId, timer });
    send(presenter, { type: 'command', commandId, command: msg.command });
  }

  private onClose(ws: WebSocket): void {
    const role = this.roles.get(ws);
    this.roles.delete(ws);
    if (!role) return;
    switch (role.kind) {
      case 'presenter': {
        const { session } = role;
        if (session.presenter !== ws) return;
        session.presenter = null;
        session.lastSeen = Date.now();
        this.broadcast(session, { type: 'presenter-status', online: false });
        for (const [id, p] of this.pending) {
          if (p.session !== session) continue;
          clearTimeout(p.timer);
          this.pending.delete(id);
          send(p.remote, { type: 'command-result', commandId: p.clientCommandId, ok: false, error: 'The Chrome extension disconnected.' });
        }
        this.opts.log(`presenter offline session=${short(session.id)}`);
        return;
      }
      case 'remote': {
        const { session } = role;
        session.remotes.delete(ws);
        session.lastSeen = Date.now();
        for (const [id, p] of this.pending) {
          if (p.remote === ws) {
            clearTimeout(p.timer);
            this.pending.delete(id);
          }
        }
        if (session.presenter) send(session.presenter, { type: 'remotes', count: session.remotes.size });
        return;
      }
      case 'waiting':
        this.waiting.get(role.sessionId)?.delete(ws);
        if (this.waiting.get(role.sessionId)?.size === 0) this.waiting.delete(role.sessionId);
        return;
    }
  }

  // -------------------------------------------------------------------------

  private attachRemote(ws: WebSocket, session: Session): void {
    this.roles.set(ws, { kind: 'remote', session });
    session.remotes.add(ws);
    session.lastSeen = Date.now();
    this.sendSnapshot(ws, session);
    if (session.presenter) send(session.presenter, { type: 'remotes', count: session.remotes.size });
  }

  private resolveWaiting(session: Session): void {
    const set = this.waiting.get(session.id);
    if (!set) return;
    this.waiting.delete(session.id);
    for (const ws of set) {
      const role = this.roles.get(ws);
      if (role?.kind !== 'waiting') continue;
      if (session.checkRemoteToken(role.token)) this.attachRemote(ws, session);
      else this.authFail(ws, 'invalid-token');
    }
  }

  private authFail(ws: WebSocket, reason: AuthFailure): void {
    send(ws, { type: 'auth-failed', reason });
    ws.close(CLOSE.auth, reason);
  }

  private sendWelcome(ws: WebSocket, session: Session): void {
    send(ws, {
      type: 'welcome',
      sessionId: session.id,
      secret: session.secret,
      pairCode: session.pairCode,
      remoteUrl: this.remoteUrls.get(ws) ?? '',
      remotes: session.remotes.size,
      imagesPresentationId: session.imagesPresentationId,
      images: session.imageVersions(),
    });
  }

  private sendSnapshot(ws: WebSocket, session: Session): void {
    send(ws, {
      type: 'snapshot',
      presenterOnline: session.presenterOnline,
      state: session.state,
      deck: session.deck,
      images: session.imageVersions(),
    });
  }

  private broadcast(session: Session, msg: ServerToRemote): void {
    const frame = JSON.stringify(msg);
    for (const remote of session.remotes) if (remote.readyState === WebSocket.OPEN) remote.send(frame);
  }
}

function send(ws: WebSocket, msg: ServerToPresenter | ServerToRemote): void {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

function short(id: string): string {
  return id.slice(0, 6);
}

function rawToString(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  return data.toString('utf8');
}
