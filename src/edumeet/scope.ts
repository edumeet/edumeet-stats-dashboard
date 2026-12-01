import { AsyncLocalStorage } from 'node:async_hooks';
import { isManagementMode } from '../lib/auth/config.ts';

/**
 * The storage folder one request may read, for the eduMEET sign-in.
 *
 * The media node files every call under the host name the room was joined on:
 * `<host>/<room>/<call>/…`. A user signed in with eduMEET's management server
 * may read the folder of the host they are on, and nothing else. That folder
 * is set here by `guarded()` for the time the route handler runs, and
 * `storagePrefix()` in `src/lib/s3.ts` puts it in front of every key.
 *
 * Kept in this module, and read in one place in `s3.ts`, so that the upstream
 * dashboard's files change in one line only.
 */

export interface ScopeLimits {
  /**
   * A room owner's rooms, by name, with when each was created (ms). Present:
   * only keys inside these rooms are made, and only calls since `since` are listed.
   */
  rooms?: Map<string, number>;
  /** The one call of these rooms the request may read, checked by `guarded()`. */
  call?: { room: string; call: string };
}

interface RequestScope extends ScopeLimits {
  /** One folder name below `S3_PREFIX`, without slashes. */
  folder: string;
}

const scope = new AsyncLocalStorage<RequestScope>();

/** Run `work` with storage limited to `folder`. */
export function runInFolder<T>(folder: string, work: () => T, limits: ScopeLimits = {}): T {
  if (!folder || folder.includes('/') || folder === '.' || folder === '..') {
    throw new Error('runInFolder() needs one folder name');
  }
  return scope.run({ folder, ...limits }, work);
}

/** The room owner's rooms of the request being served, or `undefined` for a full view. */
export function currentRooms(): Map<string, number> | undefined {
  return scope.getStore()?.rooms;
}

/**
 * Refuse a key outside a room owner's scope. Called for every key made
 * (`toStorageKey`), so a handler that reads a segment differently from the
 * check in `guarded()` fails closed instead of reading another room.
 *
 * Allowed: `''` (the room list, filtered below), `<room>/` of an owned room,
 * and anything below `<room>/<call>/` of the one call `guarded()` checked.
 * Whole segments are compared: `room` never matches `room-2` or `roomx`, and
 * neither a room nor a call passes without the `/` that ends its name.
 */
export function assertKeyInScope(key: string): void {
  const store = scope.getStore();
  if (!store?.rooms) return;
  if (key === '') return;
  const [room, call, ...rest] = key.split('/');
  if (!store.rooms.has(room)) throw new Error('storage key outside the rooms of this session');
  // `room` alone, as a prefix, would also match `room-2/…`.
  if (call === undefined) throw new Error('storage key is not a folder of this session');
  if (call === '' && rest.length === 0) return;
  if (!store.call || store.call.room !== room || store.call.call !== call) {
    throw new Error('storage key outside the call checked for this session');
  }
  // `<room>/<call>` alone, as a prefix, would also match `<room>/<call>-2/…`.
  if (rest.length === 0) throw new Error('storage key outside the folder of the call checked for this session');
}

/**
 * What a room owner's listing may show: of the room list, their own rooms;
 * of a room, the calls changed since the room was created. Others pass as they are.
 */
export function filterListing<T extends { id: string; lastModified?: number }>(prefix: string, entries: T[]): T[] {
  const rooms = currentRooms();
  if (!rooms) return entries;
  if (prefix === '') return entries.filter((e) => rooms.has(e.id));
  const room = prefix.replace(/\/$/, '');
  const since = rooms.get(room);
  if (since === undefined || prefix !== `${room}/`) return [];
  // A call without a time cannot be shown to be the owner's.
  return entries.filter((e) => e.lastModified !== undefined && e.lastModified >= since);
}

/** The folder of the request being served, or `undefined` outside one. */
export function currentFolder(): string | undefined {
  return scope.getStore()?.folder;
}

/**
 * `base` with the request's folder after it.
 *
 * With the eduMEET sign-in there is no key without a folder: code that reaches
 * storage outside `guarded()` throws instead of reading the whole bucket.
 */
export function withRequestFolder(base: string, env: Record<string, string | undefined> = process.env): string {
  const folder = currentFolder();
  if (folder !== undefined) return `${base}${folder}/`;
  if (isManagementMode(env)) throw new Error('storage was reached outside a signed-in request');
  return base;
}
