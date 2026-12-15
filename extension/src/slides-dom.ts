/**
 * Everything this extension knows about Google Slides' DOM, in one place.
 * Observed on docs.google.com (Dec 2026):
 *  - The editor's "Slideshow" button is #punch-start-presentation-left.
 *  - The running slideshow is a same-origin <iframe class="punch-present-iframe">
 *    in the editor document; it disappears when the slideshow ends.
 *  - Inside it, the slide on screen is an SVG whose first <g id> is the slide's
 *    page object id (e.g. "g2a1b3c4d5e_0_12"); this does not depend on the UI language.
 *  - The editor URL keeps "#slide=id.<objectId>" in sync, during the slideshow too.
 *  - Filmstrip thumbnails contain <g id="filmstrip-slide-<n>-<objectId>">.
 *  - Slideshow keys need a real `keyCode`, so synthetic events must be created
 *    in the page's MAIN world (see page-bridge.ts).
 */

export const SEL = {
  startButton: '#punch-start-presentation-left',
  presentIframe: 'iframe.punch-present-iframe',
  presentedSlide: '.punch-viewer-svgpage-svgcontainer svg g[id]',
  filmstripThumb: '.punch-filmstrip-thumbnail',
  filmstripSlideGroup: 'g[id^="filmstrip-slide-"]',
  titleInput: 'input.docs-title-input',
} as const;

const SLIDE_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

export function presentationIdFromUrl(url: string): string | null {
  const m = /\/presentation\/(?:u\/\d+\/)?d\/([A-Za-z0-9_-]{10,128})/.exec(url);
  return m?.[1] ?? null;
}

/** Google account index ("authuser") when several accounts are signed in. */
export function authUserFromUrl(url: string): string | null {
  try {
    const u = new URL(url);
    const q = u.searchParams.get('authuser');
    if (q && /^[\w.@+-]{1,100}$/.test(q)) return q;
    const m = /\/presentation\/u\/(\d+)\//.exec(u.pathname);
    return m?.[1] ?? null;
  } catch {
    return null;
  }
}

function visiblePresentIframe(doc: Document): HTMLIFrameElement | null {
  const iframe = doc.querySelector<HTMLIFrameElement>(SEL.presentIframe);
  return iframe && (iframe.offsetWidth > 0 || iframe.offsetHeight > 0) ? iframe : null;
}

/**
 * The slideshow is running. Slides creates its frame and then reloads it, so the
 * frame briefly has no document: only the frame itself says whether it runs.
 */
export function slideshowRunning(doc: Document = document): boolean {
  if (visiblePresentIframe(doc)) return true;
  return /\/present\b/.test(doc.location.pathname) && doc.querySelector(SEL.presentedSlide) !== null;
}

/**
 * The document showing the running slideshow, or null if none is running or its
 * frame is between documents. It may show no slide (the black "end" screen).
 */
export function presentationDocument(doc: Document = document): Document | null {
  const iframe = doc.querySelector<HTMLIFrameElement>(SEL.presentIframe);
  if (iframe) {
    if (iframe.offsetWidth === 0 && iframe.offsetHeight === 0) return null; // hidden
    try {
      const inner = iframe.contentDocument;
      if (inner?.body) return inner;
    } catch {
      /* cross-origin: should not happen */
    }
    return null;
  }
  // The standalone ".../present" page renders the viewer in the top document.
  if (/\/present\b/.test(doc.location.pathname) && doc.querySelector(SEL.presentedSlide)) return doc;
  return null;
}

export function presentedSlideId(presentDoc: Document): string | null {
  const id = presentDoc.querySelector(SEL.presentedSlide)?.id ?? null;
  return id && SLIDE_ID_RE.test(id) ? id : null;
}

/** Slide selected in the editor, from "#slide=id.<objectId>" (or "?slide=id.<objectId>"). */
export function urlSlideId(loc: Location = location): string | null {
  const m = /[#?&]slide=id\.([A-Za-z0-9_.:-]{1,128})/.exec(loc.hash + '&' + loc.search);
  return m?.[1] ?? null;
}

/** Slide object ids in filmstrip order (may be incomplete for huge decks). */
export function filmstripSlideIds(doc: Document = document): string[] {
  const ids: string[] = [];
  for (const thumb of doc.querySelectorAll(SEL.filmstripThumb)) {
    const g = thumb.querySelector(SEL.filmstripSlideGroup);
    const m = g && /^filmstrip-slide-\d+-(.+)$/.exec(g.id);
    if (m?.[1] && SLIDE_ID_RE.test(m[1])) ids.push(m[1]);
  }
  return ids;
}

export function deckTitle(doc: Document = document): string {
  const input = doc.querySelector<HTMLInputElement>(SEL.titleInput);
  if (input?.value.trim()) return input.value.trim();
  // "<title> - Google Slides" (localized suffix)
  const t = doc.title;
  const i = t.lastIndexOf(' - ');
  return (i > 0 ? t.slice(0, i) : t).trim();
}
