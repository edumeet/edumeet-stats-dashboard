/**
 * The Content-Security-Policy: which mode, which header, what it allows.
 *
 *   node --experimental-strip-types scripts/csp.test.ts
 */

import assert from 'node:assert/strict';
import { buildCsp, cspHeaderName, cspMode, hasOwnPolicy, newNonce, storageOrigin } from '../src/edumeet/csp.ts';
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

check('scripts only with the nonce, nothing inline, no other origin', () => {
  const policy = buildCsp('abc', '/stats', { S3_PROXY_STREAMS: 'true' });
  const directive = (name: string) => policy.split('; ').find((d) => d.startsWith(`${name} `));
  assert.equal(directive('script-src'), "script-src 'self' 'nonce-abc' 'strict-dynamic'");
  assert.doesNotMatch(directive('script-src')!, /unsafe/);
  assert.equal(directive('object-src'), "object-src 'none'");
  assert.equal(directive('base-uri'), "base-uri 'none'");
  assert.equal(directive('frame-ancestors'), "frame-ancestors 'none'");
  assert.equal(directive('connect-src'), "connect-src 'self'");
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
  assert.equal(storageOrigin({ S3_PROXY_STREAMS: 'true', S3_ENDPOINT: 'http://minio:9000' }), null);
  assert.equal(storageOrigin({ S3_PUBLIC_ENDPOINT: 'https://files.example.org/x', S3_ENDPOINT: 'http://minio:9000' }), 'https://files.example.org');
  assert.equal(storageOrigin({ S3_ENDPOINT: 'http://localhost:9000' }), 'http://localhost:9000');
  assert.equal(storageOrigin({}), 'https://*.amazonaws.com');
  assert.match(buildCsp('n', '', { S3_ENDPOINT: 'http://localhost:9000' }), /connect-src 'self' http:\/\/localhost:9000;/);
});

check('the sign-in pages keep their own policy', () => {
  assert.equal(hasOwnPolicy('/auth/login'), true);
  assert.equal(hasOwnPolicy('/auth'), true);
  assert.equal(hasOwnPolicy('/authors'), false);
  assert.equal(hasOwnPolicy('/'), false);
});

console.log(`\n${passed} checks passed`);
