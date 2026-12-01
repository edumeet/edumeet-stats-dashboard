import { readAuthConfig } from '@/lib/auth/config';
import { safeReturnTo } from '@/lib/auth/gate';
import { createManagementSessionToken } from '@/lib/auth/session';
import {
  exchangeToken,
  isSameSite,
  isSignedOut,
  managementCookie,
  requestHost,
  signedOutCookie,
} from '@/edumeet/management';
import { signinPage } from '@/edumeet/signinPage';

export const dynamic = 'force-dynamic';

const json = (status: number, body: Record<string, unknown>, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers },
  });

const notHere = (): Response => new Response('Not found.\n', { status: 404, headers: { 'Cache-Control': 'no-store' } });

/**
 * GET /auth/management[?returnTo=/a/path][&auto=1]
 *
 * The sign-in page of the eduMEET sign-in (src/edumeet/signinPage.ts).
 */
export async function GET(request: Request) {
  const auth = readAuthConfig();
  if (auth.mode !== 'management') return notHere();
  const params = new URL(request.url).searchParams;
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
  return signinPage({
    basePath: auth.basePath,
    returnTo: safeReturnTo(params.get('returnTo')),
    // Not after "Sign out": the eduMEET token is still there, and the next
    // visit would sign straight back in.
    auto: params.get('auto') === '1' && !isSignedOut(request.headers),
    nonce,
  });
}

/**
 * POST /auth/management, with `Authorization: Bearer <eduMEET token>`
 *
 * Trades the token for a session on this host name (src/edumeet/management.ts).
 * Only from a page of this very site: the token is the user's eduMEET sign-in,
 * and no other site may make the dashboard use it.
 */
export async function POST(request: Request) {
  const auth = readAuthConfig();
  if (auth.mode !== 'management') return notHere();

  const site = requestHost(request.headers.get('host'));
  if (!site) return json(400, { error: 'Unknown host.' });
  // The page must be this host over https (plain http on this computer only),
  // and the cookie set here is Secure, so it never travels without TLS.
  if (!isSameSite(request.headers, site)) return json(403, { error: 'Sign in from the dashboard itself.' });

  const header = request.headers.get('authorization') ?? '';
  const token = header.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : '';
  if (!token) return json(401, { error: 'No eduMEET sign-in.' });

  const result = await exchangeToken(auth, token, site);
  switch (result.status) {
    case 'unauthenticated':
      return json(401, { error: 'No valid eduMEET sign-in.' });
    case 'forbidden':
      console.info('[auth] eduMEET sign-in refused on %s: %s', site.hostname, result.reason);
      return json(403, { error: 'Not allowed on this site.' });
    case 'unavailable':
      console.error('[auth] the management server did not answer as expected (%s)', auth.managementUrl.origin);
      return json(502, { error: 'The management server did not answer.' });
    case 'ok': {
      const value = await createManagementSessionToken(auth.secret, result.session, result.expiresAt);
      const maxAge = result.expiresAt - Math.floor(Date.now() / 1000);
      console.info('[auth] %s signed in on %s', result.session.sub, site.hostname);
      const headers = new Headers({ 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      headers.append('Set-Cookie', managementCookie(auth, site, value, maxAge));
      if (isSignedOut(request.headers)) headers.append('Set-Cookie', signedOutCookie(auth, site, false));
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers });
    }
  }
}
