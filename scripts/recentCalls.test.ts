/**
 * The latest calls of all rooms, without an index: which rooms are read, what
 * a row shows, and that a cached summary stays with its own storage folder.
 *
 *   node --experimental-strip-types scripts/recentCalls.test.ts
 */

import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { cachedSummary, recentCalls, rowOf, selectRecentCalls } from '../src/edumeet/recentCalls.ts';
import type { FolderEntry } from '../src/lib/listing.ts';
import type { CallSummary } from '../src/schema/CallSummary.ts';

let passed = 0;
async function check(name: string, fn: () => void | Promise<void>) {
  await fn();
  passed += 1;
  console.log(`  ok  ${name}`);
}

const ENV_KEYS = ['S3_BUCKET', 'S3_ENDPOINT', 'S3_PREFIX', 'S3_REGION', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY', 'S3_FORCE_PATH_STYLE'];
async function withEnv<T>(env: Record<string, string>, fn: () => Promise<T>): Promise<T> {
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

console.log('which rooms are read');

const rooms = (...entries: Array<[string, number | undefined]>): FolderEntry[] => entries.map(([id, lastModified]) => ({ id, lastModified }));

await check('the newest calls of all rooms, newest first, at most the limit', async () => {
  const calls: Record<string, FolderEntry[]> = {
    a: [{ id: 'a1', lastModified: 90 }, { id: 'a2', lastModified: 50 }],
    b: [{ id: 'b1', lastModified: 80 }, { id: 'b2', lastModified: 70 }],
  };
  const { candidates, partial } = await selectRecentCalls(rooms(['a', 90], ['b', 80]), async (r) => calls[r], 3, 10);
  assert.deepEqual(candidates.map((c) => c.callId), ['a1', 'b1', 'b2']);
  assert.equal(partial, false);
});

await check('stops at the first room that cannot hold a newer call', async () => {
  const read: string[] = [];
  const listCalls = async (room: string) => {
    read.push(room);
    return [{ id: `${room}-call`, lastModified: { a: 90, b: 80, c: 10 }[room] }];
  };
  await selectRecentCalls(rooms(['a', 90], ['b', 80], ['c', 10], ['d', 5]), listCalls, 2, 10);
  assert.deepEqual(read, ['a', 'b']);
});

await check('the room budget ends the walk and says so', async () => {
  const many = rooms(...Array.from({ length: 10 }, (_, i) => [`r${i}`, 100 - i] as [string, number]));
  const { candidates, partial } = await selectRecentCalls(many, async (r) => [{ id: `${r}-c`, lastModified: 1 }], 50, 3);
  assert.equal(candidates.length, 3);
  assert.equal(partial, true);
});

await check('when the room times are incomplete, the walk does not stop early', async () => {
  const read: string[] = [];
  const listCalls = async (room: string) => {
    read.push(room);
    return [{ id: `${room}-call`, lastModified: { a: 90, b: 80, c: 95, d: 5 }[room] }];
  };
  // Room c says 10, but its times were not all read: it holds a call of 95.
  const { candidates } = await selectRecentCalls(rooms(['a', 90], ['b', 80], ['c', 10], ['d', 5]), listCalls, 2, 10, false);
  assert.deepEqual(read, ['a', 'b', 'c', 'd']);
  assert.deepEqual(candidates.map((c) => c.callId), ['c-call', 'a-call']);
});

await check('a room without a time never ends the walk, even when the other rooms\' times are all known', async () => {
  const read: string[] = [];
  const listCalls = async (room: string) => {
    read.push(room);
    return [{ id: `${room}-call`, lastModified: { a: 90, b: 80, c: 95 }[room] }];
  };
  // Two calls are wanted and a and b give them; c has no time and holds the newest call.
  const untimed = [...rooms(['a', 90], ['b', 80]), { id: 'c' }];
  const { candidates, partial } = await selectRecentCalls(untimed, listCalls, 2, 10);
  assert.deepEqual(read, ['a', 'b', 'c']);
  assert.deepEqual(candidates.map((c) => c.callId), ['c-call', 'a-call']);
  assert.equal(partial, false);
});

await check('a room\'s call listing cut short, or without all its times, makes the answer partial', async () => {
  for (const flags of [{ truncated: true, activityPartial: false }, { truncated: false, activityPartial: true }]) {
    const { partial } = await selectRecentCalls(rooms(['a', 90]), async () => ({ entries: [{ id: 'a1', lastModified: 90 }], ...flags }), 5, 10);
    assert.equal(partial, true, JSON.stringify(flags));
  }
  const { partial } = await selectRecentCalls(rooms(['a', 90]), async () => ({ entries: [], truncated: false, activityPartial: false }), 5, 10);
  assert.equal(partial, false);
});

await check('rooms without a time are read after the others, while there is room', async () => {
  const { candidates } = await selectRecentCalls(rooms(['a', 90], ['x', undefined]), async (r) => [{ id: `${r}-c`, lastModified: r === 'a' ? 90 : undefined }], 5, 10);
  assert.deepEqual(candidates.map((c) => c.callId), ['a-c', 'x-c']);
});

console.log('\nwhat a row shows');

const summary = (over: Partial<CallSummary> = {}): CallSummary => ({
  roomId: 'room',
  clients: { c1: { displayName: 'Ann' }, c2: { displayName: 'Bo' } },
  routerIds: [],
  startedAt: 1000,
  endedAt: 121000,
  scores: { samples: 10, median: 3.8, mean: 3.5 } as CallSummary['scores'],
  numberOfClientIssues: 4,
  clientsUsedTurn: ['c2'],
  ...over,
});

await check('a call with a summary: counts and quality, never names', () => {
  const row = rowOf({ roomId: 'room', callId: 'c', lastModified: 5 }, summary(), 10);
  assert.deepEqual(row, {
    roomId: 'room', callId: 'c', lastModified: 5, status: 'ended',
    startedAt: 1000, durationInMs: 120000, participants: 2, quality: 3.8, issues: 4, turnClients: 1,
  });
  assert.doesNotMatch(JSON.stringify(row), /Ann|Bo/);
});

await check('the mean when the median could not be merged', () => {
  const row = rowOf({ roomId: 'r', callId: 'c' }, summary({ scores: { samples: 1, mean: 2.5 } as CallSummary['scores'] }), 0);
  assert.equal(row.quality, 2.5);
});

await check('without a summary: in progress while the folder is fresh, else no summary, and no counts', () => {
  const now = 100 * 60_000;
  assert.deepEqual(rowOf({ roomId: 'r', callId: 'c', lastModified: now - 60_000 }, null, now), { roomId: 'r', callId: 'c', lastModified: now - 60_000, status: 'in-progress' });
  assert.equal(rowOf({ roomId: 'r', callId: 'c', lastModified: now - 60 * 60_000 }, null, now).status, 'no-summary');
  assert.equal(rowOf({ roomId: 'r', callId: 'c' }, null, now).status, 'no-summary');
});

await check('a row says when a summary of its call could not be read, with figures or without', () => {
  const partly = rowOf({ roomId: 'r', callId: 'c', lastModified: 5 }, summary(), 10, false);
  assert.equal(partly.status, 'ended');
  assert.equal(partly.incomplete, true);
  const none = rowOf({ roomId: 'r', callId: 'c' }, null, 10, false);
  assert.deepEqual(none, { roomId: 'r', callId: 'c', status: 'no-summary', incomplete: true });
  // A call whose summaries were all read, or that has none: nothing is marked.
  assert.equal('incomplete' in rowOf({ roomId: 'r', callId: 'c', lastModified: 5 }, summary(), 10), false);
  assert.equal('incomplete' in rowOf({ roomId: 'r', callId: 'c' }, null, 10), false);
});

console.log('\nagainst storage');

/** ListObjectsV2 (with and without a delimiter, 1000 keys a page) and GetObject, path style. */
function fakeStorage(objects: Record<string, string>) {
  return createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://storage');
    const key = decodeURIComponent(url.pathname.replace(/^\/b\/?/, ''));
    if (key) {
      if (!(key in objects)) {
        res.writeHead(404, { 'Content-Type': 'application/xml' });
        res.end('<Error><Code>NoSuchKey</Code></Error>');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Last-Modified': new Date(1796040000000).toUTCString() });
      res.end(objects[key]);
      return;
    }
    const prefix = url.searchParams.get('prefix') ?? '';
    const delimiter = url.searchParams.get('delimiter');
    const below = Object.keys(objects).filter((k) => k.startsWith(prefix)).sort();
    const folders = delimiter
      ? [...new Set(below.map((k) => k.slice(prefix.length)).filter((k) => k.includes('/')).map((k) => `${prefix}${k.split('/')[0]}/`))]
      : [];
    const all = delimiter ? below.filter((k) => !k.slice(prefix.length).includes('/')) : below;
    const from = Number(url.searchParams.get('continuation-token') ?? 0);
    const contents = all.slice(from, from + 1000);
    const more = from + 1000 < all.length;
    res.writeHead(200, { 'Content-Type': 'application/xml' });
    res.end(`<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>b</Name><Prefix>${prefix}</Prefix><KeyCount>${contents.length}</KeyCount><MaxKeys>1000</MaxKeys><IsTruncated>${more}</IsTruncated>${more ? `<NextContinuationToken>${from + 1000}</NextContinuationToken>` : ''}${contents
      .map((k) => `<Contents><Key>${k}</Key><LastModified>2026-11-30T10:00:00.000Z</LastModified><Size>1</Size></Contents>`)
      .join('')}${folders.map((p) => `<CommonPrefixes><Prefix>${p}</Prefix></CommonPrefixes>`).join('')}</ListBucketResult>`);
  });
}

const raw = (median: number, clients: string[]) =>
  JSON.stringify({ callId: 'call-1', attachments: { roomId: 'room-1', clients: Object.fromEntries(clients.map((c) => [c, { displayName: c }])) }, scores: { samples: 3, median }, startedAt: 1, endedAt: 2 });

const OBJECTS: Record<string, string> = {
  'a.test/room-1/call-1/call-summary-sfu1.json': raw(4.2, ['a1', 'a2']),
  // A second media node's summary that cannot be read (yet).
  'c.test/room-3/call-3/call-summary-sfu1.json': raw(3.3, ['c1', 'c2']),
  'c.test/room-3/call-3/call-summary-sfu2.json': '{ not json',
  'a.test/room-1/call-1/client-1.jsonl': '{}',
  'b.test/room-1/call-1/call-summary-sfu1.json': raw(1.1, ['b1', 'b2', 'b3']),
  'b.test/room-2/call-9/client-9.jsonl': '{}',
};
const server = fakeStorage(OBJECTS);
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const storage = (prefix: string) => ({
  S3_BUCKET: 'b', S3_ENDPOINT: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, S3_PREFIX: prefix,
  S3_REGION: 'us-east-1', S3_ACCESS_KEY_ID: 'k', S3_SECRET_ACCESS_KEY: 's', S3_FORCE_PATH_STYLE: 'true',
});

try {
  await check('a cached summary stays with its own storage folder, even for the same room and call names', async () => {
    const candidate = { roomId: 'room-1', callId: 'call-1', lastModified: 7 };
    const a = await withEnv(storage('a.test'), () => cachedSummary(candidate));
    const b = await withEnv(storage('b.test'), () => cachedSummary(candidate));
    const aAgain = await withEnv(storage('a.test'), () => cachedSummary(candidate));
    assert.equal(a.summary?.scores?.median, 4.2);
    assert.equal(b.summary?.scores?.median, 1.1);
    assert.equal(aAgain.summary?.scores?.median, 4.2);
    assert.equal(aAgain.complete, true);
  });

  await check('a summary with a part that could not be read is not kept: the next read tries again', async () => {
    const candidate = { roomId: 'room-3', callId: 'call-3', lastModified: 7 };
    const first = await withEnv(storage('c.test'), () => cachedSummary(candidate));
    assert.equal(first.summary?.scores?.median, 3.3);
    // And it is said: the row built from it is marked.
    assert.equal(first.complete, false);
    assert.equal(rowOf(candidate, first.summary, 0, first.complete).incomplete, true);
    OBJECTS['c.test/room-3/call-3/call-summary-sfu2.json'] = raw(3.3, ['c3']);
    const second = await withEnv(storage('c.test'), () => cachedSummary(candidate));
    assert.equal(Object.keys(second.summary?.clients ?? {}).length, 3);
    assert.equal(second.complete, true);
    assert.equal(rowOf(candidate, second.summary, 0, second.complete).incomplete, undefined);
  });

  await check('a call listed without a time is read again each time: its key could not change', async () => {
    const candidate = { roomId: 'room-4', callId: 'call-4' };
    OBJECTS['d.test/room-4/call-4/call-summary-sfu1.json'] = raw(2.2, ['d1']);
    const first = await withEnv(storage('d.test'), () => cachedSummary(candidate));
    assert.equal(Object.keys(first.summary?.clients ?? {}).length, 1);
    OBJECTS['d.test/room-4/call-4/call-summary-sfu2.json'] = raw(2.2, ['d2']);
    const second = await withEnv(storage('d.test'), () => cachedSummary(candidate));
    assert.equal(Object.keys(second.summary?.clients ?? {}).length, 2);
  });

  await check('a summary is found in a call folder with more files than one listing page holds', async () => {
    // 1100 part files that sort before `call-summary-…`, as most client ids do.
    for (let i = 0; i < 1100; i++) OBJECTS[`e.test/room-5/call-5/0a${String(i).padStart(4, '0')}~1796040000000.jsonl`] = '{}';
    OBJECTS['e.test/room-5/call-5/call-summary-sfu1.json'] = raw(4.4, ['e1', 'e2']);
    const got = await withEnv(storage('e.test'), () => cachedSummary({ roomId: 'room-5', callId: 'call-5', lastModified: 7 }));
    assert.equal(got.summary?.scores?.median, 4.4);
    assert.equal(got.complete, true);
  });

  await check('the whole read: rows of one folder, with and without a summary', async () => {
    const { calls, partial } = await withEnv(storage('b.test'), () => recentCalls());
    const byCall = Object.fromEntries(calls.map((c) => [`${c.roomId}/${c.callId}`, c]));
    assert.deepEqual(Object.keys(byCall).sort(), ['room-1/call-1', 'room-2/call-9']);
    assert.equal(byCall['room-1/call-1'].participants, 3);
    assert.equal(byCall['room-1/call-1'].quality, 1.1);
    assert.equal(byCall['room-2/call-9'].status, 'no-summary');
    assert.equal(partial, false);
  });
} finally {
  server.close();
}

console.log(`\n${passed} checks passed`);
