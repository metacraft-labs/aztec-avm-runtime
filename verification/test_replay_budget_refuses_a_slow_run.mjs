#!/usr/bin/env node
// A replay that runs out of its WALL-CLOCK BUDGET is refused by name, ReplayBudgetExceeded, and
// reports no outcome; a replay that finishes inside it is reported exactly as before.
//
// WHY. DEFAULT_MAX_ROUNDS bounds rounds, not time: at 6–30 s a round (measured on aztec mainnet,
// 2026-12-19), 64 rounds is up to ~32 minutes, and a slow node makes a round longer still. The
// budget (`replay/src/replay_budget.ts`, default 1200 s) is the bound in time. Its default is
// justified by the slowest converging replay measured, 902 s.
//
// OFFLINE. The fake host from test_hydration_bound_lets_a_long_run_converge plays the module back
// (each fresh instance reads one more nullifier than it was seeded with, until it has NEEDED), and
// a FAKE CLOCK makes time deterministic: creating an instance costs ROUND_MS, and answering a
// witness query costs whatever the arm says. The loop, the checkpoints and the refusal are the
// real code.
//
// ARMS:
//   1. a run that needs 22 rounds, with a budget that runs out during round 5, is refused as
//      ReplayBudgetExceeded and reports NO outcome;
//   2. control: the SAME run under the default budget converges in 22 rounds and is reported;
//   3. the overrun past the budget is at most one round (simulate() cannot be interrupted);
//   4. a slow NODE, not a slow module, is caught by the checkpoint after the round's queries;
//   5. one budget passed to two replays bounds them together;
//   6. with no budget given, the default still applies (a run that never converges, at 100 s a
//      round, is refused for TIME before it reaches DEFAULT_MAX_ROUNDS);
//   7. the default is 1200 s, at least the slowest measured converging replay (902 s), and tighter
//      than the round bound's worst case (64 rounds x 30 s);
//   8. a budget that is not a positive whole number is refused, at the CLI and in the library.
import assert from 'node:assert/strict';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const mod = (p) => import(pathToFileURL(join(root, p)).href);
const exec = await mod('replay/src/replay_execution.ts');
const budgetMod = await mod('replay/src/replay_budget.ts');
const { replaySettledTransaction, DEFAULT_MAX_ROUNDS } = exec;
const { DEFAULT_REPLAY_BUDGET_MS, DEEPEST_MEASURED_REPLAY_MS, startReplayBudget, parseBudgetSeconds } = budgetMod;

const ROUND_MS = 30_000;
let clock = 0;
const fakeClock = { now: () => clock, cpuNowMs: () => null };

const NULLIFIER_TREE = 0;
const nullifier = (k) => `0x${(k + 1).toString(16).padStart(64, '0')}`;
const root0 = { root: { toString: () => '0x01' } };
const settled = {
  txHash: '0x2b99566fce27af628a3a4c36dcae70a27533cfc3ff441abc119ca49ab1ebb87f', l2BlockNumber: 89256,
  txIndexInBlock: 0, revertCode: 0,
  txEffect: { data: { nullifiers: [], publicDataWrites: [], transactionFee: 0n } },
  contracts: [],
  blockData: { header: { state: {
    partial: { noteHashTree: root0, nullifierTree: root0, publicDataTree: root0 },
    l1ToL2MessageTree: root0,
  } } },
};
/** Every nullifier the run asks for is present at the parent; each answer costs `queryMs`. */
const sourceTaking = (queryMs) => ({
  getPublicDataWitness: async () => undefined,
  getNullifierMembershipWitness: async () => { clock += queryMs; return { index: 0n }; },
});
/** A module that, given `held` seeded nullifiers, reads one more until it has `needed`. Creating
 *  an instance costs `roundMs` of the fake clock: a fresh instance plus its simulation. */
const hostNeeding = (needed, roundMs = ROUND_MS) => ({
  freshInstance: async () => {
    clock += roundMs;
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
  clock = 0;
  try { await body(); console.log(`ok   ${name}`); }
  catch (err) { failed += 1; console.log(`FAIL ${name}\n     ${String(err?.message ?? err).split('\n')[0]}`); }
};
const attempt = async (host, source, options) => {
  try { return { outcome: await replaySettledTransaction(host, source, settled, encode, options) }; }
  catch (thrown) { return { thrown }; }
};
const refusedForTime = (r) => {
  assert.equal(r.outcome, undefined, 'a run stopped by the budget REPORTED an outcome');
  assert.equal(r.thrown?.name, 'ReplayBudgetExceeded', `threw ${r.thrown?.name}: ${r.thrown?.message}`);
  assert.equal(r.thrown.kind, 'replay-budget-exceeded');
  assert.equal(r.thrown.txHash, settled.txHash);
  assert.match(r.thrown.message, /not replayed within the time budget/);
  return r.thrown;
};

await arm('1. a 22-round run whose budget runs out in round 5 is refused by name, with no outcome', async () => {
  const budget = startReplayBudget(140_000, fakeClock);
  const t = refusedForTime(await attempt(hostNeeding(21), sourceTaking(0), { budget }));
  assert.equal(t.budgetMs, 140_000);
  assert.ok(t.elapsedMs >= t.budgetMs, `elapsed ${t.elapsedMs} < budget ${t.budgetMs}`);
  assert.equal(t.rounds, 4, `${t.rounds} rounds completed (expected 4: round 5 took it over)`);
  assert.match(t.phase, /round 5/);
});

await arm('2. control: the same run under the default budget converges in 22 rounds and is reported', async () => {
  const budget = startReplayBudget(DEFAULT_REPLAY_BUDGET_MS, fakeClock);
  const { outcome, thrown } = await attempt(hostNeeding(21), sourceTaking(0), { budget });
  assert.equal(thrown, undefined, `refused: ${thrown?.name}: ${thrown?.message}`);
  assert.equal(outcome.rounds.length, 22);
  assert.equal(clock, 22 * ROUND_MS, 'the fake clock did not advance as the arm assumes');
});

await arm('3. the overrun past the budget is at most one round', async () => {
  for (const budgetMs of [1, 29_999, 30_000, 30_001, 140_000, 150_000, 599_999]) {
    clock = 0;
    const budget = startReplayBudget(budgetMs, fakeClock);
    const t = refusedForTime(await attempt(hostNeeding(21), sourceTaking(0), { budget }));
    assert.ok(t.elapsedMs - budgetMs <= ROUND_MS,
      `budget ${budgetMs}: overran by ${t.elapsedMs - budgetMs} ms, more than one round (${ROUND_MS})`);
  }
});

await arm('4. a slow node is caught by the checkpoint after the round\'s queries', async () => {
  // Instances are nearly free; each witness answer takes 60 s. Only the third checkpoint sees it.
  const budget = startReplayBudget(100_000, fakeClock);
  const t = refusedForTime(await attempt(hostNeeding(21, 1), sourceTaking(60_000), { budget }));
  assert.match(t.phase, /after answering the queries/);
});

await arm('5. one budget passed to two replays bounds them together', async () => {
  const budget = startReplayBudget(700_000, fakeClock);
  const first = await attempt(hostNeeding(21), sourceTaking(0), { budget });
  assert.equal(first.thrown, undefined, `the first replay was refused: ${first.thrown?.message}`);
  assert.equal(clock, 660_000);
  const t = refusedForTime(await attempt(hostNeeding(21), sourceTaking(0), { budget }));
  assert.ok(t.rounds <= 1, `the second replay ran ${t.rounds} rounds on a budget already spent`);
});

await arm('6. with no budget given, the default still bounds a run that never converges', async () => {
  // The default reads performance.now(); drive it from the fake clock for this arm only.
  const real = performance.now;
  performance.now = () => clock;
  try {
    const t = refusedForTime(await attempt(hostNeeding(Number.MAX_SAFE_INTEGER, 100_000), sourceTaking(0), {}));
    assert.equal(t.budgetMs, DEFAULT_REPLAY_BUDGET_MS);
    assert.ok(t.rounds < DEFAULT_MAX_ROUNDS, `${t.rounds} rounds: the round bound, not the budget, stopped it`);
  } finally {
    performance.now = real;
  }
});

await arm('7. the default is 1200 s, covers the slowest measured replay, and binds before the round bound', async () => {
  assert.equal(DEFAULT_REPLAY_BUDGET_MS, 1_200_000);
  assert.equal(DEEPEST_MEASURED_REPLAY_MS, 902_000);
  assert.ok(DEFAULT_REPLAY_BUDGET_MS >= DEEPEST_MEASURED_REPLAY_MS);
  assert.ok(DEFAULT_REPLAY_BUDGET_MS < DEFAULT_MAX_ROUNDS * ROUND_MS,
    'the budget is no tighter than 64 rounds at 30 s, so it bounds nothing the round bound does not');
});

await arm('8. a budget that is not a positive whole number is refused', async () => {
  assert.equal(parseBudgetSeconds(undefined), 1_200_000);
  assert.equal(parseBudgetSeconds('300'), 300_000);
  for (const bad of ['0', '-1', '1.5', 'abc', '', ' 60', '1e3', '9007199254740993']) {
    assert.throws(() => parseBudgetSeconds(bad), RangeError, `--budget-s '${bad}' was accepted`);
  }
  for (const bad of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => startReplayBudget(bad, fakeClock), RangeError, `budget ${bad} was accepted`);
  }
});

console.log(failed === 0 ? 'test_replay_budget_refuses_a_slow_run: all arms pass'
  : `test_replay_budget_refuses_a_slow_run: ${failed} arm(s) FAILED`);
process.exit(failed === 0 ? 0 : 1);
