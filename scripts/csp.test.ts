/**
 * The Content-Security-Policy: which mode, which header, what it allows.
 *
 *   node --experimental-strip-types scripts/csp.test.ts
 */

import assert from 'node:assert/strict';
import { buildCsp, cspHeaderName, cspMode, newNonce } from '../src/edumeet/csp.ts';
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
  const policy = buildCsp('abc', '/stats');
  const directive = (name: string) => policy.split('; ').find((d) => d.startsWith(`${name} `));
  assert.equal(directive('script-src'), "script-src 'self' 'nonce-abc' 'strict-dynamic'");
  assert.doesNotMatch(directive('script-src')!, /unsafe/);
  assert.equal(directive('object-src'), "object-src 'none'");
  assert.equal(directive('base-uri'), "base-uri 'none'");
  assert.equal(directive('frame-ancestors'), "frame-ancestors 'none'");
  assert.equal(directive('connect-src'), "connect-src 'self'");
  assert.equal(directive('report-uri'), 'report-uri /stats/csp-report');
});

check('a fresh nonce each time, 16 bytes', () => {
  const a = newNonce();
  assert.notEqual(a, newNonce());
  assert.equal(Buffer.from(a, 'base64').length, 16);
});

check('reports arrive without a session', () => {
  assert.equal(isOpenPath('/csp-report'), true);
  assert.equal(gate('/csp-report', 'oidc', false), 'allow');
});

console.log(`\n${passed} checks passed`);
