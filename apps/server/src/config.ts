import { existsSync, readFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface ServerConfig {
  port: number;
  host: string;
  /** Public base URL of this server as seen from the phone, e.g. https://slides.example.com */
  publicUrl: string | null;
  tls: { cert: Buffer; key: Buffer } | null;
  /** Honour X-Forwarded-For / X-Forwarded-Proto (set when behind a reverse proxy or tunnel). */
  trustProxy: boolean;
  /** Directory with the built PWA. */
  pwaDir: string;
  /** Sessions with no connected clients are forgotten after this long. */
  sessionTtlMs: number;
}

const here = path.dirname(fileURLToPath(import.meta.url));

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const port = Number(env.PORT ?? 8737);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error(`Invalid PORT: ${env.PORT}`);

  let tls: ServerConfig['tls'] = null;
  if (env.TLS_CERT || env.TLS_KEY) {
    if (!env.TLS_CERT || !env.TLS_KEY) throw new Error('Set both TLS_CERT and TLS_KEY (paths to PEM files).');
    tls = { cert: readFileSync(env.TLS_CERT), key: readFileSync(env.TLS_KEY) };
  }

  const publicUrl = env.PUBLIC_URL ? env.PUBLIC_URL.replace(/\/+$/, '') : null;
  if (publicUrl && !/^https?:\/\//.test(publicUrl)) throw new Error('PUBLIC_URL must start with http:// or https://');

  // dist/index.js and src/index.ts both live one level below the package root.
  const defaultPwaDir = path.resolve(here, '../../pwa/dist');
  const pwaDir = path.resolve(env.PWA_DIR ?? defaultPwaDir);

  const ttlHours = Number(env.SESSION_TTL_HOURS ?? 24);

  return {
    port,
    host: env.HOST ?? '0.0.0.0',
    publicUrl,
    tls,
    trustProxy: env.TRUST_PROXY === '1' || env.TRUST_PROXY === 'true',
    pwaDir,
    sessionTtlMs: Math.max(1, ttlHours) * 3600_000,
  };
}

export function pwaBuilt(config: ServerConfig): boolean {
  return existsSync(path.join(config.pwaDir, 'index.html'));
}

/** Private-network IPv4 addresses of this machine, best candidates first. */
export function lanAddresses(): string[] {
  const out: { ip: string; score: number }[] = [];
  for (const [name, list] of Object.entries(networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      let score = 0;
      if (a.address.startsWith('192.168.')) score += 3;
      else if (a.address.startsWith('10.')) score += 2;
      else if (/^172\.(1[6-9]|2\d|3[01])\./.test(a.address)) score += 1;
      // Virtual adapters (WSL, Hyper-V, Docker, VirtualBox, VPNs) are rarely what the phone can reach.
      if (/vethernet|wsl|hyper-v|docker|virtualbox|vmware|vbox|tailscale|zerotier|loopback/i.test(name)) score -= 5;
      out.push({ ip: a.address, score });
    }
  }
  return out.sort((x, y) => y.score - x.score).map((x) => x.ip);
}

export function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '::1' || hostname.startsWith('127.');
}
