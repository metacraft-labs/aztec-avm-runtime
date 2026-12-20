// L1-to-L2 message reads: answering `L1TOL2MSGEXISTS` from the node, or refusing by name.
//
// THE READ. A public function that consumes an L1-to-L2 message (every bridge claim does) executes
// `L1TOL2MSGEXISTS(msgHash, leafIndex)`. The AVM answers it from the resident L1-to-L2 tree, which a
// replay starts empty, so without help every such read answers "absent" and the transaction reverts
// where the chain did not.
//
// THE MISSING DATUM, AND WHERE IT NOW COMES FROM. Upstream's hint for the read
// (`getLeafValueHints`: index and value read) does not carry the hash the program compared, and the
// node serves L1-to-L2 messages only BY VALUE (`getL1ToL2MessageMembershipWitness(block, msgHash)`).
// The module's L1-to-L2 overlay records each check as `(leafIndex, msgHash, exists)` and returns
// the records from `avm_l1_to_l2_message_reads`. This file turns those records into a decision.
//
// WHY THE NODE'S ANSWER IS EXACT. The leaf is
// `sha256ToField(abi.encode(sender, recipient, content, secretHash, index))` (aztec-packages
// `l1-contracts/src/core/libraries/crypto/Hash.sol`): the hash commits to its own index, so one hash
// occupies at most one leaf. Messages are inserted at the start of a block and the tree does not
// change inside it, so the tree a transaction in block N saw is the tree at the end of block N, and
// asking at the SETTLING block (not its parent, unlike every other read) is the same question the
// transaction asked.
//
// THE DECISION, and it is deliberately one-sided:
//   * the node's witness at the settling block names exactly the recorded index -> seed the hash at
//     that index and let the next round run;
//   * anything else -> `L1ToL2MessageNotConfirmed`. That includes "no such message", so a
//     transaction that legitimately tests a message that does not exist is refused rather than
//     replayed: an unconfirmed "absent" and a wrong hash look the same to the node, and a refusal
//     loses a replay where a wrong guess would publish a wrong one.

import type { BlockNumber } from '@aztec-labs/foundation/branded-types';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { AztecNode } from '@aztec-labs/stdlib/interfaces/client';
import { MerkleTreeId } from '@aztec-labs/stdlib/trees';

import { L1ToL2MessageReadUnanswerable } from './historical_state.ts';
import { exactLeafIndex } from './leaf_index.ts';

/** The one node method this file uses. Upstream's signature, by `Pick`. Already on the permitted surface. */
export type L1ToL2MessageWitnessSource = Pick<AztecNode, 'getL1ToL2MessageMembershipWitness'>;

/** One `L1TOL2MSGEXISTS` check as the module performed it. */
export type L1ToL2MessageRead = {
  readonly leafIndex: bigint;
  /** Lowercase `0x`-prefixed, 64 hex digits. */
  readonly msgHash: string;
  /** What the module answered, against the tree it was given. */
  readonly exists: boolean;
};

/** One leaf this file decided to seed, and the block its confirmation was taken at. */
export type SeededL1ToL2Message = {
  readonly leafIndex: bigint;
  readonly msgHash: string;
  readonly confirmedAtBlock: BlockNumber;
};

/**
 * The module surface this file needs beyond `ReplayAvmInstance`. Structural, like every host
 * interface in this package, so the browser host satisfies it without a subclass.
 */
export interface L1ToL2MessageCapableInstance {
  /**
   * The records of the last simulation, or `null` when the module has no `avm_l1_to_l2_message_reads`
   * export. `null` RATHER THAN `[]`: an older module and a transaction that made no check are
   * different facts, and only the first is a refusal.
   */
  l1ToL2MessageReads(): readonly unknown[] | null;
  /** `avm_merkle_db_seed_l1_to_l2_message`. Throws on the module's refusal. */
  seedL1ToL2Message(leafIndex: bigint, msgHash: Fr): void;
}

/** Why a read could not be confirmed. A closed set, so a caller can branch on it. */
export const NOT_CONFIRMED_REASONS = [
  'no-witness',
  'index-mismatch',
  'zero-hash',
] as const;
export type NotConfirmedReason = (typeof NOT_CONFIRMED_REASONS)[number];

/**
 * The node did not confirm the message the transaction tested, at the index it tested.
 *
 * Refused rather than answered "absent". See the header: the node cannot tell an absent message
 * from a wrong hash, and a replay built on the wrong one of those would be published as fact.
 */
export class L1ToL2MessageNotConfirmed extends Error {
  readonly kind = 'replay-l1-to-l2-message-not-confirmed' as const;
  readonly txHash: string;
  readonly l2BlockNumber: number;
  readonly leafIndex: bigint;
  readonly msgHash: string;
  readonly reason: NotConfirmedReason;
  /** The index the node returned, when it returned one. */
  readonly witnessIndex: bigint | undefined;

  constructor(
    txHash: string,
    l2BlockNumber: number,
    read: { leafIndex: bigint; msgHash: string },
    reason: NotConfirmedReason,
    witnessIndex?: bigint,
  ) {
    const why = reason === 'no-witness'
      ? 'the node has no such message at that block'
      : reason === 'index-mismatch'
        ? `the node places that hash at leaf index ${witnessIndex}, not ${read.leafIndex}`
        : 'the hash is zero, which an empty leaf also is';
    super(
      `transaction ${txHash} (block ${l2BlockNumber}) checked L1->L2 message ${read.msgHash} at leaf `
        + `index ${read.leafIndex}, and ${why}. An unconfirmed read is REFUSED rather than answered "absent": `
        + `the node cannot tell an absent message from a wrong hash.`,
    );
    this.name = 'L1ToL2MessageNotConfirmed';
    this.txHash = txHash;
    this.l2BlockNumber = l2BlockNumber;
    this.leafIndex = read.leafIndex;
    this.msgHash = read.msgHash;
    this.reason = reason;
    this.witnessIndex = witnessIndex;
  }
}

/** A module's record list could not be read. Named, because a silent `[]` here would read as "no checks". */
export class L1ToL2MessageReadsMalformed extends Error {
  readonly kind = 'replay-l1-to-l2-message-reads-malformed' as const;
  constructor(detail: string) {
    super(`the module's L1->L2 message records are malformed: ${detail}`);
    this.name = 'L1ToL2MessageReadsMalformed';
  }
}

const HASH_HEX = /^0x[0-9a-f]{64}$/;

/** Lowercase `0x` + 64 hex digits from the shapes a msgpack decode or an `Fr` can produce. */
function hashHex(value: unknown, where: string): string {
  if (value instanceof Uint8Array) {
    if (value.length !== 32) throw new L1ToL2MessageReadsMalformed(`${where}: ${value.length} bytes, not 32`);
    return '0x' + Buffer.from(value).toString('hex');
  }
  if (typeof value === 'bigint') {
    if (value < 0n || value >= 1n << 256n) throw new L1ToL2MessageReadsMalformed(`${where}: out of range`);
    return '0x' + value.toString(16).padStart(64, '0');
  }
  if (value instanceof Fr) return value.toString().toLowerCase();
  if (typeof value === 'string') {
    const s = value.toLowerCase();
    if (!HASH_HEX.test(s)) throw new L1ToL2MessageReadsMalformed(`${where}: "${value}" is not 32 hex bytes`);
    return s;
  }
  throw new L1ToL2MessageReadsMalformed(`${where}: unsupported type ${typeof value}`);
}

function leafIndexOf(value: unknown, where: string): bigint {
  if (typeof value === 'bigint' && value >= 0n) return value;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  throw new L1ToL2MessageReadsMalformed(`${where}: leaf index ${String(value)} is not a non-negative integer`);
}

/** Decodes and validates the module's records. Throws `L1ToL2MessageReadsMalformed`, never drops one. */
export function decodeL1ToL2MessageReads(raw: readonly unknown[]): L1ToL2MessageRead[] {
  return raw.map((entry, i) => {
    const where = `record ${i}`;
    if (entry === null || typeof entry !== 'object') throw new L1ToL2MessageReadsMalformed(`${where}: not an object`);
    const r = entry as Record<string, unknown>;
    if (typeof r['exists'] !== 'boolean') throw new L1ToL2MessageReadsMalformed(`${where}: "exists" is not a boolean`);
    return {
      leafIndex: leafIndexOf(r['leafIndex'], where),
      msgHash: hashHex(r['msgHash'], where),
      exists: r['exists'],
    };
  });
}

/** The L1-to-L2 leaf indexes the hints report, ascending and without repeats. */
export function hintedL1ToL2Indexes(result: Record<string, unknown>): bigint[] {
  const hints = (result['hints'] ?? {}) as Record<string, unknown>;
  const raw = (hints['getLeafValueHints'] ?? []) as { treeId?: unknown; index?: unknown }[];
  const indexes = new Set<bigint>();
  for (const h of raw) {
    if (Number(h.treeId) === MerkleTreeId.L1_TO_L2_MESSAGE_TREE) indexes.add(leafIndexOf(h.index, 'hint'));
  }
  return [...indexes].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function key(leafIndex: bigint, msgHash: string): string {
  return `${leafIndex}:${msgHash}`;
}

/**
 * The L1-to-L2 seed, kept across rounds. Keyed by `(index, hash)` so a round can say what it ADDED,
 * which is the loop's termination condition.
 */
export type L1ToL2Seed = Map<string, SeededL1ToL2Message>;

export function emptyL1ToL2Seed(): L1ToL2Seed {
  return new Map();
}

/**
 * Seeds every confirmed leaf into a fresh instance, in ascending index order (the module refuses an
 * index below the tree's size, so the order is a requirement and not a nicety).
 */
export function applyL1ToL2Seed(instance: Pick<L1ToL2MessageCapableInstance, 'seedL1ToL2Message'>, seed: L1ToL2Seed): void {
  const ordered = [...seed.values()].sort((a, b) => (a.leafIndex < b.leafIndex ? -1 : a.leafIndex > b.leafIndex ? 1 : 0));
  for (const s of ordered) instance.seedL1ToL2Message(s.leafIndex, Fr.fromHexString(s.msgHash));
}

/**
 * Decides every read of a round that the seed does not hold yet. Returns how many leaves it added.
 *
 * Throws `L1ToL2MessageNotConfirmed` on the first read the node does not confirm. A read the seed
 * already holds is not asked again.
 */
export async function confirmL1ToL2MessageReads(
  source: L1ToL2MessageWitnessSource,
  settlingBlock: BlockNumber,
  tx: { txHash: string; l2BlockNumber: number },
  reads: readonly L1ToL2MessageRead[],
  seed: L1ToL2Seed,
  /**
   * DEFERRAL, for a round that is not converged. Given, an unconfirmable read is pushed here instead
   * of thrown, and the remaining reads are still decided. The hydration loop passes it on a round
   * that seeded other state: a read's hash is computed by the contract and can depend on storage
   * that round has only just fetched (a bridge's portal address is the measured case), so the
   * round's hash is not yet the transaction's. Omitted, every unconfirmable read refuses at once.
   */
  deferred?: L1ToL2MessageNotConfirmed[],
): Promise<number> {
  let added = 0;
  const refuse = (err: L1ToL2MessageNotConfirmed) => {
    if (deferred === undefined) throw err;
    deferred.push(err);
  };
  for (const read of reads) {
    const k = key(read.leafIndex, read.msgHash);
    if (seed.has(k)) continue;
    if (BigInt(read.msgHash) === 0n) {
      refuse(new L1ToL2MessageNotConfirmed(tx.txHash, tx.l2BlockNumber, read, 'zero-hash'));
      continue;
    }
    const witness = await source.getL1ToL2MessageMembershipWitness(settlingBlock, Fr.fromHexString(read.msgHash));
    if (witness === undefined) {
      refuse(new L1ToL2MessageNotConfirmed(tx.txHash, tx.l2BlockNumber, read, 'no-witness'));
      continue;
    }
    const [witnessIndex] = witness;
    if (witnessIndex !== read.leafIndex) {
      refuse(new L1ToL2MessageNotConfirmed(tx.txHash, tx.l2BlockNumber, read, 'index-mismatch', witnessIndex));
      continue;
    }
    seed.set(k, { leafIndex: read.leafIndex, msgHash: read.msgHash, confirmedAtBlock: settlingBlock });
    added += 1;
  }
  return added;
}

/**
 * The converged round's check. Every L1-to-L2 read the hints report must have a record, and every
 * record must be a seeded `(index, hash)` the module answered `true`. Throws otherwise:
 *
 *   * `L1ToL2MessageReadUnanswerable` when the module has no record export, or a hinted index has
 *     no record (the two instruments disagree);
 *   * `L1ToL2MessageNotConfirmed` is not thrown here: a record the seed does not hold means the loop
 *     converged without deciding it, which is a defect, so it is the read-unanswerable refusal too.
 *
 * Returns the seeded leaves the converged run actually used, for the outcome's provenance.
 */
export function checkConvergedL1ToL2Reads(
  tx: { txHash: string; l2BlockNumber: number },
  result: Record<string, unknown>,
  rawReads: readonly unknown[] | null,
  seed: L1ToL2Seed,
): SeededL1ToL2Message[] {
  const hinted = hintedL1ToL2Indexes(result);
  if (rawReads === null) {
    if (hinted.length === 0) return [];
    throw new L1ToL2MessageReadUnanswerable(tx.txHash, tx.l2BlockNumber, hinted.map(Number));
  }
  const reads = decodeL1ToL2MessageReads(rawReads);
  const recorded = new Set(reads.map((r) => r.leafIndex));
  const unrecorded = hinted.filter((i) => !recorded.has(i));
  if (unrecorded.length > 0) {
    throw new L1ToL2MessageReadUnanswerable(tx.txHash, tx.l2BlockNumber,
      unrecorded.map((i) => exactLeafIndex(i, 'an unrecorded L1->L2 read')));
  }
  const used = new Map<string, SeededL1ToL2Message>();
  for (const r of reads) {
    const s = seed.get(key(r.leafIndex, r.msgHash));
    if (s === undefined || !r.exists) {
      throw new L1ToL2MessageReadUnanswerable(tx.txHash, tx.l2BlockNumber,
        [exactLeafIndex(r.leafIndex, 'an L1->L2 read')]);
    }
    used.set(key(r.leafIndex, r.msgHash), s);
  }
  return [...used.values()];
}
