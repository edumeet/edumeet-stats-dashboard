import { GetObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import { isCallSummaryName, normalizeCallSummary } from '../schema/CallSummary.ts';
import { withoutBasePath } from '../lib/basePath.ts';
import type { ManagementSession } from '../lib/auth/session.ts';
import { bucketName, s3Client, storageConfig, toStorageKey } from '../lib/s3.ts';
import { redact, redactJsonLines } from './redact.ts';
import { runInFolder } from './scope.ts';

/**
 * A room owner's request: which room and call it is about, whether the
 * session may have it, and the answer redacted.
 *
 * Called by `guarded()` for every API route, so a route cannot be added that
 * skips it. What a room owner may read:
 *
 * - the room list, filtered to their rooms (`filterListing`);
 * - the ended calls of their rooms that can be shown to have begun since the
 *   room was created (`callStart`): a call any object of which is older than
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

/**
 * `/api/<room>/<call>/…` as decoded segments, or `null` for a path that does
 * not decode or is not under `/api`: every guarded route is, and a path read
 * any other way must not pass for the room list.
 */
function apiSegments(request: Request): string[] | null {
  const path = withoutBasePath(new URL(request.url).pathname);
  if (path !== '/api' && !path.startsWith('/api/')) return null;
  try {
    return path.slice('/api'.length).split('/').filter(Boolean).map(decodeURIComponent);
  } catch {
    return null;
  }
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
 * When this call began, as far as it can be shown, or `null` when it cannot:
 * read in the call's own scope. A call shown to a room owner must be shown to
 * have begun after the room was created; what cannot be shown is not shown.
 *
 * - It has ended: there is a call summary (written when the call closes on a
 *   media node), and each summary has a `startedAt`. A call still running, or
 *   a summary without its start, says nothing of when the call began.
 * - Every client file has a start: a part's name (`<clientId>~<ms>.jsonl`), or
 *   its client in a summary. A file of somebody the summaries do not know,
 *   from before a restart for instance, could be older than all of them.
 * - Then the earliest of all these, and of when any object was stored.
 *
 * Today's media node leaves `startedAt` out of many summaries, so many ended
 * calls are not shown to room owners either. Tenant admins see them all.
 */
async function callStart(prefix: string): Promise<number | null> {
  let oldest = Infinity;
  const summaries: string[] = [];
  const clientFiles: string[] = [];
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
      if (isCallSummaryName(name)) summaries.push(o.Key!);
      else if (name.endsWith('.jsonl')) clientFiles.push(name);
    }
    token = res.IsTruncated ? res.NextContinuationToken : undefined;
    pages += 1;
  } while (token && pages < 20);

  // More than the pages read, no summary, or more summaries than are read.
  if (token || summaries.length === 0 || summaries.length > MAX_SUMMARIES) return null;

  const known = new Set<string>();
  for (const key of summaries) {
    let summary: ReturnType<typeof normalizeCallSummary>;
    try {
      const obj = await s3Client().send(new GetObjectCommand({ Bucket: bucketName(), Key: key }));
      const parsed = JSON.parse((await obj.Body?.transformToString()) ?? 'null') as unknown;
      summary = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? normalizeCallSummary(parsed) : null;
    } catch {
      return null;
    }
    const startedAt = summary?.startedAt;
    if (!summary || typeof startedAt !== 'number' || !Number.isFinite(startedAt)) return null;
    if (startedAt < oldest) oldest = startedAt;
    for (const id of Object.keys(summary.clients ?? {})) known.add(id);
  }

  for (const name of clientFiles) {
    const part = PART_START.exec(name);
    if (part) {
      if (Number(part[1]) < oldest) oldest = Number(part[1]);
    } else if (!known.has(name.slice(0, -'.jsonl'.length))) {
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
  if (!response.body || response.status >= 300) return response;
  return json(403, 'Not available to room owners.');
}

export async function serveRoomOwner(
  request: Request,
  session: ManagementSession,
  handler: () => Promise<Response>,
): Promise<Response> {
  // A presigned URL hands out the file as stored, past the redaction.
  if (!storageConfig().proxyStreams) return json(403, 'Room owners need S3_PROXY_STREAMS=true.');

  const rooms = new Map((session.rooms ?? []).map((r) => [r.name, r.since]));
  const segments = apiSegments(request);
  if (segments === null) return json(400, 'Not a readable path.');

  const [room, call] = segments;
  // The latest calls of all rooms read summaries across rooms; not for room owners yet.
  if (segments.length === 0 && new URL(request.url).searchParams.has('recent')) {
    return json(403, 'Recent calls are not available to room owners yet. Open your room from the room list.');
  }
  const onlyRooms = segments.length === 0 || (segments.length === 1 && segments[0] === 'session');
  if (!onlyRooms) {
    const since = room === undefined ? undefined : rooms.get(room);
    if (since === undefined) return json(404, 'Not found.');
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
          if (typeof id === 'string' && id && !id.includes('/')) {
            keep[at] = await runInFolder(session.host, () => callSince(room, id, since), { rooms, call: { room, call: id } });
          }
        }
      };
      // The list comes newest first; past the bound, older calls are left out rather than checked.
      body.calls = body.calls.slice(0, MAX_LISTED_CALLS);
      keep.length = body.calls.length;
      await Promise.all(Array.from({ length: Math.min(MAX_CHECKS_AT_ONCE, body.calls.length) }, worker));
      body.calls = body.calls.filter((_, i) => keep[i]);
      if (keep.length === MAX_LISTED_CALLS) body.truncated = true;
    }
    return redacted(new Response(JSON.stringify(body), { status: response.status, headers: response.headers }));
  }
  return redacted(response);
}
