import { ListObjectsV2Command } from '@aws-sdk/client-s3';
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
 * - the calls of their rooms that began since the room was created: a call
 *   any object of which is older than the room was somebody else's, under a
 *   name that was free then;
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

/** The oldest object of calls already read, by their whole storage key; `null` for none, or too many to read. */
const callChecks = new Map<string, { at: number; oldest: number | null }>();
const CHECK_TTL_MS = 60_000;

/** Did every object of this call come after `since`? Read in the call's own scope. */
async function callSince(room: string, call: string, since: number): Promise<boolean> {
  const prefix = toStorageKey(`${room}/${call}/`);
  const cached = callChecks.get(prefix);
  if (cached && Date.now() - cached.at < CHECK_TTL_MS) return cached.oldest !== null && cached.oldest >= since;

  let oldest = Infinity;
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
    }
    token = res.IsTruncated ? res.NextContinuationToken : undefined;
    pages += 1;
  } while (token && pages < 20);

  // Nothing, or more than the pages read: no oldest time, not theirs.
  const known = oldest !== Infinity && !token ? oldest : null;
  callChecks.set(prefix, { at: Date.now(), oldest: known });
  if (callChecks.size > 2000) callChecks.delete(callChecks.keys().next().value as string);
  // Anything older than the room: not theirs.
  return known !== null && known >= since;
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
  return redacted(await runInFolder(session.host, handler, limits));
}
