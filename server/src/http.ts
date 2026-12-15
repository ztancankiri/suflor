import path from 'node:path';
import express, { type Request, type Response } from 'express';
import { PROTOCOL_VERSION } from '../../shared/src/protocol.js';
import { pwaBuilt, type ServerConfig } from './config.js';
import type { SessionManager } from './sessions.js';
import { SESSION_ID_RE, SLIDE_ID_RE } from './validate.js';

const PWA_CSP = [
  "default-src 'self'",
  "img-src 'self' data: blob:",
  "connect-src 'self' ws: wss:",
  "style-src 'self'",
  "script-src 'self'",
  "manifest-src 'self'",
  "worker-src 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'none'",
].join('; ');

export function createApp(config: ServerConfig, sessions: SessionManager): express.Express {
  const app = express();
  app.disable('x-powered-by');
  if (config.trustProxy) app.set('trust proxy', true);

  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    // Image URLs carry the remote token: never leak them through Referer.
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, protocol: PROTOCOL_VERSION, sessions: sessions.size });
  });

  app.get('/api/sessions/:sessionId/slides/:slideId/image', (req: Request, res: Response) => {
    const sessionId = String(req.params.sessionId);
    const slideId = String(req.params.slideId);
    const token = typeof req.query.t === 'string' ? req.query.t : '';
    const version = typeof req.query.v === 'string' ? req.query.v : '';
    res.setHeader('Cache-Control', 'no-store');
    if (!SESSION_ID_RE.test(sessionId) || !SLIDE_ID_RE.test(slideId)) return void res.sendStatus(400);
    const session = sessions.get(sessionId);
    if (!session || !session.checkRemoteToken(token)) return void res.sendStatus(403);
    const image = session.images.get(slideId);
    if (!image) return void res.sendStatus(404);
    // Versioned URLs are content-addressed, so the phone can cache them forever.
    res.setHeader('Cache-Control', version === image.version ? 'private, max-age=31536000, immutable' : 'private, no-cache');
    res.setHeader('ETag', `"${image.version}"`);
    if (req.headers['if-none-match'] === `"${image.version}"`) return void res.sendStatus(304);
    res.type(image.mime).send(image.data);
  });

  app.use('/api', (_req, res) => void res.sendStatus(404));

  // --- PWA --------------------------------------------------------------------
  app.use(
    express.static(config.pwaDir, {
      index: false,
      setHeaders(res, filePath) {
        const name = path.basename(filePath);
        if (filePath.includes(`${path.sep}assets${path.sep}`)) {
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        } else {
          // sw.js, manifest and icons must revalidate so updates roll out.
          res.setHeader('Cache-Control', 'no-cache');
        }
        if (name === 'sw.js') res.setHeader('Service-Worker-Allowed', '/');
        if (name.endsWith('.webmanifest')) res.type('application/manifest+json');
      },
    }),
  );

  app.use((req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return void res.sendStatus(404);
    if (!pwaBuilt(config)) {
      res
        .status(503)
        .type('text/plain')
        .send(`The phone app is not built yet. Run "npm run build" in the project folder.\n(expected ${config.pwaDir})`);
      return;
    }
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Content-Security-Policy', PWA_CSP);
    res.sendFile(path.join(config.pwaDir, 'index.html'));
  });

  return app;
}
