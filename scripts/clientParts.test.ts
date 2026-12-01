/**
 * One client, several files: `<clientId>.jsonl` and `<clientId>~<ms>.jsonl`.
 *
 *   node --experimental-strip-types scripts/clientParts.test.ts
 *
 * A client who rejoins a call, or a media node that cuts a long session into
 * parts, leaves more than one file for one person. These checks are about
 * listing them as one client, reading them in the order they were written, and
 * a file cut off in the middle of a line not costing the whole client.
 */

import assert from 'node:assert/strict';
import { MAX_PARTS, clientFileNames, clientFileOf, groupClients, joinParts, partsOf } from '../src/edumeet/clientParts.ts';
import { buildCallSession } from '../src/utils/callModel.ts';

let passed = 0;
function check(name: string, fn: () => void) {
  fn();
  passed += 1;
  console.log(`  ok  ${name}`);
}

const ID = 'bbf472c0-3f0f-4450-8c4c-224821885d8c';

console.log('names');

check('the plain file and its parts name the same client', () => {
  assert.deepEqual(clientFileOf(`${ID}.jsonl`), { clientId: ID, startedAt: null });
  assert.deepEqual(clientFileOf(`${ID}~1796044000000.jsonl`), { clientId: ID, startedAt: 1796044000000 });
});

check('other names are no client file', () => {
  for (const name of ['call-summary.json', 'mediasoup-router-x.json', `${ID}.json`, '.jsonl', `${ID}~.jsonl`, `${ID}~12a.jsonl`]) {
    const file = clientFileOf(name);
    assert.ok(file === null || file.startedAt === null, name);
  }
  assert.equal(clientFileOf('.jsonl'), null);
  assert.equal(clientFileOf('call-summary.json'), null);
  // Not a number after the tilde: a client whose id has a tilde in it, not a part.
  assert.deepEqual(clientFileOf(`${ID}~12a.jsonl`), { clientId: `${ID}~12a`, startedAt: null });
});

console.log('\nthe client list');

check('one entry per client, with the newest change of any part', () => {
  const clients = groupClients([
    { name: `${ID}.jsonl`, lastModified: 100 },
    { name: `${ID}~200.jsonl`, lastModified: 300 },
    { name: 'other.jsonl', lastModified: 50 },
    { name: 'call-summary-sfu1.json', lastModified: 999 },
  ]);
  assert.deepEqual(clients.sort((a, b) => a.clientId.localeCompare(b.clientId)), [
    { clientId: ID, lastModified: 300 },
    { clientId: 'other', lastModified: 50 },
  ]);
});

check('a client with parts only is a client', () => {
  assert.deepEqual(groupClients([{ name: `${ID}~5.jsonl` }, { name: `${ID}~9.jsonl` }]), [{ clientId: ID, lastModified: undefined }]);
});

console.log('\nreading one client');

check('the plain file first, then the parts by their start', () => {
  const names = [`${ID}~300.jsonl`, 'call-summary.json', `${ID}~20.jsonl`, `${ID}.jsonl`, `other~1.jsonl`];
  assert.deepEqual(partsOf(names, ID), [`${ID}.jsonl`, `${ID}~20.jsonl`, `${ID}~300.jsonl`]);
});

check('by number, not by text: ~9 before ~10', () => {
  assert.deepEqual(partsOf([`${ID}~10.jsonl`, `${ID}~9.jsonl`], ID), [`${ID}~9.jsonl`, `${ID}~10.jsonl`]);
});

check('another client\'s files never come along', () => {
  assert.deepEqual(partsOf([`${ID}x.jsonl`, `x${ID}.jsonl`, `${ID}x~1.jsonl`], ID), []);
});

check('an old address naming one part still opens that part', () => {
  assert.deepEqual(partsOf([`${ID}.jsonl`, `${ID}~20.jsonl`], `${ID}~20`), [`${ID}~20.jsonl`]);
  assert.deepEqual(partsOf([`${ID}.jsonl`], `${ID}~20`), []);
});

{
  // Storage with a client, one whose id starts the same, and many of those.
  const stored = [`${ID}.jsonl`, `${ID}~20.jsonl`, `${ID}~300.jsonl`, `${ID}0.jsonl`, `${ID}0~5.jsonl`, `${ID}~20.jsonl.bak`];
  const asked: string[] = [];
  const exists = async (key: string) => { asked.push(`exists ${key}`); return stored.includes(key.split('/').at(-1) ?? ''); };
  const list = async (prefix: string) => {
    asked.push(`list ${prefix}`);
    const start = prefix.split('/').at(-1) ?? '';
    return { objects: stored.filter((name) => name.startsWith(start)).map((name) => ({ key: `room/call/${name}` })) };
  };
  const names = await clientFileNames('room/call', ID, exists, list);
  const old = await clientFileNames('room/call', `${ID}~20`, exists, list);
  const none = await clientFileNames('room/call', 'nobody', exists, list);
  check('storage is asked for the client\'s own two names, not for everything that starts with its id', () => {
    assert.deepEqual(asked.slice(0, 2).sort(), [`exists room/call/${ID}.jsonl`, `list room/call/${ID}~`]);
    assert.deepEqual(partsOf(names, ID), [`${ID}.jsonl`, `${ID}~20.jsonl`, `${ID}~300.jsonl`]);
    // The client whose id starts the same was not listed at all.
    assert.ok(!names.some((name) => name.startsWith(`${ID}0`)));
    // An old address naming one part, and a client that is not there.
    assert.deepEqual(partsOf(old, `${ID}~20`), [`${ID}~20.jsonl`]);
    assert.deepEqual(partsOf(none, 'nobody'), []);
  });
}

check(`at most ${MAX_PARTS} parts, the newest`, () => {
  const names = Array.from({ length: MAX_PARTS + 20 }, (_, i) => `${ID}~${i}.jsonl`);
  const parts = partsOf(names, ID);
  assert.equal(parts.length, MAX_PARTS);
  assert.equal(parts[0], `${ID}~20.jsonl`);
  assert.equal(parts.at(-1), `${ID}~${MAX_PARTS + 19}.jsonl`);
});

console.log('\njoining the parts');

check('whole lines, in order, one per line', () => {
  assert.equal(joinParts(['{"a":1}\n{"a":2}\n', '{"a":3}\n']), '{"a":1}\n{"a":2}\n{"a":3}\n');
});

check('a part cut off in a line loses that line only, and is not glued to the next', () => {
  // The media node's disk was full at a multiple of 4096 bytes.
  assert.equal(joinParts(['{"a":1}\n{"a":2,"b"', '{"a":3}\n']), '{"a":1}\n{"a":3}\n');
});

check('a last line without a newline that is whole stays', () => {
  assert.equal(joinParts(['{"a":1}\n{"a":2}', '{"a":3}']), '{"a":1}\n{"a":2}\n{"a":3}\n');
});

check('one file alone is cleaned the same way, and empty parts add nothing', () => {
  assert.equal(joinParts(['{"a":1}\n{"a"']), '{"a":1}\n');
  assert.equal(joinParts(['', '\n', '{"a":1}\n']), '{"a":1}\n');
  assert.equal(joinParts([]), '');
});

console.log('\na call folder read only in part');

check('a cut listing reaches the call page as clientsCut, a whole one does not', () => {
  const clients = [{ clientId: 'c1' }];
  assert.equal(buildCallSession({ success: true, clients, truncated: true }).clientsCut, true);
  assert.equal(buildCallSession({ success: true, clients }).clientsCut, undefined);
});

console.log(`\n${passed} checks passed`);
