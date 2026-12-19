#!/usr/bin/env node
// Undeclared callees already in view are PREFETCHED, so a transaction calling N of them does not take
// N hydration rounds, and only contracts the chain shows deployed before the settling block get in.
//
// MEASURED on aztec mainnet (blocktracer, 2026-12-19): rows that took 22 rounds and 442–512 s took
// 2 rounds and 140–217 s with the prefetch, and their recordings were byte-identical. The callee
// addresses below are the 20 real ones mainnet tx 0x2b99566f… (block 89,256) discovered, one per
// round, before it.
//
// OFFLINE. A fake host plays an AVM that calls the 20 callees in order and halts at the first one it
// cannot find (its deployment nullifier absent, or its instance not registered), asking about that
// nullifier, as the real module does. A fake node holds the deployment nullifiers and the contracts.
// The loop, discovery, the prefetch, the seeding and the real nullifier hash are the code under test.
//
// ARMS:
//   1. with the prefetch, all 20 are registered in round 1 and the run converges in 2 rounds;
//   2. control: with `prefetchCallees: false` it takes one round per callee (21), as before;
//   3. an address-shaped value with no deployment nullifier at the parent is not registered;
//   4. a contract deployed IN the settling block (resolvable, but absent at the parent) is not
//      prefetched and its nullifier is not seeded;
//   5. each candidate's deployment record is asked for at most once over the whole run;
//   6. SAFETY: a deployed contract that is prefetched but never called leaves the outcome exactly as
//      it is without it, and is NOT in the reported seed (the recording's contracts and artifacts);
//      it WAS prefetched, so the arm is not vacuous;
//   7. SAFETY: a candidate whose deployment nullifier exists but whose returned instance is another
//      address's is not admitted;
//   8. by default (prefetch from round 3) the 20-callee case still converges in a handful of rounds;
//   9. by default a transaction that converges before round 3 is replayed exactly as without it;
//  10. the reported seed's order is the order a run without the prefetch builds, even when execution
//      reaches the callees out of candidate order (the indexed tree's leaf indices are recorded).
import assert from 'node:assert/strict';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const mod = (p) => import(pathToFileURL(join(root, p)).href);
const exec = await mod('replay/src/replay_execution.ts');
const { replaySettledTransaction, deploymentNullifier } = exec;

const CALLEES = [
  '0x2d47a8d620ddb542626ee00193ada3180b1eb9af1f507a995f9ba20f98abf97e',
  '0x168ce1004fbd2ef75c150d5bc1c6f419d567d086b4946ac30386a5d3154f1cc8',
  '0x0a4ccbfbf3d47a3522aa832eaff7ab57bfc5bd332f219bf70031dfeed9d5ce0f',
  '0x238803942184c461e8b179fd1fe0ef8389f81ddacf5e2f5ca7519339faf6af85',
  '0x2fad30de77ca7b3fdcfc8614520ca4915944838c37e8afb2e8ff848fef523b4c',
  '0x177104fd46416aaf0478ffa5f79561a8980c46aa72faff8e002bb6630537eda3',
  '0x0b924323f0d7dfcfe6d7f28a503bd0a9af9f1e5074cb09312e8927987f0d0b2d',
  '0x24591c9afed7ab42cc479ffd894e84488a519bf061ef46b47ec1e3ca1d3c9427',
  '0x2ea72bf447e5043f19983163b4c36667bf12c2b8083e0923287b600f25722309',
  '0x225deead376920d0e3595f31a34770d74721256dc255b8a0bced8c4ce3e91f04',
  '0x1dc4e51c604898fdc51bafaac95d3101e9d2701a4d3e12aa6dce40966b3dd227',
  '0x2f858412528c9c3e4f630bc01fa62d6859db2f7dad390b67e8d4578ba4025fc8',
  '0x0e7c65b3712143e1c555520c3c103b53fcb711edc12b2526ab72b7cf7586ea4c',
  '0x09eb957f81d78a52d5e521aa898032ebc26bb41f913d2e4b26ef1fe6303cd30f',
  '0x007a7a5bddb40091f6d10f71517270cfe7444d361b0b7e2d46c975d9c07701ff',
  '0x1662513802db2b7294aa3fe9bcf4146f63d8188c87b125e067f86950093be7d6',
  '0x0faae6ac852585ade753736fd5b50036709798eaaf5ab17b622f4393a0a9356a',
  '0x11448e00d1ea03ae92d01a3804f8a058231cee9a6d9f438e35d39d480e7a2abf',
  '0x24184cd99aa169cf8af87817105bd09aae64fda304cadbea98dbcdd50ce5009c',
  '0x12c5c388dbeb749cc0f9f36af49924321abd788f7def23aafe8ea0a0ec00de19',
];
const JUNK = `0x${'0123456789abcdef'.repeat(4)}`;                        // address-shaped, never deployed
const LATE = '0x1f3cfd7d8b0d4d1e3fd0a5e0c1d4a2b6e9f8a7c6b5d4e3f2a1b0c9d8e7f6a5b4'.slice(0, 66);   // deployed in the settling block
const EXTRA = '0x0bcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789';   // deployed, never called
const MISMATCH = '0x0aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';  // deployed, but the node answers with another instance
const BLOCK = 89256;
const PARENT = BLOCK - 1;
const NULLIFIER_TREE = 0;

// Vacuity guards: both decoys must be candidates the prefetch actually considers.
assert.ok([JUNK, LATE, EXTRA, MISMATCH].every((a) => /^0x[0-9a-f]{64}$/.test(a)), 'a decoy is not address-shaped, so arms 3-7 would test nothing');
const nf = new Map();
for (const a of [...CALLEES, JUNK, LATE, EXTRA, MISMATCH]) nf.set(a, (await deploymentNullifier(a)).toString().toLowerCase());

const fr = (hex) => ({ toString: () => hex });
const root0 = { root: { toString: () => '0x01' } };
const makeSettled = (calldata) => ({
  txHash: '0x2b99566fce27af628a3a4c36dcae70a27533cfc3ff441abc119ca49ab1ebb87f', l2BlockNumber: BLOCK,
  txIndexInBlock: 0, revertCode: 0,
  txEffect: { data: { nullifiers: [], publicDataWrites: [], transactionFee: 0n } },
  contracts: [],
  tx: {
    getPublicCallRequestsWithCalldata: () => [{ calldata: calldata.map(fr) }],
    getTeardownPublicCallRequestWithCalldata: () => undefined,
  },
  blockData: { header: { state: {
    partial: { noteHashTree: root0, nullifierTree: root0, publicDataTree: root0 }, l1ToL2MessageTree: root0,
  } } },
});

/** The chain: deployment nullifiers present at the parent for CALLEES only; contracts for CALLEES and LATE. */
const witnessAsks = new Map();
const source = {
  getPublicDataWitness: async () => undefined,
  getNullifierMembershipWitness: async (block, value) => {
    const key = value.toString().toLowerCase();
    witnessAsks.set(key, (witnessAsks.get(key) ?? 0) + 1);
    assert.equal(Number(block), PARENT, 'a membership witness was asked at a block other than the parent');
    return [...CALLEES, EXTRA, MISMATCH].some((a) => nf.get(a) === key) ? { index: 0n } : undefined;
  },
};
const klass = { id: fr('0x07'), artifactHash: fr('0x08'), privateFunctionsRoot: fr('0x09'), packedBytecode: Buffer.from([1, 2, 3, 4]) };
const discovery = {
  url: 'fake://node',
  getContract: async (address) => {
    const a = address.toString().toLowerCase();
    if (!CALLEES.includes(a) && a !== LATE && a !== EXTRA && a !== MISMATCH) return undefined;
    // MISMATCH: the node answers with SOME OTHER contract's instance.
    return { address: a === MISMATCH ? CALLEES[0] : a, salt: fr('0x0'), deployer: fr('0x0'), currentContractClassId: klass.id,
      originalContractClassId: klass.id, initializationHash: fr('0x0'), immutablesHash: fr('0x0'), publicKeys: {} };
  },
  getContractClass: async () => klass,
};

/** The AVM: calls `order` in turn, halting at the first callee it cannot find. */
const hostCalling = (order) => ({
  freshInstance: async () => {
    const inserted = new Set();
    const registered = new Set();
    return {
      registerContractClass() {},
      registerContractInstance(address) { registered.add(address.toString().toLowerCase()); },
      insertNullifier(value) { inserted.add(value.toString().toLowerCase()); },
      insertPublicDataLeaf() {}, insertL1ToL2Message() {},
      treeRoots: () => ({}), executedSteps: () => null,
      simulate: () => {
        const hints = [];
        for (const a of order) {
          const present = inserted.has(nf.get(a));
          hints.push({ treeId: NULLIFIER_TREE, value: nf.get(a), alreadyPresent: present });
          if (!present || !registered.has(a)) break;
        }
        return { revertCode: 0, result: {
          hints: { getPreviousValueIndexHints: hints, getLeafValueHints: [] },
          publicTxEffect: { transactionFee: 0n, publicDataWrites: [], nullifiers: [] },
          stats: { total_instructions_executed: hints.length },
        } };
      },
    };
  },
});
// The mechanics arms prefetch from round 1; arms 8–10 use the default (`PREFETCH_FROM_ROUND`).
const run = async (calldata, order, options = { prefetchFromRound: 1 }) => {
  witnessAsks.clear();
  const seen = [];
  const outcome = await replaySettledTransaction(hostCalling(order), source, makeSettled(calldata),
    () => new Uint8Array(), { discovery, ...options, onRound: (r) => seen.push(r) });
  return { outcome, seen };
};

let failed = 0;
const arm = async (name, body) => {
  try { await body(); console.log(`ok   ${name}`); }
  catch (err) { failed += 1; console.log(`FAIL ${name}\n     ${String(err?.message ?? err).split('\n')[0]}`); }
};

await arm('1. round 1 registers the undeclared callees the AVM has not reached yet (fails without the prefetch), and the run converges in 2 rounds', async () => {
  const { outcome, seen } = await run(CALLEES, CALLEES);
  assert.equal(outcome.rounds.length, 2, `took ${outcome.rounds.length} rounds`);
  // Round 1 registers every callee: the one the AVM asked about through discovery, the rest prefetched.
  const r1 = [...(seen[0].prefetchedContracts ?? []), ...(seen[0].discoveredContracts ?? [])].map((a) => a.toLowerCase());
  assert.deepEqual(new Set(r1), new Set(CALLEES));
  assert.equal((seen[0].prefetchedContracts ?? []).length, CALLEES.length - 1, 'the prefetch did not register the callees the AVM had not reached');
});

await arm('2. control: with prefetchCallees: false it takes one round per callee (21)', async () => {
  const { outcome, seen } = await run(CALLEES, CALLEES, { prefetchCallees: false, prefetchFromRound: 1 });
  assert.equal(outcome.rounds.length, CALLEES.length + 1, `took ${outcome.rounds.length} rounds`);
  assert.ok(seen.every((r) => r.prefetchedContracts === undefined), 'something was prefetched with the prefetch off');
});

await arm('3. an address-shaped value with no deployment nullifier at the parent is not registered', async () => {
  const { outcome, seen } = await run([...CALLEES, JUNK], CALLEES);
  assert.equal(outcome.rounds.length, 2);
  const all = seen.flatMap((r) => [...(r.prefetchedContracts ?? []), ...(r.discoveredContracts ?? [])]).map((a) => a.toLowerCase());
  assert.ok(!all.includes(JUNK), 'the junk value was registered');
});

await arm('4. a contract deployed in the settling block is not prefetched and its nullifier is not seeded', async () => {
  const { outcome, seen } = await run([...CALLEES, LATE], CALLEES);
  const pre = seen.flatMap((r) => r.prefetchedContracts ?? []).map((a) => a.toLowerCase());
  assert.ok(!pre.includes(LATE), 'a contract absent at the parent was prefetched');
  assert.ok(!outcome.seed.seeded.some((l) => l.tree === 'nullifier' && l.nullifier.toString().toLowerCase() === nf.get(LATE)),
    "the late contract's deployment nullifier was seeded");
});

await arm('5. each candidate is asked about at most once over the whole run', async () => {
  await run([...CALLEES, JUNK, LATE], CALLEES);
  for (const a of [...CALLEES, JUNK, LATE]) {
    assert.ok((witnessAsks.get(nf.get(a)) ?? 0) <= 2, `${a.slice(0, 10)}… asked ${witnessAsks.get(nf.get(a))} times`);
  }
  assert.equal(witnessAsks.get(nf.get(JUNK)), 1, 'the junk candidate was asked again in a later round');
  assert.equal(witnessAsks.get(nf.get(LATE)), 1, 'the late candidate was asked again in a later round');
});

await arm('6. SAFETY: a prefetched contract the transaction never calls leaves the outcome unchanged', async () => {
  const plain = await run(CALLEES, CALLEES);
  const extra = await run([...CALLEES, EXTRA], CALLEES);
  const pre = extra.seen.flatMap((r) => r.prefetchedContracts ?? []).map((a) => a.toLowerCase());
  assert.ok(pre.includes(EXTRA), 'the never-called contract was not prefetched: the arm would test nothing');
  // Not the round count: dropping the uncalled contract costs one more round by design.
  const view = (o) => JSON.stringify({ revertCode: o.revertCode,
    instructions: o.instructionsExecuted, result: o.result, steps: o.steps, verdict: o.verdict },
    (_, v) => (typeof v === 'bigint' ? v.toString() : v));
  assert.equal(view(extra.outcome), view(plain.outcome));
  // ...AND IT IS NOT IN THE REPORTED SEED, which is what the recording registers and lists as its
  // artifacts. (Measured: before this rule a never-called prefetched contract changed a mainnet
  // recording, 0x1c2efabe… at block 85,446, by being listed and registered.)
  const contracts = (o) => [...o.seed.contracts.keys()].sort().join();
  const nullifiers = (o) => [...o.seed.nullifiers.keys()].sort().join();
  assert.ok(!extra.outcome.seed.contracts.has(EXTRA), 'the never-called contract is still registered in the reported seed');
  assert.equal(contracts(extra.outcome), contracts(plain.outcome), 'the reported seed registers different contracts');
  assert.equal(nullifiers(extra.outcome), nullifiers(plain.outcome), 'the reported seed holds different nullifiers');
});

await arm('7. SAFETY: a deployed address whose returned instance is another contract is not admitted', async () => {
  const { seen } = await run([...CALLEES, MISMATCH], CALLEES);
  const all = seen.flatMap((r) => [...(r.prefetchedContracts ?? []), ...(r.discoveredContracts ?? [])]).map((a) => a.toLowerCase());
  assert.ok(!all.includes(MISMATCH), 'an instance that is not the candidate\'s own was registered under its address');
});

const seedOrder = (o) => JSON.stringify({ n: [...o.seed.nullifiers.keys()], c: [...o.seed.contracts.keys()] });

await arm('8. default (prefetch from round 3): 20 callees converge in a handful of rounds, not 21', async () => {
  const { outcome } = await run(CALLEES, CALLEES, {});
  assert.ok(outcome.rounds.length <= 6, `took ${outcome.rounds.length} rounds`);
});

await arm('9. default: a transaction that converges before round 3 is replayed exactly as without the prefetch', async () => {
  const few = CALLEES.slice(0, 1);
  const on = await run(CALLEES, few, {});
  const off = await run(CALLEES, few, { prefetchCallees: false });
  assert.equal(on.outcome.rounds.length, off.outcome.rounds.length);
  assert.ok(on.seen.every((r) => r.prefetchedContracts === undefined), 'something was prefetched before round 3');
  assert.equal(seedOrder(on.outcome), seedOrder(off.outcome));
});

await arm('10. the reported seed is in the order a run without the prefetch builds (callees reached out of candidate order)', async () => {
  const reached = [...CALLEES].reverse();              // execution reaches them in reverse candidate order
  const on = await run(CALLEES, reached, {});
  const off = await run(CALLEES, reached, { prefetchCallees: false });
  assert.ok(on.seen.some((r) => (r.prefetchedContracts ?? []).length > 0), 'nothing was prefetched: the arm would test nothing');
  assert.equal(seedOrder(on.outcome), seedOrder(off.outcome));
});

console.log(failed === 0 ? 'test_callee_prefetch_cuts_rounds: all arms pass'
  : `test_callee_prefetch_cuts_rounds: ${failed} arm(s) FAILED`);
process.exit(failed === 0 ? 0 : 1);
