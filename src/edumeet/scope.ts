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

interface RequestScope {
  /** One folder name below `S3_PREFIX`, without slashes. */
  folder: string;
}

const scope = new AsyncLocalStorage<RequestScope>();

/** Run `work` with storage limited to `folder`. */
export function runInFolder<T>(folder: string, work: () => T): T {
  if (!folder || folder.includes('/') || folder === '.' || folder === '..') {
    throw new Error('runInFolder() needs one folder name');
  }
  return scope.run({ folder }, work);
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
