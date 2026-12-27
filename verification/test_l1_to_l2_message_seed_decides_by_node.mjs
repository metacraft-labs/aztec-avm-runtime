#!/usr/bin/env node
// An L1-to-L2 message read is SEEDED only when the node confirms the tested hash at the tested
// index, at the settling block. Every other answer is a refusal by name.
//
// The subject is replay/src/l1_to_l2_message_seed.ts: the decision, the record decoder, the
// converged-round check and the seed order. The module's records are what the L1-to-L2 overlay
// returns from `avm_l1_to_l2_message_reads`; the C++ half is covered by the overlay's own tests
// (vm2_sim_tests --gtest_filter=L1ToL2MessageRead*, run by build_avm_wasm_l7.sh).
//
// OFFLINE, AND THE ONE STAND-IN IS THE NODE. `getL1ToL2MessageMembershipWitness` is played back
// from a table, because the subject is the DECISION over the node's answer, and each arm needs an
// answer the live chain cannot be made to give on demand (a wrong index, no witness). The end-to-end
// arm over a live-captured bridge-claim transaction, with the node's real response, is a separate
// check over a fixture. The stand-in counts its calls, so an arm cannot pass by never asking.
//
// THE CASE is the measured one from test_l1_to_l2_message_read_refuses_by_name.mjs: transaction
// 0x1a6bad63… in block 70,520 read leaf 6970 of the L1-to-L2 tree.
//
// ARMS:
//   1. confirmed: the node places the hash at 6970 -> one leaf seeded at the settling block; a second
//      round does not ask again.
//   2. N1 no witness -> L1ToL2MessageNotConfirmed, reason no-witness; nothing seeded.
//   3. N2 the node places the hash at 6971 -> index-mismatch, carrying 6971.
//   4. N3 the record's hash is perturbed (one bit) -> the node has no witness for it -> no-witness.
//   5. a zero hash is refused without asking the node.
//   6. records decode from bytes, bigint and hex to one spelling; malformed records are refused.
//   7. converged check: an older module (no records) that read the tree -> ReadUnanswerable;
//      an older module that did not -> nothing; a hinted read with no record -> ReadUnanswerable;
//      a record the seed does not hold, or answered false -> ReadUnanswerable; all good -> provenance.
//   8. the seed is applied in ascending index order whatever order it was confirmed in.
//   9-12. through replaySettledTransaction with a fake module: confirmed -> seeded, revertCode 0;
//      no witness source -> ReadUnanswerable; unconfirmed hash -> NotConfirmed; a module without
//      the overlay -> ReadUnanswerable.
//   13-16. THE PROOF: a witness without a path -> no-path; a path of the wrong height -> no-path;
//      one path element changed -> root-mismatch; a true path against another block's root ->
//      root-mismatch. Nothing is seeded in any of them.
//   17. an index past the tree (2^36 + i) is refused without asking the node.
//   18. a node that answers a read at 2^32 + i with leaf i's true path is refused (root-mismatch):
//      the path is walked on all of the index's bits, not on a 32-bit number.
//
// THE NODE'S PATHS ARE REAL. The stand-in answers from one sparse 36-level tree (poseidon2 with
// the MERKLE_HASH separator, as the chain's) that holds every leaf an arm uses; its root is the
// settling block's root. The end-to-end proof over a real mainnet witness is
// test_l1_to_l2_message_root_check.mjs.
//
// MUTATIONS each of these arms is meant to kill: dropping the index comparison (arm 3), treating a
// missing witness as "absent" (arms 2 and 4), skipping the zero check (arm 5), accepting an
// unrecorded hinted read (arm 7).
// MEASURED 2026-12-19 against replay/src/l1_to_l2_message_seed.ts at 6a6f76a: each of those, plus
// applying the seed in insertion order, applied alone turns exactly the arm named red (M1 arm 3;
// M2 arms 2 and 4; M3 arm 5; M4 arm 7; M5 arm 8), and the unmutated file passes all eight.
import assert from 'node:assert/strict';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const mod = (p) => import(pathToFileURL(join(root, p)).href);
const seedMod = await mod('replay/src/l1_to_l2_message_seed.ts');
const {
  confirmL1ToL2MessageReads, checkConvergedL1ToL2Reads, decodeL1ToL2MessageReads, applyL1ToL2Seed,
  emptyL1ToL2Seed, L1ToL2MessageNotConfirmed,
} = seedMod;

import { createRequire } from 'node:module';
const req = createRequire(join(root, 'replay/package.json'));
const imp = (m) => import(pathToFileURL(req.resolve(m)).href);
const { Fr } = await imp('@aztec-labs/foundation/curves/bn254');
const { makePoseidonMerkleHash } = await imp('@aztec-labs/foundation/trees');
const { DomainSeparator, L1_TO_L2_MSG_TREE_HEIGHT } = await imp('@aztec-labs/constants');

/** A sparse tree of the L1->L2 tree's height over `entries` ([index, hash hex]): its root and paths. */
async function sparseTree(entries) {
  const H = makePoseidonMerkleHash(DomainSeparator.MERKLE_HASH);
  const zero = [Fr.ZERO.toBuffer()];
  for (let l = 0; l < L1_TO_L2_MSG_TREE_HEIGHT; l++) zero.push(Buffer.from(await H(zero[l], zero[l])));
  const levels = [new Map(entries.map(([i, h]) => [BigInt(i), Fr.fromHexString(h).toBuffer()]))];
  for (let l = 0; l < L1_TO_L2_MSG_TREE_HEIGHT; l++) {
    const up = new Map();
    for (const i of levels[l].keys()) {
      const p = i >> 1n;
      if (up.has(p)) continue;
      up.set(p, Buffer.from(await H(levels[l].get(2n * p) ?? zero[l], levels[l].get(2n * p + 1n) ?? zero[l])));
    }
    levels.push(up);
  }
  const pathOf = (index) => {
    const path = [];
    let i = BigInt(index);
    for (let l = 0; l < L1_TO_L2_MSG_TREE_HEIGHT; l++, i >>= 1n) path.push(levels[l].get(i ^ 1n) ?? zero[l]);
    return path;
  };
  return { root: Fr.fromBuffer(levels[L1_TO_L2_MSG_TREE_HEIGHT].get(0n)), pathOf };
}
/** The shape the node client's zod gives a sibling path. */
const pathObject = (elements) => ({ toBufferArray: () => elements.map((e) => Buffer.from(e)) });

const TX = { txHash: '0x1a6bad634ce717dff304f440939fb5383d336bb585599ed70f1e6c9942ebe296', l2BlockNumber: 70520 };
const SETTLING_BLOCK = 70520;
const INDEX = 6970n;
const HASH = '0x' + '00'.repeat(1) + '1f'.repeat(31);
const FLIPPED = '0x' + '00'.repeat(1) + '1f'.repeat(30) + '1e';
const h = (n) => '0x' + n.toString(16).padStart(64, '0');
// Every leaf an arm uses: HASH at the tested index and at the next (arm 3), and arm 8's three.
const TREE = await sparseTree([[INDEX, HASH], [INDEX + 1n, HASH], [9n, h(9)], [2n, h(2)], [5n, h(5)]]);
const SETTLING = { block: SETTLING_BLOCK, l1ToL2MessageTreeRoot: TREE.root };

/**
 * The node, played back: hash -> index, with that index's path in TREE. Counts calls and records
 * the block each was asked at. `pathFor` replaces the path (an arm's damaged or missing one).
 */
const nodeAnswering = (table, pathFor = (index) => pathObject(TREE.pathOf(index))) => {
  const calls = [];
  return {
    calls,
    async getL1ToL2MessageMembershipWitness(block, msgHash) {
      calls.push({ block: Number(block), hash: msgHash.toString().toLowerCase() });
      const index = table[msgHash.toString().toLowerCase()];
      return index === undefined ? undefined : [index, pathFor(index)];
    },
  };
};
const read = (leafIndex, msgHash, exists = false) => ({ leafIndex, msgHash, exists });
const hintFor = (index) => ({ hints: { getLeafValueHints: [{ treeId: 3, index, value: new Uint8Array(32) }] } });

let failed = 0;
const arm = async (name, body) => {
  try { await body(); console.log(`ok   ${name}`); }
  catch (err) { failed += 1; console.log(`FAIL ${name}\n     ${String(err?.message ?? err).split('\n')[0]}`); }
};
const refusal = async (p) => { try { await p; } catch (e) { return e; } return undefined; };

await arm('1. confirmed at the tested index -> seeded once, at the settling block', async () => {
  const node = nodeAnswering({ [HASH]: INDEX });
  const seed = emptyL1ToL2Seed();
  assert.equal(await confirmL1ToL2MessageReads(node, SETTLING, TX, [read(INDEX, HASH)], seed), 1);
  assert.equal(node.calls.length, 1);
  assert.equal(node.calls[0].block, SETTLING_BLOCK, 'asked at a block other than the settling block');
  const [s] = [...seed.values()];
  assert.deepEqual({ ...s, confirmedAtBlock: Number(s.confirmedAtBlock) },
    { leafIndex: INDEX, msgHash: HASH, confirmedAtBlock: SETTLING_BLOCK });
  assert.equal(await confirmL1ToL2MessageReads(node, SETTLING, TX, [read(INDEX, HASH)], seed), 0);
  assert.equal(node.calls.length, 1, 'a decided read was asked again');
});

await arm('2. N1 no witness -> not confirmed (no-witness), nothing seeded', async () => {
  const seed = emptyL1ToL2Seed();
  const e = await refusal(confirmL1ToL2MessageReads(nodeAnswering({}), SETTLING, TX, [read(INDEX, HASH)], seed));
  assert.ok(e instanceof L1ToL2MessageNotConfirmed, `threw ${e?.name}`);
  assert.equal(e.kind, 'replay-l1-to-l2-message-not-confirmed');
  assert.equal(e.reason, 'no-witness');
  assert.equal(e.leafIndex, INDEX);
  assert.equal(e.txHash, TX.txHash);
  assert.equal(seed.size, 0);
});

await arm('3. N2 the node places the hash elsewhere -> index-mismatch', async () => {
  const e = await refusal(confirmL1ToL2MessageReads(nodeAnswering({ [HASH]: INDEX + 1n }), SETTLING, TX,
    [read(INDEX, HASH)], emptyL1ToL2Seed()));
  assert.ok(e instanceof L1ToL2MessageNotConfirmed, `threw ${e?.name}`);
  assert.equal(e.reason, 'index-mismatch');
  assert.equal(e.witnessIndex, INDEX + 1n);
  assert.match(e.message, /6971/);
});

await arm('4. N3 a perturbed hash is not confirmed', async () => {
  const node = nodeAnswering({ [HASH]: INDEX });
  const e = await refusal(confirmL1ToL2MessageReads(node, SETTLING, TX, [read(INDEX, FLIPPED)], emptyL1ToL2Seed()));
  assert.ok(e instanceof L1ToL2MessageNotConfirmed, `threw ${e?.name}`);
  assert.equal(e.reason, 'no-witness');
  assert.equal(node.calls[0].hash, FLIPPED, 'the node was asked about a hash other than the recorded one');
});

await arm('5. a zero hash is refused without asking the node', async () => {
  const node = nodeAnswering({});
  const e = await refusal(confirmL1ToL2MessageReads(node, SETTLING, TX, [read(INDEX, '0x' + '00'.repeat(32))],
    emptyL1ToL2Seed()));
  assert.equal(e?.reason, 'zero-hash');
  assert.equal(node.calls.length, 0);
});

await arm('6. records decode to one spelling; malformed records are refused', async () => {
  const bytes = Uint8Array.from(Buffer.from(HASH.slice(2), 'hex'));
  const decoded = decodeL1ToL2MessageReads([
    { leafIndex: 6970, msgHash: bytes, exists: true },
    { leafIndex: 6970n, msgHash: BigInt(HASH), exists: false },
    { leafIndex: 6970, msgHash: HASH.toUpperCase().replace('0X', '0x'), exists: true },
  ]);
  for (const r of decoded) { assert.equal(r.leafIndex, INDEX); assert.equal(r.msgHash, HASH); }
  for (const bad of [
    { leafIndex: 1, msgHash: HASH },
    { leafIndex: -1, msgHash: HASH, exists: true },
    { leafIndex: 1, msgHash: bytes.slice(1), exists: true },
    { leafIndex: 1, msgHash: '0x12', exists: true },
    null,
  ]) {
    assert.throws(() => decodeL1ToL2MessageReads([bad]), { name: 'L1ToL2MessageReadsMalformed' });
  }
});

await arm('7. the converged check', async () => {
  const seed = emptyL1ToL2Seed();
  await confirmL1ToL2MessageReads(nodeAnswering({ [HASH]: INDEX }), SETTLING, TX, [read(INDEX, HASH)], seed);
  const good = [{ leafIndex: 6970, msgHash: HASH, exists: true }];
  assert.throws(() => checkConvergedL1ToL2Reads(TX, hintFor(6970), null, seed), { name: 'L1ToL2MessageReadUnanswerable' });
  assert.deepEqual(checkConvergedL1ToL2Reads(TX, {}, null, seed), []);
  assert.throws(() => checkConvergedL1ToL2Reads(TX, hintFor(6971), good, seed), { name: 'L1ToL2MessageReadUnanswerable' });
  assert.throws(() => checkConvergedL1ToL2Reads(TX, hintFor(6970), [{ ...good[0], exists: false }], seed),
    { name: 'L1ToL2MessageReadUnanswerable' });
  assert.throws(() => checkConvergedL1ToL2Reads(TX, hintFor(6970), good, emptyL1ToL2Seed()),
    { name: 'L1ToL2MessageReadUnanswerable' });
  const used = checkConvergedL1ToL2Reads(TX, hintFor(6970), good, seed);
  assert.equal(used.length, 1);
  assert.equal(used[0].leafIndex, INDEX);
});

await arm('8. the seed is applied in ascending index order', async () => {
  const seed = emptyL1ToL2Seed();
  const node = nodeAnswering({ [h(9)]: 9n, [h(2)]: 2n, [h(5)]: 5n });
  await confirmL1ToL2MessageReads(node, SETTLING, TX, [read(9n, h(9)), read(2n, h(2)), read(5n, h(5))], seed);
  const order = [];
  applyL1ToL2Seed({ seedL1ToL2Message: (i) => order.push(i) }, seed);
  assert.deepEqual(order, [2n, 5n, 9n]);
});

// ---- Through the real hydration loop -------------------------------------------------------------
// A fake MODULE plays the overlay back: its tree holds what `seedL1ToL2Message` put there, the check
// answers from it, and the claim reverts unless the message exists. The loop, the confirmation, the
// seeding path and the converged check are the real code.
const { replaySettledTransaction } = await mod('replay/src/replay_execution.ts');
const zero32 = () => new Uint8Array(32);
const root0 = { root: { toString: () => '0x01' } };
const settled = {
  txHash: TX.txHash, l2BlockNumber: TX.l2BlockNumber, txIndexInBlock: 0, revertCode: 0,
  txEffect: { data: { nullifiers: [], publicDataWrites: [], transactionFee: 0n } },
  publicHalf: { present: true, enqueuedCalls: 1, hasTeardown: false, reason: 'a synthetic public call.' },
  contracts: [],
  blockData: { header: { state: {
    partial: { noteHashTree: root0, nullifierTree: root0, publicDataTree: root0 },
    l1ToL2MessageTree: { root: TREE.root },
  } } },
};
const stateSource = {
  getPublicDataWitness: async () => undefined,
  getNullifierMembershipWitness: async () => undefined,
};
const claimHost = (withOverlay = true) => {
  const seeded = [];
  return {
    seeded,
    freshInstance: async () => {
      const tree = new Map();
      let reads = [];
      const instance = {
        registerContractClass() {}, registerContractInstance() {},
        insertNullifier() {}, insertPublicDataLeaf() {},
        treeRoots: () => ({}),
        executedSteps: () => null,
        simulate: () => {
          const exists = tree.get(INDEX) === HASH;
          reads = [{ leafIndex: Number(INDEX), msgHash: Uint8Array.from(Buffer.from(HASH.slice(2), 'hex')), exists }];
          return {
            revertCode: exists ? 0 : 1,
            result: {
              hints: { getPreviousValueIndexHints: [], getLeafValueHints: [{
                hintKey: { root: zero32(), nextAvailableLeafIndex: 0 }, treeId: 3, index: Number(INDEX), value: zero32(),
              }] },
              publicTxEffect: { transactionFee: 0n, publicDataWrites: [], nullifiers: [] },
              stats: { total_instructions_executed: 100 },
            },
          };
        },
      };
      if (withOverlay) {
        instance.l1ToL2MessageReads = () => reads;
        instance.seedL1ToL2Message = (i, h) => { seeded.push(i); tree.set(i, h.toString().toLowerCase()); };
      }
      return instance;
    },
  };
};
const encode = () => new Uint8Array();

await arm('9. loop: a confirmed message is seeded and the claim replays as the chain ran it', async () => {
  const host = claimHost();
  const outcome = await replaySettledTransaction(host, stateSource, settled, encode,
    { l1ToL2MessageSource: nodeAnswering({ [HASH]: INDEX }) });
  assert.equal(outcome.revertCode, 0, 'the claim still reverted: the seed did not reach the module');
  assert.equal(outcome.seed.l1ToL2Messages.size, 1);
  assert.ok(host.seeded.includes(INDEX));
});

await arm('10. loop control: without a witness source the same claim is refused, not reported', async () => {
  const e = await refusal(replaySettledTransaction(claimHost(), stateSource, settled, encode));
  assert.equal(e?.name, 'L1ToL2MessageReadUnanswerable', `got ${e?.name}: ${e?.message}`);
});

await arm('11. loop: a hash the node does not confirm is refused as not confirmed', async () => {
  const e = await refusal(replaySettledTransaction(claimHost(), stateSource, settled, encode,
    { l1ToL2MessageSource: nodeAnswering({ [FLIPPED]: INDEX }) }));
  assert.equal(e?.name, 'L1ToL2MessageNotConfirmed', `got ${e?.name}: ${e?.message}`);
});

await arm('12. loop: a module without the overlay is refused as before', async () => {
  const e = await refusal(replaySettledTransaction(claimHost(false), stateSource, settled, encode,
    { l1ToL2MessageSource: nodeAnswering({ [HASH]: INDEX }) }));
  assert.equal(e?.name, 'L1ToL2MessageReadUnanswerable', `got ${e?.name}: ${e?.message}`);
});

// ---- The proof ----------------------------------------------------------------------------------
const proofRefusal = async (node, settling = SETTLING) => {
  const seed = emptyL1ToL2Seed();
  const e = await refusal(confirmL1ToL2MessageReads(node, settling, TX, [read(INDEX, HASH)], seed));
  assert.ok(e instanceof L1ToL2MessageNotConfirmed, `threw ${e?.name}: ${e?.message}`);
  assert.equal(seed.size, 0, 'a refused read was seeded');
  return e;
};

await arm('13. a witness without a path -> no-path, nothing seeded', async () => {
  const e = await proofRefusal(nodeAnswering({ [HASH]: INDEX }, () => undefined));
  assert.equal(e.reason, 'no-path');
  assert.match(e.message, /no usable sibling path/);
});

await arm('14. a path one level short -> no-path', async () => {
  const e = await proofRefusal(nodeAnswering({ [HASH]: INDEX }, (i) => pathObject(TREE.pathOf(i).slice(1))));
  assert.equal(e.reason, 'no-path');
});

await arm('15. one path element changed -> root-mismatch', async () => {
  const damaged = (i) => {
    const p = TREE.pathOf(i).map((b) => Buffer.from(b));
    p[17][31] ^= 1;
    return pathObject(p);
  };
  const e = await proofRefusal(nodeAnswering({ [HASH]: INDEX }, damaged));
  assert.equal(e.reason, 'root-mismatch');
  assert.match(e.message, /does not rebuild/);
});

await arm('16. a true path against another block\'s root -> root-mismatch', async () => {
  const other = await sparseTree([[INDEX, HASH]]);
  const e = await proofRefusal(nodeAnswering({ [HASH]: INDEX }), { block: SETTLING_BLOCK, l1ToL2MessageTreeRoot: other.root });
  assert.equal(e.reason, 'root-mismatch');
});

await arm('17. an index past the tree is refused without asking the node', async () => {
  const node = nodeAnswering({ [HASH]: INDEX });
  const seed = emptyL1ToL2Seed();
  const past = (1n << 36n) + INDEX;
  const e = await refusal(confirmL1ToL2MessageReads(node, SETTLING, TX, [read(past, HASH)], seed));
  assert.equal(e?.reason, 'index-out-of-range', `got ${e?.reason}: ${e?.message}`);
  assert.equal(node.calls.length, 0, 'the node was asked about an index outside the tree');
  assert.equal(seed.size, 0);
});

await arm('18. leaf i\'s true path offered for index 2^32 + i is refused', async () => {
  const high = (1n << 32n) + INDEX;
  const lying = nodeAnswering({ [HASH]: high }, () => pathObject(TREE.pathOf(INDEX)));
  const seed = emptyL1ToL2Seed();
  const e = await refusal(confirmL1ToL2MessageReads(lying, SETTLING, TX, [read(high, HASH)], seed));
  assert.equal(e?.reason, 'root-mismatch', `got ${e?.reason}: ${e?.message}`);
  assert.equal(seed.size, 0);
});

console.log(failed === 0 ? 'test_l1_to_l2_message_seed_decides_by_node: all arms pass'
  : `test_l1_to_l2_message_seed_decides_by_node: ${failed} arm(s) FAILED`);
process.exit(failed === 0 ? 0 : 1);
