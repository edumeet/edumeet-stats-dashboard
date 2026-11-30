import { GetObjectCommand } from '@aws-sdk/client-s3';
import type { FolderEntry } from '../lib/listing.ts';
import { bucketName, listFolders, listObjects, s3Client, toStorageKey } from '../lib/s3.ts';
import {
  isCallSummaryName,
  mergeCallSummaries,
  normalizeCallSummary,
  sfuIdFromSummaryName,
  type CallSummary,
  type CallSummaryPart,
} from '../schema/CallSummary.ts';

/**
 * The latest calls across all rooms, for the home page.
 *
 * There is no index to ask: the bucket is folders of rooms and calls, and the
 * dashboard reads it and writes nothing. So this walks the room list newest
 * first, lists each room's calls, and stops when no room left can hold a call
 * newer than the ones found. Each call's row comes from its summaries, read
 * as the call-summary route reads them, and kept until the call's folder
 * changes. All of it inside the request's storage scope, like every route.
 *
 * Rows carry no names of people, only counts.
 */

export type CallStatus = 'ended' | 'in-progress' | 'no-summary';

export interface RecentCall {
  roomId: string;
  callId: string;
  /** Newest change in the call's folder, epoch ms. */
  lastModified?: number;
  /**
   * `ended`: it has a summary. Without one, `in-progress` while the folder
   * changed within the last few minutes, else `no-summary`: a summary that
   * failed to upload is not sent again.
   */
  status: CallStatus;
  startedAt?: number;
  durationInMs?: number;
  participants?: number;
  /** Median quality, 0 to 5, or the mean when the median could not be merged. */
  quality?: number;
  issues?: number;
  turnClients?: number;
}

export interface RecentCallsResult {
  calls: RecentCall[];
  /** Rooms left unread because of the room budget: older calls may be missing. */
  partial: boolean;
}

/** A call still counts as running this long after its folder last changed. */
const IN_PROGRESS_MS = 10 * 60 * 1000;

interface Candidate {
  roomId: string;
  callId: string;
  lastModified?: number;
}

/**
 * The newest `limit` calls, reading as few rooms as it can, and no more than
 * `maxRooms`. Rooms come newest first; a room older than the oldest call kept
 * cannot hold a newer one, so the walk stops there.
 */
export async function selectRecentCalls(
  rooms: FolderEntry[],
  listCalls: (roomId: string) => Promise<FolderEntry[]>,
  limit: number,
  maxRooms: number,
): Promise<{ candidates: Candidate[]; partial: boolean }> {
  let candidates: Candidate[] = [];
  let read = 0;
  for (const room of rooms) {
    const oldestKept = candidates.at(-1)?.lastModified ?? 0;
    if (candidates.length >= limit && (room.lastModified ?? 0) <= oldestKept) {
      return { candidates, partial: false };
    }
    if (read >= maxRooms) return { candidates, partial: true };
    read += 1;
    for (const call of await listCalls(room.id)) {
      candidates.push({ roomId: room.id, callId: call.id, lastModified: call.lastModified });
    }
    candidates.sort((a, b) => (b.lastModified ?? 0) - (a.lastModified ?? 0));
    candidates = candidates.slice(0, limit);
  }
  return { candidates, partial: false };
}

/** The part of a merged summary a row shows. No names. */
export function rowOf(candidate: Candidate, summary: CallSummary | null, now: number): RecentCall {
  const row: RecentCall = { ...candidate, status: 'ended' };
  if (!summary) {
    const recent = candidate.lastModified !== undefined && now - candidate.lastModified < IN_PROGRESS_MS;
    return { ...candidate, status: recent ? 'in-progress' : 'no-summary' };
  }
  row.startedAt = summary.startedAt;
  row.durationInMs =
    summary.durationInMs ??
    (summary.startedAt !== undefined && summary.endedAt !== undefined ? summary.endedAt - summary.startedAt : undefined);
  row.participants = Object.keys(summary.clients ?? {}).length || undefined;
  row.quality = summary.scores?.median ?? summary.scores?.mean;
  row.issues = summary.numberOfClientIssues;
  row.turnClients = summary.clientsUsedTurn?.length;
  return row;
}

/** One call's summaries, merged, as `GET /api/:room/:call/call-summary` merges them. `null` without any. */
async function readCallSummary(roomId: string, callId: string): Promise<CallSummary | null> {
  const prefix = `${roomId}/${callId}/`;
  const keys = (await listObjects(prefix))
    .map((o) => o.key)
    .filter((key) => isCallSummaryName(key.split('/').at(-1) ?? ''))
    .sort();
  const parts: CallSummaryPart[] = [];
  for (const key of keys) {
    const name = key.split('/').at(-1) ?? '';
    try {
      const obj = await s3Client().send(new GetObjectCommand({ Bucket: bucketName(), Key: toStorageKey(key) }));
      const text = await obj.Body?.transformToString();
      const summary = text ? normalizeCallSummary(JSON.parse(text)) : null;
      if (summary) parts.push({ summary, key: name, sfuId: sfuIdFromSummaryName(name) });
    } catch {
      // One unreadable part does not lose the call; the call page says more.
    }
  }
  return parts.length > 0 ? mergeCallSummaries(parts) : null;
}

/**
 * Summaries read before, by the call folder's whole storage key and its last
 * change: a second media node's summary arriving later changes the folder, and
 * the key carries the request's scope, so one tenant's entry is never another's.
 */
const MAX_CACHED = 1000;
const cache = new Map<string, CallSummary | null>();

export async function cachedSummary(candidate: Candidate): Promise<CallSummary | null> {
  const key = `${toStorageKey(`${candidate.roomId}/${candidate.callId}/`)}@${candidate.lastModified ?? ''}`;
  if (cache.has(key)) return cache.get(key) ?? null;
  const summary = await readCallSummary(candidate.roomId, candidate.callId);
  // A call without a summary yet is asked again next time, not remembered as having none.
  if (summary) {
    cache.set(key, summary);
    if (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value as string);
  }
  return summary;
}

export async function recentCalls(
  { limit = 50, maxRooms = 40, signal }: { limit?: number; maxRooms?: number; signal?: AbortSignal } = {},
): Promise<RecentCallsResult> {
  const rooms = await listFolders('', signal);
  const { candidates, partial } = await selectRecentCalls(
    rooms.entries,
    async (roomId) => (await listFolders(`${roomId}/`, signal)).entries,
    limit,
    maxRooms,
  );

  const now = Date.now();
  const calls: RecentCall[] = new Array(candidates.length);
  let next = 0;
  const worker = async () => {
    while (next < candidates.length && !signal?.aborted) {
      const at = next++;
      calls[at] = rowOf(candidates[at], await cachedSummary(candidates[at]), now);
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, candidates.length) }, worker));
  return { calls: calls.filter(Boolean), partial: partial || rooms.truncated };
}
