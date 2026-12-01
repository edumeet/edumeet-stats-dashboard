/**
 * Sign-in with eduMEET's management server (`AUTH_MODE=management`).
 *
 * ## How a user gets in
 *
 * eduMEET serves the dashboard under `/stats` on each of its host names, next to
 * the meetings. A user who has signed in to eduMEET on a site has the
 * management server's token in that site's `localStorage` (`feathers-jwt`).
 * The page at `/auth/management`, on the same site, reads it and sends it to
 * the dashboard in an `Authorization` header. The dashboard asks the
 * management server who the token belongs to, and on a yes sets its own
 * session cookie. The token itself is not kept.
 *
 * ## Who gets in, and what they see
 *
 * Calls are stored under the host name they were joined on, and a session
 * reads the folder of the host it was given on, nothing else:
 *
 *   - a super admin (the exact role `super-admin`) on any host;
 *   - a tenant admin or owner on a host name of their own tenant;
 *   - the owner of a room, on a host name of their own tenant: those rooms'
 *     calls since each room was created, redacted (`roomOwners.ts`);
 *   - nobody else: users without rooms, the room servers' account, a user
 *     without a tenant, and anybody on a host name of another tenant.
 *
 * The management server is the authority. Its answer is read with the user's
 * own token, never with an account of the dashboard's, and the tenant of a
 * host name is compared here, since that list is public there.
 *
 * Kept out of `src/lib/auth/` so that this adapter is one module: the rest of
 * the dashboard knows only that a session reads one folder.
 */

import { isMaskedText } from './redact.ts';
import type { ManagementSettings } from '../lib/auth/config.ts';
import { readCookie, readManagementSessionToken, type ManagementSession, type OwnedRoom } from '../lib/auth/session.ts';

// ── The host a request is for ───────────────────────────────────────────────

export interface RequestHost {
  /** As the `Host` header has it, with the port if there is one: for the `Origin` check. */
  host: string;
  /** Lower case, without the port: the storage folder. */
  hostname: string;
  /** This computer, where plain http is fine for development. */
  loopback: boolean;
}

const HOST = /^([a-z0-9](?:[a-z0-9-]{0,62})(?:\.[a-z0-9](?:[a-z0-9-]{0,62}))*)(?::(\d{1,5}))?$/;

/**
 * The `Host` header, if it is a plain host name or IPv4 address.
 *
 * The visitor writes this header, so it decides nothing on its own: a session
 * is given for a host only after the management server's answer says the user
 * may see it, and is refused on every other host. What is checked here is only
 * that it can be a folder name, as the media node writes them.
 */
export function requestHost(header: string | null | undefined): RequestHost | null {
  if (!header || header.length > 260) return null;
  const match = HOST.exec(header.trim().toLowerCase());
  if (!match) return null;
  const hostname = match[1];
  if (hostname.length > 128) return null;
  const loopback = hostname === 'localhost' || /^127(\.\d{1,3}){3}$/.test(hostname);
  return { host: match[0], hostname, loopback };
}

// ── The session cookie ──────────────────────────────────────────────────────

/** `__Secure-` everywhere but on this computer, so that it is never accepted from plain http. */
export const managementCookieName = (site: RequestHost): string =>
  site.loopback ? 'stats_mgmt' : '__Secure-stats_mgmt';

/**
 * Host-only (no `Domain`), so a session given on one site is not even sent to
 * another. `SameSite=Strict`: it is never needed on a request from elsewhere.
 */
export function managementCookie(settings: ManagementSettings, site: RequestHost, value: string, maxAge: number): string {
  const parts = [
    `${managementCookieName(site)}=${value}`,
    `Path=${settings.basePath || '/'}`,
    `Max-Age=${Math.max(0, Math.floor(maxAge))}`,
    'HttpOnly',
    'SameSite=Strict',
  ];
  if (!site.loopback) parts.push('Secure');
  return parts.join('; ');
}

/**
 * Set by "Sign out", cleared by the next sign-in. While it is there the sign-in
 * page waits for a click instead of signing in on its own with the eduMEET
 * token, which is still in the browser: otherwise the next visit to the
 * dashboard would undo the sign-out. It says nothing about anybody.
 *
 * Unlike the session cookie it is `SameSite=Lax`: a link from another site to
 * the dashboard must find it too, or that visit signs in on its own. And it is
 * kept across browser restarts (400 days, the longest browsers allow), for the
 * same reason: the eduMEET token survives them in the browser's storage.
 */
export const SIGNED_OUT_COOKIE = 'stats_signed_out';
const SIGNED_OUT_MAX_AGE = 400 * 24 * 60 * 60;

export function signedOutCookie(settings: ManagementSettings, site: RequestHost, on: boolean): string {
  const parts = [`${SIGNED_OUT_COOKIE}=${on ? '1' : ''}`, `Path=${settings.basePath || '/'}`, 'HttpOnly', 'SameSite=Lax'];
  parts.push(`Max-Age=${on ? SIGNED_OUT_MAX_AGE : 0}`);
  if (!site.loopback) parts.push('Secure');
  return parts.join('; ');
}

export const isSignedOut = (headers: Headers): boolean => readCookie(headers.get('cookie'), SIGNED_OUT_COOKIE) === '1';

/**
 * The session of a request: the cookie of this site, valid, and given on this
 * very host. Anything else is nobody.
 */
export async function managementSessionOf(
  settings: ManagementSettings,
  headers: Headers,
): Promise<ManagementSession | null> {
  const site = requestHost(headers.get('host'));
  if (!site) return null;
  const token = readCookie(headers.get('cookie'), managementCookieName(site));
  const session = await readManagementSessionToken(settings.secret, token);
  if (!session || session.host !== site.hostname) return null;
  return session;
}

/**
 * Was this request sent by a page of this very site? For the requests that
 * change something: the token exchange and the sign-out.
 */
export function isSameSite(headers: Headers, site: RequestHost): boolean {
  const fetchSite = headers.get('sec-fetch-site');
  if (fetchSite !== null && fetchSite !== 'same-origin') return false;
  const origin = headers.get('origin');
  if (!origin) return false;
  const expected = `${site.loopback ? 'http' : 'https'}://${site.host}`;
  return origin === expected || (site.loopback && origin === `https://${site.host}`);
}

// ── What the management server says ─────────────────────────────────────────

/** The part of `GET /users/:id` that decides. */
export interface ManagementUser {
  id: unknown;
  name?: unknown;
  email?: unknown;
  tenantId?: unknown;
  roles?: unknown;
  tenantAdmin?: unknown;
  tenantOwner?: unknown;
}

export interface TenantHost {
  fqdn?: unknown;
  tenantId?: unknown;
}

export type Access =
  | { allowed: true; name: string }
  | { allowed: false; reason: 'not-admin' | 'other-tenant' | 'not-the-user' | 'no-rooms' };

const isSuperAdmin = (roles: unknown): boolean => Array.isArray(roles) && roles.includes('super-admin');

/** Does this host name need the list of its tenant's names to decide? Only for a tenant admin or owner. */
export const needsTenantHosts = (user: ManagementUser): boolean => !isSuperAdmin(user.roles);

/**
 * May this user read this host's folder? `hosts` are the management server's
 * rows for the host name; they come from a public list, so the tenant is
 * compared here.
 */
export function decideAccess(sub: string, user: ManagementUser, hostname: string, hosts: TenantHost[]): Access {
  if (String(user.id) !== sub) return { allowed: false, reason: 'not-the-user' };

  const name = displayNameOf(sub, user);

  if (isSuperAdmin(user.roles)) return { allowed: true, name };

  if (user.tenantAdmin !== true && user.tenantOwner !== true) return { allowed: false, reason: 'not-admin' };

  if (tenantOf(user) === null) return { allowed: false, reason: 'not-admin' };

  return isTenantHost(user, hostname, hosts) ? { allowed: true, name } : { allowed: false, reason: 'other-tenant' };
}

const displayNameOf = (sub: string, user: ManagementUser): string =>
  (typeof user.name === 'string' && user.name.trim()) ||
  (typeof user.email === 'string' && user.email) ||
  `user ${sub}`;

/** The user's tenant, or `null` for none (no tenant, or 0). */
function tenantOf(user: ManagementUser): string | null {
  const tenant = user.tenantId;
  if (tenant === null || tenant === undefined || String(tenant) === '' || String(tenant) === '0') return null;
  return String(tenant);
}

/** Is `hostname` one of the user's tenant's host names, by the management server's rows? */
export function isTenantHost(user: ManagementUser, hostname: string, hosts: TenantHost[]): boolean {
  const tenant = tenantOf(user);
  return (
    tenant !== null &&
    hosts.some(
      (row) =>
        typeof row.fqdn === 'string' &&
        row.fqdn.trim().toLowerCase().replace(/\.$/, '') === hostname &&
        String(row.tenantId) === tenant,
    )
  );
}

// ── Room owners ─────────────────────────────────────────────────────────────

/** A room name as the media node files it: anything else is filed under `unknown-room`. */
const ROOM_FOLDER = /^[A-Za-z0-9._-]{1,128}$/;
/**
 * Rooms one session carries. The list travels in the session cookie, which a
 * browser drops without a word past 4 KB, so it is bounded by size: the names
 * as the token holds them, at most this many characters, newest rooms first.
 */
export const MAX_ROOMS_CHARS = 2000;
/** Rooms looked up at one sign-in, each a request to the management server. */
const MAX_ROOM_LOOKUPS = 200;
/**
 * Ownership rows are read in pages of what the management server gives at
 * most (its `paginate.max`, 50 by default), up to this many rows, the newest
 * rooms first. So past the bound it is the oldest rooms that stay unread, and
 * only the newest `MAX_ROOM_LOOKUPS` are looked up in any case.
 */
const MAX_OWNER_ROWS = 500;
const OWNER_PAGES = 20;
/** Newest rooms first; the row's own id settles two rows of one room. */
const OWNER_ORDER = '&$sort[roomId]=-1&$sort[id]=-1';
/**
 * Names that are no room of anybody's: the folder the media node files a call
 * under when its room name is unusable (anybody's calls), and the fixed API
 * routes (`app/api/health`, `app/api/session`), which `/api/<room>` would reach
 * instead of the room. Keep in step with the folders under `app/api/`.
 */
const NOT_A_ROOM = new Set(['unknown-room', 'health', 'session']);

export interface OwnedRoomsResult {
  rooms: OwnedRoom[];
  /** More rooms than are read or one session carries: the newest are kept. */
  cut: boolean;
}

/**
 * The rooms this user owns in their own tenant, with when each was created.
 *
 * Read with the user's own token. The management server lets a user read
 * other users' ownership rows too, so only rows naming this user count, and
 * only rooms of the user's own tenant. A room's calls are read only from its
 * creation on: a name can have been used before, by anybody, and those calls
 * are not the owner's.
 */
export async function ownedRooms(
  settings: ManagementSettings,
  token: string,
  sub: string,
  user: ManagementUser,
  fetcher: Fetch,
): Promise<OwnedRoomsResult | 'unauthenticated' | 'unavailable'> {
  const tenant = tenantOf(user);
  if (tenant === null) return { rooms: [], cut: false };

  const roomIds = new Set<string>();
  // Paged by what arrives, not by what was asked for: the server may give fewer.
  // In one fixed order, which pages by `$skip` need, the highest room ids first.
  let skip = 0;
  // Rows the server has beyond those read.
  let unread = false;
  for (let page = 0; page < OWNER_PAGES && skip < MAX_OWNER_ROWS; page++) {
    const res = await askManagement(settings, `roomOwners?userId=${sub}&$limit=50&$skip=${skip}${OWNER_ORDER}`, token, fetcher);
    if (res.status === 401) return 'unauthenticated';
    if (!res.ok) return 'unavailable';
    const body = (await res.json()) as unknown;
    const paged = !Array.isArray(body);
    const rows = (paged ? (body as { data?: unknown })?.data : body) as Array<{ userId?: unknown; roomId?: unknown }> | undefined;
    if (!Array.isArray(rows)) return 'unavailable';
    for (const row of rows) if (String(row.userId) === sub && row.roomId !== undefined) roomIds.add(String(row.roomId));
    skip += rows.length;
    const total = paged ? Number((body as { total?: unknown }).total) : NaN;
    // An unpaged answer is all of it; a paged one says how many there are.
    unread = paged && rows.length > 0 && Number.isFinite(total) && skip < total;
    if (!unread) break;
  }

  const ids = [...roomIds].filter((id) => /^\d{1,18}$/.test(id));
  // The highest ids are the newest rooms.
  ids.sort((a, b) => Number(b) - Number(a));
  const lookups = ids.slice(0, MAX_ROOM_LOOKUPS);
  const rooms: OwnedRoom[] = [];
  let failed: 'unauthenticated' | 'unavailable' | undefined;
  let next = 0;
  const worker = async () => {
    while (next < lookups.length && !failed) {
      const id = lookups[next++];
      const res = await askManagement(settings, `rooms/${id}`, token, fetcher);
      if (res.status === 401) failed = 'unauthenticated';
      else if (res.status === 403 || res.status === 404) continue;
      else if (!res.ok) failed = 'unavailable';
      if (failed) return;
      const room = (await res.json()) as { name?: unknown; tenantId?: unknown; createdAt?: unknown };
      const since = Number(room.createdAt);
      if (String(room.tenantId) !== tenant) continue;
      if (typeof room.name !== 'string' || !ROOM_FOLDER.test(room.name) || room.name === '.' || room.name === '..') continue;
      // Not a room's folder: the media node's shared one, or a name the
      // redaction would change in the answers (an address), which then would
      // not lead back to the room.
      if (NOT_A_ROOM.has(room.name) || isMaskedText(room.name)) continue;
      if (!Number.isSafeInteger(since) || since <= 0) continue;
      rooms.push({ name: room.name, since });
    }
  };
  await Promise.all(Array.from({ length: Math.min(5, lookups.length) }, worker));
  if (failed) return failed;

  rooms.sort((a, b) => b.since - a.since);
  const kept: OwnedRoom[] = [];
  // One name, one folder: of several rooms by the same name, the newest
  // counts, so the bound is never older than the room the user owns now.
  const named = new Set<string>();
  let chars = 0;
  for (const room of rooms) {
    if (named.has(room.name)) continue;
    named.add(room.name);
    // As the token holds it: ["name",1796000000000],
    chars += room.name.length + 20;
    if (chars > MAX_ROOMS_CHARS) break;
    kept.push(room);
  }
  return { rooms: kept, cut: kept.length < rooms.length || ids.length > lookups.length || unread };
}

// ── The exchange ────────────────────────────────────────────────────────────

const MAX_TOKEN_LENGTH = 4096;
const JWT = /^[A-Za-z0-9_-]+\.([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]+$/;
const TIMEOUT_MS = 5000;

/**
 * `sub` and `exp` of a token, read without checking its signature. That is the
 * management server's job, which is asked next with the same token: a token
 * whose payload was changed is refused there, so neither value can be forged.
 */
export function tokenClaims(token: string): { sub: string; exp: number } | null {
  if (token.length > MAX_TOKEN_LENGTH) return null;
  const match = JWT.exec(token);
  if (!match) return null;
  try {
    const json = atob(match[1].replace(/-/g, '+').replace(/_/g, '/'));
    const payload = JSON.parse(json) as { sub?: unknown; exp?: unknown };
    if (typeof payload.sub !== 'string' || !/^\d{1,18}$/.test(payload.sub)) return null;
    if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) return null;
    return { sub: payload.sub, exp: payload.exp };
  } catch {
    return null;
  }
}

export type ExchangeResult =
  | { status: 'ok'; session: ManagementSession; expiresAt: number }
  /** No usable token: none, malformed, expired, or refused by the management server. */
  | { status: 'unauthenticated' }
  | { status: 'forbidden'; reason: string }
  /** The management server did not answer as expected. */
  | { status: 'unavailable' };

type Fetch = typeof fetch;

function managementHref(settings: ManagementSettings, path: string): string {
  const base = settings.managementUrl.href.endsWith('/') ? settings.managementUrl.href : `${settings.managementUrl.href}/`;
  return new URL(path, base).href;
}

async function askManagement(settings: ManagementSettings, path: string, token: string, fetcher: Fetch) {
  return fetcher(managementHref(settings, path), {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
}

/**
 * Trade an eduMEET token for a dashboard session on `site`.
 *
 * `GET /users/:sub` checks the token (signature, audience, expiry) and says who
 * it is, with the roles. It is not the sign-in endpoint on purpose: that one
 * counts failures per address, and every request from here comes from the
 * dashboard's one address, so a few expired tokens would lock everybody out.
 */
export async function exchangeToken(
  settings: ManagementSettings,
  token: string,
  site: RequestHost,
  now: number = Date.now(),
  fetcher: Fetch = fetch,
): Promise<ExchangeResult> {
  const claims = tokenClaims(token);
  if (!claims || claims.exp * 1000 <= now) return { status: 'unauthenticated' };

  let user: ManagementUser;
  try {
    const res = await askManagement(settings, `users/${claims.sub}`, token, fetcher);
    if (res.status === 401) return { status: 'unauthenticated' };
    if (res.status === 403 || res.status === 404) return { status: 'forbidden', reason: 'not-the-user' };
    if (!res.ok) return { status: 'unavailable' };
    user = (await res.json()) as ManagementUser;
  } catch {
    return { status: 'unavailable' };
  }

  let hosts: TenantHost[] = [];
  if (needsTenantHosts(user)) {
    try {
      const res = await askManagement(
        settings,
        `tenantFQDNs?fqdn=${encodeURIComponent(site.hostname)}`,
        token,
        fetcher,
      );
      if (res.status === 401) return { status: 'unauthenticated' };
      if (!res.ok) return { status: 'unavailable' };
      const body = (await res.json()) as unknown;
      const rows = Array.isArray(body) ? body : (body as { data?: unknown })?.data;
      hosts = Array.isArray(rows) ? (rows as TenantHost[]) : [];
    } catch {
      return { status: 'unavailable' };
    }
  }

  const nowSeconds = Math.floor(now / 1000);
  const expiresAt = Math.min(nowSeconds + settings.sessionTtl, Math.floor(claims.exp));
  const sessionSub = `management:${claims.sub}`;

  const access = decideAccess(claims.sub, user, site.hostname, hosts);
  if (access.allowed) {
    return { status: 'ok', session: { sub: sessionSub, name: access.name, host: site.hostname, tier: 'full' }, expiresAt };
  }

  // Not an admin here. On a host name of their own tenant, the owner of rooms
  // there sees those rooms' calls, with addresses masked and no device names.
  if (access.reason !== 'not-admin' || !isTenantHost(user, site.hostname, hosts)) {
    return { status: 'forbidden', reason: access.reason };
  }
  let owned: Awaited<ReturnType<typeof ownedRooms>>;
  try {
    owned = await ownedRooms(settings, token, claims.sub, user, fetcher);
  } catch {
    return { status: 'unavailable' };
  }
  if (owned === 'unauthenticated' || owned === 'unavailable') return { status: owned };
  if (owned.rooms.length === 0) return { status: 'forbidden', reason: 'no-rooms' };
  if (owned.cut) console.warn('[auth] %s owns more rooms than one session carries; the newest %d are in it', sessionSub, owned.rooms.length);
  return {
    status: 'ok',
    session: { sub: sessionSub, name: displayNameOf(claims.sub, user), host: site.hostname, tier: 'rooms', rooms: owned.rooms },
    expiresAt,
  };
}
