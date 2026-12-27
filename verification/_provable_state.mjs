// A stand-in node whose public-data and nullifier answers carry REAL proofs.
//
// The replay proves every such answer against the header root of the block asked at
// (`replay/src/witness_proof.ts`), so a stand-in that answered `{ index: 0n }` would be refused, as
// it should be. This builds two sparse indexed trees (public data, 40 levels; nullifiers, 42), with
// the chain's leaf and node hashing, and answers from them: a present value with its own leaf and
// path, an absent one with the low leaf that brackets it. `getBlockData` serves the roots, so a
// replay asking at the parent proves against them.
//
// The trees are the stand-in's, not the chain's: what a test proves with them is the decision over
// a well-formed answer. The end-to-end proof over real chain answers is
// test_witness_root_check.mjs.
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(join(root, 'replay/package.json'));
const imp = (m) => import(pathToFileURL(req.resolve(m)).href);
const { Fr } = await imp('@aztec-labs/foundation/curves/bn254');
const { poseidon2Hash } = await imp('@aztec-labs/foundation/crypto/poseidon');
const { computeNullifierMerkleHash, computePublicDataMerkleHash } = await imp('@aztec-labs/stdlib/hash');
const { NULLIFIER_TREE_HEIGHT, PUBLIC_DATA_TREE_HEIGHT } = await imp('@aztec-labs/constants');
const trees = await imp('@aztec-labs/stdlib/trees');
const { PublicDataTreeLeaf, PublicDataTreeLeafPreimage, NullifierLeaf, NullifierLeafPreimage } = trees;

/** A sibling path in the shape the node client's schema produces. */
export const pathObject = (elements) => ({ toBufferArray: () => elements.map((e) => Buffer.from(e)) });

/** A sparse tree of `height` over `leaves` (index -> leaf hash Fr), with `hash` as its node hasher. */
async function sparse(leaves, height, hash) {
  const zero = [Fr.ZERO];
  for (let l = 0; l < height; l++) zero.push(await hash(zero[l], zero[l]));
  const levels = [new Map(leaves)];
  for (let l = 0; l < height; l++) {
    const up = new Map();
    for (const i of levels[l].keys()) {
      const p = i >> 1n;
      if (up.has(p)) continue;
      up.set(p, await hash(levels[l].get(2n * p) ?? zero[l], levels[l].get(2n * p + 1n) ?? zero[l]));
    }
    levels.push(up);
  }
  return {
    root: levels[height].get(0n) ?? zero[height],
    pathOf(index) {
      const path = [];
      let i = BigInt(index);
      for (let l = 0; l < height; l++, i >>= 1n) path.push((levels[l].get(i ^ 1n) ?? zero[l]).toBuffer());
      return path;
    },
  };
}

/**
 * An indexed tree over sorted keys: index 0 is the zero sentinel, then each key in order, each
 * linking to the next (the last to zero, "none after").
 */
async function indexedTree(keys, height, hash, preimageOf) {
  const sorted = [...new Set(keys.map((k) => BigInt(k)))].filter((k) => k !== 0n).sort((a, b) => (a < b ? -1 : 1));
  const chain = [0n, ...sorted];
  const preimages = chain.map((key, i) => preimageOf(new Fr(key), new Fr(chain[i + 1] ?? 0n), BigInt(chain[i + 1] === undefined ? 0 : i + 1)));
  const leaves = [];
  for (let i = 0; i < preimages.length; i++) {
    leaves.push([BigInt(i), await poseidon2Hash(preimages[i].toHashInputs().map((b) => Fr.fromBuffer(b)))]);
  }
  const tree = await sparse(leaves, height, hash);
  const indexOf = new Map(chain.map((k, i) => [k, i]));
  const lowIndex = (v) => { let i = 0; for (let j = 0; j < chain.length; j++) if (chain[j] < v) i = j; return i; };
  const witness = (i) => ({ index: BigInt(i), leafPreimage: preimages[i], siblingPath: pathObject(tree.pathOf(i)) });
  return { root: tree.root, indexOf, lowIndex, witness };
}

/**
 * The stand-in. `publicData`: slot -> value (bigint or hex); `nullifiers`: the present ones. Every
 * block answers from the same trees. `calls` counts each method, for arms that assert on requests.
 */
/** The archive snapshot after block `b`, a made-up root per block: what binds a parent header to its child. */
export const archiveAfter = (b) => ({ root: new Fr(0xa000n + BigInt(b)), nextAvailableLeafIndex: Number(b) + 1 });

export async function provableSource({ publicData = new Map(), nullifiers = [] } = {}) {
  const values = new Map([...publicData].map(([k, v]) => [BigInt(k), BigInt(v)]));
  const pd = await indexedTree([...values.keys()], PUBLIC_DATA_TREE_HEIGHT, computePublicDataMerkleHash,
    (key, nextKey, nextIndex) => new PublicDataTreeLeafPreimage(new PublicDataTreeLeaf(key, new Fr(values.get(key.toBigInt()) ?? 0n)), nextKey, nextIndex));
  const nf = await indexedTree(nullifiers, NULLIFIER_TREE_HEIGHT, computeNullifierMerkleHash,
    (key, nextKey, nextIndex) => new NullifierLeafPreimage(new NullifierLeaf(key), nextKey, nextIndex));
  const calls = { getPublicDataWitness: 0, getNullifierMembershipWitness: 0, getLowNullifierMembershipWitness: 0, getBlockData: 0 };
  const state = {
      partial: {
        noteHashTree: { root: Fr.ZERO, nextAvailableLeafIndex: 0 },
        nullifierTree: { root: nf.root, nextAvailableLeafIndex: 0 },
        publicDataTree: { root: pd.root, nextAvailableLeafIndex: 0 },
      },
      l1ToL2MessageTree: { root: Fr.ZERO, nextAvailableLeafIndex: 0 },
  };
  /** Block `b`'s header over these trees, bound to its parent by `lastArchive`. */
  const headerAt = (b) => ({ globalVariables: { blockNumber: Number(b) }, lastArchive: archiveAfter(Number(b) - 1), state });
  return {
    calls,
    /** The header of block `b` these trees are the state of: give it to the settled transaction as its own. */
    headerAt,
    /** The trees' roots, for a caller building its own header. */
    roots: { publicDataTree: pd.root, nullifierTree: nf.root },
    async getPublicDataWitness(_block, slot) {
      calls.getPublicDataWitness += 1;
      const v = BigInt(slot.toString());
      const i = pd.indexOf.get(v);
      return pd.witness(i ?? pd.lowIndex(v));
    },
    async getNullifierMembershipWitness(_block, nullifier) {
      calls.getNullifierMembershipWitness += 1;
      const i = nf.indexOf.get(BigInt(nullifier.toString()));
      return i === undefined ? undefined : nf.witness(i);
    },
    async getLowNullifierMembershipWitness(_block, nullifier) {
      calls.getLowNullifierMembershipWitness += 1;
      const v = BigInt(nullifier.toString());
      // A PRESENT nullifier answers with its own leaf, as the node's tree does (it does not bracket).
      return nf.witness(nf.indexOf.get(v) ?? nf.lowIndex(v));
    },
    async getBlockData(block) {
      calls.getBlockData += 1;
      return { header: headerAt(block), archive: archiveAfter(block) };
    },
  };
}

/**
 * A FORGED BUT CONSISTENT chain: sets public-data `slot`'s value at `block` in a recording's raw
 * calls, and keeps every proof at that block true. The new leaf's nodes are recomputed up its
 * path; every other public-data witness at `block` takes the new node at the level its path meets
 * this one; the block's header (`getBlockData(block)`) takes the new root. What a test rewrites
 * this way the root check proves, as it would a chain where the value really was that: the test
 * then exercises the replay's decision, not a proof it would rightly refuse. The slot must be
 * present (its own leaf answered) at `block`.
 */
export async function setPublicDataConsistently(calls, block, slot, value) {
  const at = calls.filter((c) => c.method === 'aztec_getPublicDataWitness' && Number(c.params[0]) === Number(block) && c.result);
  const own = at.filter((c) => BigInt(c.result.leafPreimage.leaf.slot) === BigInt(slot));
  if (own.length === 0) throw new Error(`setPublicDataConsistently: slot ${slot} has no leaf of its own at block ${block}`);
  const header = calls.find((c) => c.method === 'aztec_getBlockData' && Number(c.params[0]) === Number(block));
  if (header === undefined) throw new Error(`setPublicDataConsistently: no header of block ${block} in the recording`);
  const i = BigInt(own[0].result.index);
  const elements = (b64) => {
    const bytes = Buffer.from(b64, 'base64');
    const n = bytes.readUInt32BE(0);
    return Array.from({ length: n }, (_, l) => bytes.subarray(4 + l * 32, 4 + (l + 1) * 32));
  };
  const encode = (els) => Buffer.concat([Buffer.from([0, 0, 0, els.length]), ...els]).toString('base64');
  const lp = own[0].result.leafPreimage;
  const preimage = new PublicDataTreeLeafPreimage(
    new PublicDataTreeLeaf(Fr.fromHexString(lp.leaf.slot), Fr.fromHexString(value)),
    Fr.fromHexString(lp.nextKey), BigInt(lp.nextIndex));
  const path = elements(own[0].result.siblingPath);
  const nodes = [await poseidon2Hash(preimage.toHashInputs().map((b) => Fr.fromBuffer(b)))];
  for (let l = 0; l < path.length; l++) {
    const sib = Fr.fromBuffer(path[l]);
    nodes.push(((i >> BigInt(l)) & 1n) === 1n ? await computePublicDataMerkleHash(sib, nodes[l]) : await computePublicDataMerkleHash(nodes[l], sib));
  }
  for (const c of own) c.result.leafPreimage.leaf.value = value;
  for (const c of at) {
    const j = BigInt(c.result.index);
    if (j === i) continue;
    let level = 0;
    while (((i >> BigInt(level + 1)) !== (j >> BigInt(level + 1)))) level += 1;
    const els = elements(c.result.siblingPath);
    els[level] = nodes[level].toBuffer();
    c.result.siblingPath = encode(els);
  }
  header.result.header.state.partial.publicDataTree.root = nodes[path.length].toString();
}
