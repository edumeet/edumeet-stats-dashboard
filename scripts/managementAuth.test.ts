/**
 * The eduMEET sign-in (AUTH_MODE=management): who gets in, on which host, and
 * that a session reads its own site's folder and no other.
 *
 *   node --experimental-strip-types scripts/managementAuth.test.ts
 *
 * The bucket holds the calls of every tenant of an installation side by side,
 * so most checks here are about one tenant reaching another's: a session
 * carried to another host, a cached listing handed to the next tenant, a key
 * made without a folder, a role that only looks like an admin's.
 */

import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { isManagementMode, readAuthConfig, type ManagementSettings } from '../src/lib/auth/config.ts';
import { gate } from '../src/lib/auth/gate.ts';
import { guarded } from '../src/lib/auth/guard.ts';
import { healthVerdict, probePrefix } from '../src/edumeet/health.ts';
import {
  createManagementSessionToken,
  createSessionToken,
  readManagementSessionToken,
  readSessionToken,
} from '../src/lib/auth/session.ts';
import {
  decideAccess,
  exchangeToken,
  isSameSite,
  isSignedOut,
  signedOutCookie,
  managementCookie,
  managementCookieName,
  managementSessionOf,
  requestHost,
  tokenClaims,
  type ManagementUser,
} from '../src/edumeet/management.ts';
import { currentFolder, runInFolder, withRequestFolder } from '../src/edumeet/scope.ts';
import { listFolders } from '../src/lib/s3.ts';

const read = (env: Record<string, string | undefined>) => readAuthConfig(env, '/stats');

let passed = 0;
async function check(name: string, fn: () => void | Promise<void>) {
  await fn();
  passed += 1;
  console.log(`  ok  ${name}`);
}

const SECRET = 'a-secret-of-at-least-thirty-two-characters';
const GOOD = { AUTH_MODE: 'management', AUTH_SECRET: SECRET, MGMT_URL: 'http://edumeet-management-server:3030', S3_PROXY_STREAMS: 'true' };

function settings(env: Record<string, string | undefined> = {}): ManagementSettings {
  const config = read({ ...GOOD, ...env });
  assert.equal(config.mode, 'management', JSON.stringify(config));
  return config as ManagementSettings;
}

const ENV_KEYS = [
  'AUTH_DISABLED', 'AUTH_MODE', 'AUTH_SECRET', 'MGMT_URL', 'AUTH_PUBLIC_URL', 'AUTH_SESSION_TTL',
  'OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET', 'OIDC_SCOPE', 'OIDC_ALLOW_CLAIM', 'OIDC_ALLOW_VALUES',
  'S3_BUCKET', 'S3_ENDPOINT', 'S3_PREFIX', 'S3_REGION', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY', 'S3_FORCE_PATH_STYLE',
  'S3_PROXY_STREAMS',
];

async function withEnv<T>(env: Record<string, string | undefined>, fn: () => Promise<T> | T): Promise<T> {
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  Object.assign(process.env, env);
  try {
    return await fn();
  } finally {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

/** A token as the management server makes them; the signature is not checked here, only by it. */
function fakeToken(payload: Record<string, unknown>): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'RS256', typ: 'access' })}.${part(payload)}.c2lnbmF0dXJl`;
}

const NOW = Date.parse('2026-11-30T12:00:00Z');
const IN_A_DAY = NOW / 1000 + 86400;

// ── Settings ────────────────────────────────────────────────────────────────

console.log('settings');

await check('AUTH_MODE=management with a secret and the management server is the eduMEET sign-in', () => {
  const s = settings();
  assert.equal(s.basePath, '/stats');
  assert.equal(s.managementUrl.href, 'http://edumeet-management-server:3030/');
  assert.equal(s.sessionTtl, 30 * 60);
});

await check('without MGMT_URL or the secret it is closed, not open', () => {
  for (const missing of ['MGMT_URL', 'AUTH_SECRET']) {
    const config = read({ ...GOOD, [missing]: undefined });
    assert.equal(config.mode, 'misconfigured', missing);
  }
  assert.equal(read({ ...GOOD, AUTH_SECRET: 'short' }).mode, 'misconfigured');
  assert.equal(read({ ...GOOD, MGMT_URL: 'ftp://x' }).mode, 'misconfigured');
  assert.equal(read({ ...GOOD, MGMT_URL: 'http://u:p@x' }).mode, 'misconfigured');
});

await check('presigned URLs are refused: they would outlive the session', () => {
  for (const streams of [undefined, 'false', 'TRUE', 'true ', ' true']) {
    const config = read({ ...GOOD, S3_PROXY_STREAMS: streams });
    assert.equal(config.mode, 'misconfigured', String(streams));
    assert.match((config as { problems: string[] }).problems.join(';'), /S3_PROXY_STREAMS/);
  }
});

await check('both sign-ins configured is a mistake, whichever mode is named', () => {
  for (const name of ['AUTH_PUBLIC_URL', 'OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET', 'OIDC_SCOPE', 'OIDC_ALLOW_CLAIM', 'OIDC_ALLOW_VALUES']) {
    assert.equal(read({ ...GOOD, [name]: 'x' }).mode, 'misconfigured', name);
  }
  const oidc = {
    AUTH_PUBLIC_URL: 'https://meet.example.org/stats', AUTH_SECRET: SECRET,
    OIDC_ISSUER: 'https://meet.example.org/kc/realms/dev', OIDC_CLIENT_ID: 'stats',
    OIDC_ALLOW_CLAIM: 'roles', OIDC_ALLOW_VALUES: 'stats-viewer',
  };
  assert.equal(read(oidc).mode, 'oidc');
  assert.equal(read({ ...oidc, MGMT_URL: 'http://mgmt:3030' }).mode, 'misconfigured');
  assert.equal(read({ ...oidc, AUTH_MODE: 'oidc' }).mode, 'oidc');
  assert.equal(read({ ...oidc, AUTH_MODE: 'managment' }).mode, 'misconfigured');
});

await check('the session lasts minutes by default, at most eight hours', () => {
  assert.equal(settings({ AUTH_SESSION_TTL: '600' }).sessionTtl, 600);
  assert.equal(read({ ...GOOD, AUTH_SESSION_TTL: '86400' }).mode, 'misconfigured');
  assert.equal(read({ ...GOOD, AUTH_SESSION_TTL: '10' }).mode, 'misconfigured');
});

await check('health: the verdict only; storage asked for signed-in callers only', async () => {
  let probes = 0;
  const up = async () => { probes += 1; };
  const down = async () => { probes += 1; throw new Error('connect ECONNREFUSED 10.0.0.5:7070'); };
  assert.equal(await healthVerdict([], true, true, down), 'unreachable');
  assert.equal(await healthVerdict([], true, true, up), 'ok');
  assert.equal(probes, 2);
  // The container's healthcheck, not signed in: no storage call, even when asked.
  assert.equal(await healthVerdict([], false, true, down), 'ok');
  assert.equal(await healthVerdict([], true, false, down), 'ok');
  assert.equal(probes, 2);
  assert.equal(await healthVerdict(['S3_BUCKET is not set'], true, true, up), 'misconfigured');
});

await check('health: the storage check lists the folder of the caller\'s own site, not the bucket', () => {
  assert.equal(probePrefix('', { sub: 'management:2', name: 'Ann', host: 'a.test' }), 'a.test/');
  assert.equal(probePrefix('calls/', { sub: 'management:2', name: 'Ann', host: 'a.test' }), 'calls/a.test/');
  // No session of a site: nothing to scope to.
  assert.equal(probePrefix('calls/', null), undefined);
  assert.equal(probePrefix('calls/', { sub: 'x', name: 'Operator' }), undefined);
  assert.equal(probePrefix('', { sub: 'x', name: 'x', host: 'a.test/../b.test' }), undefined);
});

await check('isManagementMode follows AUTH_MODE, and AUTH_DISABLED wins', () => {
  assert.equal(isManagementMode({ AUTH_MODE: 'management' }), true);
  assert.equal(isManagementMode({ AUTH_MODE: ' Management ' }), true);
  assert.equal(isManagementMode({}), false);
  assert.equal(isManagementMode({ AUTH_MODE: 'management', AUTH_DISABLED: 'true' }), false);
});

await check('the sign-in page is open, everything else needs the session', () => {
  assert.equal(gate('/auth/management', 'management', false), 'allow');
  assert.equal(gate('/', 'management', false), 'login');
  assert.equal(gate('/api', 'management', false), 'unauthenticated');
  assert.equal(gate('/api', 'management', true), 'allow');
});

// ── The host ────────────────────────────────────────────────────────────────

console.log('\nthe host of a request');

await check('a host name, lower case, the port kept apart', () => {
  assert.deepEqual(requestHost('Meet.Example.ORG'), { host: 'meet.example.org', hostname: 'meet.example.org', loopback: false });
  assert.deepEqual(requestHost('localhost:3000'), { host: 'localhost:3000', hostname: 'localhost', loopback: true });
  assert.equal(requestHost('127.0.0.1:3000')?.loopback, true);
});

await check('anything that is not a plain host name is no host', () => {
  for (const bad of [null, '', 'a/b', '..', '.', 'a..b', 'a b', '[::1]', 'a.b.', '-a.b', 'a_b.c', `${'a'.repeat(129)}`, 'a.b:99999999', 'x\r\ny']) {
    assert.equal(requestHost(bad as string | null), null, String(bad));
  }
});

await check('a same-site request: the Origin of this host, https unless on this computer', () => {
  const site = requestHost('a.test')!;
  const h = (entries: Record<string, string>) => new Headers(entries);
  assert.equal(isSameSite(h({ origin: 'https://a.test' }), site), true);
  assert.equal(isSameSite(h({ origin: 'https://a.test', 'sec-fetch-site': 'same-origin' }), site), true);
  assert.equal(isSameSite(h({ origin: 'http://a.test' }), site), false);
  assert.equal(isSameSite(h({ origin: 'https://b.test' }), site), false);
  assert.equal(isSameSite(h({ origin: 'https://a.test', 'sec-fetch-site': 'cross-site' }), site), false);
  assert.equal(isSameSite(h({ origin: 'https://a.test', 'sec-fetch-site': 'same-site' }), site), false);
  assert.equal(isSameSite(h({}), site), false);
  assert.equal(isSameSite(h({ origin: 'http://localhost:3000' }), requestHost('localhost:3000')!), true);
});

// ── Who gets in ─────────────────────────────────────────────────────────────

console.log('\nwho gets in');

const A_HOSTS = [{ fqdn: 'a.test', tenantId: '1' }];
const admin = (over: Partial<ManagementUser> = {}): ManagementUser =>
  ({ id: '2', email: 'admin@a.test', tenantId: '1', roles: null, tenantAdmin: true, tenantOwner: false, ...over });

await check('a super admin, on any host', () => {
  const user = { id: '1', name: 'Edumeet Admin', tenantId: null, roles: ['super-admin'] };
  assert.deepEqual(decideAccess('1', user, 'anything.example', []), { allowed: true, name: 'Edumeet Admin' });
});

await check('only the exact role super-admin, in the list', () => {
  for (const roles of ['super-admin', ['super-admins'], ['Super-Admin'], ['edumeet-server'], { 0: 'super-admin' }]) {
    const user = { id: '1', tenantId: null, roles, tenantAdmin: false, tenantOwner: false };
    assert.equal(decideAccess('1', user, 'a.test', A_HOSTS).allowed, false, JSON.stringify(roles));
  }
});

await check('a tenant admin or owner, on a host name of their own tenant', () => {
  assert.deepEqual(decideAccess('2', admin(), 'a.test', A_HOSTS), { allowed: true, name: 'admin@a.test' });
  assert.equal(decideAccess('2', admin({ tenantAdmin: false, tenantOwner: true }), 'a.test', A_HOSTS).allowed, true);
  // Spelled as the management server may have it stored.
  assert.equal(decideAccess('2', admin(), 'a.test', [{ fqdn: 'A.Test.', tenantId: 1 }]).allowed, true);
});

await check('a tenant admin on another tenant\'s host name, or one nobody registered, is refused', () => {
  assert.deepEqual(decideAccess('2', admin(), 'b.test', [{ fqdn: 'b.test', tenantId: '2' }]), { allowed: false, reason: 'other-tenant' });
  assert.deepEqual(decideAccess('2', admin(), 'b.test', []), { allowed: false, reason: 'other-tenant' });
  // The list is public at the management server; a row for another host proves nothing.
  assert.equal(decideAccess('2', admin(), 'b.test', A_HOSTS).allowed, false);
});

await check('ordinary users, users without a tenant and "true" as a string are refused', () => {
  assert.deepEqual(decideAccess('3', admin({ id: '3', tenantAdmin: false }), 'a.test', A_HOSTS), { allowed: false, reason: 'not-admin' });
  for (const tenantId of [null, undefined, 0, '0', '']) {
    assert.equal(decideAccess('2', admin({ tenantId }), 'a.test', [{ fqdn: 'a.test', tenantId }]).allowed, false, String(tenantId));
  }
  assert.equal(decideAccess('2', admin({ tenantAdmin: 'true' }), 'a.test', A_HOSTS).allowed, false);
});

await check('the answer has to be about the token\'s own user', () => {
  assert.deepEqual(decideAccess('2', admin({ id: '7' }), 'a.test', A_HOSTS), { allowed: false, reason: 'not-the-user' });
});

// ── The exchange ────────────────────────────────────────────────────────────

console.log('\nthe exchange');

await check('a token\'s sub and exp; anything else is no token', () => {
  assert.deepEqual(tokenClaims(fakeToken({ sub: '2', exp: 5 })), { sub: '2', exp: 5 });
  for (const bad of ['', 'a.b', 'a.b.c.d', fakeToken({ sub: 2, exp: 5 }), fakeToken({ sub: '../x', exp: 5 }), fakeToken({ sub: '2' }), `${fakeToken({ sub: '2', exp: 5 })}${'a'.repeat(5000)}`]) {
    assert.equal(tokenClaims(bad), null, bad.slice(0, 40));
  }
});

interface Asked { url: string; auth: string | null }

function fakeManagement(answers: Record<string, { status: number; body?: unknown } | Error>) {
  const asked: Asked[] = [];
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    asked.push({ url, auth: new Headers(init?.headers).get('authorization') });
    const path = new URL(url).pathname + new URL(url).search;
    const answer = answers[path];
    if (answer instanceof Error) throw answer;
    if (!answer) return new Response('{}', { status: 404 });
    return new Response(JSON.stringify(answer.body ?? {}), { status: answer.status, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  return { fetcher, asked };
}

await check('a tenant admin on their site: a session for that host, never longer than the token', async () => {
  const s = settings({ MGMT_URL: 'http://mgmt:3030/mgmt' });
  const token = fakeToken({ sub: '2', exp: NOW / 1000 + 300 });
  const { fetcher, asked } = fakeManagement({
    '/mgmt/users/2': { status: 200, body: admin({ name: 'Ann' }) },
    '/mgmt/tenantFQDNs?fqdn=a.test': { status: 200, body: { data: A_HOSTS } },
  });
  const result = await exchangeToken(s, token, requestHost('a.test')!, NOW, fetcher);
  assert.equal(result.status, 'ok');
  assert.ok(result.status === 'ok');
  assert.deepEqual(result.session, { sub: 'management:2', name: 'Ann', host: 'a.test', tier: 'full' });
  assert.equal(result.expiresAt, NOW / 1000 + 300);
  // Asked with the user's own token, at the configured path.
  assert.deepEqual(asked.map((a) => a.url), ['http://mgmt:3030/mgmt/users/2', 'http://mgmt:3030/mgmt/tenantFQDNs?fqdn=a.test']);
  assert.ok(asked.every((a) => a.auth === `Bearer ${token}`));
});

await check('the session ends after AUTH_SESSION_TTL when the token lasts longer', async () => {
  const { fetcher } = fakeManagement({
    '/users/2': { status: 200, body: admin() },
    '/tenantFQDNs?fqdn=a.test': { status: 200, body: A_HOSTS },
  });
  const result = await exchangeToken(settings(), fakeToken({ sub: '2', exp: IN_A_DAY }), requestHost('a.test')!, NOW, fetcher);
  assert.ok(result.status === 'ok');
  assert.equal(result.expiresAt, NOW / 1000 + 30 * 60);
});

await check('the same admin on another tenant\'s host name gets nothing', async () => {
  const { fetcher } = fakeManagement({
    '/users/2': { status: 200, body: admin() },
    '/tenantFQDNs?fqdn=b.test': { status: 200, body: { data: [{ fqdn: 'b.test', tenantId: '2' }] } },
  });
  const result = await exchangeToken(settings(), fakeToken({ sub: '2', exp: IN_A_DAY }), requestHost('b.test')!, NOW, fetcher);
  assert.deepEqual(result, { status: 'forbidden', reason: 'other-tenant' });
});

await check('a super admin is not looked up by host name', async () => {
  const { fetcher, asked } = fakeManagement({ '/users/1': { status: 200, body: { id: '1', roles: ['super-admin'], tenantId: null } } });
  const result = await exchangeToken(settings(), fakeToken({ sub: '1', exp: IN_A_DAY }), requestHost('b.test')!, NOW, fetcher);
  assert.equal(result.status, 'ok');
  assert.equal(asked.length, 1);
});

await check('an expired token is not even sent on', async () => {
  const { fetcher, asked } = fakeManagement({});
  const result = await exchangeToken(settings(), fakeToken({ sub: '2', exp: NOW / 1000 - 1 }), requestHost('a.test')!, NOW, fetcher);
  assert.deepEqual(result, { status: 'unauthenticated' });
  assert.equal(asked.length, 0);
});

await check('what the management server refuses, or cannot answer', async () => {
  const token = fakeToken({ sub: '2', exp: IN_A_DAY });
  const site = requestHost('a.test')!;
  const cases: Array<[Record<string, { status: number; body?: unknown } | Error>, string]> = [
    [{ '/users/2': { status: 401 } }, 'unauthenticated'],
    [{ '/users/2': { status: 403 } }, 'forbidden'],
    [{ '/users/2': { status: 500 } }, 'unavailable'],
    [{ '/users/2': new Error('connection refused') }, 'unavailable'],
    [{ '/users/2': { status: 200, body: admin() }, '/tenantFQDNs?fqdn=a.test': { status: 500 } }, 'unavailable'],
    [{ '/users/2': { status: 200, body: admin() }, '/tenantFQDNs?fqdn=a.test': { status: 200, body: 'nonsense' } }, 'forbidden'],
  ];
  for (const [answers, expected] of cases) {
    const { fetcher } = fakeManagement(answers);
    assert.equal((await exchangeToken(settings(), token, site, NOW, fetcher)).status, expected, JSON.stringify(answers));
  }
});

// ── The session ─────────────────────────────────────────────────────────────

console.log('\nthe session');

const cookieFor = async (host: string, expiresAt = NOW / 1000 + 600) => {
  const site = requestHost(host)!;
  const value = await createManagementSessionToken(SECRET, { sub: 'management:2', name: 'Ann', host: site.hostname, tier: 'full' }, Math.floor(expiresAt));
  return `${managementCookieName(site)}=${value}`;
};

await check('a session is valid on the host it was given on, and only there', async () => {
  const s = settings();
  const cookie = await cookieFor('a.test', Date.now() / 1000 + 600);
  assert.equal((await managementSessionOf(s, new Headers({ host: 'a.test', cookie })))?.host, 'a.test');
  assert.equal(await managementSessionOf(s, new Headers({ host: 'b.test', cookie: cookie.replace('a.test', 'b.test') })), null);
  // The cookie of a.test, sent with the Host of b.test: same name, other host.
  assert.equal(await managementSessionOf(s, new Headers({ host: 'b.test', cookie })), null);
  assert.equal(await managementSessionOf(s, new Headers({ cookie })), null);
});

await check('an expired session is nobody', async () => {
  const cookie = await cookieFor('a.test', Date.now() / 1000 - 5);
  assert.equal(await managementSessionOf(settings(), new Headers({ host: 'a.test', cookie })), null);
});

await check('an OIDC session cookie is not a management session, nor the other way round', async () => {
  const oidc = readAuthConfig({
    AUTH_PUBLIC_URL: 'https://a.test', AUTH_SECRET: SECRET, OIDC_ISSUER: 'https://a.test/kc/realms/dev',
    OIDC_CLIENT_ID: 'stats', OIDC_ALLOW_CLAIM: 'roles', OIDC_ALLOW_VALUES: 'stats-viewer',
  }, '');
  assert.ok(oidc.mode === 'oidc');
  const oidcToken = await createSessionToken(oidc, { sub: 'x', name: 'x' });
  assert.equal(await readManagementSessionToken(SECRET, oidcToken), null);
  const site = requestHost('a.test')!;
  assert.equal(await managementSessionOf(settings(), new Headers({ host: 'a.test', cookie: `${managementCookieName(site)}=${oidcToken}` })), null);
  const mgmtToken = await createManagementSessionToken(SECRET, { sub: 'm', name: 'm', host: 'a.test', tier: 'full' }, Math.floor(Date.now() / 1000) + 60);
  assert.equal(await readSessionToken(SECRET, mgmtToken), null);
});

await check('the cookie: host-only, under the sub-path, Secure except on this computer', () => {
  const s = settings();
  const remote = managementCookie(s, requestHost('a.test')!, 'v', 600);
  assert.match(remote, /^__Secure-stats_mgmt=v; Path=\/stats; Max-Age=600; HttpOnly; SameSite=Strict; Secure$/);
  assert.doesNotMatch(remote, /Domain/i);
  assert.equal(managementCookie(s, requestHost('localhost:3000')!, 'v', 0), 'stats_mgmt=v; Path=/stats; Max-Age=0; HttpOnly; SameSite=Strict');
});

await check('"Sign out" leaves a marker that stops the automatic sign-in, and the next sign-in clears it', () => {
  const s = settings();
  const site = requestHost('a.test')!;
  // Lax, so a link from another site finds it; kept across browser restarts, like the eduMEET token.
  assert.equal(signedOutCookie(s, site, true), 'stats_signed_out=1; Path=/stats; HttpOnly; SameSite=Lax; Max-Age=34560000; Secure');
  assert.equal(signedOutCookie(s, site, false), 'stats_signed_out=; Path=/stats; HttpOnly; SameSite=Lax; Max-Age=0; Secure');
  assert.equal(isSignedOut(new Headers({ cookie: 'x=1; stats_signed_out=1' })), true);
  assert.equal(isSignedOut(new Headers({ cookie: 'stats_signed_out=' })), false);
  assert.equal(isSignedOut(new Headers({})), false);
});

// ── One folder per request ──────────────────────────────────────────────────

console.log('\none folder per request');

await check('with the eduMEET sign-in, a key without a folder is an error, not the whole bucket', () => {
  assert.throws(() => withRequestFolder('', { AUTH_MODE: 'management' }), /outside a signed-in request/);
  assert.equal(withRequestFolder('', {}), '');
  assert.equal(withRequestFolder('root/', {}), 'root/');
  assert.equal(runInFolder('a.test', () => withRequestFolder('root/', { AUTH_MODE: 'management' })), 'root/a.test/');
  assert.equal(currentFolder(), undefined);
});

await check('a folder is one name', () => {
  for (const bad of ['', 'a/b', '.', '..']) assert.throws(() => runInFolder(bad, () => 0), bad);
});

/** Enough of ListObjectsV2 for the room list: path style, delimiter or not. */
function fakeStorage(keys: string[]) {
  const asked: string[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://storage');
    const prefix = url.searchParams.get('prefix') ?? '';
    const delimiter = url.searchParams.get('delimiter');
    asked.push(prefix);
    const below = keys.filter((k) => k.startsWith(prefix));
    const folders = delimiter
      ? [...new Set(below.map((k) => k.slice(prefix.length)).filter((k) => k.includes('/')).map((k) => prefix + k.split('/')[0] + '/'))]
      : [];
    const contents = delimiter ? below.filter((k) => !k.slice(prefix.length).includes('/')) : below;
    const xml = `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>b</Name><Prefix>${prefix}</Prefix><KeyCount>${contents.length}</KeyCount><MaxKeys>1000</MaxKeys><IsTruncated>false</IsTruncated>${contents
      .map((k) => `<Contents><Key>${k}</Key><LastModified>2026-11-30T10:00:00.000Z</LastModified><Size>1</Size></Contents>`)
      .join('')}${folders.map((p) => `<CommonPrefixes><Prefix>${p}</Prefix></CommonPrefixes>`).join('')}</ListBucketResult>`;
    res.writeHead(200, { 'Content-Type': 'application/xml' });
    res.end(xml);
  });
  return { server, asked };
}

const KEYS = [
  'root/a.test/room-a/call-1/client-1.jsonl',
  'root/b.test/room-b/call-2/client-2.jsonl',
  'root/b.test/room-b2/call-3/client-3.jsonl',
];

const { server, asked } = fakeStorage(KEYS);
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const STORAGE = {
  ...GOOD,
  S3_BUCKET: 'b',
  S3_ENDPOINT: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
  S3_PREFIX: 'root',
  S3_REGION: 'us-east-1',
  S3_ACCESS_KEY_ID: 'k',
  S3_SECRET_ACCESS_KEY: 's',
  S3_FORCE_PATH_STYLE: 'true',
};

try {
  await check('two tenants asking for their room lists at once each get their own', async () => {
    await withEnv(STORAGE, async () => {
      const [a, b] = await Promise.all([
        runInFolder('a.test', () => listFolders('')),
        runInFolder('b.test', () => listFolders('')),
      ]);
      assert.deepEqual(a.entries.map((e) => e.id), ['room-a']);
      assert.deepEqual(b.entries.map((e) => e.id).sort(), ['room-b', 'room-b2']);
      assert.ok(asked.includes('root/a.test/') && asked.includes('root/b.test/'));
    });
  });

  await check('a cached answer for one tenant is not handed to the next', async () => {
    await withEnv(STORAGE, async () => {
      await runInFolder('a.test', () => listFolders(''));
      const b = await runInFolder('b.test', () => listFolders(''));
      assert.deepEqual(b.entries.map((e) => e.id).sort(), ['room-b', 'room-b2']);
    });
  });

  await check('through guarded(): the session\'s folder, and a 401 on another host', async () => {
    await withEnv(STORAGE, async () => {
      const handler = guarded(async () => Response.json((await listFolders('')).entries.map((e) => e.id)));
      const cookie = await cookieFor('a.test', Date.now() / 1000 + 600);
      const own = await handler(new Request('http://dashboard/stats/api', { headers: { host: 'a.test', cookie } }), {});
      assert.equal(own.status, 200);
      assert.deepEqual(await own.json(), ['room-a']);
      const other = await handler(new Request('http://dashboard/stats/api', { headers: { host: 'b.test', cookie } }), {});
      assert.equal(other.status, 401);
      const none = await handler(new Request('http://dashboard/stats/api', { headers: { host: 'a.test' } }), {});
      assert.equal(none.status, 401);
    });
  });
} finally {
  server.close();
}

console.log(`\n${passed} checks passed`);
