#!/usr/bin/env node
// The hydration loop's bound must let a run that is STILL CONVERGING finish, and must still refuse
// a run that never converges, by name.
//
// MEASURED on aztec mainnet (blocktracer, 2026-12-19): rows refused as HydrationDidNotConverge
// converged in exactly 22 rounds once the bound was raised, each round adding one new leaf and one
// new callee. Under DEFAULT_MAX_ROUNDS = 12 every one of them was refused while still progressing.
//
// OFFLINE. A fake host plays the module back: each fresh instance reports one more nullifier read
// than it was seeded with, until it has been given NEEDED of them, and then reports only reads it
// already holds (converged). The loop, the seeding path and the refusal are the real code.
//
// ARMS:
//   1. a run that needs 22 rounds converges under DEFAULT_MAX_ROUNDS and is reported (an outcome,
//      22 rounds, the last one adding nothing);
//   2. control: the SAME run under the old bound of 12 is refused as HydrationDidNotConverge after
//      12 rounds, still adding one leaf per round. This is the arm that fails without the change;
//   3. safety: a run that NEVER converges is refused BY NAME at exactly DEFAULT_MAX_ROUNDS, not
//      reported;
//   4. the bound is at least the deepest measured run (29), so arm 1's 22 is not a lucky margin.
import assert from 'node:assert/strict';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const mod = (p) => import(pathToFileURL(join(root, p)).href);
const exec = await mod('replay/src/replay_execution.ts');
const { replaySettledTransaction, DEFAULT_MAX_ROUNDS } = exec;

const NULLIFIER_TREE = 0;
const nullifier = (k) => `0x${(k + 1).toString(16).padStart(64, '0')}`;
// Every nullifier the run asks for is present on chain at the parent, so each one is seeded. The
// stand-in's answers carry real proofs (verification/_provable_state.mjs), as the replay requires.
const { provableSource } = await import(pathToFileURL(join(root, 'verification/_provable_state.mjs')).href);
const source = await provableSource({ nullifiers: Array.from({ length: 80 }, (_, k) => nullifier(k)) });
const settled = {
  txHash: '0x2b99566fce27af628a3a4c36dcae70a27533cfc3ff441abc119ca49ab1ebb87f', l2BlockNumber: 89256,
  txIndexInBlock: 0, revertCode: 0,
  txEffect: { data: { nullifiers: [], publicDataWrites: [], transactionFee: 0n } },
  publicHalf: { present: true, enqueuedCalls: 1, hasTeardown: false, reason: 'a synthetic public call.' },
  contracts: [],
  blockData: { header: source.headerAt(89256) },
};
/** A module that, given `held` seeded nullifiers, reads one more — until it has `needed`. */
const hostNeeding = (needed) => ({
  freshInstance: async () => {
    let held = 0;
    return {
      registerContractClass() {}, registerContractInstance() {},
      insertNullifier() { held += 1; }, insertPublicDataLeaf() {},
      treeRoots: () => ({}),
      executedSteps: () => null,
      simulate: () => {
        const reads = Math.min(held + 1, needed);
        return {
          revertCode: 0,
          result: {
            hints: {
              getPreviousValueIndexHints: Array.from({ length: reads }, (_, k) =>
                ({ treeId: NULLIFIER_TREE, value: nullifier(k), alreadyPresent: k < held })),
              getLeafValueHints: [],
            },
            publicTxEffect: { transactionFee: 0n, publicDataWrites: [], nullifiers: [] },
            stats: { total_instructions_executed: 1000 + held },
          },
        };
      },
    };
  },
});
const encode = () => new Uint8Array();

let failed = 0;
const arm = async (name, body) => {
  try { await body(); console.log(`ok   ${name}`); }
  catch (err) { failed += 1; console.log(`FAIL ${name}\n     ${String(err?.message ?? err).split('\n')[0]}`); }
};
const attempt = async (host, options) => {
  try { return { outcome: await replaySettledTransaction(host, source, settled, encode, options) }; }
  catch (thrown) { return { thrown }; }
};

await arm('1. a run that needs 22 rounds converges under DEFAULT_MAX_ROUNDS and is reported', async () => {
  const { outcome, thrown } = await attempt(hostNeeding(21));
  assert.equal(thrown, undefined, `refused: ${thrown?.name}: ${thrown?.message}`);
  assert.equal(outcome.rounds.length, 22);
  assert.equal(outcome.rounds.at(-1).added, 0, 'the last round must be the one that added nothing');
  assert.ok(outcome.rounds.slice(1, -1).every((r) => r.added === 1), 'every middle round adds one leaf');
});

await arm('2. control: the same run under the old bound of 12 is refused while still converging', async () => {
  const { outcome, thrown } = await attempt(hostNeeding(21), { maxRounds: 12 });
  assert.equal(outcome, undefined, 'the old bound reported an outcome');
  assert.equal(thrown?.name, 'HydrationDidNotConverge', `threw ${thrown?.name}`);
  assert.equal(thrown.kind, 'replay-hydration-did-not-converge');
  assert.equal(thrown.rounds, 12);
  assert.equal(thrown.lastAdded, 1, 'it was still adding a leaf when the bound stopped it');
});

await arm('3. safety: a run that never converges is refused by name at exactly DEFAULT_MAX_ROUNDS', async () => {
  const { outcome, thrown } = await attempt(hostNeeding(Number.MAX_SAFE_INTEGER));
  assert.equal(outcome, undefined, 'a non-converging run was REPORTED');
  assert.equal(thrown?.name, 'HydrationDidNotConverge', `threw ${thrown?.name}`);
  assert.equal(thrown.rounds, DEFAULT_MAX_ROUNDS);
  assert.equal(thrown.lastAdded, 1);
});

await arm('4. the bound is at least the deepest measured mainnet run (29 rounds)', async () => {
  assert.ok(Number.isInteger(DEFAULT_MAX_ROUNDS) && DEFAULT_MAX_ROUNDS >= 29, `DEFAULT_MAX_ROUNDS is ${DEFAULT_MAX_ROUNDS}`);
});

console.log(failed === 0 ? 'test_hydration_bound_lets_a_long_run_converge: all arms pass'
  : `test_hydration_bound_lets_a_long_run_converge: ${failed} arm(s) FAILED`);
process.exit(failed === 0 ? 0 : 1);
