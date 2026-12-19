#!/usr/bin/env node
// verify_note_hash_read_refuses_not_absent — control N7: a NOTEHASHEXISTS read the overlay cannot
// place is REFUSED BY NAME, never answered "absent"; one it places is seeded and answered present.
//
// Spec: codetracer-pm milestones/Aztec-Live-Chain-Replay.milestones.org, L6 ▸ "A defect this
// milestone closes" and ▸ Verification, `verify_note_hash_read_refuses_not_absent`. The `.sh` the
// spec names is `.mjs` here, for the reason the construction check gives.
//
// THE DEFECT, measured by reading the code at aztec-avm-runtime `agents` 6a41ca6:
// `UNANSWERABLE_TREES[NOTE_HASH_TREE]` promised that a transaction reading a note hash "is refused
// by name rather than replayed against an absent leaf", and nothing kept the promise. The AVM
// reports NOTEHASHEXISTS reads in `getLeafValueHints`; the converged-run guard read only the L1->L2
// tree from that family. The resident note-hash tree is empty, so the read answered "absent" and the
// replay was reported — for a transaction at index 0 as much as for k > 0.
//
// MOCKS: the fake AVM `feeHost`, which reports one NOTEHASHEXISTS read and reflects a placed leaf in
// the value it reports, and, for arm 4, the modelled module note-hash tree the SHIPPED host methods
// run against. Both justified in `_intra_block_fixtures.mjs`'s header. The loop, the placement, the
// host methods, the guard and the refusal are the real `replay/src` and `replay/tools` code.
//
// THE SHIPPED HOSTS NOW PLACE (L6 correction, manager decision 2026-12-19). `node_avm_host.ts` and
// `browser_avm_host.ts` spread `noteHashHostMethods`, so a placeable read replays against them and
// is answered present (arm 4a, over those very methods). `ReplayAvmInstance.placeNoteHash` stays
// optional, and a host WITHOUT it must still refuse the same read by name, naming the index as
// placeable (arm 4b) — never answer "absent".
//
// MUTATION THAT MUST TURN THIS RED: delete the `refuseUnplacedNoteHashReads(...)` call in
// `replay_execution.ts`, restoring the L1->L2-only guard. Arms 1, 4b and 5 then report an outcome.
//
// OFFLINE. No network, no module. Every arm has a timeout; the summary counts every assertion.
import {
  N, PAD, PARENT_COUNTS,
  blockEffects, boundaryStates, chainModel, encode, feeHost, h, harness, mod, modelledNoteHashTree, refusal, settledAt,
} from './_intra_block_fixtures.mjs';

const ib = await mod('replay/src/intra_block_prestate.ts');
const exec = await mod('replay/src/replay_execution.ts');
const { A, arm, done } = harness('verify_note_hash_read_refuses_not_absent');

const effects = blockEffects();
const body = ib.intraBlockBodyFrom({ blockNumber: N, txEffects: effects, ...boundaryStates(effects) });
const model = chainModel(effects);
const verified = await ib.verifyIntraBlockBody(model.source, body);
const K = 2;
// tx 1's note hash, at its padded index: parent.next + 1*64 + 0.
const PLACED = Number(PARENT_COUNTS.noteHashes) + 1 * PAD;
const OLDER = 1234; // below the block: a note hash from long before, which nothing here can place

await arm('1. k = 0, no body: a note-hash read is refused as NoteHashReadUnanswerable, not reported', async () => {
  const { host } = feeHost({ subjectNullifiers: effects[0].nullifiers, noteHashRead: OLDER, canPlace: true });
  const err = await refusal(A, () => exec.replaySettledTransaction(host, model.source, settledAt(0), encode),
    'NoteHashReadUnanswerable');
  A.equal(err.kind, 'replay-note-hash-read-unanswerable');
  A.equal(err.txHash, effects[0].txHash);
  A.equal(err.l2BlockNumber, N);
  A.deepEqual(err.indexes, [OLDER]);
  A.deepEqual(err.placeable, []);
  A.match(err.message, /1234/);
  A.match(err.message, /NOTEHASHEXISTS/);
});

await arm('2. control: the same k = 0 run with no note-hash read is reported', async () => {
  const { host } = feeHost({ subjectNullifiers: effects[0].nullifiers });
  const outcome = await exec.replaySettledTransaction(host, model.source, settledAt(0), encode);
  A.equal(outcome.verdict.reproduced, true);
});

await arm('3. positive: k = 2 reading tx 1\'s note hash at its formula index is seeded there and answered present', async () => {
  const { host, calls } = feeHost({ subjectNullifiers: effects[K].nullifiers, noteHashRead: PLACED, canPlace: true });
  const outcome = await exec.replaySettledTransaction(host, model.source, settledAt(K), encode, { intraBlock: { verified } });
  A.ok(calls.placed.length > 0, 'placeNoteHash was never called');
  A.deepEqual(calls.placed.at(-1), [PLACED, h(0xc1a)], 'placed at the formula index, with tx 1\'s note hash');
  const read = outcome.result.hints.getLeafValueHints[0];
  A.equal(read.value, h(0xc1a), 'the converged run read the note hash, not an empty leaf');
  A.deepEqual(outcome.intraBlock.leaves.filter((l) => l.tree === 'note-hash'),
    [{ tree: 'note-hash', key: String(PLACED), fromTxIndex: 1 }], 'provenance names the predecessor');
  A.equal(outcome.verdict.reproduced, true);
});

await arm('4a. the same placeable read against the shipped host methods replays, answered present', async () => {
  const { host, calls } = feeHost({ subjectNullifiers: effects[K].nullifiers, noteHashRead: PLACED,
    noteHashTree: () => modelledNoteHashTree() });
  const outcome = await exec.replaySettledTransaction(host, model.source, settledAt(K), encode, { intraBlock: { verified } });
  const last = calls.trees.at(-1);
  A.equal(last.leaves.get(PLACED), h(0xc1a), 'the shipped placeNoteHash put tx 1\'s note hash at its index');
  A.equal(outcome.result.hints.getLeafValueHints[0].value, h(0xc1a), 'the existence read answered present');
  A.equal(outcome.verdict.reproduced, true);
});

await arm('4b. control: the same placeable read against a host WITHOUT placeNoteHash is refused, naming it placeable', async () => {
  const { host } = feeHost({ subjectNullifiers: effects[K].nullifiers, noteHashRead: PLACED, canPlace: false });
  const err = await refusal(A, () => exec.replaySettledTransaction(host, model.source, settledAt(K), encode,
    { intraBlock: { verified } }), 'NoteHashReadUnanswerable');
  A.deepEqual(err.indexes, [PLACED]);
  A.deepEqual(err.placeable, [PLACED]);
  A.match(err.message, /cannot place/);
});

await arm('5. k = 2 reading an older note hash no predecessor placed is refused, even by a host that can place', async () => {
  const { host, calls } = feeHost({ subjectNullifiers: effects[K].nullifiers, noteHashRead: OLDER, canPlace: true });
  const err = await refusal(A, () => exec.replaySettledTransaction(host, model.source, settledAt(K), encode,
    { intraBlock: { verified } }), 'NoteHashReadUnanswerable');
  A.deepEqual(err.indexes, [OLDER]);
  A.deepEqual(err.placeable, []);
  A.equal(calls.placed.length, 0, 'nothing may be placed at an index the overlay does not hold');
});

await arm('6. noteHashReadsFrom reads tree 1 only, either index spelling; both readers are exported', async () => {
  const leaf = (treeId, index) => ({ hintKey: {}, treeId, index, value: h(0) });
  const result = { hints: { getLeafValueHints: [leaf(1, 7), leaf(1, 3n), leaf(3, 6970), leaf(1, 7)] } };
  A.deepEqual(exec.noteHashReadsFrom(result), [3, 7]);
  A.deepEqual(exec.l1ToL2MessageReadsFrom(result), [6970], 'the L1->L2 reader is unchanged');
  A.deepEqual(exec.noteHashReadsFrom({}), []);
  const index = await mod('replay/src/index.ts');
  A.equal(typeof index.noteHashReadsFrom, 'function');
  A.equal(typeof index.NoteHashReadUnanswerable, 'function');
});

done();
