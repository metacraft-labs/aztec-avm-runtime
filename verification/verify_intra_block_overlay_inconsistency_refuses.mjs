#!/usr/bin/env node
// verify_intra_block_overlay_inconsistency_refuses — L6's negative controls N2-N5 refuse as
// `IntraBlockOverlayInconsistent` BEFORE any replay outcome exists; and, through the real hydration
// loop, the overlay is load-bearing (P1 at the loop, N1).
//
// Spec: codetracer-pm milestones/Aztec-Live-Chain-Replay.milestones.org, L6 ▸ Verification,
// `verify_intra_block_overlay_inconsistency_refuses` (N2 a dropped predecessor; N3 one value
// altered with its slot kept; N4 two predecessors that write one slot swapped; N5 the subject's own
// effects leaked into O_k), and the loop-level half of the spec's effect-reproduction check (P1 and
// N1 over a fake AVM; no avm.wasm). The `.sh` the spec names is `.mjs` here, for the reason the
// construction check gives. The real-AVM P1/N1/N6 over live-captured blocks is not written yet: it
// needs captured multi-transaction fixtures, and `run_intra_block_live.sh` runs it on a capable host.
//
// MOCKS: the hand-built block, its node model, and a fake AVM (`feeHost`) that reads one balance
// slot from whatever was seeded and writes balance - fee. Justified in `_intra_block_fixtures.mjs`'s
// header. The loop, the seeding path, the overlay, the boundary checks and every refusal are the
// real `replay/src` code; "before any outcome" is measured by counting the fake AVM's
// instantiations, which must be ZERO on every refusal.
//
// ALSO, through the same loop: the opening seed's deployment nullifiers read through the overlay (a
// predecessor's deployment seeded with provenance, a successor's read as absent, the transaction's
// own never seeded, at k = 0 included); and `replayBlockPass` (C3) refusing every k > 0 row by name
// when the block's boundary checks fail while still replaying transaction 0.
//
// OFFLINE. No network, no module. Every arm has a timeout; the summary counts every assertion.
import {
  BALANCE, FEE, N, PARENT_BALANCE,
  blockEffects, boundaryStates, chainModel, encode, feeHost, h, harness, mod, refusal, settledAt,
} from './_intra_block_fixtures.mjs';

const ib = await mod('replay/src/intra_block_prestate.ts');
const exec = await mod('replay/src/replay_execution.ts');
const { A, arm, done } = harness('verify_intra_block_overlay_inconsistency_refuses');

const effects = blockEffects();
const body = ib.intraBlockBodyFrom({ blockNumber: N, txEffects: effects, ...boundaryStates(effects) });
const K = 2;
const subject = settledAt(K);
const ownNullifiers = effects[K].nullifiers;
const model = chainModel(effects);
const verified = await ib.verifyIntraBlockBody(model.source, body);

const replay = (host, intraBlock, extra = {}) => exec.replaySettledTransaction(host, model.source, subject, encode,
  { ...(intraBlock === undefined ? {} : { intraBlock }), ...extra });

await arm('P1 (loop). k = 2 with its overlay reproduces its published effects, the balance from tx 1', async () => {
  const { host, calls } = feeHost({ subjectNullifiers: ownNullifiers });
  const outcome = await replay(host, { verified });
  A.equal(outcome.verdict.reproduced, true, JSON.stringify(outcome.verdict.comparisons.filter((c) => !c.matches)));
  A.equal(calls.seededBalance.at(-1), 800n, 'the AVM must have read tx 1\'s 800, not the parent\'s 1000');
  A.equal(outcome.intraBlock.overlay, 'applied');
  A.deepEqual(outcome.intraBlock.predecessors.map((p) => p.txIndex), [0, 1]);
  A.deepEqual(outcome.intraBlock.leaves, [{ tree: 'public-data', key: h(BALANCE), fromTxIndex: 1 }],
    'provenance: the balance leaf came from transaction 1');
  A.equal(outcome.intraBlock.boundary.consistent, true);
});

await arm('N1. the same subject with overlay: \'off\' reads the stale parent value and is divergent', async () => {
  const { host, calls } = feeHost({ subjectNullifiers: ownNullifiers });
  const outcome = await replay(host, { verified, overlayForControls: 'off' });
  A.equal(calls.seededBalance.at(-1), PARENT_BALANCE);
  A.equal(outcome.verdict.reproduced, false, 'overlay-off reproduced: the overlay is not shown to be load-bearing');
  const bad = outcome.verdict.comparisons.filter((c) => !c.matches).map((c) => c.field);
  A.deepEqual(bad, ['publicDataWrites[0].value'], 'the mismatch is on the slot a predecessor wrote');
  A.equal(outcome.intraBlock.overlay, 'off', 'a control run is labelled as one');
  const reads = ib.readsPredecessorEffects(ib.buildIntraBlockOverlay(body, K), outcome.seed);
  A.deepEqual(reads.slots, [h(BALANCE)], 'and its read set meets a predecessor\'s writes');
});

const before = async (label, intraBlock, expectedChecks) => {
  const { host, calls } = feeHost({ subjectNullifiers: ownNullifiers });
  const err = await refusal(A, () => replay(host, intraBlock), 'IntraBlockOverlayInconsistent');
  A.equal(err.kind, 'replay-intra-block-overlay-inconsistent');
  for (const check of expectedChecks) {
    A.ok(err.failures.some((f) => f.check === check), `${label} must name ${check}; named ${err.failures.map((f) => f.check)}`);
  }
  A.equal(calls.fresh, 0, `${label}: an AVM instance was created before the refusal`);
  return err;
};

const perturbed = async (control, expectedChecks) => {
  const changed = ib.perturbBodyForControls(body, K, control);
  let verifiedPerturbed;
  const err = await refusal(A, async () => { verifiedPerturbed = await ib.verifyIntraBlockBody(model.source, changed); },
    'IntraBlockOverlayInconsistent');
  A.equal(verifiedPerturbed, undefined, 'no verified body exists for a perturbed one');
  for (const check of expectedChecks) {
    A.ok(err.failures.some((f) => f.check === check), `${control} must name ${check}; named ${err.failures.map((f) => f.check)}`);
  }
  // And the hand-assembled pair a caller might try instead is not accepted by the replay.
  const { host, calls } = feeHost({ subjectNullifiers: ownNullifiers });
  await refusal(A, () => replay(host, { verified: { body: changed, report: verified.report } }),
    'IntraBlockPredecessorsUnavailable');
  A.equal(calls.fresh, 0);
  return err;
};

await arm('N2. a dropped predecessor (tx 1) refuses on the leaf counts', async () => {
  const err = await perturbed('drop-predecessor', ['note-hash-leaf-count', 'nullifier-leaf-count']);
  A.equal(err.txIndexInBlock, undefined);
});

await arm('N3. one value altered in O_n.publicData, slot kept, refuses on the last write', async () => {
  const changed = ib.perturbBodyForControls(body, K, 'perturb');
  A.notEqual(ib.buildIntraBlockOverlay(changed, K).publicData.get(h(0x5e7)).value, h(7), 'the perturbation is in O_k');
  await perturbed('perturb', ['public-data-last-write']);
});

await arm('N4. two predecessors that write one slot, swapped, refuse', async () => {
  const changed = ib.perturbBodyForControls(body, K, 'reorder');
  A.deepEqual(changed.txEffects.slice(0, 2).map((e) => e.txHash), [h(0xa1), h(0xa0)], 'tx 0 and tx 1 swapped');
  A.equal(ib.buildIntraBlockOverlay(changed, K).publicData.get(h(BALANCE)).value, h(900), 'O_2 is now wrong');
  await perturbed('reorder', ['note-hash-index']);
});

await arm('N5. the subject\'s own effects leaked into O_k refuse by the exclusion invariant', async () => {
  const err = await before('N5', { verified, includeOwnEffectsForControls: true }, ['own-effects-excluded']);
  A.equal(err.txIndexInBlock, K);
});

await arm('subject-at-index: a body whose index k is another transaction refuses', async () => {
  const { host, calls } = feeHost({ subjectNullifiers: ownNullifiers });
  const wrong = { ...subject, txIndexInBlock: 1 };
  const err = await refusal(A, () => exec.replaySettledTransaction(host, model.source, wrong, encode, { intraBlock: { verified } }),
    'IntraBlockOverlayInconsistent');
  A.equal(err.check, 'subject-at-index');
  A.equal(calls.fresh, 0);
});

await arm('a k > 0 replay with no body refuses as IntraBlockPredecessorsUnavailable, naming why', async () => {
  const { host, calls } = feeHost({ subjectNullifiers: ownNullifiers });
  const err = await refusal(A, () => replay(host, undefined), 'IntraBlockPredecessorsUnavailable');
  A.equal(err.kind, 'replay-intra-block-predecessors-unavailable');
  A.equal(err.txIndexInBlock, K);
  A.match(err.message, /body is not available/);
  A.equal(calls.fresh, 0);
});

await arm('control: k = 0 needs no body, and its outcome says its overlay was empty', async () => {
  const s0 = settledAt(0);
  const { host } = feeHost({ subjectNullifiers: effects[0].nullifiers });
  const outcome = await exec.replaySettledTransaction(host, model.source, s0, encode);
  A.equal(outcome.intraBlock.overlay, 'empty');
  A.equal(outcome.intraBlock.boundary, undefined);
  A.equal(outcome.verdict.reproduced, true, 'tx 0 at the parent balance writes 900, as published');
  A.equal(BigInt(outcome.result.publicTxEffect.publicDataWrites[0].value), PARENT_BALANCE - FEE);
});

// ---- the opening seed's deployment nullifiers read through the overlay -------------------------
// `seedOpeningPosition` seeds each declared contract's deployment nullifier so the AVM finds the
// contract. Under L6 that seed goes through the overlay: one a PREDECESSOR deployed is seeded with
// that provenance, one only a SUCCESSOR deployed reads as absent (as on chain, though `getContract`
// at the settling block resolves it), and one the transaction ITSELF deployed is never seeded, at
// k = 0 as at k > 0 — it is one of its own nullifiers, which the AVM inserts itself.
const addr = (n) => h(0xc0000 + n);
const contractAt = (address) => ({
  address,
  contractClass: { id: h(1), artifactHash: h(2), privateFunctionsRoot: h(3), packedBytecode: Buffer.alloc(0) },
  instance: { address, salt: h(4), deployer: h(5), currentContractClassId: h(1), originalContractClassId: h(1),
    initializationHash: h(6), immutablesHash: h(7), publicKeys: {} },
});
const dn = async (address) => (await exec.deploymentNullifier(address)).toString().toLowerCase();
const [OWN0, LATER, OLD] = [addr(1), addr(2), addr(3)];
const deployEffects = blockEffects();
deployEffects[0].nullifiers.push(await dn(OWN0));   // tx 0 deploys OWN0
deployEffects[3].nullifiers.push(await dn(LATER));  // tx 3, a successor of 0 and 2, deploys LATER
const deployBody = ib.intraBlockBodyFrom({ blockNumber: N, txEffects: deployEffects, ...boundaryStates(deployEffects) });
// OLD was deployed before the block: its deployment nullifier is in the tree at N-1 (and N), and
// the opening seed reads it there, proven, rather than taking the resolution's word for it.
const dnOld = await dn(OLD);
const withOld = ({ parent, block }) => { parent.nullifiers.add(dnOld); block.nullifiers.add(dnOld); return { parent, block }; };
const deployModel = chainModel(deployEffects, withOld);
const deployVerified = await ib.verifyIntraBlockBody(deployModel.source, deployBody);
const [dn0, dnLater] = [await dn(OWN0), await dn(LATER)];
const withContracts = (k) => ({ ...settledAt(k, deployEffects), contracts: [OWN0, LATER, OLD].map(contractAt) });

await arm('opening seed, k = 0: its OWN deployment nullifier is never seeded; a successor\'s reads absent', async () => {
  const { host } = feeHost({ subjectNullifiers: deployEffects[0].nullifiers });
  const outcome = await exec.replaySettledTransaction(host, deployModel.source, withContracts(0), encode,
    { intraBlock: { verified: deployVerified } });
  A.equal(outcome.verdict.reproduced, true, JSON.stringify(outcome.verdict.comparisons.filter((c) => !c.matches)));
  A.equal(outcome.seed.nullifiers.has(await dn(OWN0)), false,
    'k = 0 seeded the deployment nullifier it emits itself (never-seed-own-effects)');
  A.equal(outcome.seed.nullifiers.get(await dn(LATER)), null, 'a contract only a successor deployed must read as absent');
  A.ok(outcome.seed.skipped.some((s) => s.value === dnLater && s.reason === 'absent-on-chain-at-parent'
    && /after this one/.test(s.detail)), 'the successor skip is named');
  A.notEqual(outcome.seed.nullifiers.get(await dn(OLD)) ?? null, null, 'a contract deployed before the block is seeded');
  A.ok(outcome.seed.seeded.some((x) => x.tree === 'nullifier' && x.nullifier.toString().toLowerCase() === dnOld
    && Number(x.fromBlock) === N - 1), 'it is seeded from the parent');
});

await arm('opening seed, k = 2: a predecessor\'s deployment is seeded with its provenance; a successor\'s is not', async () => {
  const { host } = feeHost({ subjectNullifiers: deployEffects[K].nullifiers });
  const outcome = await exec.replaySettledTransaction(host, deployModel.source, withContracts(K), encode,
    { intraBlock: { verified: deployVerified } });
  A.equal(outcome.verdict.reproduced, true, JSON.stringify(outcome.verdict.comparisons.filter((c) => !c.matches)));
  A.notEqual(outcome.seed.nullifiers.get(await dn(OWN0)) ?? null, null, 'tx 0 deployed it before tx 2 ran');
  A.ok(outcome.intraBlock.leaves.some((l) => l.tree === 'nullifier' && l.key === dn0 && l.fromTxIndex === 0),
    `provenance: the deployment nullifier came from transaction 0; leaves ${JSON.stringify(outcome.intraBlock.leaves)}`);
  A.equal(outcome.seed.nullifiers.get(await dn(LATER)), null, 'tx 3 deployed it after tx 2 ran');
});

// ---- the block pass (C3): a failed C2 refuses k > 0 only; transaction 0 still replays ----------
// `replayBlockPass` over a fake client: `getBlockData` answers the parent's header, the witness
// methods are the derived chain model, and `fetchSettledTx` RECORDS which transactions reached it
// and then throws a marker. Reaching it is what "replayed" means here: every row that reaches the
// fetch was not refused by the block's boundary report. The fake is justified by the same
// no-network rule as the model; the pass, C2 and the per-row refusal are the real code.
const range = await mod('replay/src/range.ts');
const blockPassClient = (perturb) => {
  const { source } = chainModel(effects, perturb);
  const fetched = [];
  const client = {
    ...source,
    url: 'fake://block-pass',
    // getBlockData: the chain model's, headers carrying the roots the proofs are checked against.
    async fetchSettledTx(txHash) {
      fetched.push(txHash.toString().toLowerCase());
      throw Object.assign(new Error('fake: fetch reached'), { kind: 'fake-fetch-reached' });
    },
  };
  return { client, fetched };
};
const runPass = (client) => range.replayBlockPass(client, feeHost().host, client, encode,
  { blockNumber: N, effects, blockState: boundaryStates(effects).blockState });

await arm('block pass: C2 green, every transaction reaches its replay; control for the next arm', async () => {
  const { client, fetched } = blockPassClient();
  const pass = await runPass(client);
  A.equal(pass.block.boundary.status, 'consistent');
  A.deepEqual(fetched, effects.map((e) => e.txHash), 'every index must reach the fetch, in index order');
  A.deepEqual(pass.outcomes.map((o) => o.refusalKind), effects.map(() => 'fake-fetch-reached'));
});

await arm('block pass: C2 red refuses every k > 0 by name before replay, and transaction 0 still replays', async () => {
  const { client, fetched } = blockPassClient(({ parent, block }) => {
    block.nullifiers.delete(h(0x11)); // tx 1's nullifier missing at N: nullifier-present-at-block
    return { parent, block };
  });
  const pass = await runPass(client);
  A.equal(pass.block.boundary.status, 'inconsistent');
  A.deepEqual(pass.block.boundary.checks, ['nullifier-present-at-block']);
  A.deepEqual(fetched, [h(0xa0)], 'only transaction 0 may reach its replay');
  A.equal(pass.outcomes[0].refusalKind, 'fake-fetch-reached', 'transaction 0 was refused with the block');
  A.deepEqual(pass.outcomes.slice(1).map((o) => [o.txIndexInBlock, o.kind, o.refusalKind]),
    [1, 2, 3].map((k) => [k, 'failed', 'replay-intra-block-overlay-inconsistent']));
});

// A DECLARED CONTRACT IS NOT DEPLOYED BECAUSE IT RESOLVED. The node resolves OLD (`contracts`), but
// the parent's nullifier tree does not hold its deployment nullifier: the opening seed asks, the
// low leaf proves it absent, and it is seeded absent by name, as the chain had it.
await arm('opening seed: a resolved contract whose deployment nullifier the parent lacks is seeded absent, proven', async () => {
  const model = chainModel(deployEffects);
  const verified = await ib.verifyIntraBlockBody(model.source, deployBody);
  const { host } = feeHost({ subjectNullifiers: deployEffects[0].nullifiers });
  const outcome = await exec.replaySettledTransaction(host, model.source, withContracts(0), encode,
    { intraBlock: { verified } });
  A.equal(outcome.seed.nullifiers.get(dnOld), null, 'a contract the parent never saw deployed must read as absent');
  A.ok(outcome.seed.skipped.some((x) => x.value === dnOld && x.reason === 'absent-on-chain-at-parent'
    && /proven by its low leaf/.test(x.detail)), 'the skip is named, with its proof');
});

// ONE HEADER PER BLOCK. A body verified with the headers C2 was proven against makes the replay
// use the same ones: a settling header (`getBlockData(N)`) that is not C2's N is refused, and with
// C2's N it replays, its parent answers proven against C2's N-1 with no second header request.
await arm('replay: a settling header unlike the one C2 was proven against refuses, header-unbound', async () => {
  const headers = { block: await deployModel.source.getBlockData(N), parent: await deployModel.source.getBlockData(N - 1) };
  const verified = await ib.verifyIntraBlockBody(deployModel.source, deployBody, headers);
  const { host } = feeHost({ subjectNullifiers: deployEffects[2].nullifiers });
  const err = await refusal(A, () => exec.replaySettledTransaction(host, deployModel.source, withContracts(2), encode,
    { intraBlock: { verified } }), 'WitnessNotProven');
  A.equal(err.tree, 'header');
  A.equal(err.reason, 'header-unbound');
  // control: the same body with C2's own N header as the settling header replays.
  const same = { ...withContracts(2), blockData: { header: headers.block.header } };
  const { host: host2 } = feeHost({ subjectNullifiers: deployEffects[2].nullifiers });
  let asked = 0;
  const counting = { ...deployModel.source, async getBlockData(b) { asked += 1; return deployModel.source.getBlockData(b); } };
  const outcome = await exec.replaySettledTransaction(host2, counting, same, encode, { intraBlock: { verified } });
  A.equal(outcome.verdict.reproduced, true, JSON.stringify(outcome.verdict.comparisons?.filter((c) => !c.matches)));
  A.equal(asked, 0, 'the parent header is C2\'s, not asked again');
});

// C2's answers are PROVEN (`provenBoundarySource`): a node whose block-N witness does not rebuild
// N's root is refused by the proof, as a block-level refusal of every k > 0, even though the leaf
// it names is the one C2 expects. A consistent lie (the arm above) is C2's to catch; this one the
// proof catches before C2 looks.
await arm('block pass: a C2 answer whose path does not rebuild N\'s root refuses every k > 0, unproven', async () => {
  const { client, fetched } = blockPassClient();
  const honest = client.getPublicDataWitness;
  client.getPublicDataWitness = async (b, slot) => {
    const w = await honest(b, slot);
    if (Number(b) !== N || w === undefined) return w;
    const els = w.siblingPath.toBufferArray().map((e) => Buffer.from(e));
    els[3][31] ^= 1;
    return { index: w.index, leafPreimage: w.leafPreimage, siblingPath: { toBufferArray: () => els } };
  };
  const pass = await runPass(client);
  A.equal(pass.block.boundary.status, 'inconsistent');
  A.equal(pass.block.boundary.refusalKind, 'replay-witness-not-proven');
  A.match(pass.block.boundary.detail, /public-data answer .* at block \d+ is not proven: its sibling path does not rebuild/);
  A.deepEqual(fetched, [h(0xa0)], 'only transaction 0 may reach its replay');
});

await arm('the controls are exported, and one with nothing to perturb is named, not counted', async () => {
  A.deepEqual([...ib.INTRA_BLOCK_CONTROLS], ['overlay-off', 'drop-predecessor', 'perturb', 'reorder', 'leak-own']);
  const err = await refusal(A, () => ib.perturbBodyForControls(body, 0, 'drop-predecessor'), 'IntraBlockControlNotApplicable');
  A.equal(err.kind, 'replay-intra-block-control-not-applicable');
  const index = await mod('replay/src/index.ts');
  for (const name of ['IntraBlockOverlayInconsistent', 'NoteHashReadUnanswerable', 'verifyIntraBlockBody',
    'checkBlockBoundaries', 'buildIntraBlockOverlay', 'replayBlockPass', 'fetchVerifiedIntraBlockBody']) {
    A.equal(typeof index[name], 'function', `${name} is not exported from the package entry`);
  }
});

done();
