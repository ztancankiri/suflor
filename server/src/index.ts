import http from 'node:http';
import https from 'node:https';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer } from 'ws';
import { MAX_FRAME_BYTES, WS_PATH } from '../../shared/src/protocol.js';
import { isLoopbackHost, lanAddresses, loadConfig, pwaBuilt } from './config.js';
import { createApp } from './http.js';
import { Hub } from './hub.js';
import { SessionManager } from './sessions.js';

const config = loadConfig();
const log = (message: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${message}`);

const sessions = new SessionManager();
const app = createApp(config, sessions);
const server = config.tls ? https.createServer({ cert: config.tls.cert, key: config.tls.key }, app) : http.createServer(app);
const scheme = config.tls ? 'https' : 'http';

function clientIp(req: IncomingMessage): string {
  if (config.trustProxy) {
    const fwd = req.headers['x-forwarded-for'];
    const first = (Array.isArray(fwd) ? fwd[0] : fwd)?.split(',')[0]?.trim();
    if (first) return first;
  }
  return req.socket.remoteAddress ?? 'unknown';
}

/** The URL a phone should open: PUBLIC_URL, else how the extension reached us (LAN IP if that was localhost). */
function remoteUrlFor(req: IncomingMessage): string {
  if (config.publicUrl) return config.publicUrl;
  const host = req.headers.host ?? `localhost:${config.port}`;
  const hostname = host.replace(/:\d+$/, '').replace(/^\[(.*)\]$/, '$1');
  const forwardedProto = config.trustProxy ? String(req.headers['x-forwarded-proto'] ?? '').split(',')[0] : '';
  const proto = forwardedProto === 'https' || forwardedProto === 'http' ? forwardedProto : scheme;
  if (isLoopbackHost(hostname)) {
    const ip = lanAddresses()[0];
    if (ip) return `${proto}://${ip}:${config.port}`;
  }
  return `${proto}://${host}`;
}

const hub = new Hub(sessions, { remoteUrlFor, clientIp, log });
const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES });
wss.on('connection', (ws, req) => hub.handleConnection(ws, req));

server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
  const pathname = new URL(req.url ?? '/', 'http://x').pathname;
  if (pathname !== WS_PATH) {
    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});

const heartbeat = setInterval(() => hub.heartbeat(), 25_000);
const sweeper = setInterval(() => {
  const removed = sessions.sweep(config.sessionTtlMs);
  hub.pairingLimiter.prune();
  if (removed) log(`forgot ${removed} idle session(s)`);
}, 10 * 60_000);

server.listen(config.port, config.host, () => {
  const lines = [`Slides Remote server listening on ${scheme}://${config.host}:${config.port}`];
  lines.push(`  Extension "Server URL":  ${scheme}://localhost:${config.port}`);
  const urls = config.publicUrl ? [config.publicUrl] : lanAddresses().map((ip) => `${scheme}://${ip}:${config.port}`);
  for (const url of urls) lines.push(`  Phone app:               ${url}`);
  if (!pwaBuilt(config)) lines.push(`  ! Phone app not built yet: run "npm run build" (looked in ${config.pwaDir})`);
  if (!config.tls && !config.publicUrl) {
    lines.push('  i Installing the app on a phone needs HTTPS; see README "HTTPS for the phone".');
  }
  console.log(lines.join('\n'));
});

function shutdown(): void {
  clearInterval(heartbeat);
  clearInterval(sweeper);
  for (const ws of wss.clients) ws.close(1001, 'server shutting down');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
