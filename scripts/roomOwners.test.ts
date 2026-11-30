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
import { exchangeToken, managementCookie, managementCookieName, requestHost, type ManagementUser } from '../src/edumeet/management.ts';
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
  const config = readAuthConfig({ AUTH_MODE: 'management', AUTH_SECRET: SECRET, MGMT_URL: 'http://mgmt:3030' }, '/stats');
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
  '/roomOwners?userId=3&$limit=100&$skip=0': {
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
    fakeManagement({ ...OWNER_ANSWERS, '/roomOwners?userId=3&$limit=100&$skip=0': { status: 200, body: { data: [] } } }));
  assert.deepEqual(none, { status: 'forbidden', reason: 'no-rooms' });
});

await check('many rooms with long names: the cookie stays under 4 KB, the newest rooms kept', async () => {
  const name = (i: number) => `r${String(i).padStart(3, '0')}${'x'.repeat(124)}`;
  const answers: Record<string, { status: number; body?: unknown }> = {
    ...OWNER_ANSWERS,
    '/roomOwners?userId=3&$limit=100&$skip=0': { status: 200, body: { data: Array.from({ length: 40 }, (_, i) => ({ roomId: String(i + 1), userId: '3' })) } },
  };
  for (let i = 1; i <= 40; i++) answers[`/rooms/${i}`] = { status: 200, body: { id: String(i), name: name(i), tenantId: '1', createdAt: String(1796000000000 + i) } };
  const result = await exchangeToken(settings(), fakeToken({ sub: '3', exp: NOW / 1000 + 3600 }), requestHost('a.test')!, NOW, fakeManagement(answers));
  assert.ok(result.status === 'ok' && result.session.rooms);
  assert.ok(result.session.rooms.length > 5 && result.session.rooms.length < 40, String(result.session.rooms.length));
  assert.equal(result.session.rooms[0].name, name(40));
  const cookie = managementCookie(settings(), requestHost('a.test')!, await createManagementSessionToken(SECRET, result.session, NOW / 1000 + 600), 600);
  assert.ok(cookie.length < 4000, String(cookie.length));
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

await check('addresses keep their first half', () => {
  assert.equal(maskAddress('192.168.1.23'), '192.168.x.x');
  assert.equal(maskAddress('2001:db8:85a3::8a2e:370:7334'), '2001:db8:85a3:0::x');
  assert.equal(maskAddress('fe80::1'), 'fe80:0:0:0::x');
  assert.equal(maskAddress('[2001:db8:1:2:3:4:5:6]:443'), '[2001:db8:1:2::x]:443');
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

await check('a client sample: names stay, addresses are halved, device names and ids are gone', () => {
  const out = redact(SAMPLE) as typeof SAMPLE;
  const text = JSON.stringify(out);
  assert.equal(out.attachments.displayName, 'Ann Smith');
  assert.equal(out.peerConnections[0].iceCandidates[0].address, '81.166.x.x');
  assert.equal(out.peerConnections[0].iceCandidates[0].relatedAddress, '192.168.x.x');
  assert.equal(out.peerConnections[0].iceCandidates[1].address, '2a02:2121:1:2::x');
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
  assert.equal(out.candidate, 'candidate:1 1 udp 2122 2001:db8:1:2::x 54321 typ host');
  assert.equal(out.url, 'turn:[2001:db8:0:0::x]:3478');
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

// ── Through guarded(), against storage ──────────────────────────────────────

console.log('\nthrough guarded()');

const ROOM_CREATED = Date.parse('2026-11-30T10:00:00Z');
const OBJECTS: Record<string, { body: string; at: string }> = {
  'a.test/room-1/old-call/c1.jsonl': { body: `${JSON.stringify(SAMPLE)}\n`, at: '2026-11-29T10:00:00Z' },
  'a.test/room-1/new-call/c1.jsonl': { body: `${JSON.stringify(SAMPLE)}\n`, at: '2026-11-30T11:00:00Z' },
  'a.test/room-2/x-call/c1.jsonl': { body: '{}\n', at: '2026-11-30T11:00:00Z' },
  // Uploaded after the room was created, but begun before: by its summary, or by a part's name.
  'a.test/room-1/spanning-call/c1.jsonl': { body: `${JSON.stringify(SAMPLE)}\n`, at: '2026-11-30T11:00:00Z' },
  'a.test/room-1/spanning-call/call-summary-s1.json': {
    body: JSON.stringify({ callId: 'spanning-call', startedAt: Date.parse('2026-11-30T09:30:00Z'), endedAt: Date.parse('2026-11-30T10:30:00Z') }),
    at: '2026-11-30T11:00:00Z',
  },
  [`a.test/room-1/part-call/c1~${Date.parse('2026-11-30T09:55:00Z')}.jsonl`]: { body: `${JSON.stringify(SAMPLE)}\n`, at: '2026-11-30T11:00:00Z' },
};

const server = createServer((req: IncomingMessage, res: ServerResponse) => {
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
  const contents = delimiter ? below.filter((k) => !k.slice(prefix.length).includes('/')) : below;
  res.writeHead(200, { 'Content-Type': 'application/xml' });
  res.end(`<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>b</Name><Prefix>${prefix}</Prefix><KeyCount>${contents.length}</KeyCount><MaxKeys>1000</MaxKeys><IsTruncated>false</IsTruncated>${contents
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
const raw = guarded(async (_r: Request, ctx: { room: string; call: string }) => {
  const object = await getObjectStream(`${ctx.room}/${ctx.call}/c1.jsonl`);
  return new Response(object.body, { headers: { 'content-type': 'application/x-ndjson; charset=utf-8' } });
});
const peek = guarded(async (_r: Request, ctx: { key: string }) => Response.json(await listObjects(ctx.key)));
const req = (path: string, cookie: string) => new Request(`http://dashboard${BASE_PATH}${path}`, { headers: { host: 'a.test', cookie } });

try {
  await check('the owner\'s room list and call list: their room, the calls since it was created', async () => {
    await withEnv(ENV, async () => {
      const cookie = await cookieFor(OWNER);
      assert.deepEqual(await (await listRooms(req('/api', cookie), {})).json(), ['room-1']);
      assert.deepEqual(((await (await listCalls(req('/api/room-1', cookie), { room: 'room-1' })).json()) as { calls: Array<{ id: string }> }).calls.map((c) => c.id), ['new-call']);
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

  await check('the owner\'s client file is redacted; the full view gets it as stored', async () => {
    await withEnv(ENV, async () => {
      const owner = await (await raw(req('/api/room-1/new-call/c1/raw', await cookieFor(OWNER)), { room: 'room-1', call: 'new-call' })).text();
      assert.match(owner, /Ann Smith/);
      assert.doesNotMatch(owner, IP_SHAPED);
      assert.doesNotMatch(owner, /Logitech|FaceTime/);
      const full = await (await raw(req('/api/room-1/new-call/c1/raw', await cookieFor(FULL)), { room: 'room-1', call: 'new-call' })).text();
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

  await check('without S3_PROXY_STREAMS a room owner gets nothing: a presigned URL is not redacted', async () => {
    await withEnv({ ...ENV, S3_PROXY_STREAMS: 'false' }, async () => {
      assert.equal((await listRooms(req('/api', await cookieFor(OWNER)), {})).status, 403);
    });
  });
} finally {
  server.close();
}

console.log(`\n${passed} checks passed`);
