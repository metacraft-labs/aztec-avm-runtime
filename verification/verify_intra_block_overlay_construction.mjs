#!/usr/bin/env node
// verify_intra_block_overlay_construction — L6's overlay O_k and its boundary checks (C2), unit by
// unit, over a hand-built block.
//
// Spec: codetracer-pm milestones/Aztec-Live-Chain-Replay.milestones.org, L6 ▸ Verification,
// `verify_intra_block_overlay_construction` ("Last writer wins per slot; nullifier union; the
// note-hash index formula; transaction k's own effects never enter O_k; each C2 check fails on
// exactly one single-field perturbation of its input"). The spec names the file `.sh`; it is `.mjs`
// so the working-tree gate runs it as it runs its sibling replay/ tests (see the Justfile).
//
// MOCKS: a hand-built block, a node model derived from it, and a source that records its calls.
// Justified in `_intra_block_fixtures.mjs`'s header: no avm.wasm and no node on this host, and the
// model is derived from the body the way a syncing node derives a block, so exactly one named field
// can be made wrong at a time.
//
// OFFLINE. No network, no module. Every arm has a timeout; the summary counts every assertion.
import {
  BALANCE, N, PAD, PARENT_BALANCE, PARENT_COUNTS, X,
  blockEffects, boundaryStates, chainModel, h, harness, mod, refusal,
} from './_intra_block_fixtures.mjs';

const ib = await mod('replay/src/intra_block_prestate.ts');
const hs = await mod('replay/src/historical_state.ts');
const { A, arm, done } = harness('verify_intra_block_overlay_construction');

const effects = blockEffects();
const body = ib.intraBlockBodyFrom({ blockNumber: N, txEffects: effects, ...boundaryStates(effects) });

await arm('1. last writer wins per slot, in body order, with the writer recorded', async () => {
  const o2 = ib.buildIntraBlockOverlay(body, 2);
  A.deepEqual(o2.publicData.get(h(BALANCE)), { value: h(800), fromTxIndex: 1 },
    'O_2 must hold tx 1\'s balance (800), the later of the two predecessors\' writes');
  A.deepEqual(o2.publicData.get(h(X)), { value: h(7), fromTxIndex: 1 });
  const o1 = ib.buildIntraBlockOverlay(body, 1);
  A.deepEqual(o1.publicData.get(h(BALANCE)), { value: h(900), fromTxIndex: 0 },
    'O_1 is tx 0 alone, private-only, and its fee debit is in it');
  A.equal(o1.publicData.has(h(X)), false, 'tx 1\'s own write must not be in O_1');
  // Within one transaction too: the later write to a slot wins.
  const twice = ib.intraBlockBodyFrom({ blockNumber: N, ...boundaryStates(effects), txEffects: [
    { txHash: h(1), noteHashes: [], nullifiers: [h(0x21)],
      publicDataWrites: [{ leafSlot: h(X), value: h(1) }, { leafSlot: h(X), value: h(2) }] },
    { txHash: h(2), noteHashes: [], nullifiers: [h(0x22)], publicDataWrites: [] },
  ] });
  A.equal(ib.buildIntraBlockOverlay(twice, 1).publicData.get(h(X)).value, h(2));
});

await arm('2. nullifier union over the predecessors, zero padding skipped', async () => {
  const padded = ib.intraBlockBodyFrom({ blockNumber: N, ...boundaryStates(effects), txEffects: [
    { ...effects[0], nullifiers: [h(0x10), h(0)] }, ...effects.slice(1),
  ] });
  const o3 = ib.buildIntraBlockOverlay(padded, 3);
  A.deepEqual([...o3.nullifiers.entries()], [[h(0x10), 0], [h(0x11), 1], [h(0x12), 2]]);
  A.equal(o3.nullifiers.has(h(0)), false, 'a zero is padding, not a nullifier');
});

await arm('3. note hashes at parent.next + j*MAX_NOTE_HASHES_PER_TX + i', async () => {
  A.equal(ib.INTRA_BLOCK_PADDING.noteHashesPerTx, PAD, 'the padding constant is upstream\'s 64');
  const o2 = ib.buildIntraBlockOverlay(body, 2);
  const start = Number(PARENT_COUNTS.noteHashes);
  A.deepEqual([...o2.noteHashes.entries()], [
    [start + 0, { noteHash: h(0xc0a), fromTxIndex: 0 }],
    [start + 1, { noteHash: h(0xc0b), fromTxIndex: 0 }],
    [start + PAD, { noteHash: h(0xc1a), fromTxIndex: 1 }],
  ]);
  A.equal(ib.noteHashLeafIndex(start, 3, 5), start + 3 * PAD + 5);
});

await arm('4. transaction k\'s own effects never enter O_k; a successor\'s nullifiers read as absent', async () => {
  for (let k = 0; k < effects.length; k += 1) {
    const o = ib.buildIntraBlockOverlay(body, k);
    A.deepEqual(o.predecessors.map((p) => p.txIndex), [...Array(k).keys()], `O_${k} predecessors`);
    for (const n of effects[k].nullifiers) A.equal(o.nullifiers.has(n), false, `own nullifier ${n} in O_${k}`);
    for (const [, v] of o.publicData) A.ok(v.fromTxIndex < k, `O_${k} holds a write of tx ${v.fromTxIndex}`);
    ib.assertOverlayExcludesOwnEffects(o, { txHash: effects[k].txHash, nullifiers: effects[k].nullifiers,
      noteHashes: effects[k].noteHashes });
  }
  const view = ib.prestateViewOf(ib.buildIntraBlockOverlay(body, 2));
  A.deepEqual(view.nullifierExists(h(0xde9)), { from: 'later-in-block', present: false, emittedByTxIndex: 3 },
    'a contract deployed only by a successor must read as absent');
  A.deepEqual(view.nullifierExists(h(0x11)), { from: 'overlay', present: true, fromTxIndex: 1 });
  A.deepEqual(view.nullifierExists(h(0x999)), { from: 'parent' });
});

await arm('5. N5 at the unit: an overlay built from 0..k is refused as own-effects-excluded', async () => {
  const leaked = ib.buildIntraBlockOverlay(body, 2, { includeOwnEffectsForControls: true });
  const err = await refusal(A, () => ib.assertOverlayExcludesOwnEffects(leaked,
    { txHash: effects[2].txHash, nullifiers: effects[2].nullifiers, noteHashes: [] }), 'IntraBlockOverlayInconsistent');
  A.equal(err.kind, 'replay-intra-block-overlay-inconsistent');
  A.equal(err.check, 'own-effects-excluded');
  A.ok(err.failures.some((f) => /own nullifier/.test(f.detail)), 'the leaked nullifier is named');
  A.equal(err.txIndexInBlock, 2);
});

await arm('6. reads go to the overlay first and to the node at N-1 only for what no predecessor touched', async () => {
  const { source, calls } = chainModel(effects);
  const seed = hs.emptySeed();
  const view = ib.prestateViewOf(ib.buildIntraBlockOverlay(body, 2));
  const queries = [
    { treeId: 2, value: h(BALANCE), alreadyPresent: false },   // tx 1 wrote it
    { treeId: 2, value: h(0x777), alreadyPresent: false },     // nobody in the block wrote it
    { treeId: 0, value: h(0x11), alreadyPresent: false },      // tx 1 emitted it
    { treeId: 0, value: h(0xde9), alreadyPresent: false },     // tx 3, a successor, emitted it
    { treeId: 0, value: h(0x999), alreadyPresent: false },     // in the tree before the block
  ];
  const parent = N - 1;
  const r = await hs.answerQueries(source, parent, queries, seed,
    { nullifiers: new Set(), slots: new Set() }, view);
  A.equal(seed.publicData.get(h(BALANCE)).value.toString(), h(800), 'balance from tx 1, not the parent\'s 1000');
  A.equal(seed.nullifiers.get(h(0x11)).toString(), h(0x11));
  A.equal(seed.nullifiers.get(h(0xde9)), null, 'a successor\'s nullifier is remembered as absent');
  A.equal(seed.nullifiers.get(h(0x999)).toString(), h(0x999), 'the node answered the pre-block nullifier');
  A.deepEqual(calls.map(([m, b, v]) => [m, b, v]), [
    ['getPublicDataWitness', parent, h(0x777)],
    ['getNullifierMembershipWitness', parent, h(0x999)],
  ], 'only the two keys no transaction of the block touched may reach the node, and only at N-1');
  const fromOverlay = r.seeded.filter((l) => l.fromTxIndex !== undefined);
  A.deepEqual(fromOverlay.map((l) => [l.tree, l.fromTxIndex, Number(l.fromBlock)]),
    [['public-data', 1, N], ['nullifier', 1, N]], 'provenance: the predecessor and the settling block');
  // Control: the same queries with no overlay all go to the node, and the balance is the parent's.
  const plain = chainModel(effects);
  const seed0 = hs.emptySeed();
  await hs.answerQueries(plain.source, parent, queries, seed0, { nullifiers: new Set(), slots: new Set() });
  A.equal(seed0.publicData.get(h(BALANCE)).value.toString(), h(PARENT_BALANCE));
  A.equal(plain.calls.length, queries.length);
});

// ---- C2: the consistent body passes every check, and each check fails alone on one field ------

const checkOnly = async (perturbState, perturbBody = (b) => b) => {
  const { source } = chainModel(effects, perturbState);
  const report = await ib.checkBlockBoundaries(source, perturbBody(body));
  return [...new Set(report.failures.map((f) => f.check))];
};

await arm('7. C2 control: the consistent body passes every check, and every check examined something', async () => {
  const { source } = chainModel(effects);
  const report = await ib.checkBlockBoundaries(source, body);
  A.equal(report.consistent, true, JSON.stringify(report.failures));
  A.deepEqual(report.checks.map((c) => c.check), [...ib.BOUNDARY_CHECKS]);
  for (const c of report.checks) A.ok(c.examined > 0, `${c.check} examined nothing — it could not fail`);
  const verified = await ib.verifyIntraBlockBody(source, body);
  A.equal(ib.isVerifiedIntraBlockBody(verified), true);
  A.equal(ib.isVerifiedIntraBlockBody({ body, report }), false, 'a hand-assembled pair is not verified');
});

const single = [
  ['public-data-last-write', (s) => { s.block.publicData.set(h(X), h(8)); return s; }],
  ['nullifier-present-at-block', (s) => { s.block.nullifiers.delete(h(0x11)); return s; }],
  ['nullifier-absent-at-parent', (s) => { s.parent.nullifiers.add(h(0x12)); return s; }],
  ['note-hash-index', (s) => { s.block.noteHashes.set(h(0xc1a), s.block.noteHashes.get(h(0xc1a)) + 1n); return s; }],
];
for (const [check, perturb] of single) {
  await arm(`8. C2 ${check} fails alone on one node answer`, async () => {
    A.deepEqual(await checkOnly(perturb), [check]);
  });
}
const counts = [
  ['note-hash-leaf-count', 'noteHashes'],
  ['nullifier-leaf-count', 'nullifiers'],
  ['public-data-leaf-count', 'publicData'],
];
for (const [check, field] of counts) {
  await arm(`9. C2 ${check} fails alone on one header count`, async () => {
    A.deepEqual(await checkOnly((s) => s, (b) => ({ ...b, block: { ...b.block, [field]: b.block[field] + 1n } })), [check]);
  });
}

await arm('10. verifyIntraBlockBody refuses an inconsistent body by name, naming every failed check', async () => {
  const { source } = chainModel(effects, (s) => { s.block.nullifiers.delete(h(0x11)); s.block.publicData.set(h(X), h(8)); return s; });
  const err = await refusal(A, () => ib.verifyIntraBlockBody(source, body), 'IntraBlockOverlayInconsistent');
  A.deepEqual([...new Set(err.failures.map((f) => f.check))].sort(),
    ['nullifier-present-at-block', 'public-data-last-write']);
  A.equal(err.txIndexInBlock, undefined, 'a block-level refusal names no subject');
  A.equal(err.l2BlockNumber, N);
});

done();
