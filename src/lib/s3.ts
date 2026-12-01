import { S3Client, ListObjectsV2Command, GetObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import { createFolderLister, type ListedPage } from './listing.ts';
import { BASE_PATH } from './basePath.ts';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { assertKeyInScope, filterListing, withRequestFolder } from '../edumeet/scope.ts';

/**
 * Object storage, configured entirely from the environment.
 *
 * Every value here is read at *runtime*, not at build time, which is what makes
 * one container image runnable against any bucket: the same image points at a
 * developer's MinIO, a staging bucket and production by environment alone.
 *
 * Works with any S3-compatible storage — AWS S3, MinIO, Cloudflare R2,
 * Backblaze B2:
 *
 *   AWS S3        leave S3_ENDPOINT unset; S3_FORCE_PATH_STYLE=false
 *   MinIO         S3_ENDPOINT=http://minio:9000; S3_FORCE_PATH_STYLE=true
 *   Cloudflare R2 S3_ENDPOINT=https://<account>.r2.cloudflarestorage.com;
 *                 S3_FORCE_PATH_STYLE=false
 *
 * Credentials are server-side only and never reach the browser: nothing here is
 * `NEXT_PUBLIC_`, and the browser talks to `/api/*` rather than to storage,
 * except for the presigned URLs this module mints.
 *
 * `S3_PREFIX` scopes everything to one folder, for a bucket shared between
 * tenants (`<tenantFqdn>/<roomId>/<callId>/…`). Listings and reads start inside
 * it and keys are relativized on the way out, so nothing downstream sees it.
 * Empty — the default — reads the whole bucket.
 *
 * `S3_PROXY_STREAMS=true` turns the presigning off: the client `.jsonl` streams
 * are then read by this server and piped to the browser, which never talks to
 * storage at all. It costs this process the bytes it was avoiding — the reason
 * presigning is the default — and buys a deployment where storage needs no
 * public name and no credentials leave the cluster. That is the difference
 * between publishing an S3 endpoint to the internet for one dashboard and not.
 *
 * Those presigned URLs are why `S3_PUBLIC_ENDPOINT` exists. The server and the
 * browser do not always reach storage by the same name — inside a container
 * network it is `http://minio:9000`, from the user's machine it is
 * `http://localhost:9000`; in a VPC it is an internal endpoint while the
 * browser needs the public one. A URL is signed for a specific host, so it must
 * be signed against the host that will *follow* it. Set `S3_PUBLIC_ENDPOINT`
 * when the two differ; leave it unset when they are the same, which is the
 * common case.
 */

/** How long (seconds) a presigned GET URL stays valid. Default: 15 minutes. */
function presignTtl(): number {
  const raw = Number.parseInt(process.env.S3_PRESIGN_TTL ?? '900', 10);
  return Number.isFinite(raw) && raw > 0 ? raw : 900;
}

/**
 * The tenant prefix every key is scoped to. `''` when unset.
 *
 * Normalized rather than validated: `rooms.polsl.pl`, `/rooms.polsl.pl` and
 * `rooms.polsl.pl/` all mean the same thing, and rejecting two of the three
 * would cost a deployment for no benefit.
 */
export function storagePrefix(): string {
  // edumeet: with its sign-in, each request reads one folder below S3_PREFIX (src/edumeet/scope.ts).
  return withRequestFolder(basePrefix());
}

/** `S3_PREFIX` alone, normalized: the root every request's keys start from. */
export function basePrefix(): string {
  const cleaned = (process.env.S3_PREFIX ?? '').trim().replace(/^\/+|\/+$/g, '');
  return cleaned === '' ? '' : `${cleaned}/`;
}

/** `room/call/client.jsonl` -> `tenant/room/call/client.jsonl`. */
export function toStorageKey(key: string): string {
  // edumeet: a room owner's request makes keys inside their rooms only (src/edumeet/scope.ts).
  assertKeyInScope(key);
  return `${storagePrefix()}${key}`;
}

/** The reverse, so nothing downstream ever sees the tenant folder. */
export function fromStorageKey(key: string): string {
  const prefix = storagePrefix();
  return prefix && key.startsWith(prefix) ? key.slice(prefix.length) : key;
}

export interface StorageConfig {
  endpoint?: string;
  /** Key prefix every listing and read is scoped to. `''` means the bucket root. */
  prefix: string;
  /** Endpoint to sign browser-facing URLs against, when it differs. */
  publicEndpoint?: string;
  /** Stream client `.jsonl` through this server instead of presigning it. */
  proxyStreams: boolean;
  bucket: string;
  region: string;
  forcePathStyle: boolean;
  presignTtl: number;
  hasCredentials: boolean;
}

/**
 * Read the environment.
 *
 * Deliberately a function rather than module-level constants: module scope runs
 * once when the bundle is first imported, which during `next build` can be at
 * *build* time. Baking a build machine's environment into the image is exactly
 * the bug that makes a container "work on my laptop" and serve empty lists in
 * production.
 */
export function storageConfig(): StorageConfig {
  return {
    endpoint: process.env.S3_ENDPOINT || undefined,
    prefix: basePrefix(),
    publicEndpoint: process.env.S3_PUBLIC_ENDPOINT || undefined,
    // Opt-in, and deliberately not inferred from a missing S3_PUBLIC_ENDPOINT:
    // the common case for an unset public endpoint is that the server and the
    // browser reach storage by the same name, where presigning is right.
    proxyStreams: process.env.S3_PROXY_STREAMS === 'true',
    bucket: process.env.S3_BUCKET ?? '',
    region: process.env.S3_REGION || 'us-east-1',
    // Path style is what MinIO and most self-hosted gateways need; AWS and R2
    // want virtual-hosted style. Defaults to true because the self-hosted case
    // is the one that breaks confusingly when it is wrong.
    forcePathStyle: process.env.S3_FORCE_PATH_STYLE !== 'false',
    presignTtl: presignTtl(),
    hasCredentials: Boolean(process.env.S3_ACCESS_KEY_ID && process.env.S3_SECRET_ACCESS_KEY),
  };
}

/**
 * What is wrong with the configuration, split by whether it is fatal.
 *
 * The split exists because the health endpoint drives a container healthcheck,
 * and conflating the two categories takes a working deployment down. Missing
 * `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` is the case in point: on AWS the
 * SDK picks up an instance or task role, so a correctly configured ECS or EKS
 * deployment sets neither variable — and reporting that as a problem made
 * `/api/health` answer 503 for ever, which an orchestrator reads as "kill and
 * restart this container", in a loop, on a container that was serving fine.
 *
 * So: `problems` is only what makes the app unable to work at all, and is what
 * a healthcheck may fail on. `warnings` is what is worth saying to whoever is
 * reading the health output — including the credential case, which is a real
 * misconfiguration outside AWS and a normal setup inside it, and which this
 * cannot tell apart.
 */
export interface StorageConfigReport {
  /** Fatal: the app cannot serve anything until these are fixed. */
  problems: string[];
  /** Worth knowing, but not a reason to refuse traffic. */
  warnings: string[];
}

export function storageConfigReport(config = storageConfig()): StorageConfigReport {
  const problems: string[] = [];
  const warnings: string[] = [];

  if (!config.bucket) problems.push('S3_BUCKET is not set');

  if (config.endpoint && !/^https?:\/\//.test(config.endpoint)) {
    problems.push(`S3_ENDPOINT must start with http:// or https:// (got "${config.endpoint}")`);
  }
  if (config.publicEndpoint && !/^https?:\/\//.test(config.publicEndpoint)) {
    const message = `S3_PUBLIC_ENDPOINT must start with http:// or https:// (got "${config.publicEndpoint}")`;

    // Fatal only where the value is used. With S3_PROXY_STREAMS on nothing is
    // signed against it, so a leftover value must not fail the healthcheck of a
    // deployment that is serving — but it will bite when the flag is turned off.
    if (config.proxyStreams) warnings.push(`${message} — unused while S3_PROXY_STREAMS is on`);
    else problems.push(message);
  }

  if (!config.hasCredentials) {
    warnings.push(
      'S3_ACCESS_KEY_ID / S3_SECRET_ACCESS_KEY are not set — falling back to the SDK credential ' +
        'chain (an instance or task role, or a mounted profile). Expected on AWS; a mistake anywhere else.',
    );
  }

  return { problems, warnings };
}

/**
 * Fatal configuration problems only.
 *
 * Kept as its own export because callers that just want "can this run" should
 * not have to know the report shape, and should not accidentally treat a
 * warning as fatal.
 */
export function storageConfigProblems(config = storageConfig()): string[] {
  return storageConfigReport(config).problems;
}

const clients = new Map<string, S3Client>();

/**
 * An S3 client for one endpoint, built on first use and reused after that.
 *
 * Cached by configuration rather than held in a single variable, so the
 * internal client and the presigning client coexist — and so a changed
 * environment in a long-lived dev process is picked up rather than ignored.
 */
function clientFor(endpoint: string | undefined): S3Client {
  const config = storageConfig();
  const key = JSON.stringify([endpoint, config.region, config.forcePathStyle]);
  const existing = clients.get(key);
  if (existing) return existing;

  const client = new S3Client({
    ...(endpoint ? { endpoint } : {}),
    region: config.region,
    // Omitted entirely when unset, so the SDK's own credential chain — an
    // instance role, a mounted profile — still works. Passing empty strings
    // would defeat it.
    ...(config.hasCredentials
      ? {
          credentials: {
            accessKeyId: process.env.S3_ACCESS_KEY_ID as string,
            secretAccessKey: process.env.S3_SECRET_ACCESS_KEY as string,
          },
        }
      : {}),
    forcePathStyle: config.forcePathStyle,
  });
  clients.set(key, client);
  return client;
}

/** The client the server uses to read storage. */
export function s3Client(): S3Client {
  return clientFor(storageConfig().endpoint);
}

/**
 * The client used to sign URLs the *browser* will follow.
 *
 * Same credentials, different host when `S3_PUBLIC_ENDPOINT` is set — a
 * signature is bound to the host it was made for, so signing against the
 * server's internal endpoint would hand the browser a URL it cannot resolve,
 * or one whose signature does not match the host it does resolve.
 */
function presignClient(): S3Client {
  const config = storageConfig();
  return clientFor(config.publicEndpoint ?? config.endpoint);
}

/** The configured bucket, or throw a message that names what to set. */
export function bucketName(): string {
  const { bucket } = storageConfig();
  if (!bucket) {
    throw new Error(
      'S3_BUCKET is not set. The container needs S3_BUCKET, and normally ' +
        'S3_ENDPOINT, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY too — see .env.example.',
    );
  }
  return bucket;
}

export interface ObjectEntry {
  key: string;
  lastModified?: Date;
}

/**
 * One page of a listing, for the room and call lists (see `listing.ts`, which
 * decides how many pages a request may cost).
 *
 * Takes and returns *whole* storage keys, with `S3_PREFIX` and the request's
 * folder in them. The lister shares and keeps answers by the prefix it is
 * given, so that prefix has to say whose folder it is: with a relative one,
 * two tenants asking for their room lists (`''`) would get the same answer.
 */
async function listPage(request: {
  prefix: string;
  delimiter?: '/';
  token?: string;
  signal?: AbortSignal;
}): Promise<ListedPage> {
  const cmd = new ListObjectsV2Command({
    Bucket: bucketName(),
    Prefix: request.prefix,
    Delimiter: request.delimiter,
    ContinuationToken: request.token,
  });
  const res = await s3Client().send(cmd, { abortSignal: request.signal });
  return {
    objects: (res.Contents ?? [])
      .filter((o) => o.Key)
      .map((o) => ({ key: o.Key!, lastModified: o.LastModified }))
      // The prefix itself can exist as a zero-byte folder marker, which is not
      // an object anybody asked for.
      .filter((o) => o.key !== request.prefix),
    folders: (res.CommonPrefixes ?? []).filter((p) => p.Prefix).map((p) => p.Prefix!),
    next: res.IsTruncated ? res.NextContinuationToken : undefined,
  };
}

const folderLister = createFolderLister(listPage);

/**
 * The folders directly below a prefix, newest first: rooms for `''`, calls for
 * `<room>/`. Bounded and shared between callers; see `listing.ts`. The prefix
 * is relative to `S3_PREFIX` and the request's folder, the folder names that
 * come back are plain names.
 */
export async function listFolders(prefix: string, signal?: AbortSignal) {
  const listing = await folderLister.folders(toStorageKey(prefix), signal);
  // edumeet: a room owner sees their rooms, and their calls since each room was created.
  return { ...listing, entries: filterListing(prefix, listing.entries) };
}

/**
 * List the immediate object keys + metadata under a prefix (single level, with delimiter).
 * e.g. prefix="roomA/call1/"  →  ["roomA/call1/client1.jsonl", ...]
 *
 * Relative to `S3_PREFIX`, like every key in this module.
 */
export async function listObjects(prefix: string): Promise<ObjectEntry[]> {
  const cmd = new ListObjectsV2Command({
    Bucket: bucketName(),
    Prefix: toStorageKey(prefix),
    Delimiter: '/',
  });
  const res = await s3Client().send(cmd);
  return (res.Contents ?? [])
    .filter((o) => o.Key)
    .map((o) => ({ key: fromStorageKey(o.Key!), lastModified: o.LastModified }))
    .filter((o) => o.key !== '');
}

/**
 * Is there an object under this key? `key` is relative to `S3_PREFIX`.
 *
 * Asked before a URL is signed: a signature is a permission to read, and it
 * is given for an object that exists, not for whatever name a request carries.
 */
export async function objectExists(key: string): Promise<boolean> {
  try {
    await s3Client().send(new HeadObjectCommand({ Bucket: bucketName(), Key: toStorageKey(key) }));
    return true;
  } catch (err) {
    const status = (err as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
    if (status === 404 || (err as Error)?.name === 'NotFound') return false;
    throw err;
  }
}

/**
 * Is this URL segment one we are willing to build a storage key out of?
 *
 * A security boundary rather than a tidy-up: room, call and client ids arrive
 * from the URL, and a segment allowed to contain `/` or `..` reads outside its
 * call folder — and outside `S3_PREFIX`, which is what a shared bucket relies
 * on. An allowlist of shape, not a denylist of tricks.
 */
export function isPlainKeySegment(value: string): boolean {
  if (!value || value.length > 200) return false;
  return !(value.includes('/') || value.includes('\\') || value.includes('..'));
}

/**
 * The key of one client's stream, or `undefined` when a segment is not safe.
 *
 * Here rather than in the route handlers so the presigning path and the proxy
 * path cannot disagree about what a client's object is called, or about which
 * ids are acceptable.
 */
export function clientStreamKey(roomId: string, callId: string, clientId: string): string | undefined {
  if (![roomId, callId, clientId].every(isPlainKeySegment)) return undefined;

  return `${roomId}/${callId}/${clientId}.jsonl`;
}

/**
 * Where the browser fetches a client's stream from when `S3_PROXY_STREAMS` is on.
 *
 * Relative on purpose: the page's own origin is the one host a visitor is known
 * to reach, and keeping the fetch there is what lets storage have no public name
 * at all. Every segment is encoded, so an id cannot inject a path.
 *
 * With the sub-path the build is served under in front: the browser resolves a
 * path that starts with `/` from the root of the host, and under `/stats` the
 * route is at `/stats/api/…`, not at `/api/…`.
 */
export function clientStreamPath(
  roomId: string,
  callId: string,
  clientId: string,
  basePath: string = BASE_PATH,
): string {
  return `${basePath}/api/${[roomId, callId, clientId].map(encodeURIComponent).join('/')}/raw`;
}

/** One object, as a stream this server can pipe straight to a response. */
export interface ObjectStream {
  body: ReadableStream<Uint8Array>;
  contentType?: string;
  contentLength?: number;
  lastModified?: Date;
  etag?: string;
}

/**
 * Read one object through this server, rather than handing out a URL for it.
 *
 * The counterpart to `presignGet`, for `S3_PROXY_STREAMS`. Returns a web stream
 * so a route handler can pass it to `new Response(...)` and never hold the whole
 * object in memory — a `.jsonl` for a long call is tens of megabytes, and
 * buffering it here would make a handful of readers a memory problem.
 *
 * `key` is relative to `S3_PREFIX`, like everything else in this module.
 * Throws whatever the SDK throws; a missing object is a `NoSuchKey`.
 *
 * `abortSignal` is the request's: a reader who closes the page stops the read
 * from storage too, and the rest of a large file is not fetched for nobody.
 */
export async function getObjectStream(key: string, abortSignal?: AbortSignal): Promise<ObjectStream> {
  const cmd = new GetObjectCommand({ Bucket: bucketName(), Key: toStorageKey(key) });
  const res = await s3Client().send(cmd, { abortSignal });

  if (!res.Body) throw new Error(`object has no body [key: ${key}]`);

  return {
    body: res.Body.transformToWebStream(),
    contentType: res.ContentType,
    contentLength: res.ContentLength,
    lastModified: res.LastModified,
    etag: res.ETag,
  };
}

/**
 * Did storage say "there is no such object", as opposed to failing to answer?
 *
 * The distinction a caller owes its reader: a client that never sent a sample
 * has no object, and that is a 404. Rejected credentials, a denied read or an
 * unreachable endpoint are faults of the deployment, and reporting those as
 * "not found" makes an outage look like an empty call.
 */
export function isMissingObject(err: unknown): boolean {
  const { name, $metadata } = (err ?? {}) as { name?: string; $metadata?: { httpStatusCode?: number } };

  if (name === 'NoSuchKey' || name === 'NotFound') return true;

  // Some gateways set only the status. A missing *bucket* is also a 404, and is
  // a misconfiguration rather than an absent client.
  return $metadata?.httpStatusCode === 404 && name !== 'NoSuchBucket';
}

/**
 * Generate a presigned GET URL for a private object.
 * The URL is valid for S3_PRESIGN_TTL seconds and requires no credentials from
 * the browser.
 *
 * `key` is relative to `S3_PREFIX`.
 */
export async function presignGet(key: string): Promise<string> {
  const cmd = new GetObjectCommand({ Bucket: bucketName(), Key: toStorageKey(key) });
  return getSignedUrl(presignClient(), cmd, { expiresIn: storageConfig().presignTtl });
}


/**
 * Log the resolved storage configuration, once.
 *
 * A container that is misconfigured does not crash — it serves an empty room
 * list, which looks exactly like a bucket with nothing in it. One line at
 * startup naming the endpoint and bucket it actually resolved turns that
 * ten-minute puzzle into a glance at the logs.
 *
 * Credentials are never logged, only whether any were found.
 */
let announced = false;

export function announceStorageConfig(): void {
  if (announced) return;
  announced = true;

  const config = storageConfig();
  const problems = storageConfigProblems(config);

  console.info(
    '[storage] endpoint=%s bucket=%s prefix=%s region=%s pathStyle=%s credentials=%s streams=%s%s%s',
    config.endpoint ?? '(aws default)',
    config.bucket || '(unset)',
    config.prefix || '(root)',
    config.region,
    config.forcePathStyle,
    config.hasCredentials ? 'env' : 'sdk-chain',
    // Which of the two delivery paths is live is the first thing to know when a
    // call page will not open, so it is on the line that gets pasted into an issue.
    config.proxyStreams ? 'proxied' : `presigned presignTtl=${config.presignTtl}s`,
    config.publicEndpoint ? ` publicEndpoint=${config.publicEndpoint}` : '',
    config.proxyStreams && config.publicEndpoint ? ' (publicEndpoint unused while proxying)' : '',
  );

  for (const problem of problems) {
    console.warn('[storage] %s', problem);
  }
}
