/**
 * Slide images for the phone: fetched from Google Slides' per-slide PNG export
 * (with the browser's Google session), downscaled to JPEG, uploaded to the server.
 * Slides near the one on screen are fetched first.
 */
import { ExportError, fetchExport } from './google-export.js';

export interface SlideImage {
  mime: string;
  /** base64 */
  data: string;
}

const MAX_WIDTH = 1280;
const JPEG_QUALITY = 0.82;
const CONCURRENCY = 2;

export async function fetchSlideImage(presentationId: string, slideId: string, authUser: string | null): Promise<SlideImage> {
  const res = await fetchExport(presentationId, 'png', authUser, {
    params: { pageid: slideId },
    accept: (type) => type.startsWith('image/'),
    timeoutMs: 60_000,
  });
  const bitmap = await createImageBitmap(await res.blob());
  try {
    const scale = Math.min(1, MAX_WIDTH / bitmap.width);
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('no 2d canvas');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, width, height);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bitmap, 0, 0, width, height);
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: JPEG_QUALITY });
    return { mime: 'image/jpeg', data: toBase64(new Uint8Array(await blob.arrayBuffer())) };
  } finally {
    bitmap.close();
  }
}

function toBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

export interface ImageSyncHooks {
  /** Upload one image; return false if it could not be sent (offline). */
  upload(presentationId: string, slideId: string, image: SlideImage): boolean;
  changed(): void;
}

/** Keeps the server's image cache filled for the current deck. */
export class ImageSync {
  private presentationId: string | null = null;
  private authUser: string | null = null;
  private order: string[] = [];
  private readonly cache = new Map<string, SlideImage>();
  private readonly queue = new Set<string>();
  private readonly failures = new Map<string, number>();
  /** Images the server already holds, and for which presentation. */
  private serverHas: { presentationId: string | null; ids: Set<string> } = { presentationId: null, ids: new Set() };
  private focusId: string | null = null;
  private running = 0;
  private generation = 0;
  /** Fetch only while the server link is up (and knows what it already has). */
  private online = false;

  constructor(private readonly hooks: ImageSyncHooks) {}

  get readyCount(): number {
    return this.cache.size;
  }

  /** Sets the deck; `refetch` drops cached images (slides may have been edited). */
  setDeck(presentationId: string, authUser: string | null, slideIds: string[], refetch: boolean): void {
    const sameDeck = presentationId === this.presentationId;
    if (!sameDeck || refetch) {
      this.generation++;
      this.cache.clear();
      this.queue.clear();
      this.failures.clear();
    }
    this.presentationId = presentationId;
    this.authUser = authUser;
    this.order = slideIds;
    for (const id of slideIds) {
      if (!this.cache.has(id) && (refetch || !this.serverHolds(id))) this.queue.add(id);
    }
    for (const id of this.queue) if (!slideIds.includes(id)) this.queue.delete(id);
    this.pump();
  }

  clear(): void {
    this.generation++;
    this.presentationId = null;
    this.order = [];
    this.cache.clear();
    this.queue.clear();
  }

  setOffline(): void {
    this.online = false;
  }

  /** Prioritise slides around this one. */
  focus(slideId: string | null): void {
    this.focusId = slideId;
  }

  /** After (re)connecting: the server tells which images it already holds. */
  onServerImages(presentationId: string | null, slideIds: string[]): void {
    this.serverHas = { presentationId, ids: new Set(slideIds) };
    this.online = true;
    if (!this.presentationId) return;
    for (const id of this.order) {
      if (this.serverHolds(id)) continue;
      const cached = this.cache.get(id);
      if (cached) this.hooks.upload(this.presentationId, id, cached);
      else this.queue.add(id);
    }
    this.pump();
  }

  private serverHolds(slideId: string): boolean {
    return this.serverHas.presentationId === this.presentationId && this.serverHas.ids.has(slideId);
  }

  private next(): string | null {
    if (this.queue.size === 0) return null;
    const focus = this.focusId ? this.order.indexOf(this.focusId) : 0;
    let best: string | null = null;
    let bestScore = Infinity;
    for (const id of this.queue) {
      const i = this.order.indexOf(id);
      // Next slides matter a bit more than previous ones.
      const d = i - Math.max(0, focus);
      const score = d >= 0 ? d : -d + 0.5;
      if (score < bestScore) {
        bestScore = score;
        best = id;
      }
    }
    if (best) this.queue.delete(best);
    return best;
  }

  private pump(): void {
    while (this.online && this.running < CONCURRENCY) {
      const slideId = this.next();
      if (!slideId || !this.presentationId) return;
      const presentationId = this.presentationId;
      const generation = this.generation;
      this.running++;
      fetchSlideImage(presentationId, slideId, this.authUser)
        .then((image) => {
          if (generation !== this.generation) return;
          this.cache.set(slideId, image);
          this.hooks.upload(presentationId, slideId, image);
          this.hooks.changed();
        })
        .catch((err: unknown) => {
          if (generation !== this.generation) return;
          const n = (this.failures.get(slideId) ?? 0) + 1;
          this.failures.set(slideId, n);
          console.warn(`[slides-remote] image ${slideId} failed (${n}x):`, err);
          // Retry later, up to 5 times; back off much longer when Google rate-limits.
          const rateLimited = err instanceof ExportError && err.kind === 'rate-limited';
          if (n < 5) setTimeout(() => {
            if (generation !== this.generation) return;
            this.queue.add(slideId);
            this.pump();
          }, (rateLimited ? 15_000 : 2000) * n);
        })
        .finally(() => {
          this.running--;
          this.pump();
        });
    }
  }
}
