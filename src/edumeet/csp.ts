/**
 * A Content-Security-Policy for the dashboard's pages.
 *
 * In eduMEET the dashboard runs at `/stats` on the meetings' own host name,
 * so it shares their origin, and with it the browser storage where eduMEET
 * keeps an administrator's sign-in token. A script injected into a dashboard
 * page, for instance through text in sample data, could read that token. The
 * policy lets the browser run only the dashboard's own scripts: those Next.js
 * marks with this request's nonce, and what they load (`strict-dynamic`).
 *
 * `CSP_MODE`:
 *   report-only  (default) the browser reports what the policy would block,
 *                to `<base>/auth/csp-report`, and blocks nothing;
 *   enforce      the browser blocks it;
 *   off          no policy.
 *
 * Styles may be inline: the charts (d3) set them on the elements they draw.
 * The stats worker is started from a blob, hence `worker-src blob:`. Without
 * `S3_PROXY_STREAMS` the browser fetches sample files from storage itself,
 * so that origin is allowed to connect to.
 *
 * Pages under `/auth/` are left alone: they set their own, stricter policy.
 */

export type CspMode = 'report-only' | 'enforce' | 'off';

export function cspMode(env: Record<string, string | undefined> = process.env): CspMode {
  const value = (env.CSP_MODE ?? '').trim().toLowerCase();
  if (value === 'enforce' || value === 'off') return value;
  return 'report-only';
}

export const cspHeaderName = (mode: CspMode): string =>
  mode === 'enforce' ? 'Content-Security-Policy' : 'Content-Security-Policy-Report-Only';

/** A fresh nonce per response: 16 random bytes, base64. */
export function newNonce(): string {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
}

/**
 * Where the browser fetches presigned sample files from, when it does: the
 * public endpoint, the endpoint, or AWS. Nothing with S3_PROXY_STREAMS=true.
 */
export function storageOrigin(env: Record<string, string | undefined> = process.env): string | null {
  if (env.S3_PROXY_STREAMS === 'true') return null;
  const endpoint = env.S3_PUBLIC_ENDPOINT || env.S3_ENDPOINT;
  if (!endpoint) return 'https://*.amazonaws.com';
  try {
    return new URL(endpoint).origin;
  } catch {
    return null;
  }
}

/** Is this path's page one of the sign-in pages, which set their own policy? */
export const hasOwnPolicy = (pathname: string): boolean => pathname === '/auth' || pathname.startsWith('/auth/');

export function buildCsp(nonce: string, basePath: string, env: Record<string, string | undefined> = process.env): string {
  const storage = storageOrigin(env);
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    `connect-src 'self'${storage ? ` ${storage}` : ''}`,
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    `report-uri ${basePath}/auth/csp-report`,
  ].join('; ');
}
