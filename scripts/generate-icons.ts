/**
 * Renders the app icon (a slide and a round "next" button on an indigo tile) to PNG at
 * every size the extension and the PWA need. Dependency-free: shapes are drawn
 * as signed-distance fields with 4x4 supersampling, encoded with node:zlib.
 *
 *   npm run icons
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { deflateSync } from 'node:zlib';

type RGBA = [number, number, number, number];

const TOP: RGBA = [124, 136, 255, 255];
const BOTTOM: RGBA = [74, 84, 230, 255];
const WHITE: RGBA = [255, 255, 255, 255];
const MARK: RGBA = [79, 93, 240, 255];
const LINE: RGBA = [184, 190, 255, 255];
const AMBER: RGBA = [255, 196, 77, 255];
const INK: RGBA = [38, 32, 78, 255];

/** Signed distance to a rounded box centred at (cx, cy) with half-size (hx, hy). */
function roundedBox(x: number, y: number, cx: number, cy: number, hx: number, hy: number, r: number): number {
  const qx = Math.abs(x - cx) - hx + r;
  const qy = Math.abs(y - cy) - hy + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

/** Signed distance to a triangle (negative inside). */
function triangle(x: number, y: number, pts: [number, number][]): number {
  let d = Infinity;
  let pos = 0;
  let neg = 0;
  for (let i = 0; i < 3; i++) {
    const [ax, ay] = pts[i]!;
    const [bx, by] = pts[(i + 1) % 3]!;
    const ex = bx - ax;
    const ey = by - ay;
    const t = Math.max(0, Math.min(1, ((x - ax) * ex + (y - ay) * ey) / (ex * ex + ey * ey)));
    d = Math.min(d, Math.hypot(x - ax - ex * t, y - ay - ey * t));
    const cross = ex * (y - ay) - ey * (x - ax);
    if (cross > 0) pos++;
    else if (cross < 0) neg++;
  }
  // Inside when the point is on the same side of all edges (either winding order).
  return pos === 0 || neg === 0 ? -d : d;
}

function over(dst: RGBA, src: RGBA, a: number): RGBA {
  const sa = (src[3] / 255) * a;
  const da = dst[3] / 255;
  const oa = sa + da * (1 - sa);
  if (oa === 0) return [0, 0, 0, 0];
  const c = (i: number) => (src[i]! * sa + dst[i]! * da * (1 - sa)) / oa;
  return [c(0), c(1), c(2), oa * 255];
}

/** Colour of the icon at unit coordinates (0..1): a slide, and a round "next" button over its corner. */
function sample(u: number, v: number, maskable: boolean): RGBA {
  const tile = maskable ? -1 : roundedBox(u, v, 0.5, 0.5, 0.5, 0.5, 0.22);
  if (tile > 0) return [0, 0, 0, 0];
  const background = [0, 1, 2, 3].map((i) => TOP[i]! + (BOTTOM[i]! - TOP[i]!) * v) as RGBA;
  let px = background;
  // Maskable icons keep the glyph inside the 80% safe zone.
  const k = maskable ? 0.74 : 1;
  const m = (c: number) => 0.5 + (c - 0.5) * k;
  const len = (d: number) => d * k;
  const aa = (d: number) => (d <= 0 ? 1 : 0);

  px = over(px, WHITE, aa(roundedBox(u, v, m(0.45), m(0.43), len(0.31), len(0.22), len(0.05))));
  px = over(px, MARK, aa(roundedBox(u, v, m(0.36), m(0.34), len(0.13), len(0.035), len(0.035))));
  px = over(px, LINE, aa(roundedBox(u, v, m(0.33), m(0.45), len(0.1), len(0.028), len(0.028))));
  px = over(px, LINE, aa(roundedBox(u, v, m(0.31), m(0.535), len(0.08), len(0.028), len(0.028))));

  const cx = m(0.7);
  const cy = m(0.66);
  const r = Math.hypot(u - cx, v - cy);
  if (r <= len(0.19)) px = background; // gap ring around the button
  px = over(px, AMBER, aa(r - len(0.155)));
  const tri = triangle(u, v, [
    [cx - len(0.045), cy - len(0.07)],
    [cx - len(0.045), cy + len(0.07)],
    [cx + len(0.07), cy],
  ]);
  px = over(px, INK, aa(tri));
  return px;
}

function render(size: number, maskable: boolean): Buffer {
  const SS = 4;
  const rgba = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const acc = [0, 0, 0, 0];
      for (let j = 0; j < SS; j++) {
        for (let i = 0; i < SS; i++) {
          const p = sample((x + (i + 0.5) / SS) / size, (y + (j + 0.5) / SS) / size, maskable);
          const a = p[3] / 255;
          acc[0]! += p[0] * a;
          acc[1]! += p[1] * a;
          acc[2]! += p[2] * a;
          acc[3]! += a;
        }
      }
      const o = (y * size + x) * 4;
      const a = acc[3]!;
      rgba[o] = a ? Math.round(acc[0]! / a) : 0;
      rgba[o + 1] = a ? Math.round(acc[1]! / a) : 0;
      rgba[o + 2] = a ? Math.round(acc[2]! / a) : 0;
      rgba[o + 3] = Math.round((a / (SS * SS)) * 255);
    }
  }
  return encodePng(size, size, rgba);
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function encodePng(w: number, h: number, rgba: Buffer): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const root = path.resolve(import.meta.dirname, '..');
const targets: { file: string; size: number; maskable?: boolean }[] = [
  ...[16, 32, 48, 128].map((size) => ({ file: `apps/extension/static/icons/icon-${size}.png`, size })),
  { file: 'apps/pwa/public/icons/icon-192.png', size: 192 },
  { file: 'apps/pwa/public/icons/icon-512.png', size: 512 },
  { file: 'apps/pwa/public/icons/icon-maskable-512.png', size: 512, maskable: true },
  // iOS draws its own rounded corners and ignores transparency: use the full-bleed variant.
  { file: 'apps/pwa/public/icons/apple-touch-icon.png', size: 180, maskable: true },
];
for (const t of targets) {
  const out = path.join(root, t.file);
  mkdirSync(path.dirname(out), { recursive: true });
  writeFileSync(out, render(t.size, t.maskable ?? false));
  console.log(`wrote ${t.file}`);
}
