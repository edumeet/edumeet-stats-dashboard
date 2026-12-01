import { NextResponse } from 'next/server';
import { guarded } from '@/lib/auth/guard';
import { keySegments } from '@/lib/keys';
import { clientStreamKey, clientStreamPath, objectExists, presignGet, storageConfig } from '@/lib/s3';
import { clientFileNames, partsOf } from '@/edumeet/clientParts';
import { listFolder } from '@/edumeet/folderListing';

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
 * GET /api/:roomId/:callId/:clientId
 *
 * Where to fetch this client's `.jsonl` from. Two answers, one shape:
 *
 *   presigned (default)        a short-lived URL straight to storage. The bytes
 *                              never pass through this server, which is why it
 *                              is the default — but the *browser* has to be able
 *                              to resolve the storage host (S3_PUBLIC_ENDPOINT).
 *   S3_PROXY_STREAMS=true      a same-origin path to the `raw` route beside this
 *                              one. This server reads storage and pipes it, so
 *                              storage needs no public name at all.
 *
 * Both come back as `signedUrl`, and the caller just fetches it — a relative URL
 * resolves against the page's origin, so nothing downstream has to know which
 * mode is on. The field name is now a slight lie in proxy mode; renaming it is a
 * breaking change to a response shape for no behavioural gain.
 *
 * A signed URL is a permission to read that works without a session until it
 * expires. So it is made only for a signed-in caller, and only for the sample
 * file of a client that exists: three plain segments and a fixed extension,
 * never a key taken from the request as it came.
 */
export const GET = guarded(async (
  _req: Request,
  { params }: { params: Promise<{ roomId: string; callId: string; clientId: string }> },
) => {
  const raw = await params;
  const segments = keySegments(raw.roomId, raw.callId, raw.clientId);
  if (!segments) return NextResponse.json({ stats: [] }, { status: 400 });
  const [roomId, callId, clientId] = segments;
  try {
    if (!clientStreamKey(roomId, callId, clientId)) return NextResponse.json({ stats: [] }, { status: 400 });

    // edumeet: the client's file and its parts, `<id>~<ms>.jsonl`, oldest first
    // (src/edumeet/clientParts.ts). Asked for rather than guessed, so only
    // objects that exist get a URL, and by the client's own two names, so no
    // other client of a big call counts, not even one whose id starts the same.
    const names = await clientFileNames(`${roomId}/${callId}`, clientId, objectExists, listFolder);
    const parts = partsOf(names, clientId).map((name) => name.slice(0, -'.jsonl'.length));
    if (parts.length === 0) return NextResponse.json({ stats: [] }, { status: 404 });

    if (storageConfig().proxyStreams) {
      return NextResponse.json({
        stats: parts.map((part) => ({ id: part, signedUrl: clientStreamPath(roomId, callId, part) })),
      });
    }

    const stats = [];
    for (const part of parts) {
      const key = clientStreamKey(roomId, callId, part);
      if (key) stats.push({ id: part, signedUrl: await presignGet(key) });
    }
    return NextResponse.json({ stats });
  } catch (err) {
    console.error('[api/clientId]', err);
    return NextResponse.json({ stats: [] }, { status: 500 });
  }
});
