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
 *   report-only  the browser reports what the policy would block, to
 *                `<base>/auth/csp-report`, and blocks nothing;
 *   enforce      the browser blocks it;
 *   off          no policy.
 * Unset, or anything else: `enforce` with eduMEET accounts
 * (`AUTH_MODE=management`), `report-only` otherwise. With eduMEET accounts the
 * dashboard is always on the meetings' origin, and no installation of it is
 * older than the policy, so there is nothing to watch first.
 *
 * Styles may be inline: the charts (d3) set them on the elements they draw.
 * The stats worker is started from a blob, hence `worker-src blob:`. Without
 * `S3_PROXY_STREAMS` the browser fetches sample files from storage itself,
 * so that origin is allowed to connect to.
 *
 * The sign-in handlers under `/auth/` are left alone: they set their own,
 * stricter policy, or answer no page.
 */

import { AUTH_HANDLERS } from '../lib/auth/gate.ts';

export type CspMode = 'report-only' | 'enforce' | 'off';

/** Is the sign-in the one with eduMEET accounts? Read as the sign-in reads it. */
const withEdumeetAccounts = (env: Record<string, string | undefined>): boolean =>
  (env.AUTH_MODE ?? '').trim().toLowerCase() === 'management';

export function cspMode(env: Record<string, string | undefined> = process.env): CspMode {
  const value = (env.CSP_MODE ?? '').trim().toLowerCase();
  if (value === 'enforce' || value === 'off' || value === 'report-only') return value;
  // A mistyped value gets the default too: with eduMEET accounts, the strict one.
  return withEdumeetAccounts(env) ? 'enforce' : 'report-only';
}

export const cspHeaderName = (mode: CspMode): string =>
  mode === 'enforce' ? 'Content-Security-Policy' : 'Content-Security-Policy-Report-Only';

/** A fresh nonce per response: 16 random bytes, base64. */
export function newNonce(): string {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
}

/**
 * Where the browser fetches presigned sample files from, when it does: the
 * public endpoint, or the endpoint, and with virtual-hosted addressing
 * (`S3_FORCE_PATH_STYLE=false`, as on R2) the bucket's own host name below it;
 * or AWS, in its China partition for a `cn-` region. Nothing with
 * S3_PROXY_STREAMS=true.
 */
export function storageSources(env: Record<string, string | undefined> = process.env): string[] {
  if (env.S3_PROXY_STREAMS === 'true') return [];
  const endpoint = env.S3_PUBLIC_ENDPOINT || env.S3_ENDPOINT;
  if (!endpoint) return [(env.S3_REGION ?? '').startsWith('cn-') ? 'https://*.amazonaws.com.cn' : 'https://*.amazonaws.com'];
  try {
    const url = new URL(endpoint);
    const sources = [url.origin];
    if (env.S3_FORCE_PATH_STYLE === 'false' && env.S3_BUCKET) sources.push(`${url.protocol}//${env.S3_BUCKET}.${url.host}`);
    return sources;
  } catch {
    return [];
  }
}

/**
 * The API's origin when it is not this one (`NEXT_PUBLIC_API_BASE_URL` as a
 * full URL, src/api/client.ts); a path is this origin. Read at build time,
 * like the client reads it.
 */
export function apiSource(base: string | undefined = process.env.NEXT_PUBLIC_API_BASE_URL): string[] {
  if (!base || !/^https?:\/\//i.test(base)) return [];
  try {
    return [new URL(base).origin];
  } catch {
    return [];
  }
}

/**
 * Where a form may lead: here, and with the OIDC sign-in the provider, whose
 * logout page "Sign out" ends on (a redirect a form's target must allow too).
 */
export function formTargets(env: Record<string, string | undefined> = process.env): string[] {
  if (withEdumeetAccounts(env) || !env.OIDC_ISSUER) return [];
  try {
    return [new URL(env.OIDC_ISSUER).origin];
  } catch {
    return [];
  }
}

/**
 * Is this path's page one of the sign-in handlers, which set their own policy
 * or none? Exactly those (src/lib/auth/gate.ts): a room called `auth` keeps
 * the policy.
 */
export const hasOwnPolicy = (pathname: string): boolean => AUTH_HANDLERS.includes(pathname);

export function buildCsp(
  nonce: string,
  basePath: string,
  env: Record<string, string | undefined> = process.env,
  apiBase: string | undefined = process.env.NEXT_PUBLIC_API_BASE_URL,
): string {
  const join = (sources: string[]) => sources.map((s) => ` ${s}`).join('');
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    // data: for the screenshot, which fetches the image it drew (src/utils/screenshot.ts).
    `connect-src 'self' data:${join([...apiSource(apiBase), ...storageSources(env)])}`,
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'none'",
    `form-action 'self'${join(formTargets(env))}`,
    "frame-ancestors 'none'",
    `report-uri ${basePath}/auth/csp-report`,
  ].join('; ');
}

/**
 * One field of a violation report for the log: printable, short. Anything but
 * a string or a number is `-`: a report is anybody's JSON, and an object there
 * may not even turn into a string.
 */
export const logField = (value: unknown, max: number): string =>
  typeof value === 'string' || typeof value === 'number' ? String(value).replace(/[^\x20-\x7e]/g, '').slice(0, max) || '-' : '-';
