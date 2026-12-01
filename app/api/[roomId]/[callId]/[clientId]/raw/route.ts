import { NextResponse } from 'next/server';
import { guarded } from '@/lib/auth/guard';
import { clientStreamKey, getObjectStream, isMissingObject, storageConfig } from '@/lib/s3';

/**
 * Never prerendered.
 *
 * A route handler with no dynamic segment can be evaluated at build time, which
 * in a container image would bake the *build machine's* view of the bucket into
 * the image — normally an empty list, since the build has no credentials. Every
 * response here depends on storage as it is right now.
 */
export const dynamic = 'force-dynamic';

/**
 * GET /api/:roomId/:callId/:clientId/raw
 *
 * The client's `.jsonl`, streamed through this server.
 *
 * The sibling route (`/api/:roomId/:callId/:clientId`) normally answers with a
 * presigned URL and the browser fetches storage directly — which is the right
 * default, since these streams are large and this process has better things to
 * do with its bandwidth. This endpoint is the other half of `S3_PROXY_STREAMS`,
 * for deployments where storage has no name the browser can reach: it is the
 * URL that route hands out when proxying is on.
 *
 * It answers only where `S3_PROXY_STREAMS` is on. An installation on presigned
 * URLs has decided how its files leave storage, and does not get a second way
 * to them without deciding on it. A reader who still holds a proxied path after
 * the flag went off gets a 404, and the next look at the locator route gives a
 * presigned URL. Beyond the flag, `S3_PREFIX` and the segment check bound it:
 * nothing outside the configured folder is reachable through here.
 *
 * And the session: the bytes are the participants', so the route is guarded like
 * every other one under `app/api/`. A path handed out by the sibling route is
 * not a permission of its own, unlike a presigned URL.
 */
export const GET = guarded(async (
  request: Request,
  { params }: { params: Promise<{ roomId: string; callId: string; clientId: string }> },
) => {
  if (!storageConfig().proxyStreams) {
    return NextResponse.json({ success: false, error: 'Not enabled.' }, { status: 404 });
  }

  const { roomId, callId, clientId } = await params;
  // Shared with the route that hands out this URL, so the two cannot disagree
  // about which ids are acceptable or what the object is called. A refusal here
  // is 400 rather than 404: a different statement from "looked and found nothing".
  const key = clientStreamKey(roomId, callId, clientId);

  if (!key) {
    return NextResponse.json({ success: false, error: 'Not a readable object.' }, { status: 400 });
  }

  try {
    const object = await getObjectStream(key, request.signal);
    // edumeet: a client file the media node stored compressed (`?compress=gzip`)
    // is decompressed here. A presigned URL needs nothing: the browser undoes
    // the Content-Encoding storage sends. A route handler cannot pass that
    // header on, Next removes Content-Encoding (and Content-Length) from its
    // responses, so the browser would get compressed bytes it takes for text.
    const gzipped = object.contentEncoding?.toLowerCase() === 'gzip';
    const body = gzipped
      ? (object.body as ReadableStream<BufferSource>).pipeThrough(new DecompressionStream('gzip'))
      : object.body;

    return new Response(body, {
      headers: {
        // The app's own JSONL, whatever storage happens to have recorded as the
        // type: MinIO and S3 will both hand back application/octet-stream for an
        // object uploaded without one.
        'content-type': 'application/x-ndjson; charset=utf-8',
        ...(object.contentLength !== undefined && !gzipped && { 'content-length': String(object.contentLength) }),
        ...(object.etag && { etag: object.etag }),
        ...(object.lastModified && { 'last-modified': object.lastModified.toUTCString() }),
        // Never shown as a page of its own, and never guessed to be something
        // else: the text in it is the participants'.
        'content-disposition': 'attachment',
        'x-content-type-options': 'nosniff',
        // Not kept, by a shared proxy or by the browser. A copy in the browser's
        // cache is still there after the sign-out, and the address alone would
        // open it for whoever sits at that browser next.
        'cache-control': 'private, no-store',
      },
    });
  } catch (err) {
    // The reader went away while storage was still answering. Nobody is there
    // to read a status, and it is not a fault of storage to log.
    if (request.signal.aborted) return new Response(null, { status: 499 });

    // A 404 is an ordinary state here — a client that never sent a sample has no
    // object — so it is not logged, and it is the only thing answered as 404.
    if (isMissingObject(err)) {
      return NextResponse.json({ success: false, error: 'Not found.' }, { status: 404 });
    }

    // Anything else is storage failing, not data missing: credentials, a denied
    // read, an endpoint that is down. Worth a line, with the resolved prefix, and
    // a 502 so the browser — and whoever reads its network tab — can tell an
    // outage from an empty client.
    console.error('[api/clientId/raw] %s (prefix %s):', key, storageConfig().prefix || '(root)', err);

    return NextResponse.json({ success: false, error: 'Storage did not answer.' }, { status: 502 });
  }
});
