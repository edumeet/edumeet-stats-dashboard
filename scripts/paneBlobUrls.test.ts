/**
 * A pane's joined download (a `blob:` URL) is released with the pane.
 *
 *   node --experimental-strip-types scripts/paneBlobUrls.test.ts
 */

import assert from 'node:assert/strict';
import { usePaneStore } from '../src/stores/paneStore.ts';

let passed = 0;
function check(name: string, fn: () => void) {
  fn();
  passed += 1;
  console.log(`  ok  ${name}`);
}

const revoked: string[] = [];
URL.revokeObjectURL = (url: string) => {
  revoked.push(url);
};

check('removing, replacing and clearing release blob: links, and only those', () => {
  const store = usePaneStore.getState();
  store.addPane('a', null, 'blob:a1');
  store.addPane('b', null, '/stats/api/r/c/b/raw');
  store.addPane('a', null, 'blob:a2');
  assert.deepEqual(revoked, ['blob:a1']);
  // Updated without a new link: the old one stays in use.
  store.addPane('a', null, null);
  assert.deepEqual(revoked, ['blob:a1']);
  store.removePane('a');
  assert.deepEqual(revoked, ['blob:a1', 'blob:a2']);
  store.addPane('c', null, 'blob:c1');
  store.clearAll();
  assert.deepEqual(revoked, ['blob:a1', 'blob:a2', 'blob:c1']);
});

console.log(`\n${passed} checks passed`);
