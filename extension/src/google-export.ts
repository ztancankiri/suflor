/**
 * Downloads from Google Slides' export endpoints with the browser's Google session.
 *
 * With several Google accounts signed in, the request must name the account
 * ("authuser") that can open the file, and the tab URL does not reliably keep it:
 * Slides rewrites its URL after loading. Google answers a request for the wrong
 * account with an HTML page (404 or a sign-in redirect) instead of the file, so
 * on such an answer every signed-in account is tried in turn, and the one that
 * works is remembered per presentation.
 */

export type ExportFailure = 'no-access' | 'signed-out' | 'rate-limited' | 'http' | 'network' | 'timeout';

export class ExportError extends Error {
  constructor(
    message: string,
    readonly kind: ExportFailure,
    readonly status = 0,
  ) {
    super(message);
    this.name = 'ExportError';
  }
}

/** Account indexes tried when the hinted one gets no access (Google allows up to 10 sessions). */
const ACCOUNT_INDEXES = ['0', '1', '2', '3', '4', '5'];

/** Account that last worked, per presentation. */
const workingAccount = new Map<string, string | null>();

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

/**
 * Fetches an export and returns the response of the first account that gets the file.
 * `accept` checks the content type (e.g. image/ for PNG).
 */
export async function fetchExport(
  presentationId: string,
  format: 'pptx' | 'png',
  hintAuthUser: string | null,
  options: { params?: Record<string, string>; accept: (contentType: string) => boolean; timeoutMs: number },
): Promise<Response> {
  const known = workingAccount.get(presentationId);
  const candidates: (string | null)[] = [];
  const add = (a: string | null | undefined) => {
    if (a !== undefined && !candidates.includes(a)) candidates.push(a);
  };
  add(known);
  add(hintAuthUser);
  add(null);
  for (const a of ACCOUNT_INDEXES) add(a);

  let last: ExportError | null = null;
  for (const account of candidates) {
    const url = exportUrl(presentationId, format, account, options.params);
    let res: Response;
    try {
      res = await fetch(url, { credentials: 'include', signal: AbortSignal.timeout(options.timeoutMs) });
    } catch (err) {
      const timeout = (err as Error).name === 'TimeoutError';
      throw new ExportError(
        timeout ? 'Google Slides took too long to prepare the download.' : `Could not reach Google Slides (${(err as Error).message}).`,
        timeout ? 'timeout' : 'network',
      );
    }
    const type = res.headers.get('content-type') ?? '';
    if (res.ok && options.accept(type)) {
      workingAccount.set(presentationId, account);
      return res;
    }
    void res.body?.cancel();
    const finalHost = safeHost(res.url);
    console.warn(
      `[slides-remote] ${format} export with authuser=${account ?? '(none)'}: HTTP ${res.status}, ${type || 'no type'}, from ${finalHost}`,
    );
    if (res.status === 429) {
      throw new ExportError('Google is limiting downloads right now (HTTP 429). Retrying shortly.', 'rate-limited', 429);
    }
    if (finalHost === 'accounts.google.com') {
      last = new ExportError('Google asked to sign in. Sign in to Google in this Chrome profile.', 'signed-out', res.status);
    } else if (type.includes('text/html') || [401, 403, 404].includes(res.status)) {
      last = new ExportError(
        `No signed-in Google account in this Chrome profile could download this presentation (HTTP ${res.status}). ` +
          'Downloading may be turned off for it, or it belongs to an account that is not signed in.',
        'no-access',
        res.status,
      );
    } else {
      // A server error or an unexpected answer: other accounts would not help.
      throw new ExportError(`Google Slides export failed (HTTP ${res.status}, ${type || 'no content type'}).`, 'http', res.status);
    }
  }
  throw last ?? new ExportError('Google Slides export failed.', 'http');
}

function safeHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return '?';
  }
}
