import assert from 'node:assert/strict';
import { test } from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { exportUrl, extractNotes, parsePptx } from '../src/deck.js';

const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

function notesXml(slideId: string, body: string): string {
  return `<?xml version="1.0"?><p:notes xmlns:a="a" xmlns:p="p"><p:cSld><p:spTree>
<p:sp><p:nvSpPr><p:cNvPr id="2" name="Google Shape;2;${slideId}:notes"/><p:cNvSpPr/><p:nvPr><p:ph idx="2" type="sldImg"/></p:nvPr></p:nvSpPr></p:sp>
<p:sp><p:nvSpPr><p:cNvPr id="3" name="Google Shape;3;${slideId}:notes"/><p:cNvSpPr txBox="1"/><p:nvPr><p:ph idx="1" type="body"/></p:nvPr></p:nvSpPr>
<p:txBody><a:bodyPr/><a:lstStyle/>${body}</p:txBody></p:sp>
</p:spTree></p:cSld></p:notes>`;
}

/** A minimal deck shaped like Google's export: file numbering differs from slide order on purpose. */
function buildPptx(): Uint8Array {
  const files: Record<string, string> = {
    'ppt/presentation.xml': `<p:presentation xmlns:p="p" xmlns:r="r"><p:sldIdLst><p:sldId id="256" r:id="rId8"/><p:sldId id="257" r:id="rId7"/><p:sldId id="258" r:id="rId9"/></p:sldIdLst></p:presentation>`,
    'ppt/_rels/presentation.xml.rels': `<Relationships>
<Relationship Id="rId7" Type="${REL}/slide" Target="slides/slide1.xml"/>
<Relationship Id="rId8" Type="${REL}/slide" Target="slides/slide2.xml"/>
<Relationship Id="rId9" Type="${REL}/slide" Target="slides/slide3.xml"/>
<Relationship Id="rId1" Type="${REL}/theme" Target="theme/theme1.xml"/></Relationships>`,
    'ppt/slides/slide1.xml': `<p:sld xmlns:p="p" show="0"><p:cSld/></p:sld>`,
    'ppt/slides/slide2.xml': `<p:sld xmlns:p="p"><p:cSld/></p:sld>`,
    'ppt/slides/slide3.xml': `<p:sld xmlns:p="p"><p:cSld/></p:sld>`,
    'ppt/slides/_rels/slide1.xml.rels': `<Relationships><Relationship Id="rId2" Type="${REL}/notesSlide" Target="../notesSlides/notesSlide1.xml"/></Relationships>`,
    'ppt/slides/_rels/slide2.xml.rels': `<Relationships><Relationship Id="rId1" Type="${REL}/slideLayout" Target="../slideLayouts/slideLayout1.xml"/><Relationship Id="rId2" Type="${REL}/notesSlide" Target="../notesSlides/notesSlide2.xml"/></Relationships>`,
    // slide3 has no notes part at all
    'ppt/slides/_rels/slide3.xml.rels': `<Relationships/>`,
    'ppt/notesSlides/notesSlide1.xml': notesXml('g_skipped', '<a:p><a:r><a:t>hidden slide</a:t></a:r></a:p>'),
    'ppt/notesSlides/notesSlide2.xml': notesXml(
      'g1a2b3_0_5',
      `<a:p><a:pPr><a:buNone/></a:pPr><a:r><a:t>Hello &amp; welcome</a:t></a:r><a:br><a:rPr lang="en"/></a:br><a:r><a:t>second line &#8212; &lt;ok&gt;</a:t></a:r></a:p>
<a:p/>
<a:p><a:pPr lvl="0"><a:buChar char="●"/></a:pPr><a:r><a:t>Point one</a:t></a:r></a:p>
<a:p><a:pPr lvl="1" marL="914400"><a:buChar char="○"/></a:pPr><a:r><a:t>Sub point</a:t></a:r><a:r><a:t xml:space="preserve"> continued</a:t></a:r></a:p>`,
    ),
    'ppt/media/image1.png': 'not really a png',
  };
  const zip: Record<string, Uint8Array> = {};
  for (const [name, body] of Object.entries(files)) zip[name] = strToU8(body);
  return zipSync(zip);
}

test('parsePptx reads slide order, ids, skipped flags and notes', () => {
  const deck = parsePptx(buildPptx(), { presentationId: 'abcdefghijkl', title: 'Demo', fallbackIds: ['x', 'y', 'fallback3'], now: 1 });
  assert.equal(deck.presentationId, 'abcdefghijkl');
  assert.equal(deck.title, 'Demo');
  assert.equal(deck.loadedAt, 1);
  assert.deepEqual(
    deck.slides.map((s) => [s.id, s.skipped]),
    [
      ['g1a2b3_0_5', false],
      ['g_skipped', true],
      ['fallback3', false], // no notes part: id comes from the filmstrip order
    ],
  );
  assert.equal(
    deck.slides[0]!.notes,
    'Hello & welcome\nsecond line — <ok>\n\n• Point one\n  • Sub point continued',
  );
  assert.equal(deck.slides[1]!.notes, 'hidden slide');
  assert.equal(deck.slides[2]!.notes, '');
});

test('parsePptx rejects non-PowerPoint data', () => {
  assert.throws(() => parsePptx(zipSync({ 'hello.txt': strToU8('hi') }), { presentationId: 'abcdefghijkl', title: '' }), /not a valid PowerPoint/);
});

test('extractNotes ignores text outside the body placeholder', () => {
  const xml = `<p:notes><p:sp><p:nvSpPr><p:nvPr><p:ph type="sldNum"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>7</a:t></a:r></a:p></p:txBody></p:sp>
<p:sp><p:nvSpPr><p:nvPr><p:ph idx="1" type="body"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>  Only this  </a:t></a:r></a:p></p:txBody></p:sp></p:notes>`;
  assert.equal(extractNotes(xml), 'Only this');
});

test('exportUrl adds page id and account index', () => {
  assert.equal(
    exportUrl('abcdefghijkl', 'png', '1', { pageid: 'g1_0_2' }),
    'https://docs.google.com/presentation/d/abcdefghijkl/export/png?pageid=g1_0_2&authuser=1',
  );
  assert.equal(exportUrl('abcdefghijkl', 'pptx', null), 'https://docs.google.com/presentation/d/abcdefghijkl/export/pptx');
});
