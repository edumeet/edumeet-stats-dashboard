/**
 * The Content-Security-Policy: which mode, which header, what it allows.
 *
 *   node --experimental-strip-types scripts/csp.test.ts
 */

import assert from 'node:assert/strict';
import { apiSource, buildCsp, cspHeaderName, cspMode, formTargets, hasOwnPolicy, logField, newNonce, storageSources } from '../src/edumeet/csp.ts';
import { gate, isOpenPath } from '../src/lib/auth/gate.ts';

let passed = 0;
function check(name: string, fn: () => void) {
  fn();
  passed += 1;
  console.log(`  ok  ${name}`);
}

check('report-only unless told otherwise', () => {
  assert.equal(cspMode({}), 'report-only');
  assert.equal(cspMode({ CSP_MODE: 'nonsense' }), 'report-only');
  assert.equal(cspMode({ CSP_MODE: ' Enforce ' }), 'enforce');
  assert.equal(cspMode({ CSP_MODE: 'off' }), 'off');
  assert.equal(cspHeaderName('report-only'), 'Content-Security-Policy-Report-Only');
  assert.equal(cspHeaderName('enforce'), 'Content-Security-Policy');
});

check('with eduMEET accounts: enforced unless told otherwise, also for a mistyped mode', () => {
  const accounts = { AUTH_MODE: ' Management ' };
  assert.equal(cspMode(accounts), 'enforce');
  assert.equal(cspMode({ ...accounts, CSP_MODE: '' }), 'enforce');
  assert.equal(cspMode({ ...accounts, CSP_MODE: 'enforced' }), 'enforce');
  assert.equal(cspMode({ ...accounts, CSP_MODE: 'report-only' }), 'report-only');
  assert.equal(cspMode({ ...accounts, CSP_MODE: 'off' }), 'off');
  // The OIDC sign-in, named or not, keeps the default it had.
  assert.equal(cspMode({ AUTH_MODE: 'oidc' }), 'report-only');
  assert.equal(cspMode({ AUTH_MODE: 'oidc', CSP_MODE: 'enforced' }), 'report-only');
});

check('scripts only with the nonce, nothing inline, no other origin', () => {
  const policy = buildCsp('abc', '/stats', { S3_PROXY_STREAMS: 'true' }, '');
  const directive = (name: string) => policy.split('; ').find((d) => d.startsWith(`${name} `));
  assert.equal(directive('script-src'), "script-src 'self' 'nonce-abc' 'strict-dynamic'");
  assert.doesNotMatch(directive('script-src')!, /unsafe/);
  assert.equal(directive('object-src'), "object-src 'none'");
  assert.equal(directive('base-uri'), "base-uri 'none'");
  assert.equal(directive('frame-ancestors'), "frame-ancestors 'none'");
  // data: for the screenshot, which fetches the PNG it drew.
  assert.equal(directive('connect-src'), "connect-src 'self' data:");
  assert.equal(directive('form-action'), "form-action 'self'");
  assert.equal(directive('report-uri'), 'report-uri /stats/auth/csp-report');
});

check('a fresh nonce each time, 16 bytes', () => {
  const a = newNonce();
  assert.notEqual(a, newNonce());
  assert.equal(Buffer.from(a, 'base64').length, 16);
});

check('reports arrive without a session, under /auth/, never at a room\'s address', () => {
  assert.equal(isOpenPath('/auth/csp-report'), true);
  assert.equal(gate('/auth/csp-report', 'oidc', false), 'allow');
  assert.equal(isOpenPath('/csp-report'), false);
});

check('presigned files: the storage origin may be fetched; proxied: nothing else', () => {
  assert.deepEqual(storageSources({ S3_PROXY_STREAMS: 'true', S3_ENDPOINT: 'http://minio:9000' }), []);
  assert.deepEqual(storageSources({ S3_PUBLIC_ENDPOINT: 'https://files.example.org/x', S3_ENDPOINT: 'http://minio:9000' }), ['https://files.example.org']);
  assert.deepEqual(storageSources({ S3_ENDPOINT: 'http://localhost:9000' }), ['http://localhost:9000']);
  assert.deepEqual(storageSources({}), ['https://*.amazonaws.com']);
  assert.match(buildCsp('n', '', { S3_ENDPOINT: 'http://localhost:9000' }, ''), /connect-src 'self' data: http:\/\/localhost:9000;/);
});

check('AWS China, and a bucket on its own host name (R2 with S3_FORCE_PATH_STYLE=false)', () => {
  assert.deepEqual(storageSources({ S3_REGION: 'cn-north-1' }), ['https://*.amazonaws.com.cn']);
  assert.deepEqual(
    storageSources({ S3_ENDPOINT: 'https://acc.r2.cloudflarestorage.com', S3_FORCE_PATH_STYLE: 'false', S3_BUCKET: 'calls' }),
    ['https://acc.r2.cloudflarestorage.com', 'https://calls.acc.r2.cloudflarestorage.com'],
  );
  assert.deepEqual(storageSources({ S3_ENDPOINT: 'https://acc.r2.cloudflarestorage.com', S3_BUCKET: 'calls' }), ['https://acc.r2.cloudflarestorage.com']);
});

check('an API on another origin may be fetched; a path is this origin', () => {
  assert.deepEqual(apiSource('https://api.example.org/stats'), ['https://api.example.org']);
  assert.deepEqual(apiSource('/stats'), []);
  assert.deepEqual(apiSource(undefined), []);
  assert.match(buildCsp('n', '', { S3_PROXY_STREAMS: 'true' }, 'https://api.example.org/stats'), /connect-src 'self' data: https:\/\/api\.example\.org;/);
});

check('with OIDC, "Sign out" may end at the provider; with eduMEET accounts, here only', () => {
  const oidc = { OIDC_ISSUER: 'https://kc.example.org/realms/dev' };
  assert.deepEqual(formTargets(oidc), ['https://kc.example.org']);
  assert.match(buildCsp('n', '', { ...oidc, S3_PROXY_STREAMS: 'true' }, ''), /form-action 'self' https:\/\/kc\.example\.org;/);
  assert.deepEqual(formTargets({ ...oidc, AUTH_MODE: 'management' }), []);
  assert.deepEqual(formTargets({}), []);
});

check('only the sign-in handlers keep their own policy: a room called auth does not', () => {
  assert.equal(hasOwnPolicy('/auth/login'), true);
  assert.equal(hasOwnPolicy('/auth/csp-report'), true);
  // The eduMEET sign-in page sets its own, stricter policy: a second one would block its script.
  assert.equal(hasOwnPolicy('/auth/management'), true);
  assert.equal(isOpenPath('/auth/management'), true);
  for (const path of ['/auth', '/auth/call-1', '/auth/call-1/client-1', '/authors', '/']) {
    assert.equal(hasOwnPolicy(path), false, path);
    assert.equal(isOpenPath(path), false, path);
  }
});

check('a report field that is not text is logged as -, it does not throw', () => {
  const nasty = JSON.parse('{"toString":null}');
  assert.equal(logField(nasty, 40), '-');
  assert.equal(logField(['script-src'], 40), '-');
  assert.equal(logField('script-src-elem\u0007', 40), 'script-src-elem');
  assert.equal(logField(undefined, 40), '-');
});

console.log(`\n${passed} checks passed`);
