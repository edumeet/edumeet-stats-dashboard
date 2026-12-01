import { GetObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import { isCallSummaryName } from '../schema/CallSummary.ts';
import { withoutBasePath } from '../lib/basePath.ts';
import { keySegments } from '../lib/keys.ts';
import type { ManagementSession } from '../lib/auth/session.ts';
import { bucketName, s3Client, storageConfig, toStorageKey } from '../lib/s3.ts';
import { isMaskedText, redact, redactJsonLines } from './redact.ts';
import { runInFolder } from './scope.ts';

/**
 * A room owner's request: which room and call it is about, whether the
 * session may have it, and the answer redacted.
 *
 * Called by `guarded()` for every API route, so a route cannot be added that
 * skips it. What a room owner may read:
 *
 * - the room list, filtered to their rooms (`filterListing`);
 * - the ended calls of their rooms that began, by the media node's clock,
 *   after the room was created (`callStart`; needs parts): a call any object of which is older than
 *   the room was somebody else's, under a name that was free then;
 * - always redacted: addresses masked, device names removed (`redact.ts`).
 *
 * The keys the route then makes are checked again, one by one, against the
 * same rooms and call (`assertKeyInScope`).
 */

const json = (status: number, error: string): Response =>
  new Response(JSON.stringify({ success: false, error }), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });

/** The request's path below the build's sub-path, as it came. */
const apiPath = (request: Request): string => withoutBasePath(new URL(request.url).pathname);

/**
 * `/api/<room>/<call>/…` as its parts, or `null` for a path that is not under
 * `/api` (every guarded route is, and a path read any other way must not pass
 * for the room list) or has a part that is no key segment.
 *
 * Next decodes each part once before a route gets it. Most routes then read it
 * with `keySegments`, which decodes once more; the `raw` route does not. So a
 * part that still holds a `%` after one decoding would name two things, and is
 * refused: then this check and every route mean the same room and call. What
 * is left is checked as the routes check it: no separator, no control
 * character, not `.` or `..`, not empty.
 */
function apiSegments(path: string): string[] | null {
  if (path !== '/api' && !path.startsWith('/api/')) return null;
  const rest = path.slice('/api'.length).replace(/^\//, '').replace(/\/$/, '');
  if (rest === '') return [];
  const params: string[] = [];
  for (const part of rest.split('/')) {
    let param: string;
    try {
      param = decodeURIComponent(part);
    } catch {
      return null;
    }
    if (param.includes('%')) return null;
    params.push(param);
  }
  return keySegments(...params);
}

/** When calls already read began, by their whole storage key; `null` for not known. */
const callChecks = new Map<string, { at: number; oldest: number | null }>();
/** Checks under way, shared by every request that asks for the same call meanwhile. */
const callChecksRunning = new Map<string, Promise<number | null>>();

/** Summaries read per call (one per media node the call ran on), and calls checked per list. */
const MAX_SUMMARIES = 20;
const MAX_LISTED_CALLS = 200;
/** Calls checked at once, by all requests together: each check is a few storage requests. */
const MAX_CHECKS_AT_ONCE = 4;

/** A part's start, from its name: `<clientId>~<ms>.jsonl`, by the media node's clock. */
const PART_START = /~(\d{1,15})\.jsonl$/;
const CHECK_TTL_MS = 60_000;

let checksRunning = 0;
const checksWaiting: Array<() => void> = [];
async function oneAtATime<T>(fn: () => Promise<T>): Promise<T> {
  if (checksRunning >= MAX_CHECKS_AT_ONCE) await new Promise<void>((resolve) => checksWaiting.push(resolve));
  checksRunning += 1;
  try {
    return await fn();
  } finally {
    checksRunning -= 1;
    checksWaiting.shift()?.();
  }
}

/**
 * When this call began, by the media node's clock, or `null` when that is not
 * known: read in the call's own scope. A call shown to a room owner must have
 * begun after the room was created; when that is not known, it is not shown.
 *
 * - It has ended: there is a call summary (written when the call closes on a
 *   media node). While it runs, the first part of somebody who joined early
 *   may not be stored yet.
 * - Every client file names its start: `<clientId>~<ms>.jsonl`, as the media
 *   node names parts (`--samplesPartMinutes`). A file without, uploaded whole
 *   when its client left, has no start but the participant's own clock: a
 *   summary's `startedAt` comes from there too, and real files begin up to an
 *   hour and a half before it. So without parts, no call is shown to room
 *   owners.
 * - Then the earliest of these starts, of any `startedAt`, and of when any
 *   object was stored.
 */
async function callStart(prefix: string): Promise<number | null> {
  let oldest = Infinity;
  let parts = 0;
  const summaries: string[] = [];
  let token: string | undefined;
  let pages = 0;
  do {
    const res = await s3Client().send(
      new ListObjectsV2Command({ Bucket: bucketName(), Prefix: prefix, ContinuationToken: token }),
    );
    for (const o of res.Contents ?? []) {
      // Without a time, an object cannot be shown to be the owner's.
      const at = o.LastModified?.getTime() ?? -Infinity;
      if (at < oldest) oldest = at;
      const name = o.Key?.split('/').at(-1) ?? '';
      if (isCallSummaryName(name)) {
        summaries.push(o.Key!);
      } else if (name.endsWith('.jsonl')) {
        const part = PART_START.exec(name);
        if (!part) return null;
        parts += 1;
        if (Number(part[1]) < oldest) oldest = Number(part[1]);
      }
    }
    token = res.IsTruncated ? res.NextContinuationToken : undefined;
    pages += 1;
  } while (token && pages < 20);

  // More than the pages read, no part, no summary, or more summaries than are read.
  if (token || parts === 0 || summaries.length === 0 || summaries.length > MAX_SUMMARIES) return null;

  for (const key of summaries) {
    try {
      const obj = await s3Client().send(new GetObjectCommand({ Bucket: bucketName(), Key: key }));
      const parsed = JSON.parse((await obj.Body?.transformToString()) ?? 'null') as unknown;
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      // Absent is fine; present, it must be a time.
      if ('startedAt' in parsed) {
        const startedAt = (parsed as { startedAt: unknown }).startedAt;
        if (typeof startedAt !== 'number' || !Number.isFinite(startedAt)) return null;
        if (startedAt < oldest) oldest = startedAt;
      }
    } catch {
      return null;
    }
  }
  return Number.isFinite(oldest) ? oldest : null;
}

/** Did this call begin after `since`? Read in the call's own scope. */
async function callSince(room: string, call: string, since: number): Promise<boolean> {
  const prefix = toStorageKey(`${room}/${call}/`);
  const cached = callChecks.get(prefix);
  if (cached && Date.now() - cached.at < CHECK_TTL_MS) return cached.oldest !== null && cached.oldest >= since;

  let running = callChecksRunning.get(prefix);
  if (!running) {
    running = oneAtATime(() => callStart(prefix))
      .then((oldest) => {
        callChecks.set(prefix, { at: Date.now(), oldest });
        if (callChecks.size > 2000) callChecks.delete(callChecks.keys().next().value as string);
        return oldest;
      })
      .finally(() => callChecksRunning.delete(prefix));
    callChecksRunning.set(prefix, running);
  }
  const oldest = await running;
  // Anything older than the room: not theirs.
  return oldest !== null && oldest >= since;
}

/** The answer as a room owner may see it. Anything not JSON is not sent. */
async function redacted(response: Response): Promise<Response> {
  const type = response.headers.get('content-type') ?? '';
  const headers = new Headers(response.headers);
  headers.delete('content-length');
  headers.delete('etag');
  if (type.includes('application/x-ndjson')) {
    if (!response.body) return response;
    return new Response(response.body.pipeThrough(redactJsonLines()), { status: response.status, headers });
  }
  if (type.includes('application/json')) {
    const text = await response.text();
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return json(502, 'The answer could not be checked.');
    }
    return new Response(JSON.stringify(redact(body)), { status: response.status, headers });
  }
  // No body, nothing to redact; any other body, error or not, is refused.
  if (!response.body) return response;
  return json(403, 'Not available to room owners.');
}

export async function serveRoomOwner(
  request: Request,
  session: ManagementSession,
  handler: () => Promise<Response>,
): Promise<Response> {
  // A presigned URL hands out the file as stored, past the redaction.
  if (!storageConfig().proxyStreams) return json(403, 'Room owners need S3_PROXY_STREAMS=true.');

  // One bound per name, the newest, also for a session from before names were made unique.
  const rooms = new Map<string, number>();
  for (const r of session.rooms ?? []) rooms.set(r.name, Math.max(r.since, rooms.get(r.name) ?? -Infinity));
  const path = apiPath(request);
  const segments = apiSegments(path);
  if (segments === null) return json(400, 'Not a readable path.');

  const [room, call] = segments;
  // The latest calls of all rooms read summaries across rooms; not for room owners yet.
  if (segments.length === 0 && new URL(request.url).searchParams.has('recent')) {
    return json(403, 'Recent calls are not available to room owners yet. Open your room from the room list.');
  }
  // The session route by its path as it came: an encoded spelling of it is a room name to Next.
  const onlyRooms = segments.length === 0 || path === '/api/session';
  if (!onlyRooms) {
    const since = room === undefined ? undefined : rooms.get(room);
    if (since === undefined) return json(404, 'Not found.');
    // A name the redaction changes cannot be both masked in an answer and
    // asked for again by it. Such a call, client or object is not shown to a
    // room owner, like a room by such a name (`ownedRooms`): not listed, and
    // not found. The ids eduMEET makes are UUIDs, which are never changed.
    if (segments.some(isMaskedText)) return json(404, 'Not found.');
    if (call !== undefined) {
      const ok = await runInFolder(session.host, () => callSince(room, call, since), { rooms, call: { room, call } });
      if (!ok) return json(404, 'Not found.');
    }
  }

  const limits = { rooms, ...(!onlyRooms && call !== undefined && { call: { room, call } }) };
  const response = await runInFolder(session.host, handler, limits);

  // A room's call list: only calls that began after the room, by the same
  // check as opening one, so what is listed can be opened.
  if (!onlyRooms && segments.length === 1 && response.ok && (response.headers.get('content-type') ?? '').includes('application/json')) {
    const since = rooms.get(room)!;
    const body = (await response.json()) as { calls?: Array<{ id?: unknown }> } & Record<string, unknown>;
    if (Array.isArray(body.calls)) {
      const keep: boolean[] = new Array(body.calls.length).fill(false);
      let next = 0;
      const worker = async () => {
        // A request given up on stops asking: the checks it started finish for the cache.
        while (next < body.calls!.length && !request.signal.aborted) {
          const at = next++;
          const id = body.calls![at]?.id;
          if (typeof id === 'string' && id && !id.includes('/') && !isMaskedText(id)) {
            keep[at] = await runInFolder(session.host, () => callSince(room, id, since), { rooms, call: { room, call: id } });
          }
        }
      };
      // The list comes newest first; past the bound, older calls are left out rather than checked.
      const cut = body.calls.length > MAX_LISTED_CALLS;
      body.calls = body.calls.slice(0, MAX_LISTED_CALLS);
      keep.length = body.calls.length;
      await Promise.all(Array.from({ length: Math.min(MAX_CHECKS_AT_ONCE, body.calls.length) }, worker));
      body.calls = body.calls.filter((_, i) => keep[i]);
      if (cut) body.truncated = true;
    }
    return redacted(new Response(JSON.stringify(body), { status: response.status, headers: response.headers }));
  }
  // A call's own lists: what the page asks for next by name.
  if (!onlyRooms && segments.length === 2 && response.ok && (response.headers.get('content-type') ?? '').includes('application/json')) {
    const body = (await response.json()) as Record<string, unknown>;
    if (body && typeof body === 'object' && !Array.isArray(body)) {
      if (Array.isArray(body.clients)) {
        body.clients = body.clients.filter((c: { clientId?: unknown }) => typeof c?.clientId === 'string' && !isMaskedText(c.clientId));
      }
      for (const list of ['routerIds', 'objectNames']) {
        const names = body[list];
        if (Array.isArray(names)) body[list] = names.filter((name) => typeof name === 'string' && !isMaskedText(name));
      }
    }
    return redacted(new Response(JSON.stringify(body), { status: response.status, headers: response.headers }));
  }
  return redacted(response);
}
