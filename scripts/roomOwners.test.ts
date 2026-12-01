/**
 * Room owners: their rooms only, calls since each room was created, and never
 * a full network address or a device name.
 *
 *   node --experimental-strip-types scripts/roomOwners.test.ts
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readAuthConfig, type ManagementSettings } from '../src/lib/auth/config.ts';
import { guarded } from '../src/lib/auth/guard.ts';
import { createManagementSessionToken, readManagementSessionToken, type ManagementSession } from '../src/lib/auth/session.ts';
import { exchangeToken, managementCookie, managementCookieName, ownedRooms, requestHost, type ManagementUser } from '../src/edumeet/management.ts';
import { maskAddress, redact, redactJsonLines } from '../src/edumeet/redact.ts';
import { assertKeyInScope, filterListing, runInFolder } from '../src/edumeet/scope.ts';
import { getObjectStream, listFolders, listObjects } from '../src/lib/s3.ts';
import { BASE_PATH } from '../src/lib/basePath.ts';

let passed = 0;
async function check(name: string, fn: () => void | Promise<void>) {
  await fn();
  passed += 1;
  console.log(`  ok  ${name}`);
}

const SECRET = 'a-secret-of-at-least-thirty-two-characters';
const settings = (): ManagementSettings => {
  const config = readAuthConfig({ AUTH_MODE: 'management', AUTH_SECRET: SECRET, MGMT_URL: 'http://mgmt:3030', S3_PROXY_STREAMS: 'true' }, '/stats');
  assert.equal(config.mode, 'management');
  return config as ManagementSettings;
};

const IP_SHAPED = /\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b|\b[0-9a-f]{1,4}(:[0-9a-f]{1,4}){4,7}\b/i;

// ── The session ─────────────────────────────────────────────────────────────

console.log('the session');

await check('a room owner session carries the rooms, and only a known tier is a session', async () => {
  const exp = Math.floor(Date.now() / 1000) + 60;
  const owner: ManagementSession = { sub: 'management:3', name: 'Cy', host: 'a.test', tier: 'rooms', rooms: [{ name: 'room-1', since: 5 }] };
  const read = await readManagementSessionToken(SECRET, await createManagementSessionToken(SECRET, owner, exp));
  assert.deepEqual(read, { ...owner, expiresAt: exp });

  const { SignJWT } = await import('jose');
  const key = new TextEncoder().encode(SECRET);
  const make = (payload: Record<string, unknown>) =>
    new SignJWT(payload).setProtectedHeader({ alg: 'HS256' }).setIssuer('edumeet-stats-dashboard')
      .setAudience('management-session').setExpirationTime(exp).sign(key);
  for (const payload of [
    { sub: 'm', host: 'a.test' },
    { sub: 'm', host: 'a.test', tier: 'admin' },
    { sub: 'm', host: 'a.test', tier: 'rooms' },
    { sub: 'm', host: 'a.test', tier: 'rooms', rooms: [] },
    { sub: 'm', host: 'a.test', tier: 'rooms', rooms: [['room-1', '5']] },
  ]) {
    assert.equal(await readManagementSessionToken(SECRET, await make(payload)), null, JSON.stringify(payload));
  }
});

// ── Who is a room owner ─────────────────────────────────────────────────────

console.log('\nwho is a room owner');

const NOW = Date.parse('2026-11-30T12:00:00Z');
const fakeToken = (payload: Record<string, unknown>) => {
  const part = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
  return `${part({ alg: 'RS256' })}.${part(payload)}.c2ln`;
};
const plain: ManagementUser = { id: '3', email: 'cy@a.test', tenantId: '1', roles: null, tenantAdmin: false, tenantOwner: false };

function fakeManagement(answers: Record<string, { status: number; body?: unknown }>) {
  return (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    const answer = answers[url.pathname + url.search];
    return new Response(JSON.stringify(answer?.body ?? {}), { status: answer?.status ?? 404 });
  }) as typeof fetch;
}

const OWNER_ANSWERS = {
  '/users/3': { status: 200, body: plain },
  '/tenantFQDNs?fqdn=a.test': { status: 200, body: { data: [{ fqdn: 'a.test', tenantId: '1' }] } },
  '/roomOwners?userId=3&$limit=50&$skip=0&$sort[roomId]=-1&$sort[id]=-1': {
    status: 200,
    body: { data: [{ roomId: '1', userId: '3' }, { roomId: '2', userId: '3' }, { roomId: '3', userId: '3' }, { roomId: '9', userId: '7' }] },
  },
  '/rooms/1': { status: 200, body: { id: '1', name: 'room-1', tenantId: '1', createdAt: '1796000000000' } },
  // Another tenant's room, and a name the media node cannot file: neither counts.
  '/rooms/2': { status: 200, body: { id: '2', name: 'room-b', tenantId: '2', createdAt: '1796000000000' } },
  '/rooms/3': { status: 200, body: { id: '3', name: 'a room', tenantId: '1', createdAt: '1796000000000' } },
  // Somebody else's ownership row: never asked for.
  '/rooms/9': { status: 200, body: { id: '9', name: 'room-9', tenantId: '1', createdAt: '1796000000000' } },
};

await check('an ordinary user who owns rooms on a site of their tenant gets those rooms, since their creation', async () => {
  const result = await exchangeToken(settings(), fakeToken({ sub: '3', exp: NOW / 1000 + 3600 }), requestHost('a.test')!, NOW, fakeManagement(OWNER_ANSWERS));
  assert.ok(result.status === 'ok', JSON.stringify(result));
  assert.equal(result.session.tier, 'rooms');
  assert.deepEqual(result.session.rooms, [{ name: 'room-1', since: 1796000000000 }]);
});

await check('on a site of another tenant, or without rooms, an ordinary user gets nothing', async () => {
  const other = await exchangeToken(settings(), fakeToken({ sub: '3', exp: NOW / 1000 + 3600 }), requestHost('b.test')!, NOW,
    fakeManagement({ ...OWNER_ANSWERS, '/tenantFQDNs?fqdn=b.test': { status: 200, body: { data: [{ fqdn: 'b.test', tenantId: '2' }] } } }));
  assert.equal(other.status, 'forbidden');
  const none = await exchangeToken(settings(), fakeToken({ sub: '3', exp: NOW / 1000 + 3600 }), requestHost('a.test')!, NOW,
    fakeManagement({ ...OWNER_ANSWERS, '/roomOwners?userId=3&$limit=50&$skip=0&$sort[roomId]=-1&$sort[id]=-1': { status: 200, body: { data: [] } } }));
  assert.deepEqual(none, { status: 'forbidden', reason: 'no-rooms' });
});

await check('many rooms with long names: the cookie stays under 4 KB, the newest rooms kept', async () => {
  const name = (i: number) => `r${String(i).padStart(3, '0')}${'x'.repeat(124)}`;
  const answers: Record<string, { status: number; body?: unknown }> = {
    ...OWNER_ANSWERS,
    '/roomOwners?userId=3&$limit=50&$skip=0&$sort[roomId]=-1&$sort[id]=-1': { status: 200, body: { data: Array.from({ length: 40 }, (_, i) => ({ roomId: String(i + 1), userId: '3' })) } },
  };
  for (let i = 1; i <= 40; i++) answers[`/rooms/${i}`] = { status: 200, body: { id: String(i), name: name(i), tenantId: '1', createdAt: String(1796000000000 + i) } };
  const result = await exchangeToken(settings(), fakeToken({ sub: '3', exp: NOW / 1000 + 3600 }), requestHost('a.test')!, NOW, fakeManagement(answers));
  assert.ok(result.status === 'ok' && result.session.rooms);
  assert.ok(result.session.rooms.length > 5 && result.session.rooms.length < 40, String(result.session.rooms.length));
  assert.equal(result.session.rooms[0].name, name(40));
  const cookie = managementCookie(settings(), requestHost('a.test')!, await createManagementSessionToken(SECRET, result.session, NOW / 1000 + 600), 600);
  assert.ok(cookie.length < 4000, String(cookie.length));
});

await check('ownership rows in pages of what the server gives: 50 at a time, until its total', async () => {
  const rows = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ roomId: String(from + i), userId: '3' }));
  const answers: Record<string, { status: number; body?: unknown }> = {
    ...OWNER_ANSWERS,
    '/roomOwners?userId=3&$limit=50&$skip=0&$sort[roomId]=-1&$sort[id]=-1': { status: 200, body: { total: 70, data: rows(101, 50) } },
    // The server may give fewer than asked for: the next page starts after what came.
    '/roomOwners?userId=3&$limit=50&$skip=50&$sort[roomId]=-1&$sort[id]=-1': { status: 200, body: { total: 70, data: rows(151, 15) } },
    '/roomOwners?userId=3&$limit=50&$skip=65&$sort[roomId]=-1&$sort[id]=-1': { status: 200, body: { total: 70, data: rows(166, 5) } },
  };
  answers['/rooms/170'] = { status: 200, body: { id: '170', name: 'last-room', tenantId: '1', createdAt: '1796000000000' } };
  const result = await exchangeToken(settings(), fakeToken({ sub: '3', exp: NOW / 1000 + 3600 }), requestHost('a.test')!, NOW, fakeManagement(answers));
  assert.ok(result.status === 'ok', JSON.stringify(result));
  assert.deepEqual(result.session.rooms, [{ name: 'last-room', since: 1796000000000 }]);
});

await check('more ownership rows than are read: asked newest first, so the oldest stay unread, and it is said', async () => {
  const ORDER = '&$sort[roomId]=-1&$sort[id]=-1';
  // 620 rows, rooms 1000 down to 381, as the server gives them in that order.
  const answers: Record<string, { status: number; body?: unknown }> = { ...OWNER_ANSWERS };
  for (let skip = 0; skip < 620; skip += 50) {
    const data = Array.from({ length: Math.min(50, 620 - skip) }, (_, i) => ({ roomId: String(1000 - skip - i), userId: '3' }));
    answers[`/roomOwners?userId=3&$limit=50&$skip=${skip}${ORDER}`] = { status: 200, body: { total: 620, data } };
  }
  answers['/rooms/1000'] = { status: 200, body: { id: '1000', name: 'newest-room', tenantId: '1', createdAt: '1796000000000' } };
  // Among the rows read, but not among the 200 newest rooms looked up.
  answers['/rooms/700'] = { status: 200, body: { id: '700', name: 'older-room', tenantId: '1', createdAt: '1795000000000' } };
  const asked: string[] = [];
  const management = fakeManagement(answers);
  const fetcher = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    asked.push(url.pathname + url.search);
    return management(input);
  }) as typeof fetch;
  const owned = await ownedRooms(settings(), fakeToken({ sub: '3', exp: NOW / 1000 + 3600 }), '3', plain, fetcher);
  assert.ok(typeof owned === 'object', String(owned));
  assert.deepEqual(owned.rooms, [{ name: 'newest-room', since: 1796000000000 }]);
  assert.equal(owned.cut, true);
  const pages = asked.filter((a) => a.startsWith('/roomOwners'));
  // Ten pages, 500 rows, each in the fixed order; the eleventh is not asked for.
  assert.equal(pages.length, 10);
  assert.ok(pages.every((a) => a.endsWith(ORDER)), pages[0]);
  assert.equal(pages.at(-1), `/roomOwners?userId=3&$limit=50&$skip=450${ORDER}`);
  assert.ok(asked.includes('/rooms/801') && !asked.includes('/rooms/800'));

  // All rows read and all rooms looked up: nothing was cut.
  const all = await ownedRooms(settings(), fakeToken({ sub: '3', exp: NOW / 1000 + 3600 }), '3', plain, fakeManagement(OWNER_ANSWERS));
  assert.ok(typeof all === 'object' && all.cut === false, JSON.stringify(all));
});

await check('the media node\'s shared folder and a name the redaction changes are no room of anybody\'s', async () => {
  const answers: Record<string, { status: number; body?: unknown }> = {
    ...OWNER_ANSWERS,
    '/roomOwners?userId=3&$limit=50&$skip=0&$sort[roomId]=-1&$sort[id]=-1': { status: 200, body: { data: [{ roomId: '1', userId: '3' }, { roomId: '4', userId: '3' }, { roomId: '5', userId: '3' }] } },
    '/rooms/4': { status: 200, body: { id: '4', name: 'unknown-room', tenantId: '1', createdAt: '1796000000000' } },
    '/rooms/5': { status: 200, body: { id: '5', name: '81.166.12.34', tenantId: '1', createdAt: '1796000000000' } },
  };
  const result = await exchangeToken(settings(), fakeToken({ sub: '3', exp: NOW / 1000 + 3600 }), requestHost('a.test')!, NOW, fakeManagement(answers));
  assert.ok(result.status === 'ok', JSON.stringify(result));
  assert.deepEqual(result.session.rooms?.map((r) => r.name), ['room-1']);
});

await check('the fixed API routes are no room either: health, session', async () => {
  const answers: Record<string, { status: number; body?: unknown }> = {
    ...OWNER_ANSWERS,
    '/roomOwners?userId=3&$limit=50&$skip=0&$sort[roomId]=-1&$sort[id]=-1': { status: 200, body: { data: [{ roomId: '1', userId: '3' }, { roomId: '6', userId: '3' }, { roomId: '7', userId: '3' }] } },
    '/rooms/6': { status: 200, body: { id: '6', name: 'health', tenantId: '1', createdAt: '1796000000000' } },
    '/rooms/7': { status: 200, body: { id: '7', name: 'session', tenantId: '1', createdAt: '1796000000000' } },
  };
  const result = await exchangeToken(settings(), fakeToken({ sub: '3', exp: NOW / 1000 + 3600 }), requestHost('a.test')!, NOW, fakeManagement(answers));
  assert.ok(result.status === 'ok', JSON.stringify(result));
  assert.deepEqual(result.session.rooms?.map((r) => r.name), ['room-1']);
});

await check('two rooms by the same name: one entry, the newest bound', async () => {
  const answers: Record<string, { status: number; body?: unknown }> = {
    ...OWNER_ANSWERS,
    '/roomOwners?userId=3&$limit=50&$skip=0&$sort[roomId]=-1&$sort[id]=-1': { status: 200, body: { data: [{ roomId: '1', userId: '3' }, { roomId: '8', userId: '3' }] } },
    '/rooms/8': { status: 200, body: { id: '8', name: 'room-1', tenantId: '1', createdAt: '1796100000000' } },
  };
  const result = await exchangeToken(settings(), fakeToken({ sub: '3', exp: NOW / 1000 + 3600 }), requestHost('a.test')!, NOW, fakeManagement(answers));
  assert.ok(result.status === 'ok', JSON.stringify(result));
  assert.deepEqual(result.session.rooms, [{ name: 'room-1', since: 1796100000000 }]);
});

await check('a tenant admin stays a full view', async () => {
  const admin = { ...plain, tenantAdmin: true };
  const result = await exchangeToken(settings(), fakeToken({ sub: '3', exp: NOW / 1000 + 3600 }), requestHost('a.test')!, NOW,
    fakeManagement({ ...OWNER_ANSWERS, '/users/3': { status: 200, body: admin } }));
  assert.ok(result.status === 'ok');
  assert.equal(result.session.tier, 'full');
  assert.equal(result.session.rooms, undefined);
});

// ── Keys and listings ───────────────────────────────────────────────────────

console.log('\nkeys and listings');

const ROOMS = new Map([['room', 1000]]);

await check('only the owner\'s room, whole segments, and only the checked call', () => {
  runInFolder('a.test', () => {
    assertKeyInScope('');
    assertKeyInScope('room/');
    for (const bad of ['room-2/', 'roomx/', 'room', 'other/call/x', 'room/call/x', 'room//x']) {
      assert.throws(() => assertKeyInScope(bad), /outside|not a folder/, bad);
    }
  }, { rooms: ROOMS });
  runInFolder('a.test', () => {
    assertKeyInScope('room/call/client.jsonl');
    assert.throws(() => assertKeyInScope('room/call-2/client.jsonl'));
  }, { rooms: ROOMS, call: { room: 'room', call: 'call' } });
  // A full view is not limited.
  runInFolder('a.test', () => assertKeyInScope('anything/at/all'));
});

await check('the room list shows the owner\'s rooms, a room\'s list the calls since its creation', () => {
  runInFolder('a.test', () => {
    assert.deepEqual(filterListing('', [{ id: 'room' }, { id: 'room-2' }, { id: 'roomx' }]).map((e) => e.id), ['room']);
    const calls = [{ id: 'old', lastModified: 999 }, { id: 'new', lastModified: 1000 }, { id: 'unknown' }];
    assert.deepEqual(filterListing('room/', calls).map((e) => e.id), ['new']);
    assert.deepEqual(filterListing('room-2/', calls), []);
  }, { rooms: ROOMS });
});

// ── Redaction ───────────────────────────────────────────────────────────────

console.log('\nredaction');

await check('addresses keep their start: two numbers of IPv4, two groups of IPv6', () => {
  assert.equal(maskAddress('192.168.1.23'), '192.168.x.x');
  assert.equal(maskAddress('2001:db8:85a3::8a2e:370:7334'), '2001:db8::x');
  assert.equal(maskAddress('fe80::1'), 'fe80:0::x');
  assert.equal(maskAddress('[2001:db8:1:2:3:4:5:6]:443'), '[2001:db8::x]:443');
  assert.equal(maskAddress('3f1c5a7e-1111-2222-3333-444455556666.local'), 'x.local');
  assert.equal(maskAddress('relay.example.org'), 'x');
});

const SAMPLE = {
  callId: 'call', clientId: 'c1', timestamp: 1,
  attachments: { displayName: 'Ann Smith', tenantFqdn: 'a.test' },
  peerConnections: [{
    iceCandidates: [
      { address: '81.166.12.34', relatedAddress: '192.168.1.23', port: 50000, url: 'turn:158.38.2.18:3478?transport=udp', candidateType: 'srflx' },
      { address: '2a02:2121:1:2:3:4:5:6', candidateType: 'host' },
    ],
    dataChannels: [{ label: 'observertc-samples', state: 'open' }],
  }],
  clientMetaItems: [{ type: 'MEDIA_DEVICE', payload: { label: 'Logitech BRIO (046d:085e)', deviceId: 'abc', groupId: 'def', kind: 'videoinput' } }],
  clientEvents: [{ type: 'ICE_SELECTED_CANDIDATE_PAIR_CHANGED', payload: { label: 'FaceTime HD Camera', to: { localAddress: '192.168.1.23', remoteAddress: '158.38.2.18' }, note: 'via 10.0.0.7' } }],
};

await check('a client sample: names stay, addresses are cut, device names and ids are gone', () => {
  const out = redact(SAMPLE) as typeof SAMPLE;
  const text = JSON.stringify(out);
  assert.equal(out.attachments.displayName, 'Ann Smith');
  assert.equal(out.peerConnections[0].iceCandidates[0].address, '81.166.x.x');
  assert.equal(out.peerConnections[0].iceCandidates[0].relatedAddress, '192.168.x.x');
  assert.equal(out.peerConnections[0].iceCandidates[1].address, '2a02:2121::x');
  assert.equal(out.peerConnections[0].dataChannels[0].label, 'observertc-samples');
  // The router's data producers and consumers keep the labels the app gave them.
  const router = redact({ dataProducers: [{ label: 'chat' }], dataConsumers: [{ label: 'chat' }] }) as { dataProducers: Array<{ label: string }> };
  assert.equal(router.dataProducers[0].label, 'chat');
  // A label anywhere else is removed, even where none was seen before.
  assert.deepEqual(redact({ somethingNew: [{ label: 'Jabra Evolve 65' }] }), { somethingNew: [{}] });
  assert.doesNotMatch(text, /Logitech|FaceTime|"deviceId"|"groupId"|abc|def/);
  assert.doesNotMatch(text, IP_SHAPED);
  // The argument is left as it was.
  assert.equal(SAMPLE.peerConnections[0].iceCandidates[0].address, '81.166.12.34');
});

await check('versions stay, clock times stay, IPv6 inside text is masked', () => {
  const out = redact({
    browser: { name: 'Chrome', version: '131.0.0.0' },
    userAgent: 'Mozilla/5.0 Chrome/131.0.0.0 Safari/537.36',
    note: 'joined at 12:34:56',
    candidate: 'candidate:1 1 udp 2122 2001:db8:1:2:3:4:5:6 54321 typ host',
    url: 'turn:[2001:db8::1]:3478',
  }) as Record<string, unknown>;
  assert.deepEqual(out.browser, { name: 'Chrome', version: '131.0.0.0' });
  assert.equal(out.userAgent, 'Mozilla/5.0 Chrome/131.0.0.0 Safari/537.36');
  assert.equal(out.note, 'joined at 12:34:56');
  assert.equal(out.candidate, 'candidate:1 1 udp 2122 2001:db8::x 54321 typ host');
  assert.equal(out.url, 'turn:[2001:db8::x]:3478');
});

await check('the repository\'s real router sample and call summary come out without a full address', () => {
  for (const file of ['scripts/fixtures/mediasoup-router.json', 'scripts/fixtures/call-summary.json']) {
    const text = JSON.stringify(redact(JSON.parse(readFileSync(file, 'utf8'))));
    assert.doesNotMatch(text, IP_SHAPED, file);
  }
});

await check('JSON lines: each line redacted, a line that does not parse is dropped', async () => {
  const input = `${JSON.stringify(SAMPLE)}\n{"broken": 81.166.12.34\n${JSON.stringify({ address: '10.1.2.3' })}`;
  const out = await new Response(new Response(input).body!.pipeThrough(redactJsonLines())).text();
  const lines = out.trim().split('\n');
  assert.equal(lines.length, 2);
  assert.equal(JSON.parse(lines[1]).address, '10.1.x.x');
  assert.doesNotMatch(out, IP_SHAPED);
});

await check('device names under any name ending in label, device ids under any name ending in id', () => {
  const out = redact({
    clientEvents: [{ type: 'MEDIA_TRACK_ADDED', payload: { deviceLabel: 'Logitech BRIO', trackLabel: 'FaceTime HD Camera', audioInputDeviceId: 'abc', kind: 'video' } }],
    clientIssues: [{ payload: { deviceLabel: 'Jabra Evolve 65' } }],
  });
  assert.doesNotMatch(JSON.stringify(out), /Logitech|FaceTime|Jabra|abc/);
  assert.match(JSON.stringify(out), /"kind":"video"/);
});

await check('addresses inside text: IPv4 in IPv6, after a word, a colon or an underscore', () => {
  const out = redact({
    candidate: 'candidate:1 1 udp 1 ::ffff:81.166.12.34 5000 typ srflx',
    nat64: 'via 64:ff9b::81.166.12.34',
    a: 'remote:2001:db8:1:2:3:4:5:6',
    b: 'ip_81.166.12.34',
    c: 'peer=81.166.12.34:5000',
  }) as Record<string, string>;
  assert.equal(out.candidate, 'candidate:1 1 udp 1 ::ffff:81.166.x.x 5000 typ srflx');
  assert.equal(out.nat64, 'via 64:ff9b::x');
  assert.equal(out.b, 'ip_81.166.x.x');
  assert.equal(out.c, 'peer=81.166.x.x:5000');
  assert.doesNotMatch(JSON.stringify(out), IP_SHAPED);
  assert.doesNotMatch(out.a, /3:4:5:6/);
  // Dotted runs longer than an address, an IPv6 address followed by a number, a key.
  const more = redact({
    port: 'at 81.166.12.34.5000',
    dot: 'v.81.166.12.34',
    six: '2001:db8:1:2:3:4:5:6.5',
    byAddress: { '81.166.12.34': 1 },
  }) as Record<string, unknown>;
  assert.doesNotMatch(JSON.stringify(more), /166\.12|3:4:5:6/);
  // Not addresses: a clock time, three dotted numbers.
  assert.deepEqual(redact({ t: '12:34:56', n: '2026.11.30' }), { t: '12:34:56', n: '2026.11.30' });
});

await check('versions are kept by exact field name only', () => {
  const out = redact({ conversionError: 'gateway 81.166.12.34', version: '131.0.0.0', tlsVersion: '1.3', myVersionNote: '81.166.12.34' }) as Record<string, string>;
  assert.equal(out.conversionError, 'gateway 81.166.x.x');
  assert.equal(out.myVersionNote, '81.166.x.x');
  assert.equal(out.version, '131.0.0.0');
});

await check('a mixed address is masked whole: with a port or more numbers after it, a first number written long, a prefix too long', () => {
  const text = (value: string) => (redact({ t: value }) as { t: string }).t;
  assert.equal(text('::ffff:81.166.12.34.5000'), '::ffff:81.166.x.x');
  assert.equal(text('::ffff:0081.166.12.34'), '::ffff:0081.166.x.x');
  assert.equal(text('::ffff:81.166.12.34:443'), '::ffff:81.166.x.x:443');
  assert.equal(text('[::ffff:81.166.12.34]:5000'), '[::ffff:81.166.x.x]:5000');
  assert.equal(text('64:ff9b::81.166.12.34.5'), '64:ff9b::x');
  assert.equal(text('2001:db8:1:2:3:4:81.166.12.34.5000'), '2001:db8::x');
  // Nine groups are no address, but they hold one.
  assert.equal(text('2001:db8:1:2:3:4:5:6:81.166.12.34'), '2001:db8::x');
  // Numbers after a plain IPv6 address go with it.
  assert.equal(text('2001:db8:1:2:3:4:5:6.5'), '2001:db8::x');
  // A clock time with a fraction is no address, and the IPv4 next to it still is one.
  assert.equal(text('at 12:34:56.789 from 81.166.12.34.5000'), 'at 12:34:56.789 from 81.166.x.x');
  // No form of it leaves more than the start of either address readable.
  for (const prefix of ['', 'x', 'ip_', 'remote:', '::ffff:', '::ffff:00', '::', '64:ff9b::', '2001:db8:a1:b2:c3:d4:', '[', 'udp ', '/', '.', ':', '1.']) {
    for (const suffix of ['', '.5000', '.5', ':443', ']:5000', '/24', ':1:2', '.', '::', '%eth0']) {
      for (const address of ['81.166.212.234', '2001:db8:a1:b2:c3:d4:e5:f6', '::ffff:81.166.212.234']) {
        assert.doesNotMatch(text(`${prefix}${address}${suffix}`), /212|234|a1|b2|c3|d4|e5|f6/, `${prefix}${address}${suffix}`);
      }
    }
  }
});

await check('of an IPv6 address the third and fourth group are never shown, in whatever form it comes', async () => {
  // With four groups kept, an address named one subscriber's line.
  const address = '2a02:2121:aaaa:bbbb:1:2:3:4';
  const forms: unknown[] = [
    { address },
    { ip: `[${address}]:443` },
    { candidate: `candidate:1 1 udp 2122 ${address} 54321 typ host` },
    { url: `turn:[${address}]:3478?transport=udp` },
    { text: `from ${address}.5000` },
    { text: `${address}:9` },
    { text: '2a02:2121:aaaa:bbbb::1' },
    { text: '2a02:2121:aaaa:bbbb::81.166.12.34' },
    { payload: JSON.stringify({ localAddress: address, note: `seen at ${address}` }) },
    { userAgent: `x ${address} Chrome/131.0.0.0` },
    { version: address },
    { nested: [{ list: [address, `[${address}]`] }] },
  ];
  for (const form of forms) {
    const shown = JSON.stringify(redact(form));
    assert.doesNotMatch(shown, /aaaa|bbbb/i, JSON.stringify(form));
    // The provider's block stays, so a network can still be told from another.
    assert.match(shown, /2a02:2121::x/, JSON.stringify(form));
  }
  // After a word that ends in hex letters the run starts there, and its first two groups are kept: less of the address.
  assert.deepEqual(redact({ text: `remote:${address}` }), { text: 'remote:2a02::x' });
  const lines = await new Response(new Response(`${JSON.stringify({ address })}\n`).body!.pipeThrough(redactJsonLines())).text();
  assert.equal(lines, `${JSON.stringify({ address: '2a02:2121::x' })}\n`);
});

await check('in a version field only a version is kept: the whole value, or after a product\'s slash', () => {
  const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.2903.86';
  assert.deepEqual(redact({ userAgent: UA, version: '131.0.6778.86', browserVersion: ' 17.1.2.3 ' }), { userAgent: UA, version: '131.0.6778.86', browserVersion: ' 17.1.2.3 ' });
  // Anything else in such a field is treated like any other text.
  assert.deepEqual(redact({ userAgent: 'x 81.166.12.34 2001:db8:1:2:3:4:5:6 Chrome/131.0.0.0' }), { userAgent: 'x 81.166.x.x 2001:db8::x Chrome/131.0.0.0' });
  assert.deepEqual(redact({ version: 'built on 81.166.12.34' }), { version: 'built on 81.166.x.x' });
  assert.deepEqual(redact({ userAgent: '{"deviceId":"abc","label":"Logitech","ip":"81.166.12.34"}' }), { userAgent: '{"ip":"81.166.x.x"}' });
  assert.deepEqual(redact({ meta: { version: ['81.166.12.34 and more'] } }), { meta: { version: ['81.166.x.x and more'] } });
});

await check('a payload kept as a JSON string, as older samples do, is redacted as JSON', () => {
  const payload = JSON.stringify({ label: 'Logitech BRIO', deviceId: 'abc', groupId: 'def', kind: 'videoinput', nested: JSON.stringify({ ip: '81.166.12.34' }) });
  const out = redact({ clientMetaItems: [{ type: 'MEDIA_DEVICE', payload }] }) as { clientMetaItems: Array<{ payload: string }> };
  const text = out.clientMetaItems[0].payload;
  assert.deepEqual(Object.keys(JSON.parse(text)), ['kind', 'nested']);
  assert.doesNotMatch(text, /Logitech|abc|def/);
  assert.doesNotMatch(text, IP_SHAPED);
  // Text that only looks like JSON stays text, masked.
  assert.equal(redact('{not json 81.166.12.34'), '{not json 81.166.x.x');
});

await check('nesting deeper than any sample is not passed on', () => {
  let deep: unknown = { address: '81.166.12.34' };
  for (let i = 0; i < 100; i++) deep = { d: deep };
  assert.doesNotMatch(JSON.stringify(redact(deep)), /81\.166\.12/);
});

// ── Through guarded(), against storage ──────────────────────────────────────

console.log('\nthrough guarded()');

const ROOM_CREATED = Date.parse('2026-11-30T10:00:00Z');
const summary = (startedAt: number, clientIds: string[]) => JSON.stringify({ callId: 'x', startedAt, endedAt: startedAt + 1000, clients: { clientIds } });
let storageRequests = 0;
/** A part begun after the room was created. */
const PART = `c1~${Date.parse('2026-11-30T10:30:00Z')}.jsonl`;
const OBJECTS: Record<string, { body: string; at: string }> = {
  'a.test/room-1/old-call/c1.jsonl': { body: `${JSON.stringify(SAMPLE)}\n`, at: '2026-11-29T10:00:00Z' },
  [`a.test/room-1/new-call/c1~${Date.parse('2026-11-30T10:30:00Z')}.jsonl`]: { body: `${JSON.stringify(SAMPLE)}\n`, at: '2026-11-30T11:00:00Z' },
  'a.test/room-1/new-call/call-summary-s1.json': { body: summary(Date.parse('2026-11-30T10:30:00Z'), ['c1']), at: '2026-11-30T11:00:00Z' },
  // Ended, with parts only: each part's name says when it began.
  [`a.test/room-1/parts-call/c1~${Date.parse('2026-11-30T10:40:00Z')}.jsonl`]: { body: `${JSON.stringify(SAMPLE)}\n`, at: '2026-11-30T11:00:00Z' },
  'a.test/room-1/parts-call/call-summary-s1.json': { body: summary(Date.parse('2026-11-30T10:40:00Z'), []), at: '2026-11-30T11:00:00Z' },
  // Still running: no summary yet, so when it began is not known.
  'a.test/room-1/running-call/c1.jsonl': { body: `${JSON.stringify(SAMPLE)}\n`, at: '2026-11-30T11:00:00Z' },
  // Ended, with parts, the summary without startedAt: the parts' names are enough.
  [`a.test/room-1/nostart-call/c1~${Date.parse('2026-11-30T10:30:00Z')}.jsonl`]: { body: `${JSON.stringify(SAMPLE)}\n`, at: '2026-11-30T11:00:00Z' },
  'a.test/room-1/nostart-call/call-summary-s1.json': { body: JSON.stringify({ callId: 'x', clients: { clientIds: ['c1'] }, endedAt: 1 }), at: '2026-11-30T11:00:00Z' },
  // A summary that is no summary.
  [`a.test/room-1/null-call/c1~${Date.parse('2026-11-30T10:30:00Z')}.jsonl`]: { body: `${JSON.stringify(SAMPLE)}\n`, at: '2026-11-30T11:00:00Z' },
  'a.test/room-1/null-call/call-summary-s1.json': { body: 'null', at: '2026-11-30T11:00:00Z' },
  // A whole file, without a start in its name: even one the summary lists. Its
  // start is the participant's clock, and the summary's startedAt is too.
  'a.test/room-1/whole-call/c1.jsonl': { body: `${JSON.stringify(SAMPLE)}\n`, at: '2026-11-30T11:00:00Z' },
  'a.test/room-1/whole-call/call-summary-s1.json': { body: summary(Date.parse('2026-11-30T10:30:00Z'), ['c1']), at: '2026-11-30T11:00:00Z' },
  'a.test/room-2/x-call/c1.jsonl': { body: '{}\n', at: '2026-11-30T11:00:00Z' },
  // Ended, with a part, begun after the room: all a call needs. But its id is shaped like an address.
  [`a.test/room-1/10.20.30.40/c1~${Date.parse('2026-11-30T10:30:00Z')}.jsonl`]: { body: `${JSON.stringify(SAMPLE)}\n`, at: '2026-11-30T11:00:00Z' },
  'a.test/room-1/10.20.30.40/call-summary-s1.json': { body: summary(Date.parse('2026-11-30T10:30:00Z'), ['c1']), at: '2026-11-30T11:00:00Z' },
  // Ended, begun after the room by its summary, but without a single part.
  'a.test/room-1/noparts-call/call-summary-s1.json': { body: summary(Date.parse('2026-11-30T10:30:00Z'), []), at: '2026-11-30T11:00:00Z' },
  'a.test/room-1/noparts-call/mediasoup-router-r1.json': { body: '{}', at: '2026-11-30T11:00:00Z' },
  // A startedAt that is there but no time.
  [`a.test/room-1/badstart-call/c1~${Date.parse('2026-11-30T10:30:00Z')}.jsonl`]: { body: '{}\n', at: '2026-11-30T11:00:00Z' },
  'a.test/room-1/badstart-call/call-summary-s1.json': { body: JSON.stringify({ callId: 'x', startedAt: '2026-11-29T00:00:00Z' }), at: '2026-11-30T11:00:00Z' },
  // Uploaded after the room was created, but begun before: by its summary, or by a part's name.
  'a.test/room-1/spanning-call/c1.jsonl': { body: `${JSON.stringify(SAMPLE)}\n`, at: '2026-11-30T11:00:00Z' },
  'a.test/room-1/spanning-call/call-summary-s1.json': {
    body: JSON.stringify({ callId: 'spanning-call', startedAt: Date.parse('2026-11-30T09:30:00Z'), endedAt: Date.parse('2026-11-30T10:30:00Z') }),
    at: '2026-11-30T11:00:00Z',
  },
  [`a.test/room-1/part-call/c1~${Date.parse('2026-11-30T09:55:00Z')}.jsonl`]: { body: `${JSON.stringify(SAMPLE)}\n`, at: '2026-11-30T11:00:00Z' },
  'a.test/room-1/part-call/call-summary-s1.json': { body: summary(Date.parse('2026-11-30T10:30:00Z'), []), at: '2026-11-30T11:00:00Z' },
};

const server = createServer((req: IncomingMessage, res: ServerResponse) => {
  storageRequests += 1;
  const url = new URL(req.url ?? '/', 'http://storage');
  const key = decodeURIComponent(url.pathname.replace(/^\/b\/?/, ''));
  if (key) {
    const object = OBJECTS[key];
    if (!object) {
      res.writeHead(404, { 'Content-Type': 'application/xml' });
      res.end('<Error><Code>NoSuchKey</Code></Error>');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Last-Modified': new Date(object.at).toUTCString() });
    res.end(object.body);
    return;
  }
  const prefix = url.searchParams.get('prefix') ?? '';
  const delimiter = url.searchParams.get('delimiter');
  const below = Object.keys(OBJECTS).filter((k) => k.startsWith(prefix)).sort();
  const folders = delimiter
    ? [...new Set(below.map((k) => k.slice(prefix.length)).filter((k) => k.includes('/')).map((k) => `${prefix}${k.split('/')[0]}/`))]
    : [];
  const all = delimiter ? below.filter((k) => !k.slice(prefix.length).includes('/')) : below;
  // In pages, as storage answers: 1000 keys, or one key for the folders named `paged-…`.
  const size = prefix.includes('/paged-') ? 1 : 1000;
  const from = Number(url.searchParams.get('continuation-token') ?? 0);
  const contents = all.slice(from, from + size);
  const more = from + size < all.length;
  res.writeHead(200, { 'Content-Type': 'application/xml' });
  res.end(`<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>b</Name><Prefix>${prefix}</Prefix><KeyCount>${contents.length}</KeyCount><MaxKeys>${size}</MaxKeys><IsTruncated>${more}</IsTruncated>${more ? `<NextContinuationToken>${from + size}</NextContinuationToken>` : ''}${contents
    .map((k) => `<Contents><Key>${k}</Key><LastModified>${OBJECTS[k].at}</LastModified><Size>1</Size></Contents>`)
    .join('')}${folders.map((p) => `<CommonPrefixes><Prefix>${p}</Prefix></CommonPrefixes>`).join('')}</ListBucketResult>`);
});
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

const ENV = {
  AUTH_MODE: 'management', AUTH_SECRET: SECRET, MGMT_URL: 'http://mgmt:3030',
  S3_BUCKET: 'b', S3_ENDPOINT: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
  S3_REGION: 'us-east-1', S3_ACCESS_KEY_ID: 'k', S3_SECRET_ACCESS_KEY: 's', S3_FORCE_PATH_STYLE: 'true', S3_PROXY_STREAMS: 'true',
};
const KEYS = [...Object.keys(ENV), 'S3_PREFIX', 'AUTH_DISABLED'];
async function withEnv<T>(env: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  for (const k of KEYS) delete process.env[k];
  Object.assign(process.env, env);
  try {
    return await fn();
  } finally {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

const cookieFor = async (session: ManagementSession) =>
  `${managementCookieName(requestHost('a.test')!)}=${await createManagementSessionToken(SECRET, session, Math.floor(Date.now() / 1000) + 600)}`;
const OWNER: ManagementSession = { sub: 'management:3', name: 'Cy', host: 'a.test', tier: 'rooms', rooms: [{ name: 'room-1', since: ROOM_CREATED }] };
const FULL: ManagementSession = { sub: 'management:2', name: 'Ann', host: 'a.test', tier: 'full' };

// Stand-ins for the routes: what they read, the way they read it.
const listRooms = guarded(async () => Response.json((await listFolders('')).entries.map((e) => e.id)));
// As app/api/[roomId]/route.ts answers.
const listCalls = guarded(async (_r: Request, ctx: { room: string }) => Response.json({ success: true, calls: (await listFolders(`${ctx.room}/`)).entries }));
const raw = guarded(async (_r: Request, ctx: { room: string; call: string; file?: string }) => {
  const object = await getObjectStream(`${ctx.room}/${ctx.call}/${ctx.file ?? 'c1.jsonl'}`);
  return new Response(object.body, { headers: { 'content-type': 'application/x-ndjson; charset=utf-8' } });
});
const peek = guarded(async (_r: Request, ctx: { key: string }) => Response.json(await listObjects(ctx.key)));
const req = (path: string, cookie: string) => new Request(`http://dashboard${BASE_PATH}${path}`, { headers: { host: 'a.test', cookie } });

try {
  await check('the owner\'s room list and call list: their room, the calls since it was created', async () => {
    await withEnv(ENV, async () => {
      const cookie = await cookieFor(OWNER);
      assert.deepEqual(await (await listRooms(req('/api', cookie), {})).json(), ['room-1']);
      assert.deepEqual(((await (await listCalls(req('/api/room-1', cookie), { room: 'room-1' })).json()) as { calls: Array<{ id: string }> }).calls.map((c) => c.id).sort(), ['new-call', 'nostart-call', 'parts-call']);
      const full = await cookieFor(FULL);
      assert.deepEqual((await (await listRooms(req('/api', full), {})).json() as string[]).sort(), ['room-1', 'room-2']);
    });
  });

  await check('a call from before the room was created, or another room, is not found', async () => {
    await withEnv(ENV, async () => {
      const cookie = await cookieFor(OWNER);
      assert.equal((await raw(req('/api/room-1/old-call/c1/raw', cookie), { room: 'room-1', call: 'old-call' })).status, 404);
      assert.equal((await listCalls(req('/api/room-2', cookie), { room: 'room-2' })).status, 404);
      assert.equal((await raw(req('/api/room-2/x-call/c1/raw', cookie), { room: 'room-2', call: 'x-call' })).status, 404);
    });
  });

  await check('a call begun before the room, uploaded after it, is not found: by its summary or a part\'s name', async () => {
    await withEnv(ENV, async () => {
      const cookie = await cookieFor(OWNER);
      assert.equal((await raw(req('/api/room-1/spanning-call/c1/raw', cookie), { room: 'room-1', call: 'spanning-call' })).status, 404);
      assert.equal((await raw(req('/api/room-1/part-call/c1/raw', cookie), { room: 'room-1', call: 'part-call' })).status, 404);
      // The full view reads them.
      assert.equal((await raw(req('/api/room-1/spanning-call/c1/raw', await cookieFor(FULL)), { room: 'room-1', call: 'spanning-call' })).status, 200);
    });
  });

  await check('a call still running, with a broken summary, or with a file that does not name its start, is not found', async () => {
    await withEnv(ENV, async () => {
      const cookie = await cookieFor(OWNER);
      for (const call of ['running-call', 'null-call', 'whole-call']) {
        assert.equal((await raw(req(`/api/room-1/${call}/c1/raw`, cookie), { room: 'room-1', call })).status, 404, call);
      }
    });
  });

  await check('a call without a part, or with a startedAt that is no time, is not found', async () => {
    await withEnv(ENV, async () => {
      const cookie = await cookieFor(OWNER);
      for (const call of ['noparts-call', 'badstart-call']) {
        assert.equal((await raw(req(`/api/room-1/${call}/c1/raw`, cookie), { room: 'room-1', call })).status, 404, call);
      }
    });
  });

  await check('a call with a part but no summary is not found: it has not ended', async () => {
    await withEnv(ENV, async () => {
      const cookie = await cookieFor(OWNER);
      // All else a call needs: a part that names its start, begun after the room.
      OBJECTS[`a.test/room-1/nosummary-call/${PART}`] = { body: `${JSON.stringify(SAMPLE)}\n`, at: '2026-11-30T11:00:00Z' };
      assert.equal((await raw(req('/api/room-1/nosummary-call/c1/raw', cookie), { room: 'room-1', call: 'nosummary-call', file: PART })).status, 404);
    });
  });

  await check('twenty summaries of one call are read; with one more, the call is not found', async () => {
    await withEnv(ENV, async () => {
      const cookie = await cookieFor(OWNER);
      for (const [call, count] of [['twenty-call', 20], ['twentyone-call', 21]] as const) {
        OBJECTS[`a.test/room-1/${call}/${PART}`] = { body: `${JSON.stringify(SAMPLE)}\n`, at: '2026-11-30T11:00:00Z' };
        for (let i = 0; i < count; i++) {
          OBJECTS[`a.test/room-1/${call}/call-summary-s${String(i).padStart(2, '0')}.json`] = { body: summary(Date.parse('2026-11-30T10:30:00Z'), ['c1']), at: '2026-11-30T11:00:00Z' };
        }
      }
      assert.equal((await raw(req('/api/room-1/twenty-call/c1/raw', cookie), { room: 'room-1', call: 'twenty-call', file: PART })).status, 200);
      assert.equal((await raw(req('/api/room-1/twentyone-call/c1/raw', cookie), { room: 'room-1', call: 'twentyone-call', file: PART })).status, 404);
    });
  });

  await check('a call folder listed in pages is read to its end: twenty pages are, with one more the call is not found', async () => {
    await withEnv(ENV, async () => {
      const cookie = await cookieFor(OWNER);
      // One key a page: the part first, the summary on the second page, then router files.
      for (const [call, count] of [['paged-20-call', 20], ['paged-21-call', 21]] as const) {
        OBJECTS[`a.test/room-1/${call}/${PART}`] = { body: `${JSON.stringify(SAMPLE)}\n`, at: '2026-11-30T11:00:00Z' };
        OBJECTS[`a.test/room-1/${call}/call-summary-s1.json`] = { body: summary(Date.parse('2026-11-30T10:30:00Z'), ['c1']), at: '2026-11-30T11:00:00Z' };
        for (let i = 2; i < count; i++) {
          OBJECTS[`a.test/room-1/${call}/mediasoup-router-r${String(i).padStart(2, '0')}.json`] = { body: '{}', at: '2026-11-30T11:00:00Z' };
        }
      }
      const before = storageRequests;
      assert.equal((await raw(req('/api/room-1/paged-20-call/c1/raw', cookie), { room: 'room-1', call: 'paged-20-call', file: PART })).status, 200);
      // Twenty pages, the summary, the file.
      assert.equal(storageRequests - before, 22);
      assert.equal((await raw(req('/api/room-1/paged-21-call/c1/raw', cookie), { room: 'room-1', call: 'paged-21-call', file: PART })).status, 404);
      // A part from before the room, on a later page, is found there.
      OBJECTS[`a.test/room-1/paged-old-call/${PART}`] = { body: `${JSON.stringify(SAMPLE)}\n`, at: '2026-11-30T11:00:00Z' };
      OBJECTS[`a.test/room-1/paged-old-call/c2~${Date.parse('2026-11-30T09:55:00Z')}.jsonl`] = { body: '{}\n', at: '2026-11-30T11:00:00Z' };
      OBJECTS['a.test/room-1/paged-old-call/call-summary-s1.json'] = { body: summary(Date.parse('2026-11-30T10:30:00Z'), ['c1']), at: '2026-11-30T11:00:00Z' };
      assert.equal((await raw(req('/api/room-1/paged-old-call/c1/raw', cookie), { room: 'room-1', call: 'paged-old-call', file: PART })).status, 404);
    });
  });

  await check('a body that is not JSON goes to a room owner never, error or not', async () => {
    await withEnv(ENV, async () => {
      const cookie = await cookieFor(OWNER);
      const text = guarded(async () => new Response('Logitech BRIO at 81.166.12.34', { status: 500, headers: { 'content-type': 'text/plain' } }));
      const res = await text(req('/api/room-1/new-call', cookie), {});
      assert.equal(res.status, 403);
      assert.doesNotMatch(await res.text(), /Logitech|81\.166/);
      const empty = guarded(async () => new Response(null, { status: 304 }));
      assert.equal((await empty(req('/api/room-1/new-call', cookie), {})).status, 304);
    });
  });

  await check('exactly as many calls as are checked is not called cut; one more is', async () => {
    await withEnv(ENV, async () => {
      const cookie = await cookieFor({ ...OWNER, rooms: [{ name: 'room-200', since: ROOM_CREATED }, { name: 'room-201', since: ROOM_CREATED }] });
      for (let i = 0; i < 201; i++) {
        if (i < 200) OBJECTS[`a.test/room-200/call-${i}/c1.jsonl`] = { body: '{}\n', at: '2026-11-30T11:00:00Z' };
        OBJECTS[`a.test/room-201/call-${i}/c1.jsonl`] = { body: '{}\n', at: '2026-11-30T11:00:00Z' };
      }
      const exact = (await (await listCalls(req('/api/room-200', cookie), { room: 'room-200' })).json()) as { truncated?: boolean };
      assert.equal(exact.truncated, undefined);
      const more = (await (await listCalls(req('/api/room-201', cookie), { room: 'room-201' })).json()) as { truncated?: boolean };
      assert.equal(more.truncated, true);
    });
  });

  await check('requests asking for the same call at once share one check', async () => {
    await withEnv(ENV, async () => {
      const cookie = await cookieFor({ ...OWNER, sub: 'management:4' });
      // A call not checked before: two requests, one listing and one summary read.
      OBJECTS[`a.test/room-1/fresh-call/${PART}`] = { body: `${JSON.stringify(SAMPLE)}\n`, at: '2026-11-30T11:00:00Z' };
      OBJECTS['a.test/room-1/fresh-call/call-summary-s1.json'] = { body: summary(Date.parse('2026-11-30T10:30:00Z'), ['c1']), at: '2026-11-30T11:00:00Z' };
      const before = storageRequests;
      const both = await Promise.all([1, 2].map(() => raw(req('/api/room-1/fresh-call/c1/raw', cookie), { room: 'room-1', call: 'fresh-call', file: PART })));
      assert.deepEqual(both.map((r) => r.status), [200, 200]);
      // Two checks would be four; the two reads of the file itself are two.
      assert.equal(storageRequests - before, 4);
    });
  });

  await check('recent calls across rooms are refused to a room owner, plainly', async () => {
    await withEnv(ENV, async () => {
      const res = await listRooms(req('/api?recent=1', await cookieFor(OWNER)), {});
      assert.equal(res.status, 403);
    });
  });

  await check('a route that reads past the path it was given fails, it does not read', async () => {
    await withEnv(ENV, async () => {
      const cookie = await cookieFor(OWNER);
      // The path names room-1 and new-call, the handler reaches for room-2.
      await assert.rejects(peek(req('/api/room-1/new-call', cookie), { key: 'room-2/x-call/' }), /outside/);
      await assert.rejects(peek(req('/api/room-1/new-call', cookie), { key: 'room-1/old-call/' }), /outside/);
    });
  });

  await check('inside the call\'s folder, a listing by the start of a name is read: the summaries by theirs', async () => {
    await withEnv(ENV, async () => {
      const cookie = await cookieFor(OWNER);
      // As the call-summary route asks once it lists the summaries by name.
      const res = await peek(req('/api/room-1/new-call/call-summary', cookie), { key: 'room-1/new-call/call-summary' });
      assert.equal(res.status, 200);
      assert.deepEqual(((await res.json()) as Array<{ key: string }>).map((o) => o.key), ['room-1/new-call/call-summary-s1.json']);
      // The folder's own name without its `/` is not inside it: as the start of
      // a listing it is also the start of `new-call-2/`.
      await assert.rejects(peek(req('/api/room-1/new-call/call-summary', cookie), { key: 'room-1/new-call' }), /outside the folder/);
      await assert.rejects(peek(req('/api/room-1/new-call/call-summary', cookie), { key: 'room-1/new-call-2/' }), /outside the call/);
    });
  });

  await check('the owner\'s client file is redacted; the full view gets it as stored', async () => {
    await withEnv(ENV, async () => {
      const owner = await (await raw(req('/api/room-1/new-call/c1/raw', await cookieFor(OWNER)), { room: 'room-1', call: 'new-call', file: PART })).text();
      assert.match(owner, /Ann Smith/);
      assert.doesNotMatch(owner, IP_SHAPED);
      assert.doesNotMatch(owner, /Logitech|FaceTime/);
      const full = await (await raw(req('/api/room-1/new-call/c1/raw', await cookieFor(FULL)), { room: 'room-1', call: 'new-call', file: PART })).text();
      assert.equal(full, `${JSON.stringify(SAMPLE)}\n`);
    });
  });

  await check('a path not under /api is refused, not taken for the room list', async () => {
    await withEnv(ENV, async () => {
      const cookie = await cookieFor(OWNER);
      const odd = new Request('http://dashboard/elsewhere/room-2', { headers: { host: 'a.test', cookie } });
      assert.equal((await listRooms(odd, {})).status, 400);
    });
  });

  await check('a path part that decodes to a separator, a control character or nothing readable: 400, and storage is not asked', async () => {
    await withEnv(ENV, async () => {
      const cookie = await cookieFor(OWNER);
      const before = storageRequests;
      for (const path of [
        '/api/room-1/new-call%2Fc1',
        '/api/room-1/new-call%2F..%2Fold-call',
        '/api/room-1/new-call%5Cc1',
        '/api/room-1/new-call%00',
        '/api/room-1/new-call%0Ax',
        '/api/room-1%2F..%2Froom-2/x-call',
        '/api/room-1/new-call/c1%2F..%2F..%2Fold-call%2Fc1/raw',
        '/api/room-1/%E0%A4%A',
        // Encoded twice: the routes do not agree on what that names, so it names nothing.
        '/api/room-1/new%252Dcall',
        '/api/room-1/new-call%252Fc1',
        '/api/room-1/new-call/c1%2541/raw',
        '/api/room-1/new-call%25',
        // An empty part.
        '/api/room-1//new-call',
        `/api/room-1/${'c'.repeat(301)}`,
      ]) {
        const response = await raw(req(path, cookie), { room: 'room-1', call: 'new-call', file: PART });
        assert.equal(response.status, 400, path);
      }
      assert.equal(storageRequests, before);
      // Encoded once, a part is the name it spells.
      assert.equal((await raw(req('/api/room-1/new%2Dcall/c1/raw', cookie), { room: 'room-1', call: 'new-call', file: PART })).status, 200);
      // The full view is not read here: its routes check their own segments.
      assert.equal((await listRooms(req('/api/room-1/new-call%2Fc1', await cookieFor(FULL)), {})).status, 200);
    });
  });

  await check('the session route by its own spelling only; spelled otherwise it is a room name, and nobody\'s', async () => {
    await withEnv(ENV, async () => {
      const cookie = await cookieFor(OWNER);
      const session = guarded(async () => Response.json({ user: { name: 'Cy' } }));
      assert.equal((await session(req('/api/session', cookie), {})).status, 200);
      // Next gives these to the room route: there `session` is no room of the owner's.
      for (const path of ['/api/%73ession', '/api/sessio%6E', '/api/session/x']) {
        assert.equal((await listCalls(req(path, cookie), { room: 'session' })).status, 404, path);
      }
    });
  });

  await check('a call, client or object whose name the redaction would change is not listed and not found', async () => {
    await withEnv(ENV, async () => {
      const cookie = await cookieFor(OWNER);
      // The call is there, ended, in parts, begun after the room: the full view has it.
      const all = ((await (await listCalls(req('/api/room-1', await cookieFor(FULL)), { room: 'room-1' })).json()) as { calls: Array<{ id: string }> }).calls.map((c) => c.id);
      assert.ok(all.includes('10.20.30.40'));
      const listed = ((await (await listCalls(req('/api/room-1', cookie), { room: 'room-1' })).json()) as { calls: Array<{ id: string }> }).calls.map((c) => c.id);
      assert.deepEqual(listed.sort(), ['new-call', 'nostart-call', 'parts-call']);
      const before = storageRequests;
      assert.equal((await raw(req('/api/room-1/10.20.30.40/c1/raw', cookie), { room: 'room-1', call: '10.20.30.40', file: PART })).status, 404);
      assert.equal((await raw(req('/api/room-1/new-call/81.166.12.34/raw', cookie), { room: 'room-1', call: 'new-call', file: PART })).status, 404);
      assert.equal((await raw(req('/api/room-1/new-call/object/call-summary-10.0.0.5-ab12cd34.json', cookie), { room: 'room-1', call: 'new-call', file: PART })).status, 404);
      assert.equal(storageRequests, before);

      // A call's answer, as app/api/[roomId]/[callId]/route.ts gives it: the
      // names the page asks for next are the ones that still lead somewhere,
      // and what is only shown is masked.
      const UUID = '16b4864a-249b-43ab-9ed7-a50cdb73a2c7';
      const detail = guarded(async () => Response.json({
        success: true,
        clients: [{ clientId: UUID, lastModified: 1 }, { clientId: `${UUID}~1796068364000` }, { clientId: '81.166.12.34' }],
        routerIds: [UUID, '10.0.0.5'],
        sfuIds: ['meet-1c1cee5c', '10.0.0.5-ab12cd34'],
        objectNames: ['call-summary-meet-1c1cee5c.json', 'call-summary-10.0.0.5-ab12cd34.json', `mediasoup-router-${UUID}.json`],
        note: 'relayed by 81.166.12.34',
      }));
      const body = (await (await detail(req('/api/room-1/new-call', cookie), {})).json()) as Record<string, unknown>;
      assert.deepEqual(body.clients, [{ clientId: UUID, lastModified: 1 }, { clientId: `${UUID}~1796068364000` }]);
      assert.deepEqual(body.routerIds, [UUID]);
      assert.deepEqual(body.objectNames, ['call-summary-meet-1c1cee5c.json', `mediasoup-router-${UUID}.json`]);
      assert.deepEqual(body.sfuIds, ['meet-1c1cee5c', '10.0.x.x-ab12cd34']);
      // A JSON answer is redacted like a client file is.
      assert.equal(body.note, 'relayed by 81.166.x.x');
      // The full view gets the answer as the route made it.
      const whole = (await (await detail(req('/api/room-1/new-call', await cookieFor(FULL)), {})).json()) as { clients: unknown[]; note: string };
      assert.equal(whole.clients.length, 3);
      assert.equal(whole.note, 'relayed by 81.166.12.34');
    });
  });

  await check('without S3_PROXY_STREAMS a room owner gets nothing: a presigned URL is not redacted', async () => {
    await withEnv({ ...ENV, S3_PROXY_STREAMS: 'false' }, async () => {
      // The eduMEET sign-in is not configured without it: nobody gets anything.
      assert.equal((await listRooms(req('/api', await cookieFor(OWNER)), {})).status, 503);
    });
  });
} finally {
  server.close();
}

console.log(`\n${passed} checks passed`);
