import { NextResponse } from 'next/server';
import { ListObjectsV2Command } from '@aws-sdk/client-s3';
import { callerOf, mayRead } from '@/lib/auth/guard';
import {
  announceStorageConfig,
  s3Client,
  storageConfig,
  storageConfigReport,
} from '@/lib/s3';

export const dynamic = 'force-dynamic';

/**
 * GET /api/health
 *
 * What a container orchestrator asks, and what a person asks when the dashboard
 * is up but empty — which is the failure this endpoint exists for. A
 * misconfigured bucket does not crash the app; it serves an empty room list
 * that looks exactly like a bucket with nothing in it. This says which it is.
 *
 * `?deep=1` also performs a one-key list against the bucket, turning "the
 * settings look right" into "storage actually answered". It costs a request, so
 * it is opt-in: point a liveness probe at the plain endpoint and a readiness
 * probe at the deep one.
 *
 * ## What makes this answer 503
 *
 * Only a fatal configuration problem — in practice, no bucket or a malformed
 * endpoint. Absent `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` is reported as a
 * *warning*, not a problem, because on AWS the SDK takes credentials from an
 * instance or task role and a correct ECS/EKS deployment sets neither variable.
 * Failing the healthcheck on it put such deployments in a restart loop while
 * they were serving perfectly well.
 *
 * Credentials are never echoed — only where they came from.
 *
 * ## Without a session
 *
 * This is the one API route that answers a caller who is not signed in, because
 * the container's healthcheck is such a caller. It gets `ok` or `misconfigured`
 * and nothing else: the endpoint, the bucket and the wording of the problems
 * describe the installation and are for its operators. The deep check is
 * not run for it, since it makes a storage call per request.
 *
 * With the eduMEET sign-in, a signed-in caller is a tenant admin or a room
 * owner, not an operator: the deep check runs for them, and they get only
 * `ok`, `misconfigured` or `unreachable`.
 *
 * A sign-in that is not configured is `misconfigured` as well: the dashboard
 * serves nothing in that state, and the healthcheck should say so.
 */
const wantsDeep = (request: Request): boolean => {
  const deep = new URL(request.url).searchParams.get('deep');
  return Boolean(deep) && deep !== '0' && deep !== 'false';
};

export async function GET(request: Request) {
  announceStorageConfig();
  const config = storageConfig();
  const { problems, warnings } = storageConfigReport(config);

  const caller = await callerOf(request);
  if (caller.config.mode === 'misconfigured') {
    problems.push(...caller.config.problems.map((p) => `Sign-in: ${p}`));
  }
  if (caller.config.mode === 'disabled') {
    warnings.push('AUTH_DISABLED=true: the dashboard is open to everybody who can reach it.');
  }

  // With the eduMEET sign-in, the people signed in are tenant admins, not the
  // installation's operators: the endpoint, the bucket and where the keys come
  // from are not theirs to read. Whether storage answers is: the page warns
  // them that an empty list is an outage, not an empty bucket. So the deep
  // check runs for them, and they get its verdict, not its details.
  if (!mayRead(caller) || caller.config.mode === 'management') {
    let status: 'ok' | 'misconfigured' | 'unreachable' = problems.length === 0 ? 'ok' : 'misconfigured';
    if (status === 'ok' && mayRead(caller) && wantsDeep(request)) {
      try {
        await s3Client().send(new ListObjectsV2Command({ Bucket: config.bucket, MaxKeys: 1 }));
      } catch (err) {
        console.error('[api/health] storage unreachable: %s', err instanceof Error ? err.message : String(err));
        status = 'unreachable';
      }
    }
    return NextResponse.json({ status }, { status: status === 'ok' ? 200 : 503, headers: { 'Cache-Control': 'no-store' } });
  }

  const storage = {
    endpoint: config.endpoint ?? '(aws default)',
    prefix: config.prefix || '(bucket root)',
    publicEndpoint: config.publicEndpoint ?? '(same as endpoint)',
    bucket: config.bucket || null,
    region: config.region,
    forcePathStyle: config.forcePathStyle,
    streams: config.proxyStreams ? 'through this server' : 'presigned URLs',
    presignTtlSeconds: config.presignTtl,
    credentials: config.hasCredentials ? 'from environment' : 'from the SDK credential chain',
  };

  if (!wantsDeep(request)) {
    return NextResponse.json(
      {
        status: problems.length === 0 ? 'ok' : 'misconfigured',
        version: process.env.NEXT_PUBLIC_APP_VERSION ?? null,
        storage,
        problems,
        warnings,
      },
      { status: problems.length === 0 ? 200 : 503 },
    );
  }

  if (!config.bucket) {
    return NextResponse.json(
      { status: 'misconfigured', storage, problems, warnings, reachable: false },
      { status: 503 },
    );
  }

  try {
    const started = Date.now();
    await s3Client().send(new ListObjectsV2Command({ Bucket: config.bucket, MaxKeys: 1 }));
    return NextResponse.json({
      status: 'ok',
      version: process.env.NEXT_PUBLIC_APP_VERSION ?? null,
      storage,
      problems,
      warnings,
      reachable: true,
      latencyMs: Date.now() - started,
    });
  } catch (err) {
    // The message names the bucket and endpoint that failed, because "access
    // denied" without them sends people to the wrong console.
    const message = err instanceof Error ? err.message : String(err);
    console.error('[api/health] storage unreachable: %s', message);
    return NextResponse.json(
      { status: 'unreachable', storage, problems, warnings, reachable: false, error: message },
      { status: 503 },
    );
  }
}
