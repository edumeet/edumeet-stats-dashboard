import { publicHref, readAuthConfig } from '@/lib/auth/config';
import { BASE_PATH } from '@/lib/basePath';
import { endSessionUrl } from '@/lib/auth/oidc';
import { messagePage } from '@/lib/auth/page';
import { cookieNames, setCookie } from '@/lib/auth/session';
import { isSameSite, managementCookie, requestHost, signedOutCookie } from '@/edumeet/management';

export const dynamic = 'force-dynamic';

/**
 * POST /auth/logout
 *
 * Ends the session here and, where the provider offers it, there as well.
 * A POST from this dashboard only, so that a link on another site cannot sign
 * somebody out.
 */
export async function POST(request: Request) {
  const auth = readAuthConfig();
  if (auth.mode === 'management') {
    // Ends the dashboard's session on this site. The eduMEET sign-in is left
    // as it is: that is the meetings' and the admin pages', not the dashboard's.
    const site = requestHost(request.headers.get('host'));
    if (!site || !isSameSite(request.headers, site)) {
      return new Response('Sign out from the dashboard itself.\n', { status: 403 });
    }
    const headers = new Headers({ Location: `${auth.basePath}/auth/logout`, 'Cache-Control': 'no-store' });
    headers.append('Set-Cookie', managementCookie(auth, site, '', 0));
    headers.append('Set-Cookie', signedOutCookie(auth, site, true));
    return new Response(null, { status: 303, headers });
  }
  if (auth.mode !== 'oidc') return new Response(null, { status: 303, headers: { Location: `${BASE_PATH}/` } });

  if (request.headers.get('origin') !== auth.publicUrl.origin) {
    return new Response('Sign out from the dashboard itself.\n', { status: 403 });
  }

  const headers = new Headers({
    Location: (await endSessionUrl(auth)) ?? publicHref(auth, '/auth/logout'),
    'Cache-Control': 'no-store',
  });
  headers.append('Set-Cookie', setCookie(auth, cookieNames(auth).session, '', 0));
  return new Response(null, { status: 303, headers });
}

/** GET /auth/logout: where the browser lands afterwards. Changes nothing. */
export async function GET() {
  const auth = readAuthConfig();
  if (auth.mode === 'management') {
    return messagePage(
      200,
      'You are signed out of the dashboard',
      'You are still signed in to eduMEET on this site. Sign out there to end that too.',
      [{ href: `${auth.basePath}/auth/management`, label: 'Sign in again' }],
    );
  }
  const links = auth.mode === 'oidc' ? [{ href: publicHref(auth, '/auth/login'), label: 'Sign in again' }] : [];
  return messagePage(200, 'You are signed out', 'The dashboard shows nothing until somebody signs in.', links);
}
