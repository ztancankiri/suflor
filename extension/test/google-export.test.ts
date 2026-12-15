import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { ExportError, fetchExport } from '../src/google-export.js';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** Fakes Google: `answer(authuser)` decides the response for each account. */
function fakeGoogle(answer: (authuser: string | null) => { status: number; type: string; url?: string }): (string | null)[] {
  const asked: (string | null)[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    const authuser = url.searchParams.get('authuser');
    asked.push(authuser);
    const a = answer(authuser);
    const res = new Response(a.type.includes('html') ? '<html></html>' : 'file', { status: a.status, headers: { 'content-type': a.type } });
    Object.defineProperty(res, 'url', { value: a.url ?? url.href });
    return res;
  }) as typeof fetch;
  return asked;
}

const PPTX = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
const opts = { accept: (t: string) => !t.includes('text/html'), timeoutMs: 1000 };

test('finds the signed-in account that can open the deck, and remembers it', async () => {
  const asked = fakeGoogle((u) => (u === '2' ? { status: 200, type: PPTX } : { status: 404, type: 'text/html' }));
  const res = await fetchExport('deck_aaaaaaaaaa', 'pptx', null, opts);
  assert.equal(res.status, 200);
  assert.deepEqual(asked, [null, '0', '1', '2']);

  asked.length = 0;
  await fetchExport('deck_aaaaaaaaaa', 'pptx', null, opts);
  assert.deepEqual(asked, ['2'], 'second download goes straight to the working account');
});

test('uses the account from the tab URL first', async () => {
  const asked = fakeGoogle((u) => (u === '1' ? { status: 200, type: PPTX } : { status: 404, type: 'text/html' }));
  await fetchExport('deck_bbbbbbbbbb', 'pptx', '1', opts);
  assert.deepEqual(asked, ['1']);
});

test('reports no access when no account can open it', async () => {
  fakeGoogle(() => ({ status: 404, type: 'text/html; charset=utf-8' }));
  await assert.rejects(fetchExport('deck_cccccccccc', 'pptx', null, opts), (err: ExportError) => err.kind === 'no-access' && err.status === 404);
});

test('a sign-in redirect is reported as signed out', async () => {
  fakeGoogle(() => ({ status: 200, type: 'text/html', url: 'https://accounts.google.com/ServiceLogin?continue=x' }));
  await assert.rejects(fetchExport('deck_dddddddddd', 'pptx', null, opts), (err: ExportError) => err.kind === 'signed-out');
});

test('rate limiting stops at once and is reported as such', async () => {
  const asked = fakeGoogle(() => ({ status: 429, type: 'text/html' }));
  await assert.rejects(fetchExport('deck_eeeeeeeeee', 'png', null, { ...opts, params: { pageid: 'p' } }), (err: ExportError) => err.kind === 'rate-limited');
  assert.equal(asked.length, 1, 'other accounts are not tried when rate-limited');
});

test('server errors are not retried with other accounts', async () => {
  const asked = fakeGoogle(() => ({ status: 500, type: 'text/plain' }));
  await assert.rejects(fetchExport('deck_ffffffffff', 'pptx', null, opts), (err: ExportError) => err.kind === 'http' && err.status === 500);
  assert.equal(asked.length, 1);
});
