import { NextResponse, type NextRequest } from 'next/server';
import { publicHref, readAuthConfig } from '@/lib/auth/config';
import { gate } from '@/lib/auth/gate';
import { cookieNames, readSessionToken } from '@/lib/auth/session';
import { managementSessionOf } from '@/edumeet/management';
import { BASE_PATH } from '@/lib/basePath';
import { buildCsp, cspHeaderName, cspMode, hasOwnPolicy, newNonce } from '@/edumeet/csp';

/**
 * Nothing is served without a session.
 *
 * This runs before every page and every API route, so a route added later is
 * closed without anybody having to think of it. What is open is listed in
 * `isOpenPath` (src/lib/auth/gate.ts): the sign-in itself and the healthcheck.
 *
 * Only the build's own static files are left out below. They are the same for
 * everybody and hold no meeting data, and the sign-in pages could not load
 * without them.
 *
 * The root is named on its own. Under a sub-path the address of the home page
 * is `/stats`, with nothing after it, and the pattern below asks for a slash:
 * without the first entry that one page was served to everybody.
 */
export const config = {
  matcher: ['/', '/((?!_next/static/).*)'],
};

let reported = false;

export async function middleware(request: NextRequest) {
  const auth = readAuthConfig();
  const { pathname, search } = request.nextUrl;

  if (!reported) {
    reported = true;
    if (auth.mode === 'disabled') {
      console.warn('[auth] AUTH_DISABLED=true: the dashboard is open to everybody who can reach it.');
    } else if (auth.mode === 'misconfigured') {
      console.error('[auth] sign-in is not configured, every request is refused: %s', auth.problems.join('; '));
    } else if (auth.mode === 'management') {
      console.info(
        '[auth] sign-in with eduMEET accounts at %s: super admins, and tenant admins and owners on their own host names',
        auth.managementUrl.origin,
      );
    } else {
      console.info(
        '[auth] sign-in with %s, client %s, allowed: %s in %s',
        auth.oidc.issuer.href,
        auth.oidc.clientId,
        auth.oidc.rule.values.join(', '),
        auth.oidc.rule.claim,
      );
    }
  }

  let signedIn = false;
  if (auth.mode === 'oidc') {
    const token = request.cookies.get(cookieNames(auth).session)?.value;
    signedIn = (await readSessionToken(auth.secret, token)) !== null;
  } else if (auth.mode === 'management') {
    signedIn = (await managementSessionOf(auth, request.headers)) !== null;
  }

  switch (gate(pathname, auth.mode, signedIn)) {
    case 'allow': {
      // edumeet: a Content-Security-Policy with this request's nonce (src/edumeet/csp.ts).
      // Next reads the nonce from the request's header and puts it on its scripts.
      const mode = cspMode();
      if (mode === 'off' || hasOwnPolicy(pathname)) return NextResponse.next();
      const policy = buildCsp(newNonce(), BASE_PATH);
      const headers = new Headers(request.headers);
      headers.set(cspHeaderName(mode), policy);
      const response = NextResponse.next({ request: { headers } });
      response.headers.set(cspHeaderName(mode), policy);
      return response;
    }

    case 'unauthenticated':
      return NextResponse.json(
        { success: false, error: 'Sign in first.' },
        { status: 401, headers: { 'Cache-Control': 'no-store' } },
      );

    case 'login': {
      if (auth.mode === 'management') {
        // On whichever host name the user is on. Next takes only absolute
        // addresses here, and writes one on the request's own origin back as
        // a relative Location, so the browser is not sent to a host the
        // request named.
        const target = request.nextUrl.clone();
        target.pathname = '/auth/management';
        target.search = `?auto=1&returnTo=${encodeURIComponent(`${pathname}${search}`)}`;
        return NextResponse.redirect(target, { status: 307, headers: { 'Cache-Control': 'no-store' } });
      }
      if (auth.mode !== 'oidc') break;
      // Built from the configured address, not from the request: behind a
      // proxy the request names an internal host.
      const login = new URL(publicHref(auth, '/auth/login'));
      login.searchParams.set('returnTo', `${pathname}${search}`);
      return NextResponse.redirect(login, { headers: { 'Cache-Control': 'no-store' } });
    }

    case 'unavailable':
      break;
  }

  return new NextResponse(
    'Sign-in is not configured, so the dashboard serves nothing. The server log says which setting is missing.\n',
    { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } },
  );
}
