/**
 * End-to-end tests: start the real server process and talk to it like the
 * extension ("presenter") and the PWA ("remote") do.
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { PROTOCOL_VERSION, slideImagePath, type DeckInfo, type PresentationState } from '../../shared/src/protocol.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = 41000 + Math.floor(Math.random() * 2000);
const BASE = `http://127.0.0.1:${PORT}`;

let server: ChildProcess | null = null;

async function startServer(): Promise<void> {
  const child = spawn(process.execPath, ['--import', 'tsx', path.join(here, '../src/index.ts')], {
    env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', PUBLIC_URL: 'https://remote.example.test' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server = child;
  let out = '';
  child.stderr!.on('data', (d) => process.stderr.write(d));
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`server did not start:\n${out}`)), 20_000);
    child.stdout!.on('data', (d: Buffer) => {
      out += d.toString();
      if (out.includes('listening')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once('exit', (code) => reject(new Error(`server exited with ${code}:\n${out}`)));
  });
}

async function stopServer(): Promise<void> {
  const child = server;
  server = null;
  if (!child || child.exitCode !== null) return;
  child.kill();
  await once(child, 'exit');
}

before(startServer);
after(stopServer);

type Msg = { type: string } & Record<string, any>;

/** A WebSocket client that queues incoming messages so tests can await them in order. */
class Client {
  readonly ws: WebSocket;
  private readonly inbox: Msg[] = [];
  private waiters: { pred: (m: Msg) => boolean; resolve: (m: Msg) => void }[] = [];
  closeCode: number | null = null;
  readonly closed: Promise<number>;

  constructor() {
    this.ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
    this.ws.on('message', (data) => {
      const msg = JSON.parse(String(data)) as Msg;
      const i = this.waiters.findIndex((w) => w.pred(msg));
      if (i >= 0) this.waiters.splice(i, 1)[0]!.resolve(msg);
      else this.inbox.push(msg);
    });
    this.closed = new Promise((resolve) =>
      this.ws.on('close', (code) => {
        this.closeCode = code;
        resolve(code);
      }),
    );
  }

  async open(): Promise<this> {
    if (this.ws.readyState !== WebSocket.OPEN) await once(this.ws, 'open');
    return this;
  }

  send(msg: object): void {
    this.ws.send(JSON.stringify(msg));
  }

  next(type: string, timeoutMs = 3000): Promise<Msg> {
    const pred = (m: Msg) => m.type === type;
    const i = this.inbox.findIndex(pred);
    if (i >= 0) return Promise.resolve(this.inbox.splice(i, 1)[0]!);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out waiting for "${type}"`)), timeoutMs);
      this.waiters.push({
        pred,
        resolve: (m) => {
          clearTimeout(timer);
          resolve(m);
        },
      });
    });
  }

  close(): void {
    this.ws.close();
  }
}

const presenterHello = (creds?: { sessionId: string; secret: string }) => ({
  type: 'presenter-hello',
  protocol: PROTOCOL_VERSION,
  ...creds,
});

const STATE: PresentationState = {
  attached: true,
  presentationId: 'pres_1234567890',
  title: 'Quarterly review',
  presenting: true,
  currentSlideId: 'g_s2',
  deckStatus: 'ready',
  deckError: null,
};
const DECK: DeckInfo = {
  presentationId: 'pres_1234567890',
  title: 'Quarterly review',
  loadedAt: 1,
  slides: [
    { id: 'g_s1', notes: 'Welcome', skipped: false },
    { id: 'g_s2', notes: 'Numbers', skipped: false },
  ],
};

test('pairing, state relay, commands and images', async () => {
  const presenter = await new Client().open();
  presenter.send(presenterHello());
  const welcome = await presenter.next('welcome');
  assert.match(welcome.pairCode, /^\d{6}$/);
  assert.equal(welcome.remoteUrl, 'https://remote.example.test');
  assert.equal(welcome.remotes, 0);

  presenter.send({ type: 'deck', deck: DECK });
  presenter.send({ type: 'state', state: STATE });

  // Wrong code first.
  const wrong = await new Client().open();
  wrong.send({ type: 'remote-hello', protocol: PROTOCOL_VERSION, pairCode: welcome.pairCode === '000000' ? '000001' : '000000' });
  assert.equal((await wrong.next('auth-failed')).reason, 'invalid-code');
  assert.equal(await wrong.closed, 4003);

  // Right code.
  const phone = await new Client().open();
  phone.send({ type: 'remote-hello', protocol: PROTOCOL_VERSION, pairCode: welcome.pairCode });
  const paired = await phone.next('paired');
  assert.equal(paired.sessionId, welcome.sessionId);
  const snapshot = await phone.next('snapshot');
  assert.equal(snapshot.presenterOnline, true);
  assert.deepEqual(snapshot.state, STATE);
  assert.deepEqual(snapshot.deck, DECK);
  assert.equal((await presenter.next('remotes')).count, 1);

  // Live state changes reach the phone.
  presenter.send({ type: 'state', state: { ...STATE, currentSlideId: 'g_s1' } });
  assert.equal((await phone.next('state')).state.currentSlideId, 'g_s1');

  // Invalid state is rejected, not relayed.
  presenter.send({ type: 'state', state: { ...STATE, presenting: 'yes' } });
  assert.equal((await presenter.next('error')).message, 'invalid state');

  // Command round trip: phone -> server -> extension -> server -> phone.
  phone.send({ type: 'command', commandId: 'c1', command: 'next' });
  const cmd = await presenter.next('command');
  assert.equal(cmd.command, 'next');
  assert.notEqual(cmd.commandId, 'c1', 'server uses its own command ids');
  presenter.send({ type: 'command-result', commandId: cmd.commandId, ok: false, error: 'The slideshow is not running.' });
  const result = await phone.next('command-result');
  assert.deepEqual(result, { type: 'command-result', commandId: 'c1', ok: false, error: 'The slideshow is not running.' });

  // Unknown commands are ignored.
  phone.send({ type: 'command', commandId: 'c2', command: 'rm -rf' });

  // Images: upload over WebSocket, download over HTTP with the token.
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
  presenter.send({ type: 'slide-image', presentationId: DECK.presentationId, slideId: 'g_s1', mime: 'image/jpeg', data: jpeg.toString('base64') });
  const ready = await phone.next('image-ready');
  assert.equal(ready.slideId, 'g_s1');

  const url = BASE + slideImagePath(paired.sessionId, 'g_s1', ready.version, paired.token);
  const res = await fetch(url);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/jpeg');
  assert.match(res.headers.get('cache-control') ?? '', /immutable/);
  assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), jpeg);

  assert.equal((await fetch(BASE + slideImagePath(paired.sessionId, 'g_s1', ready.version, 'wrong'))).status, 403);
  assert.equal((await fetch(BASE + slideImagePath(paired.sessionId, 'g_nope', 'x', paired.token))).status, 404);

  // An image for another presentation than the current deck is refused.
  presenter.send({ type: 'slide-image', presentationId: 'other_presentation', slideId: 'g_s2', mime: 'image/jpeg', data: jpeg.toString('base64') });

  // Presenter goes away: phone is told, commands fail fast.
  presenter.close();
  assert.equal((await phone.next('presenter-status')).online, false);
  phone.send({ type: 'command', commandId: 'c3', command: 'prev' });
  const offline = await phone.next('command-result');
  assert.equal(offline.ok, false);
  assert.match(offline.error, /offline/);

  // Presenter reconnects with its credentials: same session, phone gets a fresh snapshot.
  const presenter2 = await new Client().open();
  presenter2.send(presenterHello({ sessionId: welcome.sessionId, secret: welcome.secret }));
  const welcome2 = await presenter2.next('welcome');
  assert.equal(welcome2.sessionId, welcome.sessionId);
  assert.equal(welcome2.pairCode, welcome.pairCode);
  assert.equal(welcome2.imagesPresentationId, DECK.presentationId);
  assert.deepEqual(Object.keys(welcome2.images), ['g_s1']);
  assert.equal((await phone.next('snapshot')).presenterOnline, true);

  // A phone reconnecting with its token is accepted.
  const phone2 = await new Client().open();
  phone2.send({ type: 'remote-hello', protocol: PROTOCOL_VERSION, sessionId: paired.sessionId, token: paired.token });
  assert.equal((await phone2.next('snapshot')).presenterOnline, true);

  // Reset pairing: phones are disconnected, the old token stops working, a new code is issued.
  presenter2.send({ type: 'reset-pairing' });
  const welcome3 = await presenter2.next('welcome');
  assert.notEqual(welcome3.secret, welcome.secret);
  assert.equal((await phone.next('auth-failed')).reason, 'unpaired');
  assert.equal((await phone2.next('auth-failed')).reason, 'unpaired');
  const phone3 = await new Client().open();
  phone3.send({ type: 'remote-hello', protocol: PROTOCOL_VERSION, sessionId: paired.sessionId, token: paired.token });
  assert.equal((await phone3.next('auth-failed')).reason, 'invalid-token');

  presenter2.close();
});

test('phones survive a server restart once the extension reconnects', async () => {
  const presenter = await new Client().open();
  presenter.send(presenterHello());
  const welcome = await presenter.next('welcome');
  const phone = await new Client().open();
  phone.send({ type: 'remote-hello', protocol: PROTOCOL_VERSION, pairCode: welcome.pairCode });
  const paired = await phone.next('paired');

  await stopServer();
  await startServer();

  // The phone comes back first: the server does not know the session yet and holds it.
  const phoneAgain = await new Client().open();
  phoneAgain.send({ type: 'remote-hello', protocol: PROTOCOL_VERSION, sessionId: paired.sessionId, token: paired.token });
  assert.equal((await phoneAgain.next('presenter-status')).online, false);

  // An impostor phone with a forged token for the same session is held too...
  const impostor = await new Client().open();
  impostor.send({ type: 'remote-hello', protocol: PROTOCOL_VERSION, sessionId: paired.sessionId, token: 'forged' });
  await impostor.next('presenter-status');

  // ...until the extension re-creates the session with its stored credentials.
  const presenterAgain = await new Client().open();
  presenterAgain.send(presenterHello({ sessionId: welcome.sessionId, secret: welcome.secret }));
  const w = await presenterAgain.next('welcome');
  assert.equal(w.sessionId, welcome.sessionId);
  assert.equal((await phoneAgain.next('snapshot')).presenterOnline, true);
  assert.equal((await impostor.next('auth-failed')).reason, 'invalid-token');

  // Someone who knows only the session id cannot take over the presenter role.
  const thief = await new Client().open();
  thief.send(presenterHello({ sessionId: welcome.sessionId, secret: 'A'.repeat(43) }));
  const thiefWelcome = await thief.next('welcome');
  assert.notEqual(thiefWelcome.sessionId, welcome.sessionId);

  for (const c of [presenterAgain, phoneAgain, thief]) c.close();
});

test('pairing attempts are rate limited per client', async () => {
  let reason = '';
  for (let i = 0; i < 12; i++) {
    const c = await new Client().open();
    c.send({ type: 'remote-hello', protocol: PROTOCOL_VERSION, pairCode: 'abc' });
    reason = (await c.next('auth-failed')).reason;
  }
  assert.equal(reason, 'rate-limited');
});

test('protocol hygiene', async () => {
  // Version mismatch.
  const old = await new Client().open();
  old.send({ type: 'presenter-hello', protocol: 999 });
  assert.equal((await old.next('error')).type, 'error');
  assert.equal(await old.closed, 4002);

  // Anything but hello first closes the socket.
  const rude = await new Client().open();
  rude.send({ type: 'command', commandId: 'x', command: 'next' });
  assert.equal(await rude.closed, 4000);

  // Health endpoint, unknown API path, PWA fallback.
  const health = (await (await fetch(`${BASE}/api/health`)).json()) as { ok: boolean };
  assert.equal(health.ok, true);
  assert.equal((await fetch(`${BASE}/api/nope`)).status, 404);
  const page = await fetch(`${BASE}/some/deep/link`);
  assert.ok([200, 503].includes(page.status), `unexpected ${page.status}`);
});
