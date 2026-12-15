import type { DeckInfo, DeckStatus, PresentationState, SlideInfo } from '../../shared/src/protocol.js';

/** Google Slides object ids ("p", "g2a1b3c4d5e_0_12", "SLIDES_API123_0", ...). */
export const SLIDE_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
export const PRESENTATION_ID_RE = /^[A-Za-z0-9_-]{10,128}$/;
export const SESSION_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
export const PAIR_CODE_RE = /^\d{6}$/;

const MAX_SLIDES = 2000;
const MAX_NOTES_CHARS = 100_000;
const MAX_TITLE_CHARS = 500;
const DECK_STATUSES: readonly DeckStatus[] = ['idle', 'loading', 'ready', 'error'];

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const strOrNull = (v: unknown, max: number): string | null | undefined =>
  v === null ? null : typeof v === 'string' && v.length <= max ? v : undefined;

export function asState(v: unknown): PresentationState | null {
  if (!isObj(v)) return null;
  const presentationId = strOrNull(v.presentationId, 128);
  const title = strOrNull(v.title, MAX_TITLE_CHARS);
  const currentSlideId = strOrNull(v.currentSlideId, 128);
  const deckError = strOrNull(v.deckError, 1000);
  if (
    typeof v.attached !== 'boolean' ||
    typeof v.presenting !== 'boolean' ||
    presentationId === undefined ||
    title === undefined ||
    currentSlideId === undefined ||
    deckError === undefined ||
    !DECK_STATUSES.includes(v.deckStatus as DeckStatus)
  ) {
    return null;
  }
  if (presentationId !== null && !PRESENTATION_ID_RE.test(presentationId)) return null;
  if (currentSlideId !== null && !SLIDE_ID_RE.test(currentSlideId)) return null;
  return {
    attached: v.attached,
    presentationId,
    title,
    presenting: v.presenting,
    currentSlideId,
    deckStatus: v.deckStatus as DeckStatus,
    deckError,
  };
}

export function asDeck(v: unknown): DeckInfo | null | undefined {
  if (v === null) return null;
  if (!isObj(v)) return undefined;
  if (typeof v.presentationId !== 'string' || !PRESENTATION_ID_RE.test(v.presentationId)) return undefined;
  if (typeof v.title !== 'string' || v.title.length > MAX_TITLE_CHARS) return undefined;
  if (typeof v.loadedAt !== 'number' || !Number.isFinite(v.loadedAt)) return undefined;
  if (!Array.isArray(v.slides) || v.slides.length > MAX_SLIDES) return undefined;
  const slides: SlideInfo[] = [];
  for (const s of v.slides) {
    if (!isObj(s)) return undefined;
    if (typeof s.id !== 'string' || !SLIDE_ID_RE.test(s.id)) return undefined;
    if (typeof s.notes !== 'string' || s.notes.length > MAX_NOTES_CHARS) return undefined;
    if (typeof s.skipped !== 'boolean') return undefined;
    slides.push({ id: s.id, notes: s.notes, skipped: s.skipped });
  }
  return { presentationId: v.presentationId, title: v.title, slides, loadedAt: v.loadedAt };
}

export const ALLOWED_IMAGE_MIME = new Set(['image/jpeg', 'image/png', 'image/webp']);
