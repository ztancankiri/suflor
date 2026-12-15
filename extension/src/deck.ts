/**
 * Reads a deck's slide list and speaker notes from Google Slides' own PPTX
 * export (the "File > Download > PowerPoint" URL), using the browser's Google
 * session: no Google Cloud project or OAuth setup is needed.
 *
 * Google's exporter names every notes shape "Google Shape;<n>;<slideObjectId>:notes",
 * which maps each PPTX slide back to its Slides page object id.
 */
import { strFromU8, unzipSync } from 'fflate';
import type { DeckInfo, SlideInfo } from '../../shared/src/protocol.js';

export function exportUrl(
  presentationId: string,
  format: 'pptx' | 'png',
  authUser: string | null,
  params: Record<string, string> = {},
): string {
  const url = new URL(`https://docs.google.com/presentation/d/${encodeURIComponent(presentationId)}/export/${format}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  if (authUser) url.searchParams.set('authuser', authUser);
  return url.href;
}

export async function fetchDeck(
  presentationId: string,
  title: string,
  authUser: string | null,
  fallbackIds: string[],
): Promise<DeckInfo> {
  let res: Response;
  try {
    res = await fetch(exportUrl(presentationId, 'pptx', authUser), { credentials: 'include' });
  } catch (err) {
    throw new Error(`Could not reach Google Slides: ${(err as Error).message}`);
  }
  const type = res.headers.get('content-type') ?? '';
  if (!res.ok || type.includes('text/html')) {
    throw new Error(
      res.status === 401 || res.status === 403 || type.includes('text/html')
        ? 'Google refused the export. Check that you are signed in and allowed to download this presentation.'
        : `Google Slides export failed (HTTP ${res.status}).`,
    );
  }
  const zip = new Uint8Array(await res.arrayBuffer());
  return parsePptx(zip, { presentationId, title, fallbackIds });
}

const WANTED = /^ppt\/(presentation\.xml|_rels\/presentation\.xml\.rels|slides\/slide\d+\.xml|slides\/_rels\/slide\d+\.xml\.rels|notesSlides\/notesSlide\d+\.xml)$/;

export function parsePptx(
  zip: Uint8Array,
  meta: { presentationId: string; title: string; fallbackIds?: string[]; now?: number },
): DeckInfo {
  // Only the XML parts are inflated; images and media are skipped.
  const files = unzipSync(zip, { filter: (f) => WANTED.test(f.name) });
  const text = (name: string): string | null => {
    const bytes = files[name];
    return bytes ? strFromU8(bytes) : null;
  };

  const presentation = text('ppt/presentation.xml');
  const presRels = text('ppt/_rels/presentation.xml.rels');
  if (!presentation || !presRels) throw new Error('The export is not a valid PowerPoint file.');

  const rels = parseRels(presRels, 'ppt/');
  const order = [...presentation.matchAll(/<p:sldId\b[^>]*>/g)]
    .map((m) => attr(m[0], 'r:id'))
    .filter((id): id is string => id !== null);

  const fallback = meta.fallbackIds ?? [];
  const slides: SlideInfo[] = [];
  order.forEach((rid, index) => {
    const slidePath = rels.get(rid)?.target;
    if (!slidePath) return;
    const slideXml = text(slidePath) ?? '';
    const skipped = /<p:sld\b[^>]*\sshow="(?:0|false)"/.test(slideXml);

    const slideRelsXml = text(relsPathFor(slidePath));
    const notesPath = slideRelsXml
      ? [...parseRels(slideRelsXml, dirOf(slidePath)).values()].find((r) => r.type.endsWith('/notesSlide'))?.target
      : undefined;
    const notesXml = notesPath ? text(notesPath) : null;

    const id = (notesXml && slideIdFromNotes(notesXml)) || fallback[index] || `slide-${index + 1}`;
    slides.push({ id, notes: notesXml ? extractNotes(notesXml) : '', skipped });
  });

  return { presentationId: meta.presentationId, title: meta.title, slides, loadedAt: meta.now ?? Date.now() };
}

export function slideIdFromNotes(notesXml: string): string | null {
  const m = /name="Google Shape;\d+;([^"]+?):notes"/.exec(notesXml);
  return m?.[1] ? decodeXml(m[1]) : null;
}

/** Plain text of the notes body placeholder; bullets become "• ", indented by level. */
export function extractNotes(notesXml: string): string {
  const out: string[] = [];
  for (const sp of notesXml.match(/<p:sp\b[^>]*>[\s\S]*?<\/p:sp>/g) ?? []) {
    if (!/<p:ph\b[^>]*\btype="body"/.test(sp)) continue;
    const body = /<p:txBody\b[^>]*>([\s\S]*?)<\/p:txBody>/.exec(sp)?.[1] ?? '';
    for (const p of body.matchAll(/<a:p(?:\s[^>]*)?(?:\/>|>([\s\S]*?)<\/a:p>)/g)) {
      const inner = p[1] ?? '';
      const pPr = /<a:pPr\b[^>]*?(?:\/>|>[\s\S]*?<\/a:pPr>)/.exec(inner)?.[0] ?? '';
      let line = '';
      // Line breaks come as <a:br/> or, from Google's exporter, <a:br><a:rPr .../></a:br>.
      for (const t of inner.matchAll(/<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>|<a:br\b[^>]*?(?:\/>|>[\s\S]*?<\/a:br>)/g)) {
        line += t[0].startsWith('<a:br') ? '\n' : decodeXml(t[1] ?? '');
      }
      const bullet = /<a:bu(?:Char|AutoNum)\b/.test(pPr) && line.trim() !== '';
      if (bullet) {
        const level = Number(attr(pPr, 'lvl') ?? 0) || 0;
        line = `${'  '.repeat(level)}• ${line}`;
      }
      out.push(line);
    }
  }
  return out
    .join('\n')
    .replace(/[ \t ]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

interface Rel {
  type: string;
  target: string;
}

function parseRels(xml: string, baseDir: string): Map<string, Rel> {
  const map = new Map<string, Rel>();
  for (const m of xml.matchAll(/<Relationship\b[^>]*>/g)) {
    const id = attr(m[0], 'Id');
    const type = attr(m[0], 'Type');
    const target = attr(m[0], 'Target');
    if (!id || !type || !target || attr(m[0], 'TargetMode') === 'External') continue;
    map.set(id, { type, target: resolvePath(baseDir, decodeXml(target)) });
  }
  return map;
}

function attr(tag: string, name: string): string | null {
  const m = new RegExp(`\\s${name.replace(':', '\\:')}="([^"]*)"`).exec(tag);
  return m?.[1] ?? null;
}

function dirOf(path: string): string {
  return path.slice(0, path.lastIndexOf('/') + 1);
}

function relsPathFor(path: string): string {
  const dir = dirOf(path);
  return `${dir}_rels/${path.slice(dir.length)}.rels`;
}

function resolvePath(baseDir: string, target: string): string {
  const parts = (target.startsWith('/') ? target.slice(1) : baseDir + target).split('/');
  const out: string[] = [];
  for (const p of parts) {
    if (p === '..') out.pop();
    else if (p !== '.' && p !== '') out.push(p);
  }
  return out.join('/');
}

function decodeXml(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|lt|gt|amp|quot|apos);/g, (_, e: string) => {
    switch (e) {
      case 'lt':
        return '<';
      case 'gt':
        return '>';
      case 'amp':
        return '&';
      case 'quot':
        return '"';
      case 'apos':
        return "'";
    }
    const code = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return Number.isFinite(code) ? String.fromCodePoint(code) : '';
  });
}
