/**
 * The page at `/auth/management`: hands this site's eduMEET token to the
 * dashboard, then goes where the user wanted to go.
 *
 * Plain HTML with one small script, allowed by a nonce and nothing else. The
 * token is read from `localStorage` (`feathers-jwt`, where eduMEET's client
 * keeps it) and sent in an `Authorization` header, never in an address or a
 * form, where it would end up in logs and the browser history.
 *
 * With `auto=1` (an expired session, from the middleware) it signs in at once.
 * Without it, as after "Sign out", it waits for a click: the eduMEET token is
 * still there, and signing straight back in would make "Sign out" mean nothing.
 */

const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** JSON that is safe inside a <script> element. */
const scriptJson = (value: unknown): string =>
  JSON.stringify(value).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');

export interface SigninPageOptions {
  basePath: string;
  /** Already checked with `safeReturnTo()`: a path of this dashboard. */
  returnTo: string;
  auto: boolean;
  nonce: string;
}

export function signinPage({ basePath, returnTo, auto, nonce }: SigninPageOptions): Response {
  const settings = scriptJson({ endpoint: `${basePath}/auth/management`, target: `${basePath}${returnTo}`, auto });
  const body = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Sign in · edumeet Stats</title>
<style>
  body { font-family: Roboto, system-ui, sans-serif; margin: 0; min-height: 100vh; display: grid; place-items: center; background: #f5f6f8; color: #1f2933; }
  main { max-width: 28rem; padding: 2rem; background: #fff; border: 1px solid #d9dee5; border-radius: 8px; }
  h1 { font-size: 1.15rem; margin: 0 0 0.75rem; }
  p { margin: 0 0 1.25rem; line-height: 1.5; }
  button { font: inherit; padding: 0.5rem 1rem; border-radius: 6px; border: 1px solid #1a56b0; background: #1a56b0; color: #fff; cursor: pointer; }
  a { color: #1a56b0; }
  [hidden] { display: none; }
  @media (prefers-color-scheme: dark) {
    body { background: #14171c; color: #e4e7eb; }
    main { background: #1d2127; border-color: #343a43; }
    a { color: #7fb0f5; }
  }
</style>
</head>
<body><main>
<h1>Call quality dashboard</h1>
<p id="message" role="status" aria-live="polite">Sign in with your eduMEET account. Tenant administrators see the calls of their own sites, room owners those of their own rooms.</p>
<p><button id="go" type="button">Sign in</button> <a id="home" href="/" hidden>Open eduMEET</a></p>
</main>
<script nonce="${escapeHtml(nonce)}">
(function () {
  var settings = ${settings};
  var message = document.getElementById('message');
  var go = document.getElementById('go');
  var home = document.getElementById('home');
  var texts = {
    working: 'Signing in…',
    missing: 'You are not signed in to eduMEET on this site, or your sign-in has expired. Sign in to eduMEET here first, then come back.',
    forbidden: 'Your eduMEET account may not see the calls of this site. Super administrators may; tenant administrators and owners for the sites of their own tenant; and room owners for their own rooms on those sites.',
    failed: 'The dashboard could not reach eduMEET\\u2019s management server. Try again in a moment.'
  };
  function show(kind) {
    message.textContent = texts[kind];
    go.disabled = false;
    go.hidden = kind === 'missing' || kind === 'forbidden';
    home.hidden = kind !== 'missing';
  }
  function signIn() {
    var token = null;
    try { token = window.localStorage.getItem('feathers-jwt'); } catch (e) { token = null; }
    if (!token) { show('missing'); return; }
    go.disabled = true;
    message.textContent = texts.working;
    fetch(settings.endpoint, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token },
      credentials: 'same-origin',
      cache: 'no-store'
    }).then(function (res) {
      if (res.ok) { window.location.replace(settings.target); return; }
      show(res.status === 401 ? 'missing' : res.status === 403 ? 'forbidden' : 'failed');
    }, function () { show('failed'); });
  }
  go.addEventListener('click', signIn);
  if (settings.auto) signIn();
})();
</script>
</body>
</html>`;

  return new Response(body, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin',
    },
  });
}
