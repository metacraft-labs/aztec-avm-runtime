#!/usr/bin/env node
// A contract class's bytecode commitment is computed ONCE per replay, not once per hydration round.
//
// `applySeed` registers every contract class on every fresh instance, and each registration
// carried a freshly computed `publicBytecodeCommitment` (Poseidon2 over the whole packed
// bytecode). MEASURED on aztec mainnet tx 0x2b99566f… (blocktracer, 2026-12-19, 22 rounds): the
// seeding step grew from 0.3 s with 2 contracts to 10.3 s with 9, every round, for a value that
// depends only on the bytes.
//
// OFFLINE. The memo is tested directly with a counting compute, and the loop through a fake host,
// with the real `computePublicBytecodeCommitment` behind it.
//
// ARMS:
//   1. one buffer asked for twice is computed once, and both answers are the same commitment;
//   2. control: a DIFFERENT buffer with identical bytes is computed again (keyed on the object,
//      never on content: nothing can answer for bytes it was not given);
//   3. a computation that failed is not remembered: the next ask computes again;
//   4. through the real loop: a 22-round replay registers the SAME commitment object for its
//      contract class in every round (without the memo each round builds a new Fr), and the
//      commitment is correct (equal to a direct computation).
import assert from 'node:assert/strict';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const mod = (p) => import(pathToFileURL(join(root, p)).href);
const exec = await mod('replay/src/replay_execution.ts');
const { replaySettledTransaction, memoizeBytecodeCommitment } = exec;
const { computePublicBytecodeCommitment } = await import(
  pathToFileURL(join(root, 'replay/node_modules/@aztec-labs/stdlib/dest/contract/index.js')).href);

let failed = 0;
const arm = async (name, body) => {
  try { await body(); console.log(`ok   ${name}`); }
  catch (err) { failed += 1; console.log(`FAIL ${name}\n     ${String(err?.message ?? err).split('\n')[0]}`); }
};

await arm('1. one buffer asked for twice is computed once', async () => {
  let calls = 0;
  const memo = memoizeBytecodeCommitment(async (b) => { calls += 1; return `c(${b.length})`; });
  const buf = Buffer.from([1, 2, 3]);
  const [a, b] = [await memo(buf), await memo(buf)];
  assert.equal(calls, 1);
  assert.equal(a, b);
});

await arm('2. control: a different buffer with identical bytes is computed again', async () => {
  let calls = 0;
  const memo = memoizeBytecodeCommitment(async () => { calls += 1; return 'c'; });
  await memo(Buffer.from([1, 2, 3])); await memo(Buffer.from([1, 2, 3]));
  assert.equal(calls, 2);
});

await arm('3. a failed computation is not remembered', async () => {
  let calls = 0;
  const memo = memoizeBytecodeCommitment(async () => { calls += 1; if (calls === 1) throw new Error('boom'); return 'ok'; });
  const buf = Buffer.from([9]);
  await assert.rejects(memo(buf), /boom/);
  await new Promise((r) => setImmediate(r));
  assert.equal(await memo(buf), 'ok');
  assert.equal(calls, 2);
});

await arm('4. through the loop: one commitment object for the class across 22 rounds, and it is correct', async () => {
  const NULLIFIER_TREE = 0;
  const nullifier = (k) => `0x${(k + 1).toString(16).padStart(64, '0')}`;
  const root0 = { root: { toString: () => '0x01' } };
  const packedBytecode = Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * 31) & 0xff));
  const address = `0x${'2a'.repeat(32)}`;
  const contract = {
    address,
    contractClass: { id: '0x01', artifactHash: '0x02', privateFunctionsRoot: '0x03', packedBytecode },
    instance: { address, salt: 0, deployer: 0, currentContractClassId: '0x01', originalContractClassId: '0x01',
      initializationHash: 0, immutablesHash: 0, publicKeys: {} },
  };
  const settled = {
    txHash: `0x${'11'.repeat(32)}`, l2BlockNumber: 89256, txIndexInBlock: 0, revertCode: 0,
    txEffect: { data: { nullifiers: [], publicDataWrites: [], transactionFee: 0n } },
    contracts: [contract],
    blockData: { header: { state: {
      partial: { noteHashTree: root0, nullifierTree: root0, publicDataTree: root0 }, l1ToL2MessageTree: root0,
    } } },
  };
  const source = { getPublicDataWitness: async () => undefined, getNullifierMembershipWitness: async () => ({ index: 0n }) };
  const seen = [];
  const needed = 21;
  const host = {
    freshInstance: async () => {
      let held = 0;
      return {
        registerContractClass(cc) { seen.push(cc.publicBytecodeCommitment); },
        registerContractInstance() {},
        insertNullifier() { held += 1; }, insertPublicDataLeaf() {}, insertL1ToL2Message() {},
        treeRoots: () => ({}), executedSteps: () => null,
        simulate: () => {
          // The opening seed holds the contract's deployment nullifier; count reads past it.
          const reads = Math.min(Math.max(held - 1, 0) + 1, needed);
          return { revertCode: 0, result: {
            hints: { getPreviousValueIndexHints: Array.from({ length: reads }, (_, k) =>
              ({ treeId: NULLIFIER_TREE, value: nullifier(k), alreadyPresent: k < held - 1 })), getLeafValueHints: [] },
            publicTxEffect: { transactionFee: 0n, publicDataWrites: [], nullifiers: [] },
            stats: { total_instructions_executed: 1 },
          } };
        },
      };
    },
  };
  const outcome = await replaySettledTransaction(host, source, settled, () => new Uint8Array());
  assert.ok(outcome.rounds.length >= 20, `only ${outcome.rounds.length} rounds ran`);
  assert.ok(seen.length >= outcome.rounds.length, `registered ${seen.length} times over ${outcome.rounds.length} rounds`);
  assert.ok(seen.every((c) => c === seen[0]), 'a round registered a different commitment object: it was recomputed');
  const direct = await computePublicBytecodeCommitment(packedBytecode);
  assert.ok(direct.equals(seen[0]), 'the cached commitment differs from a direct computation');
});

console.log(failed === 0 ? 'test_bytecode_commitment_computed_once_per_replay: all arms pass'
  : `test_bytecode_commitment_computed_once_per_replay: ${failed} arm(s) FAILED`);
process.exit(failed === 0 ? 0 : 1);
