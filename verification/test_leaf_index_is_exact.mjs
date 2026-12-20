#!/usr/bin/env node
// A tree leaf index is converted to a number only when that is EXACT; otherwise it is refused by
// name (LeafIndexMalformed), never rounded and never NaN.
//
// WHY. The hint readers turned the AVM's leaf indexes into numbers with `Number(h.index)`. Above
// 2^53 that rounds to a neighbouring leaf, and on a non-numeric value (a hex string, `undefined`)
// it gives NaN, which a Set keeps and no comparison matches: either way a read is seeded at, or
// reported for, a leaf the execution never touched. `replay/src/leaf_index.ts` is the one
// conversion; the hint readers, the L1->L2 refusal and the intra-block overlay use it.
//
// OFFLINE, no mocks: the subjects are pure functions over plain objects shaped like the module's
// result (`hints.getLeafValueHints`).
//
// ARMS:
//   1. exact values convert: a safe integer, a bigint up to 2^53-1, a decimal string;
//   2. everything else is refused by name: 2^53 as a bigint, 2^60, -1, 1.5, NaN, "0x10", "",
//      undefined, null, an object;
//   3. the note-hash hint reader refuses a 2^60 index rather than rounding it (it used to return
//      1152921504606846976 for 2^60+1);
//   4. the L1->L2 hint reader refuses a hex-string index rather than reporting NaN;
//   5. control: both readers still return exact indexes, sorted and without repeats.
import assert from 'node:assert/strict';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const mod = (p) => import(pathToFileURL(join(root, p)).href);
const { exactLeafIndex, LeafIndexMalformed } = await mod('replay/src/leaf_index.ts');
const { noteHashReadsFrom, l1ToL2MessageReadsFrom } = await mod('replay/src/replay_execution.ts');

// The tree ids from upstream's own enum, as the readers compare them, not transcribed.
const { MerkleTreeId } = await import(
  pathToFileURL(join(root, 'replay/node_modules/@aztec-labs/stdlib/dest/trees/index.js')).href);
const NOTE_HASH_TREE = MerkleTreeId.NOTE_HASH_TREE;
const L1_TO_L2 = MerkleTreeId.L1_TO_L2_MESSAGE_TREE;
const result = (tree, indexes) => ({ hints: { getLeafValueHints: indexes.map((index) => ({ treeId: tree, index })) } });

let failed = 0;
const arm = (name, body) => {
  try { body(); console.log(`ok   ${name}`); }
  catch (err) { failed += 1; console.log(`FAIL ${name}\n     ${String(err?.message ?? err).split('\n')[0]}`); }
};
const refused = (fn) => {
  try { fn(); } catch (e) { return e; }
  return undefined;
};

arm('1. exact values convert', () => {
  assert.equal(exactLeafIndex(0, 't'), 0);
  assert.equal(exactLeafIndex(6970, 't'), 6970);
  assert.equal(exactLeafIndex(2n ** 53n - 1n, 't'), Number.MAX_SAFE_INTEGER);
  assert.equal(exactLeafIndex('123456', 't'), 123456);
});

arm('2. everything else is refused by name, never rounded or NaN', () => {
  for (const bad of [2n ** 53n, 2n ** 60n, -1, -1n, 1.5, Number.NaN, '0x10', '', '-3', '01', undefined, null, {}]) {
    const e = refused(() => exactLeafIndex(bad, 'probe'));
    assert.ok(e instanceof LeafIndexMalformed, `${String(bad)} was accepted`);
    assert.equal(e.kind, 'replay-leaf-index-malformed');
    assert.match(e.message, /^probe: leaf index/);
  }
});

arm('3. the note-hash hint reader refuses 2^60+1 rather than rounding it', () => {
  // The defect, shown on the old expression: Number() rounds 2^60+1 to 2^60.
  assert.equal(Number(2n ** 60n + 1n), 2 ** 60);
  const e = refused(() => noteHashReadsFrom(result(NOTE_HASH_TREE, [2n ** 60n + 1n])));
  assert.equal(e?.name, 'LeafIndexMalformed', `returned instead of refusing: ${e?.name}`);
});

arm('4. the L1->L2 hint reader refuses a hex-string index rather than reporting NaN', () => {
  assert.ok(Number.isNaN(Number('0xzz')), 'the old expression gave NaN for it');
  const e = refused(() => l1ToL2MessageReadsFrom(result(L1_TO_L2, ['0xzz'])));
  assert.equal(e?.name, 'LeafIndexMalformed', `returned instead of refusing: ${e?.name}`);
});

arm('5. control: exact indexes still come back sorted, without repeats', () => {
  assert.deepEqual(noteHashReadsFrom(result(NOTE_HASH_TREE, [9, 2n, '5', 2])), [2, 5, 9]);
  assert.deepEqual(l1ToL2MessageReadsFrom(result(L1_TO_L2, [6970n, 6970])), [6970]);
  // Other trees are not this reader's, so their indexes are not even looked at.
  assert.deepEqual(noteHashReadsFrom(result(L1_TO_L2, ['0xzz'])), []);
});

console.log(failed === 0 ? 'test_leaf_index_is_exact: all arms pass'
  : `test_leaf_index_is_exact: ${failed} arm(s) FAILED`);
process.exit(failed === 0 ? 0 : 1);
