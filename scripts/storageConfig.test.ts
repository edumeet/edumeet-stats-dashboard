/**
 * Reading the deployment's storage configuration out of the environment.
 *
 *   node --experimental-strip-types scripts/storageConfig.test.ts
 *
 * These are deployment checks, not unit tests for their own sake. Two failures
 * here are the kind that only show up in production:
 *
 *   1. A value baked in at build time instead of read at run time, which makes
 *      one image serve a different bucket than it was told to.
 *   2. A configuration that is *correct* being reported as broken, which is
 *      worse than it sounds: `/api/health` drives the container healthcheck, so
 *      a false problem is a restart loop on a container that was working.
 */

import assert from 'node:assert/strict';
import {
  storageConfig,
  storageConfigReport,
  storageConfigProblems,
  storagePrefix,
  toStorageKey,
  fromStorageKey,
} from '../src/lib/s3.ts';

let passed = 0;
function check(name: string, fn: () => void) {
  fn();
  passed += 1;
  console.log(`  ok  ${name}`);
}

const S3_KEYS = [
  'S3_PREFIX',
  'S3_ENDPOINT',
  'S3_PUBLIC_ENDPOINT',
  'S3_BUCKET',
  'S3_REGION',
  'S3_ACCESS_KEY_ID',
  'S3_SECRET_ACCESS_KEY',
  'S3_FORCE_PATH_STYLE',
  'S3_PRESIGN_TTL',
  'S3_PROXY_STREAMS',
];

/** Run `fn` with exactly this environment for the S3 settings. */
function withEnv<T>(env: Record<string, string | undefined>, fn: () => T): T {
  const saved = Object.fromEntries(S3_KEYS.map((k) => [k, process.env[k]]));
  try {
    for (const key of S3_KEYS) delete process.env[key];
    for (const [key, value] of Object.entries(env)) {
      if (value !== undefined) process.env[key] = value;
    }
    return fn();
  } finally {
    for (const key of S3_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key] as string;
    }
  }
}

console.log('read at run time, not baked in');

check('a changed environment is picked up on the next read', () => {
  // The reason storageConfig() is a function and not module-level constants:
  // module scope evaluates once, and during `next build` that once can be on
  // the build machine — which is how an image ends up serving the bucket it
  // was compiled next to rather than the one it was deployed with.
  const first = withEnv({ S3_BUCKET: 'staging-bucket' }, () => storageConfig().bucket);
  const second = withEnv({ S3_BUCKET: 'prod-bucket' }, () => storageConfig().bucket);
  assert.equal(first, 'staging-bucket');
  assert.equal(second, 'prod-bucket');
});

console.log('\ndefaults that suit the common deployments');

check('AWS S3: no endpoint is the SDK default, not an invented one', () => {
  const config = withEnv({ S3_BUCKET: 'b' }, storageConfig);
  assert.equal(config.endpoint, undefined, 'never default to somebody else’s host');
  assert.equal(config.publicEndpoint, undefined);
  assert.equal(config.region, 'us-east-1');
});

check('an empty string is treated as unset, not as an empty endpoint', () => {
  // The Dockerfile declares every variable with an empty default so they show
  // up in `docker inspect`. Those empties must read as "not configured".
  const config = withEnv({ S3_BUCKET: 'b', S3_ENDPOINT: '', S3_PUBLIC_ENDPOINT: '' }, storageConfig);
  assert.equal(config.endpoint, undefined);
  assert.equal(config.publicEndpoint, undefined);
});

check('path style defaults on, and only the literal "false" turns it off', () => {
  // Self-hosted gateways need it and fail confusingly without it, so the
  // default favours the case that breaks worst when wrong.
  assert.equal(withEnv({ S3_BUCKET: 'b' }, storageConfig).forcePathStyle, true);
  assert.equal(
    withEnv({ S3_BUCKET: 'b', S3_FORCE_PATH_STYLE: 'false' }, storageConfig).forcePathStyle,
    false,
  );
  assert.equal(
    withEnv({ S3_BUCKET: 'b', S3_FORCE_PATH_STYLE: 'true' }, storageConfig).forcePathStyle,
    true,
  );
});

check('a nonsense presign TTL falls back rather than signing forever or never', () => {
  const ttl = (value?: string) =>
    withEnv({ S3_BUCKET: 'b', S3_PRESIGN_TTL: value }, storageConfig).presignTtl;
  assert.equal(ttl(undefined), 900);
  assert.equal(ttl('60'), 60);
  assert.equal(ttl('0'), 900, 'zero would sign an already-expired URL');
  assert.equal(ttl('-1'), 900);
  assert.equal(ttl('banana'), 900);
});

console.log('\nwhat counts as broken');

check('no bucket is fatal — there is nothing to serve', () => {
  const { problems } = withEnv({}, storageConfigReport);
  assert.ok(problems.some((p) => p.includes('S3_BUCKET')));
});

check('an endpoint without a scheme is fatal, and says what it got', () => {
  // `S3_ENDPOINT=minio:9000` is the single most common way to get this wrong,
  // and the SDK's own error for it is unhelpful.
  const { problems } = withEnv({ S3_BUCKET: 'b', S3_ENDPOINT: 'minio:9000' }, storageConfigReport);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /S3_ENDPOINT/);
  assert.match(problems[0], /minio:9000/);
});

check('a malformed public endpoint is fatal only where it is used', () => {
  // Presigning signs against it, so there it breaks every client page.
  const presigned = withEnv({ S3_BUCKET: 'b', S3_PUBLIC_ENDPOINT: 'minio:9000' }, storageConfigReport);
  assert.equal(presigned.problems.length, 1);
  assert.match(presigned.problems[0], /S3_PUBLIC_ENDPOINT/);

  // With S3_PROXY_STREAMS on it is ignored. A leftover value failing the
  // healthcheck would restart a container that is serving — so it is said, as a
  // warning, and nothing more.
  const proxied = withEnv(
    { S3_BUCKET: 'b', S3_PUBLIC_ENDPOINT: 'minio:9000', S3_PROXY_STREAMS: 'true' },
    storageConfigReport,
  );
  assert.deepEqual(proxied.problems, []);
  assert.ok(proxied.warnings.some((w) => w.includes('S3_PUBLIC_ENDPOINT') && w.includes('minio:9000')));
});

check('a bad public endpoint is caught too', () => {
  const { problems } = withEnv(
    { S3_BUCKET: 'b', S3_PUBLIC_ENDPOINT: 'localhost:9000' },
    storageConfigReport,
  );
  assert.ok(problems.some((p) => p.includes('S3_PUBLIC_ENDPOINT')));
});

console.log('\nwhat must NOT count as broken');

check('an instance-role deployment is healthy, not misconfigured', () => {
  // The bug this exists for: a correct ECS/EKS deployment sets neither key,
  // because the SDK takes them from the task role. Reporting that as a problem
  // made /api/health answer 503 for ever, and the container healthcheck read
  // that as "restart" — in a loop, on a container that was serving fine.
  withEnv({ S3_BUCKET: 'b' }, () => {
    const { problems, warnings } = storageConfigReport();
    assert.deepEqual(problems, [], 'missing keys must not be fatal');
    assert.equal(warnings.length, 1, 'but it is still worth saying out loud');
    assert.match(warnings[0], /credential chain/);
    // The convenience export must agree with the report, or a caller reading
    // one and a healthcheck reading the other disagree about whether to serve.
    assert.deepEqual(storageConfigProblems(), problems);
  });
});

check('a fully configured deployment reports nothing at all', () => {
  const report = withEnv(
    {
      S3_BUCKET: 'observertc',
      S3_ENDPOINT: 'http://minio:9000',
      S3_PUBLIC_ENDPOINT: 'http://localhost:9000',
      S3_ACCESS_KEY_ID: 'key',
      S3_SECRET_ACCESS_KEY: 'secret',
    },
    storageConfigReport,
  );
  assert.deepEqual(report.problems, []);
  assert.deepEqual(report.warnings, []);
});

check('one credential without the other is not treated as having credentials', () => {
  // Half a key pair is a typo, and passing it to the SDK produces a signature
  // error rather than the credential-chain fallback the operator expected.
  const config = withEnv({ S3_BUCKET: 'b', S3_ACCESS_KEY_ID: 'key' }, storageConfig);
  assert.equal(config.hasCredentials, false);
});

console.log('\nnothing leaks');

check('the config carries no secret values, only whether they exist', () => {
  const config = withEnv(
    { S3_BUCKET: 'b', S3_ACCESS_KEY_ID: 'AKIAEXAMPLE', S3_SECRET_ACCESS_KEY: 'topsecret' },
    storageConfig,
  );
  assert.equal(config.hasCredentials, true);
  const serialized = JSON.stringify(config);
  assert.ok(!serialized.includes('AKIAEXAMPLE'), 'access key id must not be in the config object');
  assert.ok(!serialized.includes('topsecret'), 'secret must not be in the config object');
});

console.log('\nthe tenant prefix');

check('unset means the bucket root, exactly as before', () => {
  withEnv({ S3_BUCKET: 'b' }, () => {
    assert.equal(storagePrefix(), '');
    assert.equal(toStorageKey('room/call/c.jsonl'), 'room/call/c.jsonl');
    assert.equal(fromStorageKey('room/call/c.jsonl'), 'room/call/c.jsonl');
  });
});

check('every spelling an operator reasonably writes means the same thing', () => {
  for (const spelling of ['rooms.polsl.pl', '/rooms.polsl.pl', 'rooms.polsl.pl/', ' /rooms.polsl.pl// ']) {
    withEnv({ S3_BUCKET: 'b', S3_PREFIX: spelling }, () => {
      assert.equal(storagePrefix(), 'rooms.polsl.pl/', `"${spelling}" normalized wrong`);
    });
  }
  // Only slashes is no prefix, not a prefix of "/".
  withEnv({ S3_BUCKET: 'b', S3_PREFIX: '///' }, () => assert.equal(storagePrefix(), ''));
});

check('listing the root lists the tenant\'s rooms, not one folder named after it', () => {
  // The bug this exists for: without the prefix the dashboard reads the tenant
  // folder as the room, so the whole bucket shows one empty "room" per tenant.
  withEnv({ S3_BUCKET: 'b', S3_PREFIX: 'rooms.polsl.pl' }, () => {
    assert.equal(toStorageKey(''), 'rooms.polsl.pl/');
    const stored = toStorageKey('daily/call-1/c.jsonl');
    assert.equal(stored, 'rooms.polsl.pl/daily/call-1/c.jsonl');
    assert.equal(fromStorageKey(stored), 'daily/call-1/c.jsonl');
    assert.equal(fromStorageKey(stored).split('/')[0], 'daily');
  });
});

check('a key that is not under the prefix is left alone rather than mangled', () => {
  // Defensive: everything is listed with the prefix, so this should not arise —
  // but slicing blindly would silently corrupt a key if it ever did.
  withEnv({ S3_BUCKET: 'b', S3_PREFIX: 'tenant-a/' }, () => {
    assert.equal(fromStorageKey('tenant-b/room/call/c.jsonl'), 'tenant-b/room/call/c.jsonl');
  });
});

console.log(`\n${passed} checks passed`);
