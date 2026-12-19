#!/usr/bin/env node
// verify_deploy_and_call_row_is_separate — L6 implementation finding 5's added requirement: "every
// subject whose own nullifiers include deploymentNullifier of a contract it calls is reported in
// its own row, replayed or refused by name, never folded into the totals".
//
// Spec: codetracer-pm milestones/Aztec-Live-Chain-Replay.milestones.org, L6 ▸ the intra-block
// prestate (finding 5) and ▸ "The heavy real-chain run"; v3 plan item 4.
//
// TWO HALVES:
//   * THE TAG (`range.ts`'s `replayBlockPass`): a row whose transaction's own nullifiers include
//     `deploymentNullifier(c)` for a contract c it calls carries `deployAndCall.contracts = [c]`; a
//     row whose body was read and that deploys nothing it calls carries `contracts: []`; a row
//     refused before its body was read carries no `deployAndCall` at all (it cannot be classified).
//   * THE ROW (`_intra_block_live_assert.mjs`): per chain, those subjects are listed in their own
//     row with their outcome, and are in neither the outcome tally nor the reproduced rates; a
//     subject in that row with an outcome other than replayed or refused-by-name is a FAIL.
//
// MOCKS, JUSTIFIED: the hand-built block and its node model (`_intra_block_fixtures.mjs`, justified
// there); a stub client whose `fetchSettledTx` answers upstream's own `mockTx` bodies (real `Tx`
// objects with public calls, the only way to name a called contract without a node) and whose
// `fetchSettledTxEffect` throws a marker after the body was read. The tag is computed by the real
// pass from the real `deploymentNullifier`. The assertion half runs the real assert script over
// report files written here, the shape `replay_block.mjs --json` writes.
//
// ARMS
//   1. A deploy-and-call subject is tagged with the contract; its neighbours are tagged empty.
//   2. CONTROL: the same block without the deployment nullifier tags nobody.
//   3. A row refused before its body was read (failed C2 at k > 0; 3b, a body the node did not
//      serve) carries no tag.
//   4. The assert lists deploy-and-call subjects in their own row, with outcome, and excludes them
//      from the tally and the rates; the history NOT COVERED line is gone.
//   5. A deploy-and-call subject whose outcome is neither replayed nor a named refusal is a FAIL.
//
// OFFLINE. Every arm has a timeout; the summary counts every assertion.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  N, blockEffects, boundaryStates, chainModel, encode, feeHost, h, harness, mod, root,
} from './_intra_block_fixtures.mjs';

const { A, arm, done } = harness('verify_deploy_and_call_row_is_separate', { timeoutMs: 60000 });
const range = await mod('replay/src/range.ts');
const exec = await mod('replay/src/replay_execution.ts');
const store = await mod('replay/tools/body_store.mjs');
const dep = (p) => import(pathToFileURL(join(root, 'replay/node_modules/@aztec-labs', p)).href);
const { mockTx } = await dep('stdlib/dest/tests/mocks.js');
await store.initializeReplayCrypto();

const txs = [];
for (let seed = 11; seed <= 14; seed += 1) txs.push(await mockTx(seed));
const hashOf = (tx) => tx.txHash.toString().toLowerCase();
const calleeOf = (tx) => tx.getPublicCallRequestsWithCalldata()[0].request.contractAddress.toString().toLowerCase();
const K = 2;
const deployed = calleeOf(txs[K]);
const dn = (await exec.deploymentNullifier(deployed)).toString().toLowerCase();

/** The block; when `deploys`, transaction K's own nullifiers include its callee's deployment. */
function block({ deploys }) {
  const effects = blockEffects().map((e, i) => ({ ...e, txHash: hashOf(txs[i]) }));
  if (deploys) effects[K] = { ...effects[K], nullifiers: [...effects[K].nullifiers, dn] };
  return effects;
}

async function pass(effects, perturb, { unserved = new Set() } = {}) {
  const { source } = chainModel(effects, perturb);
  const byHash = new Map(txs.filter((tx) => !unserved.has(hashOf(tx))).map((tx) => [hashOf(tx), tx]));
  const client = {
    ...source,
    url: 'fake://deploy-and-call',
    async getBlockData(b) {
      if (Number(b) !== N - 1) throw new Error(`stub: getBlockData(${b})`);
      return { header: { state: boundaryStates(effects).parentState } };
    },
    async fetchSettledTx(txHash) {
      const tx = byHash.get(txHash.toString().toLowerCase());
      if (tx === undefined) throw Object.assign(new Error('fake: no body'), { kind: 'fake-no-body' });
      return tx;
    },
    async fetchSettledTxEffect() {
      throw Object.assign(new Error('fake: body read, replay reached'), { kind: 'fake-replay-reached' });
    },
  };
  return range.replayBlockPass(client, feeHost().host, client, encode,
    { blockNumber: N, effects, blockState: boundaryStates(effects).blockState });
}

await arm('1. the deploy-and-call subject is tagged with its contract; its neighbours are tagged empty', async () => {
  const p = await pass(block({ deploys: true }));
  A.equal(p.block.boundary.status, 'consistent');
  A.deepEqual(p.outcomes.map((o) => o.refusalKind), [0, 1, 2, 3].map(() => 'fake-replay-reached'));
  A.deepEqual(p.outcomes[K].deployAndCall, { contracts: [deployed] });
  for (const i of [0, 1, 3]) A.deepEqual(p.outcomes[i].deployAndCall, { contracts: [] }, `row ${i}`);
});

await arm('2. CONTROL: without the deployment nullifier nobody is tagged', async () => {
  const p = await pass(block({ deploys: false }));
  A.deepEqual(p.outcomes.map((o) => o.deployAndCall), [0, 1, 2, 3].map(() => ({ contracts: [] })));
});

await arm('3. a row refused before its body was read (C2 red at k > 0) carries no tag', async () => {
  const effects = block({ deploys: true });
  const p = await pass(effects, ({ parent, block: b }) => { b.nullifiers.delete(h(0x11)); return { parent, block: b }; });
  A.equal(p.block.boundary.status, 'inconsistent');
  A.equal(p.outcomes[K].refusalKind, 'replay-intra-block-overlay-inconsistent');
  A.equal(p.outcomes[K].deployAndCall, undefined, 'a refusal before the body cannot classify the subject');
  A.deepEqual(p.outcomes[0].deployAndCall, { contracts: [] }, 'transaction 0 still reads its body');
});

await arm('3b. a row whose body the node did not serve carries no tag either', async () => {
  const p = await pass(block({ deploys: true }), undefined, { unserved: new Set([hashOf(txs[K])]) });
  A.equal(p.outcomes[K].refusalKind, 'fake-no-body');
  A.equal(p.outcomes[K].deployAndCall, undefined, 'no body, no classification');
  A.deepEqual(p.outcomes[1].deployAndCall, { contracts: [] });
});

// ---- the assertion half -----------------------------------------------------------------------
const row = (k, kind, extra = {}) => ({
  kind, txHash: h(0xf00 + k), blockNumber: N, txIndexInBlock: k, publishedRevertCode: 0,
  replayedRevertCode: kind === 'replayed' ? 0 : undefined, reproduced: undefined, instructionsExecuted: 1,
  refusalKind: undefined, detail: '', elapsedMs: 1, deployAndCall: { contracts: [] }, ...extra,
});
function assertOver(rows) {
  const out = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'deploy-and-call-'));
  try {
    mkdirSync(join(out, 'aztec-testnet'));
    writeFileSync(join(out, 'aztec-testnet', `block-${N}.baseline.json`), JSON.stringify({
      url: 'fake', control: null, window: {},
      blocks: [{ blockNumber: N, block: { boundary: { status: 'consistent' } }, outcomes: rows }] }));
    return spawnSync(process.execPath, [join(root, 'verification/_intra_block_live_assert.mjs'), out, 'aztec-testnet'],
      { encoding: 'utf8', timeout: 20000 });
  } finally { rmSync(out, { recursive: true, force: true }); }
}
const C = '0x' + 'c'.repeat(64);

await arm('4. the assert reports deploy-and-call in its own row and keeps it out of the totals', async () => {
  const r = assertOver([
    row(0, 'replayed', { reproduced: true }),
    row(1, 'replayed', { reproduced: true }),
    row(2, 'replayed', { reproduced: false, deployAndCall: { contracts: [C] } }),
    row(3, 'failed', { refusalKind: 'some-named-refusal', deployAndCall: { contracts: [C] } }),
  ]);
  A.equal(r.status, 3, `${r.stdout}\n${r.stderr}`);
  A.match(r.stdout, /aztec-testnet deploy-and-call: 2 subject\(s\), in this row only, not in the totals/);
  A.match(r.stdout, new RegExp(`${N}:2 ${h(0xf02)} deploys and calls ${C}: divergent`));
  A.match(r.stdout, new RegExp(`${N}:3 ${h(0xf03)} deploys and calls ${C}: refused:some-named-refusal`));
  A.match(r.stdout, /aztec-testnet k>0: \{"reproduced":1\}/, 'the tally must not hold the deploy-and-call rows');
  A.match(r.stdout, /reproduced k=0 1\/1, k>0 1\/1/, 'nor the rates');
  A.match(r.stdout, /ok {3}aztec-testnet deploy-and-call: every subject replayed or refused by name/);
  A.match(r.stdout, /deploy-and-call: 0 row\(s\) refused before their body was read/);
  A.doesNotMatch(r.stdout, /NOT COVERED a history sample/, 'the history sample is covered now');
});

await arm('5. a deploy-and-call subject neither replayed nor refused by name is a FAIL', async () => {
  const r = assertOver([
    row(0, 'replayed', { reproduced: true }),
    row(1, 'no-public-half', { deployAndCall: { contracts: [C] } }),
    row(2, 'replayed', { reproduced: true, deployAndCall: undefined }),
  ]);
  A.equal(r.status, 1, r.stdout);
  A.match(r.stdout, /FAIL aztec-testnet deploy-and-call: every subject replayed or refused by name \(1 otherwise: 100:1=no-public-half\)/);
  A.match(r.stdout, /deploy-and-call: 1 row\(s\) refused before their body was read, not classifiable/);
});

done();
