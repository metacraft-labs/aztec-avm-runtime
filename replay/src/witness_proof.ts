// witness_proof.ts: every public-data and nullifier answer the replay takes from a node is PROVEN
// against the header root of the block it was asked at, or refused.
//
// WHY. The replay seeds the values a transaction read (SLOAD, NULLIFIEREXISTS) from the node's
// membership witnesses. Before this file it took the witness's leaf on the node's word: the
// sibling path that came with it was never checked. A wrong value replays wrongly, and a wrong
// replay is worse than a refusal.
//
// WHICH ROOT. A witness asked at block B is proven against B's own header
// (`header.state.partial.publicDataTree.root` / `.nullifierTree.root`), the state at the END of B:
//   * the hydration loop asks at the PARENT of the settling block (the state the transaction's
//     block started from), so its answers are proven against the parent's header, fetched once;
//   * the wrong-block control asks at the SETTLING block, so its answers are proven against the
//     settling header the replay already holds (no request).
//
// WHAT IS PROVEN, per answer (indexed trees, so absence is proven by the low leaf):
//   * public data, slot present: the leaf's slot is the slot asked, and its path rebuilds the root;
//   * public data, slot absent: the node answers with the predecessor leaf; its path rebuilds the
//     root AND it brackets the slot (leaf.slot < slot < nextKey, a zero nextKey meaning "none
//     after"), so no other leaf can hold the slot;
//   * nullifier present: the leaf is the nullifier asked, and its path rebuilds the root;
//   * nullifier absent: the membership witness is empty, so the LOW leaf is asked
//     (`getLowNullifierMembershipWitness`, one request per absent nullifier); its path rebuilds the
//     root and it brackets the nullifier.
// Leaves hash as poseidon2 over the preimage's fields; nodes as poseidon2 with the tree's own
// separator (PUBLIC_DATA_MERKLE, NULLIFIER_MERKLE), measured against mainnet block 85495. The
// index's bits are walked as a bigint (upstream's computeRootFromSiblingPath walks a 32-bit
// number). An answer without a usable path is refused; nothing falls back to the node's word.
//
// WHICH HEADER IS WHOSE. A header is taken for block B only when its own global variables say B;
// the parent's (B = settling - 1) must also end where the settling header's `lastArchive` begins
// (the archive root and leaf count `getBlockData` gives with it). That is a CONSISTENCY check, not a
// proof: it refuses a stale or misplaced header (the settling block's answered as the parent's), but
// a node that forges a parent header and the archive beside it is caught only by an archive path
// for the parent's hash, which this file does not ask for.
//
// WHAT THE PROOF IS RELATIVE TO. The settling header is the node's (`getBlockData`); binding it to
// the archive tree or to Ethereum is the verification layer's job, not this file's.
//
// LEAVES ARE HASHED FROM THE FIELDS THE REPLAY READS (slot, value, nextKey, nextIndex; nullifier,
// nextKey, nextIndex), rebuilt into upstream's preimage classes here, not through whatever
// `toHashInputs` the answer object carries: what is proven is what is seeded.

import { NULLIFIER_TREE_HEIGHT, PUBLIC_DATA_TREE_HEIGHT } from '@aztec-labs/constants';
import type { BlockNumber } from '@aztec-labs/foundation/branded-types';
import { poseidon2Hash } from '@aztec-labs/foundation/crypto/poseidon';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { computeNullifierMerkleHash, computePublicDataMerkleHash } from '@aztec-labs/stdlib/hash';
import { NullifierLeaf, NullifierLeafPreimage, PublicDataTreeLeaf, PublicDataTreeLeafPreimage } from '@aztec-labs/stdlib/trees';
import type { AztecNode } from '@aztec-labs/stdlib/interfaces/client';

/** The node methods a proven source reads. All are on the permitted surface (`node_surface.ts`). */
export const PROVEN_SOURCE_METHODS = [
  'getPublicDataWitness',
  'getNullifierMembershipWitness',
  'getLowNullifierMembershipWitness',
  'getBlockData',
] as const;
export type ProvableNodeSource = Pick<AztecNode, (typeof PROVEN_SOURCE_METHODS)[number]>;

/** Why an answer was refused. A closed set, so a caller can branch on it. */
export const WITNESS_NOT_PROVEN_REASONS = [
  /** The node gave no witness where the tree must have one (a public-data slot always has a low leaf). */
  'no-witness',
  /** The witness carries no leaf preimage or no sibling path of the tree's height. */
  'no-path',
  /** The path does not rebuild the root of the block's header. */
  'root-mismatch',
  /** A membership witness names another nullifier than the one asked. */
  'wrong-leaf',
  /** A low leaf does not bracket the value, so it does not prove the value absent. */
  'not-bracketing',
  /** The header of the block asked at could not be had. */
  'no-header',
  /**
   * The header given for block B is not B's (its global variables name another block), or the
   * parent's does not end where the settling header's `lastArchive` begins.
   */
  'header-unbound',
] as const;
export type WitnessNotProvenReason = (typeof WITNESS_NOT_PROVEN_REASONS)[number];

export class WitnessNotProven extends Error {
  readonly kind = 'replay-witness-not-proven' as const;
  readonly tree: 'public-data' | 'nullifier' | 'header';
  readonly block: number;
  readonly value: string;
  readonly reason: WitnessNotProvenReason;
  constructor(tree: 'public-data' | 'nullifier' | 'header', block: number, value: string, reason: WitnessNotProvenReason) {
    const why = {
      'no-witness': 'the node gave no witness',
      'no-path': 'the witness carries no usable leaf preimage and sibling path',
      'root-mismatch': `its sibling path does not rebuild block ${block}'s ${tree} tree root`,
      'wrong-leaf': 'the witness names another leaf',
      'not-bracketing': 'the low leaf does not bracket it, so it is not proven absent',
      'no-header': `block ${block}'s header could not be had, so there is no root to prove against`,
      'header-unbound': `the header given for block ${block} is not that block's, or does not end where `
        + `the settling block's lastArchive begins`,
    }[reason];
    super(`the ${tree} answer for ${value} at block ${block} is not proven: ${why}. An unproven `
      + `answer is REFUSED rather than taken on the node's word.`);
    this.name = 'WitnessNotProven';
    this.tree = tree;
    this.block = block;
    this.value = value;
    this.reason = reason;
  }
}

type Hasher = (left: Fr, right: Fr) => Promise<Fr>;

type LeafFields = { readonly nextKey?: unknown; readonly nextIndex?: unknown; readonly leaf?: Record<string, unknown> };
const isFr = (x: unknown): x is Fr => x instanceof Fr;
const asIndex = (x: unknown): bigint | undefined => typeof x === 'bigint' ? x
  : typeof x === 'number' && Number.isSafeInteger(x) ? BigInt(x) : undefined;

/**
 * The fields a public-data leaf hashes, from the very fields `answerQueries` seeds from, or
 * `undefined` when one is missing or not a field element.
 */
function publicDataFields(preimage: unknown): Fr[] | undefined {
  const p = preimage as LeafFields | undefined;
  const slot = p?.leaf?.slot;
  const value = p?.leaf?.value;
  const nextIndex = asIndex(p?.nextIndex);
  if (!isFr(slot) || !isFr(value) || !isFr(p?.nextKey) || nextIndex === undefined) return undefined;
  return new PublicDataTreeLeafPreimage(new PublicDataTreeLeaf(slot, value), p.nextKey, nextIndex)
    .toHashInputs().map((b) => Fr.fromBuffer(b));
}

/** The same for a nullifier leaf. */
function nullifierFields(preimage: unknown): Fr[] | undefined {
  const p = preimage as LeafFields | undefined;
  const nullifier = p?.leaf?.nullifier;
  const nextIndex = asIndex(p?.nextIndex);
  if (!isFr(nullifier) || !isFr(p?.nextKey) || nextIndex === undefined) return undefined;
  return new NullifierLeafPreimage(new NullifierLeaf(nullifier), p.nextKey, nextIndex)
    .toHashInputs().map((b) => Fr.fromBuffer(b));
}

/** The path's elements when it has the tree's height, else `undefined`. */
function pathElements(path: unknown, height: number): Buffer[] | undefined {
  const p = path as { toBufferArray?: () => Buffer[] } | undefined;
  if (typeof p?.toBufferArray !== 'function') return undefined;
  const elements = p.toBufferArray();
  return elements.length === height && elements.every((e) => e.length === 32) ? elements : undefined;
}

/**
 * The root (leaf fields, index, path) rebuild, or `undefined` when the witness is not usable.
 * Bits of the index are walked as a bigint, level by level (bit set: the sibling is on the left).
 */
async function rootOf(
  witness: { index?: unknown; leafPreimage?: unknown; siblingPath?: unknown },
  height: number,
  hash: Hasher,
  leafFields: (preimage: unknown) => Fr[] | undefined,
): Promise<Fr | undefined> {
  const fields = leafFields(witness.leafPreimage);
  const path = pathElements(witness.siblingPath, height);
  const index = asIndex(witness.index);
  if (fields === undefined || path === undefined || index === undefined) return undefined;
  if (index < 0n || index >= 1n << BigInt(height)) return undefined;
  let node = await poseidon2Hash(fields);
  for (let level = 0; level < height; level++) {
    const sibling = Fr.fromBuffer(path[level]!);
    node = ((index >> BigInt(level)) & 1n) === 1n ? await hash(sibling, node) : await hash(node, sibling);
  }
  return node;
}

/** `low.key < value < next`, a zero `next` meaning no leaf after. */
function brackets(lowKey: Fr, nextKey: Fr, value: Fr): boolean {
  const v = value.toBigInt();
  return lowKey.toBigInt() < v && (nextKey.isZero() || v < nextKey.toBigInt());
}

type Roots = { readonly publicDataTree: Fr; readonly nullifierTree: Fr };

/** A header's own block number, from its global variables. */
function blockNumberOf(header: unknown): number | undefined {
  const n = (header as { globalVariables?: { blockNumber?: unknown } } | undefined)?.globalVariables?.blockNumber;
  return n === undefined || n === null ? undefined : Number(n);
}

/** An archive snapshot's root and leaf count, as text, to compare. */
function snapshotOf(s: unknown): string | undefined {
  const a = s as { root?: unknown; nextAvailableLeafIndex?: unknown } | undefined;
  if (a?.root === undefined || a.root === null || a.nextAvailableLeafIndex === undefined) return undefined;
  return `${BigInt(String(a.root))}/${Number(a.nextAvailableLeafIndex)}`;
}

function rootsOfHeader(header: unknown): Roots | undefined {
  const partial = (header as { state?: { partial?: { publicDataTree?: { root?: unknown }; nullifierTree?: { root?: unknown } } } })
    ?.state?.partial;
  const pd = partial?.publicDataTree?.root;
  const nf = partial?.nullifierTree?.root;
  if (pd === undefined || pd === null || nf === undefined || nf === null) return undefined;
  return { publicDataTree: Fr.fromHexString(String(pd)), nullifierTree: Fr.fromHexString(String(nf)) };
}

/**
 * The intra-block boundary checks' source (C2, `checkBlockBoundaries`): its public-data and nullifier
 * answers at block N and N-1 PROVEN, as the replay's own are. C2 is what stands behind every value
 * the overlay seeds from the block body (a predecessor's write, its nullifiers), so a C2 answer on
 * the node's word would let a forged body through. `block` is N's header, as the body came with it;
 * `parent` is N-1's `getBlockData`, which the caller already holds for the leaf counts.
 *
 * NOTE HASHES ARE NOT PROVEN HERE: `getNoteHashMembershipWitness` passes through. C2 reads only the
 * leaf's index from it (the padded-index check); no note-hash value is seeded from the node.
 */
export function provenBoundarySource<S extends ProvableNodeSource & Pick<AztecNode, 'getNoteHashMembershipWitness'>>(
  source: S,
  blockNumber: number,
  headers: { readonly block: HeldBlockData; readonly parent: HeldBlockData },
): Pick<AztecNode, 'getPublicDataWitness' | 'getNullifierMembershipWitness' | 'getNoteHashMembershipWitness'> {
  const proven = provenStateSource(source, { l2BlockNumber: blockNumber, header: headers.block.header },
    new Map([[blockNumber - 1, headers.parent]]));
  return {
    getPublicDataWitness: (b, slot) => proven.getPublicDataWitness(b, slot),
    getNullifierMembershipWitness: (b, n) => proven.getNullifierMembershipWitness(b, n),
    getNoteHashMembershipWitness: (b, h) => source.getNoteHashMembershipWitness(b, h),
  };
}

/**
 * Whether two answers for one block's header say the same: block number, lastArchive, and every
 * tree's root and leaf count. Block N comes to the replay twice (`getBlock` for the body, which C2
 * proves against; `getBlockData` for the transaction); a node giving two different states, each
 * consistent with itself, is refused rather than proven against both.
 */
export function sameBlockHeader(a: unknown, b: unknown): boolean {
  type H = { state?: { partial?: Record<string, unknown>; l1ToL2MessageTree?: unknown }; lastArchive?: unknown };
  const x = a as H | undefined;
  const y = b as H | undefined;
  if (blockNumberOf(a) === undefined || blockNumberOf(a) !== blockNumberOf(b)) return false;
  const pairs: [unknown, unknown][] = [
    [x?.lastArchive, y?.lastArchive],
    [x?.state?.l1ToL2MessageTree, y?.state?.l1ToL2MessageTree],
    ...['noteHashTree', 'nullifierTree', 'publicDataTree'].map((t): [unknown, unknown] => [x?.state?.partial?.[t], y?.state?.partial?.[t]]),
  ];
  return pairs.every(([p, q]) => snapshotOf(p) !== undefined && snapshotOf(p) === snapshotOf(q));
}

/** A block's header with the archive snapshot after it, as `getBlockData` and `getBlock` give them. */
export type HeldBlockData = { readonly header: unknown; readonly archive?: unknown };

/** What the replay reads through. Absence of a nullifier is `undefined`, as from the node, but proven. */
export type ProvenStateSource = {
  getPublicDataWitness: AztecNode['getPublicDataWitness'];
  getNullifierMembershipWitness: AztecNode['getNullifierMembershipWitness'];
  /** How many headers this source fetched (0 or 1 in a replay: the parent's). For the measurement. */
  readonly headersFetched: () => number;
};

/**
 * `source`, with every public-data and nullifier answer proven against the header of the block it
 * was asked at. `settling` is the settling block's number and header, which the replay holds: an
 * answer at that block costs no header request. Any other block's header is taken from `held`
 * (what the caller already fetched, by block number) or fetched once.
 */
export function provenStateSource(
  source: ProvableNodeSource,
  settling: { readonly l2BlockNumber: number; readonly header: unknown },
  held: ReadonlyMap<number, HeldBlockData> = new Map(),
): ProvenStateSource {
  type Got = Roots | 'no-header' | 'header-unbound';
  const roots = new Map<number, Promise<Got>>();
  let fetched = 0;
  const settlingLastArchive = snapshotOf((settling.header as { lastArchive?: unknown } | undefined)?.lastArchive);
  const check = (block: number, data: HeldBlockData | undefined | null): Got => {
    if (data === undefined || data === null || data.header === undefined || data.header === null) return 'no-header';
    if (blockNumberOf(data.header) !== block) return 'header-unbound';
    if (block === settling.l2BlockNumber - 1
      && (settlingLastArchive === undefined || snapshotOf(data.archive) !== settlingLastArchive)) return 'header-unbound';
    return rootsOfHeader(data.header) ?? 'no-header';
  };
  const rootsAt = (block: number): Promise<Got> => {
    let r = roots.get(block);
    if (r === undefined) {
      r = block === settling.l2BlockNumber
        ? Promise.resolve(check(block, { header: settling.header }))
        : held.has(block)
          ? Promise.resolve(check(block, held.get(block)))
          : (async () => { fetched += 1; return check(block, await source.getBlockData(block as BlockNumber)); })();
      roots.set(block, r);
    }
    return r;
  };
  const need = async (tree: 'public-data' | 'nullifier', block: number, value: string): Promise<Roots> => {
    const r = await rootsAt(block);
    if (typeof r === 'string') throw new WitnessNotProven(tree, block, value, r);
    return r;
  };

  return {
    headersFetched: () => fetched,

    async getPublicDataWitness(block, slot) {
      const b = Number(block);
      const value = slot.toString().toLowerCase();
      const r = await need('public-data', b, value);
      const w = await source.getPublicDataWitness(block, slot);
      // An indexed tree always has a low leaf, so "no witness" is not an answer to prove.
      if (w === undefined || w === null) throw new WitnessNotProven('public-data', b, value, 'no-witness');
      const got = await rootOf(w, PUBLIC_DATA_TREE_HEIGHT, computePublicDataMerkleHash, publicDataFields);
      if (got === undefined) throw new WitnessNotProven('public-data', b, value, 'no-path');
      if (!got.equals(r.publicDataTree)) throw new WitnessNotProven('public-data', b, value, 'root-mismatch');
      const leafSlot = w.leafPreimage.leaf.slot;
      if (!leafSlot.equals(slot) && !brackets(leafSlot, w.leafPreimage.nextKey, slot)) {
        throw new WitnessNotProven('public-data', b, value, 'not-bracketing');
      }
      return w;
    },

    async getNullifierMembershipWitness(block, nullifier) {
      const b = Number(block);
      const value = nullifier.toString().toLowerCase();
      const r = await need('nullifier', b, value);
      const w = await source.getNullifierMembershipWitness(block, nullifier);
      if (w !== undefined && w !== null) {
        if (!w.leafPreimage?.leaf?.nullifier?.equals?.(nullifier)) {
          throw new WitnessNotProven('nullifier', b, value, nullifierFields(w.leafPreimage) === undefined ? 'no-path' : 'wrong-leaf');
        }
        const got = await rootOf(w, NULLIFIER_TREE_HEIGHT, computeNullifierMerkleHash, nullifierFields);
        if (got === undefined) throw new WitnessNotProven('nullifier', b, value, 'no-path');
        if (!got.equals(r.nullifierTree)) throw new WitnessNotProven('nullifier', b, value, 'root-mismatch');
        return w;
      }
      // ABSENT, by the node's word so far: proven by the low leaf, or refused.
      const low = await source.getLowNullifierMembershipWitness(block, nullifier);
      if (low === undefined || low === null) throw new WitnessNotProven('nullifier', b, value, 'no-witness');
      const got = await rootOf(low, NULLIFIER_TREE_HEIGHT, computeNullifierMerkleHash, nullifierFields);
      if (got === undefined) throw new WitnessNotProven('nullifier', b, value, 'no-path');
      if (!got.equals(r.nullifierTree)) throw new WitnessNotProven('nullifier', b, value, 'root-mismatch');
      if (!brackets(low.leafPreimage.leaf.nullifier, low.leafPreimage.nextKey, nullifier)) {
        throw new WitnessNotProven('nullifier', b, value, 'not-bracketing');
      }
      return undefined;
    },
  };
}
