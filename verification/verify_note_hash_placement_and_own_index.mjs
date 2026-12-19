#!/usr/bin/env node
// verify_note_hash_placement_and_own_index — L6: the shipped hosts' `placeNoteHash` places a leaf at
// its absolute index and refuses, by name, the three placements the module would get wrong; and the
// replay pads the note-hash tree to the transaction's own start before simulating, so its own note
// hashes land at `parent.noteHashTree.nextAvailableLeafIndex + k*MAX_NOTE_HASHES_PER_TX`.
//
// Spec: codetracer-pm milestones/Aztec-Live-Chain-Replay.milestones.org, L6 note-hash deliverable,
// "Correction (Manager decision 2026-12-19)", and spec/Planned-Features/Aztec-AVM-Runtime.md §6.8.
// Code: replay/tools/note_hash_host_methods.ts (both hosts spread it), `applySeed` and
// `ownNoteHashStartOf` in replay/src/replay_execution.ts.
//
// MOCKS: the modelled module note-hash tree (`modelledNoteHashTree`) and the fake AVM `feeHost`, both
// justified in `_intra_block_fixtures.mjs`'s header. The host methods under test are the SHIPPED ones,
// fed the exact msgpack bytes they would send to avm.wasm; the loop, the seed and the padding are the
// real `replay/src` code. The real module's cost and behaviour at a live chain's index are measured
// separately, by `replay/tools/measure_place_note_hash.mjs` over a real avm.wasm.
//
// MUTATIONS THAT MUST TURN THIS RED (each measured by hand when the check was written):
//   * delete the zero-hash guard in `placeNoteHash`                 -> G1
//   * delete the `index < size` guard in `placeNoteHash`             -> G2
//   * delete the 2^32 guard in `placeNoteHash` / `padNoteHashTreeTo`  -> G3 / G4
//   * delete the `padNoteHashTreeTo` call in `applySeed`             -> O1, O2, O3, O4
//   * move that call above the placements                            -> O2 (the placement is refused)
//   * delete the `sizeBefore >= target` early return                 -> O5
//
// OFFLINE. No network, no module. Every arm has a timeout; the summary counts every assertion.
import {
  N, PAD, PARENT_COUNTS, Fr,
  blockEffects, boundaryStates, chainModel, encode, feeHost, h, harness, mod, modelledNoteHashTree, refusal, settledAt,
} from './_intra_block_fixtures.mjs';

const ib = await mod('replay/src/intra_block_prestate.ts');
const exec = await mod('replay/src/replay_execution.ts');
const index = await mod('replay/src/index.ts');
const consts = await mod('replay/node_modules/@aztec-labs/constants/dest/constants.gen.js');
const { A, arm, done } = harness('verify_note_hash_placement_and_own_index');

const PARENT = Number(PARENT_COUNTS.noteHashes);
const LIMIT = 2 ** 32;
const fr = (n) => new Fr(BigInt(n));
const mutating = (crossings) => crossings.filter((c) => c !== 'avm_merkle_db_get_tree_roots');

const effects = blockEffects();
const body = ib.intraBlockBodyFrom({ blockNumber: N, txEffects: effects, ...boundaryStates(effects) });
const model = chainModel(effects);
const verified = await ib.verifyIntraBlockBody(model.source, body);
const K = 2;
const OWN_START = PARENT + K * consts.MAX_NOTE_HASHES_PER_TX;
const PLACED = PARENT + 1 * PAD; // tx 1's note hash
const OWN = [h(0xc2a), h(0xc2b)];

// ---- the guards, each by name, and each leaving the tree untouched ---------------------------------

await arm('P. placeNoteHash pads to the index and appends: the leaf is there, nothing below it', async () => {
  const t = modelledNoteHashTree();
  t.hostMethods().placeNoteHash(PLACED, fr(0xc1a));
  A.deepEqual(t.crossings, ['avm_merkle_db_get_tree_roots', 'avm_merkle_db_pad_tree', 'avm_merkle_db_append_leaves']);
  A.equal(t.leaves.get(PLACED), h(0xc1a));
  A.equal(t.size(), PLACED + 1);
  A.equal(t.leaves.size, 1, 'padding wrote no leaf');
  // At the size exactly: no pad crossing at all.
  t.hostMethods().placeNoteHash(PLACED + 1, fr(0xc1b));
  A.deepEqual(mutating(t.crossings), ['avm_merkle_db_pad_tree', 'avm_merkle_db_append_leaves', 'avm_merkle_db_append_leaves']);
  A.equal(t.leaves.get(PLACED + 1), h(0xc1b));
});

await arm('G1. a zero note hash is refused as NoteHashPlacementRefused(zero-note-hash), tree untouched', async () => {
  const t = modelledNoteHashTree();
  const err = await refusal(A, () => t.hostMethods().placeNoteHash(PLACED, fr(0)), 'NoteHashPlacementRefused');
  A.equal(err.kind, 'replay-note-hash-placement-refused');
  A.equal(err.reason, 'zero-note-hash');
  A.equal(err.index, PLACED);
  A.deepEqual(mutating(t.crossings), [], 'no pad or append was sent');
  A.equal(t.size(), 0);
});

await arm('G2. an index below the tree size is refused as index-below-tree-size, tree untouched', async () => {
  const t = modelledNoteHashTree({ initialSize: 100 });
  const err = await refusal(A, () => t.hostMethods().placeNoteHash(50, fr(0xabc)), 'NoteHashPlacementRefused');
  A.equal(err.reason, 'index-below-tree-size');
  A.equal(err.index, 50);
  A.equal(err.treeSize, 100);
  A.match(err.message, /would land at 100/);
  A.deepEqual(mutating(t.crossings), []);
  A.equal(t.size(), 100);
  A.equal(t.leaves.size, 0, 'nothing was appended at the size instead');
});

await arm('G3. an index at or past 2^32 is refused as index-beyond-wasm32-pad-range; 2^32 - 1 is placed', async () => {
  for (const i of [LIMIT, LIMIT + 5, 2 ** 42, 2 ** 60]) {
    const t = modelledNoteHashTree();
    const err = await refusal(A, () => t.hostMethods().placeNoteHash(i, fr(0xabc)), 'NoteHashPlacementRefused');
    A.equal(err.reason, 'index-beyond-wasm32-pad-range');
    A.equal(err.index, i);
    A.deepEqual(mutating(t.crossings), [], `index ${i}: nothing sent`);
    A.equal(t.leaves.size, 0, `index ${i}: no leaf landed at a truncated index`);
  }
  // The boundary's positive control: the last index the wasm32 pad can reach is placed exactly.
  const t = modelledNoteHashTree();
  t.hostMethods().placeNoteHash(LIMIT - 1, fr(0xabc));
  A.equal(t.leaves.get(LIMIT - 1), h(0xabc));
  A.equal(index.NOTE_HASH_PAD_LIMIT, LIMIT);
  A.equal(typeof index.NoteHashPlacementRefused, 'function');
});

await arm('G4. padNoteHashTreeTo(2^32) is refused by the same name; a non-integer index is a TypeError', async () => {
  const t = modelledNoteHashTree();
  const err = await refusal(A, () => t.hostMethods().padNoteHashTreeTo(LIMIT), 'NoteHashPlacementRefused');
  A.equal(err.reason, 'index-beyond-wasm32-pad-range');
  A.deepEqual(mutating(t.crossings), []);
  A.equal(t.size(), 0);
  A.throws(() => t.hostMethods().placeNoteHash(1.5, fr(1)), TypeError);
  A.throws(() => t.hostMethods().placeNoteHash(-1, fr(1)), TypeError);
  A.throws(() => t.hostMethods().padNoteHashTreeTo(-1), TypeError);
});

// ---- the transaction's own note hashes, through the real loop --------------------------------------

await arm('O1. k = 2: its first own note hash lands at parent + k*MAX_NOTE_HASHES_PER_TX', async () => {
  A.equal(OWN_START, ib.noteHashLeafIndex(PARENT, K, 0), 'the formula is the overlay\'s own');
  const { host, calls } = feeHost({ subjectNullifiers: effects[K].nullifiers, noteHashTree: () => modelledNoteHashTree(), ownNoteHashes: OWN });
  const outcome = await exec.replaySettledTransaction(host, model.source, settledAt(K), encode, { intraBlock: { verified } });
  A.equal(outcome.seed.ownNoteHashStart, OWN_START);
  A.ok(calls.ownIndexes.length > 0, 'the AVM never appended');
  A.ok(calls.ownIndexes.every((i) => i === OWN_START), `own appends started at ${calls.ownIndexes.join(', ')}`);
  const last = calls.trees.at(-1);
  A.equal(last.leaves.get(OWN_START), OWN[0]);
  A.equal(last.leaves.get(OWN_START + 1), OWN[1]);
  A.equal(outcome.verdict.reproduced, true);
});

await arm('O2. with a predecessor placed first, the own start is still the formula index', async () => {
  const { host, calls } = feeHost({ subjectNullifiers: effects[K].nullifiers, noteHashRead: PLACED,
    noteHashTree: () => modelledNoteHashTree(), ownNoteHashes: OWN });
  const outcome = await exec.replaySettledTransaction(host, model.source, settledAt(K), encode, { intraBlock: { verified } });
  const last = calls.trees.at(-1);
  A.equal(last.leaves.get(PLACED), h(0xc1a), 'the predecessor\'s note hash is placed');
  A.equal(outcome.result.hints.getLeafValueHints[0].value, h(0xc1a), 'and read present');
  A.equal(last.leaves.get(OWN_START), OWN[0], 'and the own note hash still lands at the formula index');
  A.equal(calls.ownIndexes.at(-1), OWN_START);
});

await arm('O3. the recording pass pads exactly as the hydration pass did', async () => {
  const { host, calls } = feeHost({ subjectNullifiers: effects[K].nullifiers, noteHashTree: () => modelledNoteHashTree(), ownNoteHashes: OWN });
  const hydrated = await exec.replaySettledTransaction(host, model.source, settledAt(K), encode, { intraBlock: { verified } });
  const before = calls.ownIndexes.length;
  await exec.recordingPass(host, settledAt(K), hydrated, encode);
  A.equal(calls.ownIndexes.length, before + 1);
  A.equal(calls.ownIndexes.at(-1), OWN_START);
});

await arm('O4. k = 0 with its body pads to the parent count; k = 0 without one is not padded (control)', async () => {
  const withBody = feeHost({ subjectNullifiers: effects[0].nullifiers, noteHashTree: () => modelledNoteHashTree(), ownNoteHashes: OWN });
  const a = await exec.replaySettledTransaction(withBody.host, model.source, settledAt(0), encode, { intraBlock: { verified } });
  A.equal(a.seed.ownNoteHashStart, PARENT);
  A.equal(withBody.calls.ownIndexes.at(-1), PARENT);
  const without = feeHost({ subjectNullifiers: effects[0].nullifiers, noteHashTree: () => modelledNoteHashTree(), ownNoteHashes: OWN });
  const b = await exec.replaySettledTransaction(without.host, model.source, settledAt(0), encode);
  A.equal(b.seed.ownNoteHashStart, undefined, 'no body, no parent count, no start');
  A.equal(without.calls.ownIndexes.at(-1), 0, 'unpadded: the own note hashes land from the resident size (0 here), as before L6');
});

await arm('O5. never backwards: a tree already past the target is left as it is, and says so', async () => {
  const t = modelledNoteHashTree({ initialSize: OWN_START + 10 });
  const r = t.hostMethods().padNoteHashTreeTo(OWN_START);
  A.deepEqual(r, { sizeBefore: OWN_START + 10, padded: 0 });
  A.equal(t.size(), OWN_START + 10);
  A.deepEqual(mutating(t.crossings), [], 'no pad was sent');
  const at = modelledNoteHashTree({ initialSize: OWN_START });
  A.deepEqual(at.hostMethods().padNoteHashTreeTo(OWN_START), { sizeBefore: OWN_START, padded: 0 });
  const fwd = modelledNoteHashTree({ initialSize: 3 });
  A.deepEqual(fwd.hostMethods().padNoteHashTreeTo(OWN_START), { sizeBefore: 3, padded: OWN_START - 3 });
  A.equal(fwd.size(), OWN_START);
});

await arm('C. control: a host with neither method replays as before, unpadded', async () => {
  const { host, calls } = feeHost({ subjectNullifiers: effects[K].nullifiers, canPlace: true });
  const outcome = await exec.replaySettledTransaction(host, model.source, settledAt(K), encode, { intraBlock: { verified } });
  A.equal(outcome.verdict.reproduced, true);
  A.equal(outcome.seed.ownNoteHashStart, OWN_START, 'the start is in the seed whatever the host');
  A.equal(calls.trees.length, 0);
});

done();
