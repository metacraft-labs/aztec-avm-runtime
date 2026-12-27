// intra_block_prestate.ts — L6: THE STATE TRANSACTION k>0 OF A BLOCK SAW, BUILT FROM THE PARENT
// BLOCK'S STATE AND THE PUBLISHED EFFECTS OF THE TRANSACTIONS BEFORE IT.
//
// Governing text: codetracer-pm `milestones/Aztec-Live-Chain-Replay.milestones.org` L6 ("The
// overlay", "Deliverables", "Verification"), `spec/Planned-Features/Aztec-AVM-Runtime.md` §6.8 and
// `spec/BlockTracer/Chain-Data-Ingestion.md` §3.1. All three are PROPOSED (2026-12-19), not
// approved; this module implements the proposal so it can be reviewed against running code.
//
// ────────────────────────────────────────────────────────────────────────────────────────────────
// WHY THE LIMIT L2 RECORDED WAS NOT STRUCTURAL.
//
// L2 refused every transaction after the first in its block (`IntraBlockPredecessorsUnavailable`)
// because no node method serves the state between two transactions of one block. The NODE does not
// serve it, but the CHAIN determines it: a syncing node builds block N from exactly the parent
// state, the body's effects in body order and the block's L1->L2 message bundle (upstream
// `yarn-project/world-state/src/native/native_world_state.ts` `handleL2BlockAndMessages`: note
// hashes and nullifiers padded PER TRANSACTION to MAX_NOTE_HASHES_PER_TX / MAX_NULLIFIERS_PER_TX,
// public data writes flattened in body order), and the sequencer applies the same effects one
// transaction at a time (`public_processor.ts`, `doTreeInsertionsForPrivateOnlyTx`: "Update the
// state so that the next tx in the loop has the correct .startState").
//
// So the prestate of transaction k is the node's state at N-1 with an OVERLAY `O_k` in front of
// it, built from `body.txEffects[0..k-1]` in body order:
//
//   * publicData   leafSlot -> value, the LAST write in body order wins;
//   * nullifiers   every non-zero nullifier (contract-instance and contract-class deployment
//                  nullifiers included, and each transaction's first nullifier);
//   * noteHashes   absolute leaf index -> note hash, at
//                  `parent.noteHashTree.nextAvailableLeafIndex + j*MAX_NOTE_HASHES_PER_TX + i`.
//                  The padding is per transaction; the formula is TO MEASURE against the live
//                  protocol version, and the `note-hash-index` boundary check below measures it on
//                  every block it runs on.
//
// WHY THIS IS NOT "SEED FROM THE EFFECTS", which Chain-Data-Ingestion §3.1 forbids. Every value the
// overlay supplies is one the chain ITSELF applied before transaction k. A slot no predecessor wrote
// is still answered by the node at N-1. And the overlay is built from 0..k-1 only: transaction k's
// OWN effects never enter it, so the two never-seed rules (its own nullifiers; its own writes'
// post-values) are untouched — and `assertOverlayExcludesOwnEffects` checks that by name against the
// transaction's own `TxEffect`, independently of how the overlay was built.
//
// ────────────────────────────────────────────────────────────────────────────────────────────────
// AZTEC PUBLISHES NO PER-TRANSACTION INTERMEDIATE ROOT, SO NOTHING HERE COMPARES ONE.
//
// `TxEffect` has no root field, and the header and the blob carry end-of-block roots and leaf
// counts only. Correctness therefore rests on two things, neither of them a root:
//
//   C1  per-transaction effect reproduction — `compareToPublishedEffects`, unchanged from L2;
//   C2  per-block BOUNDARY checks — `checkBlockBoundaries` below: the whole-block overlay `O_n`
//       held against the node at N-1 and at N. An overlay that fails one is refused as
//       `IntraBlockOverlayInconsistent` by `verifyIntraBlockBody`, and a replay of k>0 accepts
//       ONLY a body that passed it, so the refusal comes before any replay outcome exists.
//
// What C2 cannot see, stated so nobody infers it can: an intermediate value that a LATER
// transaction (j >= k) overwrote. That is covered only by C1 on transaction j's own replay, which is
// why a block is replayed in one pass, every transaction against its own overlay (`range.ts`).
//
// NO `node:` IMPORT. L4 bundles `replay/src` for the browser.

import { MAX_NOTE_HASHES_PER_TX, MAX_NULLIFIERS_PER_TX } from '@aztec-labs/constants';
import { BlockNumber } from '@aztec-labs/foundation/branded-types';
import { Fr } from '@aztec-labs/foundation/curves/bn254';

import { IntraBlockOverlayInconsistent } from './historical_state.ts';
import type { MembershipWitnessSource } from './membership_witness_source.ts';
import { exactLeafIndex } from './leaf_index.ts';

export { IntraBlockOverlayInconsistent } from './historical_state.ts';

// ---------------------------------------------------------------------------------------------
// The protocol facts the overlay rests on
// ---------------------------------------------------------------------------------------------

/**
 * The per-transaction padding the node applies when it inserts a block's effects.
 *
 * Upstream's own constants, not a transcription: `handleL2BlockAndMessages` pads each
 * transaction's note hashes and nullifiers to these lengths, so a block of n transactions moves
 * each tree's `nextAvailableLeafIndex` by exactly n times the constant. The leaf-count boundary
 * checks below assert that on every block, which is how a protocol version that pads differently
 * shows up as a named refusal rather than as misplaced note hashes.
 */
export const INTRA_BLOCK_PADDING = Object.freeze({
  noteHashesPerTx: MAX_NOTE_HASHES_PER_TX,
  nullifiersPerTx: MAX_NULLIFIERS_PER_TX,
});

// ---------------------------------------------------------------------------------------------
// The block body, normalised
// ---------------------------------------------------------------------------------------------

/** A field as upstream's `Fr`, a hex string, or a bigint. Normalised by `fieldKey`. */
export type FieldLike = { toString(): string } | string | bigint;

/** The part of upstream's `TxEffect` the overlay reads. Structural, so a hand-built body is one. */
export type TxEffectLike = {
  readonly txHash: FieldLike;
  readonly noteHashes: readonly FieldLike[];
  readonly nullifiers: readonly FieldLike[];
  readonly publicDataWrites: readonly { readonly leafSlot: FieldLike; readonly value: FieldLike }[];
};

/** The part of upstream's `StateReference` the leaf-count checks read. */
export type StateReferenceLike = {
  readonly partial: {
    readonly noteHashTree: { readonly nextAvailableLeafIndex: number | bigint };
    readonly nullifierTree: { readonly nextAvailableLeafIndex: number | bigint };
    readonly publicDataTree: { readonly nextAvailableLeafIndex: number | bigint };
  };
};

/** One transaction's effects, every field a canonical 64-digit lowercase hex string. */
export type BodyEffect = {
  readonly txIndex: number;
  readonly txHash: string;
  readonly noteHashes: readonly string[];
  readonly nullifiers: readonly string[];
  readonly publicDataWrites: readonly { readonly slot: string; readonly value: string }[];
};

/** The three leaf counts of a block boundary, read from a header's `state`. */
export type BoundaryLeafCounts = {
  readonly noteHashes: bigint;
  readonly nullifiers: bigint;
  readonly publicData: bigint;
};

/**
 * Block N's body, in body order, with the leaf counts at both of its boundaries.
 *
 * `parent` is `header.state` at N-1 (from `getBlockData(N-1)`), `block` is `header.state` at N.
 * Both are needed: the parent's note-hash count is where the index formula starts, and the
 * difference between the two is what the leaf-count checks hold the body against.
 */
export type IntraBlockBody = {
  readonly blockNumber: number;
  readonly txEffects: readonly BodyEffect[];
  readonly parent: BoundaryLeafCounts;
  readonly block: BoundaryLeafCounts;
};

/**
 * A field as a canonical key: lowercase, `0x`, 64 hex digits.
 *
 * ONE SPELLING PER VALUE, because the overlay is a set of maps and a value spelled two ways is two
 * keys: a predecessor's write that missed its slot by a leading zero would silently fall through to
 * the node's stale answer, which is the exact defect this module exists to remove. Anything that is
 * not a hex field is REFUSED rather than coerced — a coerced zero is a plausible wrong value.
 */
export function fieldKey(value: FieldLike): string {
  if (typeof value === 'bigint') {
    if (value < 0n) throw new TypeError(`fieldKey: negative field ${value}`);
    return `0x${value.toString(16).padStart(64, '0')}`;
  }
  const text = (typeof value === 'string' ? value : String(value)).toLowerCase();
  if (!/^0x[0-9a-f]{1,64}$/.test(text)) {
    throw new TypeError(`fieldKey: '${text.slice(0, 80)}' is not a hex field element`);
  }
  return `0x${BigInt(text).toString(16).padStart(64, '0')}`;
}

const ZERO_KEY = fieldKey(0n);

function countsOf(state: StateReferenceLike): BoundaryLeafCounts {
  return {
    noteHashes: BigInt(state.partial.noteHashTree.nextAvailableLeafIndex),
    nullifiers: BigInt(state.partial.nullifierTree.nextAvailableLeafIndex),
    publicData: BigInt(state.partial.publicDataTree.nextAvailableLeafIndex),
  };
}

/** Normalise upstream's body and the two headers' states into an `IntraBlockBody`. */
export function intraBlockBodyFrom(args: {
  readonly blockNumber: number;
  readonly txEffects: readonly TxEffectLike[];
  readonly parentState: StateReferenceLike;
  readonly blockState: StateReferenceLike;
}): IntraBlockBody {
  return {
    blockNumber: args.blockNumber,
    txEffects: args.txEffects.map((e, txIndex) => ({
      txIndex,
      txHash: fieldKey(e.txHash),
      noteHashes: e.noteHashes.map(fieldKey),
      nullifiers: e.nullifiers.map(fieldKey),
      publicDataWrites: e.publicDataWrites.map((w) => ({ slot: fieldKey(w.leafSlot), value: fieldKey(w.value) })),
    })),
    parent: countsOf(args.parentState),
    block: countsOf(args.blockState),
  };
}

// ---------------------------------------------------------------------------------------------
// The overlay
// ---------------------------------------------------------------------------------------------

/** `O_k`: what transactions 0..k-1 of the block did to the trees, keyed for reads. */
export type IntraBlockOverlay = {
  readonly blockNumber: number;
  /** k. The transaction this overlay is the prestate of. */
  readonly txIndex: number;
  /** The transactions whose effects are in it, in body order. */
  readonly predecessors: readonly { readonly txIndex: number; readonly txHash: string }[];
  /** slot -> the last value a predecessor wrote, and which predecessor wrote it. */
  readonly publicData: ReadonlyMap<string, { readonly value: string; readonly fromTxIndex: number }>;
  /** nullifier -> the predecessor that emitted it. */
  readonly nullifiers: ReadonlyMap<string, number>;
  /** absolute note-hash leaf index -> the note hash there, and the predecessor that emitted it. */
  readonly noteHashes: ReadonlyMap<number, { readonly noteHash: string; readonly fromTxIndex: number }>;
  /**
   * Nullifiers emitted by transaction k ITSELF or by a SUCCESSOR (j > k). Not part of the prestate;
   * kept so a contract deployed only later in the block reads as absent, as it did on chain, rather
   * than being seeded because `getContract` at the settling block resolves it.
   */
  readonly laterNullifiers: ReadonlyMap<string, number>;
};

/**
 * Build `O_k` from `body.txEffects[0..k-1]`, in body order.
 *
 * `includeOwnEffectsForControls` builds from 0..k instead — control N5 ("own effects leaked into
 * the overlay"). EXPORTED FOR THE CONTROL AND FOR NOTHING ELSE; `assertOverlayExcludesOwnEffects`
 * must refuse what it builds, and the control exists to show that it does.
 */
export function buildIntraBlockOverlay(
  body: IntraBlockBody,
  txIndex: number,
  options: { readonly includeOwnEffectsForControls?: boolean } = {},
): IntraBlockOverlay {
  if (!Number.isInteger(txIndex) || txIndex < 0 || txIndex >= body.txEffects.length) {
    throw new RangeError(
      `buildIntraBlockOverlay: index ${txIndex} is not a transaction of block ${body.blockNumber}, `
        + `whose body holds ${body.txEffects.length}`);
  }
  const end = options.includeOwnEffectsForControls === true ? txIndex + 1 : txIndex;
  const publicData = new Map<string, { value: string; fromTxIndex: number }>();
  const nullifiers = new Map<string, number>();
  const noteHashes = new Map<number, { noteHash: string; fromTxIndex: number }>();
  const laterNullifiers = new Map<string, number>();
  const predecessors: { txIndex: number; txHash: string }[] = [];
  const start = exactLeafIndex(body.parent.noteHashes, `block ${body.blockNumber}'s parent note-hash leaf count`);

  for (const effect of body.txEffects) {
    const j = effect.txIndex;
    if (j >= end) {
      for (const n of effect.nullifiers) if (n !== ZERO_KEY && !laterNullifiers.has(n)) laterNullifiers.set(n, j);
      continue;
    }
    predecessors.push({ txIndex: j, txHash: effect.txHash });
    // LAST WRITER WINS: body order is application order, so a later `set` is a later write.
    for (const w of effect.publicDataWrites) publicData.set(w.slot, { value: w.value, fromTxIndex: j });
    for (const n of effect.nullifiers) if (n !== ZERO_KEY) nullifiers.set(n, j);
    effect.noteHashes.forEach((h, i) => {
      if (h !== ZERO_KEY) noteHashes.set(noteHashLeafIndex(start, j, i), { noteHash: h, fromTxIndex: j });
    });
  }
  return { blockNumber: body.blockNumber, txIndex, predecessors, publicData, nullifiers, noteHashes, laterNullifiers };
}

/** The padded index of note hash `i` of transaction `j`, given the parent's note-hash leaf count. */
export function noteHashLeafIndex(parentNextAvailable: number, txIndex: number, i: number): number {
  return parentNextAvailable + txIndex * INTRA_BLOCK_PADDING.noteHashesPerTx + i;
}

// ---------------------------------------------------------------------------------------------
// The view the hydration loop reads through
// ---------------------------------------------------------------------------------------------

/** A public-data read the overlay answers, or "not ours: ask the node at N-1". */
export type OverlayPublicDataRead =
  | { readonly from: 'overlay'; readonly value: string; readonly fromTxIndex: number }
  | { readonly from: 'parent' };

/** A nullifier the overlay answers, or "not ours: ask the node at N-1". */
export type OverlayNullifierRead =
  /** A predecessor emitted it: present when transaction k ran. */
  | { readonly from: 'overlay'; readonly present: true; readonly fromTxIndex: number }
  /** Transaction k or a successor emitted it: ABSENT when transaction k ran. */
  | { readonly from: 'later-in-block'; readonly present: false; readonly emittedByTxIndex: number }
  | { readonly from: 'parent' };

/**
 * THE SEAM `answerQueries` READS THROUGH, IN FRONT OF `HistoricalStateSource`.
 *
 * Deliberately not a synthetic witness source: an overlay answer is not a membership witness and
 * dressing it up as one would invent sibling paths nobody computed. Each method answers from the
 * overlay or says "parent", and the caller asks the node exactly as it did before L6.
 */
export interface PrestateView {
  readonly txIndex: number;
  readPublicData(slot: FieldLike): OverlayPublicDataRead;
  nullifierExists(nullifier: FieldLike): OverlayNullifierRead;
  /** The note hash a predecessor placed at this absolute index, or `undefined`. */
  noteHashAt(index: number): { readonly noteHash: string; readonly fromTxIndex: number } | undefined;
}

export function prestateViewOf(overlay: IntraBlockOverlay): PrestateView {
  return {
    txIndex: overlay.txIndex,
    readPublicData(slot) {
      const hit = overlay.publicData.get(fieldKey(slot));
      return hit === undefined ? { from: 'parent' } : { from: 'overlay', value: hit.value, fromTxIndex: hit.fromTxIndex };
    },
    nullifierExists(nullifier) {
      const key = fieldKey(nullifier);
      const before = overlay.nullifiers.get(key);
      if (before !== undefined) return { from: 'overlay', present: true, fromTxIndex: before };
      const later = overlay.laterNullifiers.get(key);
      if (later !== undefined) return { from: 'later-in-block', present: false, emittedByTxIndex: later };
      return { from: 'parent' };
    },
    noteHashAt(index) {
      return overlay.noteHashes.get(index);
    },
  };
}

// ---------------------------------------------------------------------------------------------
// The exclusion invariant (control N5)
// ---------------------------------------------------------------------------------------------

/**
 * Refuse an overlay that holds any of transaction k's OWN effects. Check `own-effects-excluded`.
 *
 * INDEPENDENT OF HOW THE OVERLAY WAS BUILT, which is the point: it reads the transaction's own
 * `TxEffect` (the yardstick, fetched by hash) and not the body, so a builder whose bound slipped
 * from `< k` to `<= k` is caught here rather than trusted. Nullifiers and note hashes are unique on
 * chain, so one of the transaction's own in the overlay is proof of a leak; a predecessor index at
 * or past k, or a predecessor carrying the transaction's own hash, is the same proof by provenance.
 * An own WRITE's slot in the overlay is NOT a leak — a predecessor may have written the same slot —
 * and is not refused.
 */
export function assertOverlayExcludesOwnEffects(
  overlay: IntraBlockOverlay,
  own: { readonly txHash: FieldLike; readonly nullifiers: readonly FieldLike[]; readonly noteHashes: readonly FieldLike[] },
): void {
  const failures: string[] = [];
  const ownHash = fieldKey(own.txHash);
  for (const p of overlay.predecessors) {
    if (p.txIndex >= overlay.txIndex) failures.push(`the overlay of index ${overlay.txIndex} holds transaction ${p.txIndex}'s effects`);
    if (p.txHash === ownHash) failures.push(`the overlay holds the effects of ${ownHash}, the transaction being replayed`);
  }
  for (const n of own.nullifiers) {
    const key = fieldKey(n);
    if (key !== ZERO_KEY && overlay.nullifiers.has(key)) failures.push(`own nullifier ${key} is in the overlay`);
  }
  const placed = new Set<string>([...overlay.noteHashes.values()].map((v) => v.noteHash));
  for (const h of own.noteHashes) {
    const key = fieldKey(h);
    if (key !== ZERO_KEY && placed.has(key)) failures.push(`own note hash ${key} is in the overlay`);
  }
  if (failures.length > 0) {
    throw new IntraBlockOverlayInconsistent(overlay.blockNumber, overlay.txIndex,
      failures.map((detail) => ({ check: 'own-effects-excluded', detail })));
  }
}

// ---------------------------------------------------------------------------------------------
// C2: the per-block boundary checks
// ---------------------------------------------------------------------------------------------

/** The checks, by the names a refusal carries. Spec L6 ▸ Verification, `…_inconsistency_refuses`. */
export const BOUNDARY_CHECKS = [
  /** For every slot of O_n, `getPublicDataWitness(N, slot)` holds the body's last write. */
  'public-data-last-write',
  /** Every non-zero nullifier of the block is present at N. */
  'nullifier-present-at-block',
  /** …and absent at N-1: the protocol rejects duplicates, so one present before is a wrong body. */
  'nullifier-absent-at-parent',
  /** Δ note-hash `nextAvailableLeafIndex` (N-1 -> N) == n * MAX_NOTE_HASHES_PER_TX. */
  'note-hash-leaf-count',
  /** Δ nullifier `nextAvailableLeafIndex` == n * MAX_NULLIFIERS_PER_TX. */
  'nullifier-leaf-count',
  /** Δ public-data `nextAvailableLeafIndex` == the number of O_n slots absent at N-1. */
  'public-data-leaf-count',
  /** Each note hash's `getNoteHashMembershipWitness(N, h)` index equals the padded formula's. */
  'note-hash-index',
] as const;
export type BoundaryCheck = (typeof BOUNDARY_CHECKS)[number];

/** The checks a replay of one transaction adds on top of the block's. */
export const SUBJECT_CHECKS = ['subject-at-index', 'own-effects-excluded'] as const;

export type BoundaryFailure = { readonly check: string; readonly detail: string };

/** The node methods C2 reaches. All three are on L0's permitted fourteen (`node_surface.ts`). */
export const BOUNDARY_METHODS = [
  'getPublicDataWitness', 'getNullifierMembershipWitness', 'getNoteHashMembershipWitness',
] as const;
export type BoundarySource = Pick<MembershipWitnessSource, (typeof BOUNDARY_METHODS)[number]>;

export type BoundaryReport = {
  readonly blockNumber: number;
  readonly transactions: number;
  /** One entry per check: how many items it looked at, and how many failed. */
  readonly checks: readonly { readonly check: BoundaryCheck; readonly examined: number; readonly failed: number }[];
  readonly failures: readonly BoundaryFailure[];
  readonly consistent: boolean;
};

/**
 * Hold the whole-block overlay `O_n` against the node at N-1 and N. Never throws on a failed check;
 * it REPORTS, so a test can assert each check individually. `verifyIntraBlockBody` is the refusal.
 */
export async function checkBlockBoundaries(source: BoundarySource, body: IntraBlockBody): Promise<BoundaryReport> {
  const n = body.txEffects.length;
  const N = BlockNumber(body.blockNumber);
  const parent = BlockNumber(body.blockNumber - 1);
  const whole = n === 0 ? undefined : buildIntraBlockOverlay(body, n - 1, { includeOwnEffectsForControls: true });
  const failures: BoundaryFailure[] = [];
  const tally = new Map<BoundaryCheck, { examined: number; failed: number }>(
    BOUNDARY_CHECKS.map((c) => [c, { examined: 0, failed: 0 }]));
  const examine = (check: BoundaryCheck, ok: boolean, detail: () => string) => {
    const t = tally.get(check)!;
    t.examined += 1;
    if (!ok) { t.failed += 1; failures.push({ check, detail: detail() }); }
  };

  // ---- leaf counts against the two headers ------------------------------------------------------
  const deltaNoteHashes = body.block.noteHashes - body.parent.noteHashes;
  const deltaNullifiers = body.block.nullifiers - body.parent.nullifiers;
  const deltaPublicData = body.block.publicData - body.parent.publicData;
  const wantNoteHashes = BigInt(n) * BigInt(INTRA_BLOCK_PADDING.noteHashesPerTx);
  const wantNullifiers = BigInt(n) * BigInt(INTRA_BLOCK_PADDING.nullifiersPerTx);
  examine('note-hash-leaf-count', deltaNoteHashes === wantNoteHashes, () =>
    `the note-hash tree grew by ${deltaNoteHashes} between blocks ${parent} and ${N}; a body of ${n} `
      + `transaction(s) padded to ${INTRA_BLOCK_PADDING.noteHashesPerTx} each accounts for ${wantNoteHashes}`);
  examine('nullifier-leaf-count', deltaNullifiers === wantNullifiers, () =>
    `the nullifier tree grew by ${deltaNullifiers}; a body of ${n} transaction(s) padded to `
      + `${INTRA_BLOCK_PADDING.nullifiersPerTx} each accounts for ${wantNullifiers}`);

  // ---- public data: the last write per slot, and the slots that were new ----------------------
  let absentAtParent = 0;
  for (const [slot, { value, fromTxIndex }] of whole?.publicData ?? []) {
    const atBlock = publicDataLeaf(await source.getPublicDataWitness(N, Fr.fromHexString(slot)));
    examine('public-data-last-write', atBlock !== undefined && atBlock.slot === slot && atBlock.value === value, () =>
      `slot ${slot}: the body's last write (transaction ${fromTxIndex}) is ${value}, and the node at `
        + `block ${N} holds ${atBlock === undefined ? 'no leaf' : atBlock.slot === slot ? atBlock.value : 'no leaf at that slot'}`);
    const atParent = publicDataLeaf(await source.getPublicDataWitness(parent, Fr.fromHexString(slot)));
    if (atParent === undefined || atParent.slot !== slot) absentAtParent += 1;
  }
  examine('public-data-leaf-count', deltaPublicData === BigInt(absentAtParent), () =>
    `the public-data tree grew by ${deltaPublicData} between blocks ${parent} and ${N}, and the body `
      + `writes ${absentAtParent} slot(s) the node did not hold at block ${parent}`);

  // ---- nullifiers ------------------------------------------------------------------------------
  for (const [nullifier, fromTxIndex] of whole?.nullifiers ?? []) {
    const at = Fr.fromHexString(nullifier);
    const present = await source.getNullifierMembershipWitness(N, at);
    examine('nullifier-present-at-block', present !== undefined && present !== null, () =>
      `nullifier ${nullifier} (transaction ${fromTxIndex}) is not in the nullifier tree at block ${N}`);
    const before = await source.getNullifierMembershipWitness(parent, at);
    examine('nullifier-absent-at-parent', before === undefined || before === null, () =>
      `nullifier ${nullifier} (transaction ${fromTxIndex}) was already in the tree at block ${parent}`);
  }

  // ---- note hashes at their padded indexes -----------------------------------------------------
  for (const [index, { noteHash, fromTxIndex }] of whole?.noteHashes ?? []) {
    const witness = await source.getNoteHashMembershipWitness(N, Fr.fromHexString(noteHash));
    const got = witness === undefined || witness === null ? undefined : BigInt(witness.leafIndex);
    examine('note-hash-index', got === BigInt(index), () =>
      `note hash ${noteHash} (transaction ${fromTxIndex}) is at index ${index} by the padded formula, `
        + `and the node at block ${N} says ${got === undefined ? 'it is not in the tree' : `index ${got}`}`);
  }

  return {
    blockNumber: body.blockNumber,
    transactions: n,
    checks: BOUNDARY_CHECKS.map((check) => ({ check, ...tally.get(check)! })),
    failures,
    consistent: failures.length === 0,
  };
}

/** A public-data witness's leaf as canonical keys, or `undefined` for "the node had none". */
function publicDataLeaf(witness: unknown): { slot: string; value: string } | undefined {
  const leaf = (witness as { leafPreimage?: { leaf?: { slot?: FieldLike; value?: FieldLike } } } | undefined | null)
    ?.leafPreimage?.leaf;
  if (leaf?.slot === undefined || leaf.value === undefined) return undefined;
  return { slot: fieldKey(leaf.slot), value: fieldKey(leaf.value) };
}

/** A body that passed C2. Only `verifyIntraBlockBody` makes one; a replay of k>0 takes nothing else. */
export type VerifiedIntraBlockBody = {
  readonly body: IntraBlockBody;
  readonly report: BoundaryReport;
  /**
   * The headers C2's answers were proven against (N's and N-1's), when the caller had them. A
   * replay that uses this body proves its own answers against the SAME headers: it refuses a
   * settling header that differs from N's here, and takes N-1's from here, not from a second request.
   */
  readonly headers?: { readonly block: HeaderWithArchive; readonly parent: HeaderWithArchive };
};

/** A header and the archive snapshot after its block (`getBlock`, `getBlockData`). */
export type HeaderWithArchive = { readonly header: unknown; readonly archive?: unknown };

const VERIFIED = new WeakSet<VerifiedIntraBlockBody>();

/** Whether this value came out of `verifyIntraBlockBody`, as opposed to being assembled by hand. */
export function isVerifiedIntraBlockBody(value: unknown): value is VerifiedIntraBlockBody {
  return typeof value === 'object' && value !== null && VERIFIED.has(value as VerifiedIntraBlockBody);
}

/**
 * Run C2 and refuse an inconsistent body by name. THE REFUSAL COMES BEFORE ANY REPLAY: a replay of
 * k>0 accepts only the value this returns (`isVerifiedIntraBlockBody`), so there is no path on which
 * an outcome exists for an overlay that failed a boundary check.
 */
export async function verifyIntraBlockBody(
  source: BoundarySource,
  body: IntraBlockBody,
  headers?: VerifiedIntraBlockBody['headers'],
): Promise<VerifiedIntraBlockBody> {
  const report = await checkBlockBoundaries(source, body);
  if (!report.consistent) {
    throw new IntraBlockOverlayInconsistent(body.blockNumber, undefined, report.failures);
  }
  const verified: VerifiedIntraBlockBody = Object.freeze(headers === undefined ? { body, report } : { body, report, headers });
  VERIFIED.add(verified);
  return verified;
}

// ---------------------------------------------------------------------------------------------
// The overlay for one subject
// ---------------------------------------------------------------------------------------------

/** What `ReplayOutcome.intraBlock` carries: where the prestate came from, leaf by leaf. */
export type IntraBlockProvenance = {
  readonly blockNumber: number;
  readonly txIndexInBlock: number;
  /**
   * `applied`: the overlay answered reads; `off`: control N1, k>0 replayed against N-1 alone;
   * `empty`: k = 0, whose overlay holds nothing by construction.
   */
  readonly overlay: 'applied' | 'off' | 'empty';
  readonly predecessors: readonly { readonly txIndex: number; readonly txHash: string }[];
  /** Every seeded leaf whose value came from a predecessor, and which one. */
  readonly leaves: readonly { readonly tree: 'nullifier' | 'public-data' | 'note-hash'; readonly key: string; readonly fromTxIndex: number }[];
  /** C2 for the block, as `verifyIntraBlockBody` ran it. Absent only for k = 0 without a body. */
  readonly boundary: BoundaryReport | undefined;
};

/**
 * The overlay for transaction k, after the checks that depend on k: that the body at index k IS
 * this transaction (`subject-at-index`) and that its own effects are not in it
 * (`own-effects-excluded`). Both refuse as `IntraBlockOverlayInconsistent`.
 */
export function overlayForSubject(
  verified: VerifiedIntraBlockBody,
  subject: {
    readonly txHash: FieldLike;
    readonly l2BlockNumber: number;
    readonly txIndexInBlock: number;
    readonly nullifiers: readonly FieldLike[];
    readonly noteHashes: readonly FieldLike[];
  },
  options: { readonly includeOwnEffectsForControls?: boolean } = {},
): IntraBlockOverlay {
  const { body } = verified;
  const k = subject.txIndexInBlock;
  const failures: BoundaryFailure[] = [];
  if (body.blockNumber !== subject.l2BlockNumber) {
    failures.push({ check: 'subject-at-index',
      detail: `the body is block ${body.blockNumber}'s and the transaction settled in block ${subject.l2BlockNumber}` });
  } else if (body.txEffects[k]?.txHash !== fieldKey(subject.txHash)) {
    failures.push({ check: 'subject-at-index',
      detail: `the body's transaction at index ${k} is ${body.txEffects[k]?.txHash ?? '(none)'}, not `
        + `${fieldKey(subject.txHash)}: the predecessors the body names are not this transaction's` });
  }
  if (failures.length > 0) throw new IntraBlockOverlayInconsistent(body.blockNumber, k, failures);
  const overlay = buildIntraBlockOverlay(body, k, options);
  assertOverlayExcludesOwnEffects(overlay, subject);
  return overlay;
}

// ---------------------------------------------------------------------------------------------
// The controls: perturbed bodies that C2 must refuse
// ---------------------------------------------------------------------------------------------

/** The controls of L6's N1-N5, spelled as `replay_block.mjs --control` takes them. */
export const INTRA_BLOCK_CONTROLS = ['overlay-off', 'drop-predecessor', 'perturb', 'reorder', 'leak-own'] as const;
export type IntraBlockControl = (typeof INTRA_BLOCK_CONTROLS)[number];

/** A control was asked of a subject it cannot be applied to. Not a refusal of the replay. */
export class IntraBlockControlNotApplicable extends Error {
  readonly kind = 'replay-intra-block-control-not-applicable' as const;
  readonly control: IntraBlockControl;
  readonly txIndexInBlock: number;

  constructor(control: IntraBlockControl, blockNumber: number, txIndexInBlock: number, why: string) {
    super(`control ${control} cannot be applied to transaction ${txIndexInBlock} of block `
      + `${blockNumber}: ${why}. The subject is not evidence either way, so it is named rather than counted.`);
    this.name = 'IntraBlockControlNotApplicable';
    this.control = control;
    this.txIndexInBlock = txIndexInBlock;
  }
}

/** For each slot, the index of the last transaction in the body that writes it. */
function lastWriters(body: IntraBlockBody): Map<string, number> {
  const last = new Map<string, number>();
  for (const e of body.txEffects) for (const w of e.publicDataWrites) last.set(w.slot, e.txIndex);
  return last;
}

/** The index of a transaction's last write to `slot` (ES2022 has no `findLastIndex`). */
function lastIndexOfSlot(writes: readonly { readonly slot: string }[], slot: string): number {
  for (let i = writes.length - 1; i >= 0; i -= 1) if (writes[i]!.slot === slot) return i;
  return -1;
}

function reindexed(body: IntraBlockBody, effects: readonly BodyEffect[]): IntraBlockBody {
  return { ...body, txEffects: effects.map((e, txIndex) => ({ ...e, txIndex })) };
}

/**
 * The body as control N2, N3 or N4 perturbs it, for the replay of transaction k. EXPORTED FOR THE
 * CONTROLS AND FOR NOTHING ELSE. The result is UNVERIFIED and goes through `verifyIntraBlockBody`
 * like any other body, which must refuse it: that is the control.
 *
 *   drop-predecessor  N2  transaction k-1 removed;
 *   perturb           N3  one value altered, slot kept — the final value of a slot whose last
 *                         writer in the body is a predecessor, so it is in O_k AND visible to C2;
 *   reorder           N4  two adjacent predecessors that write one slot swapped, chosen so C2 can
 *                         see it: the slot's last writer changes, or a note hash changes index.
 */
export function perturbBodyForControls(
  body: IntraBlockBody,
  txIndex: number,
  control: 'drop-predecessor' | 'perturb' | 'reorder',
): IntraBlockBody {
  const k = txIndex;
  if (k < 1 || k >= body.txEffects.length) {
    throw new IntraBlockControlNotApplicable(control, body.blockNumber, k, 'it has no predecessor in the block');
  }
  const effects = [...body.txEffects];
  if (control === 'drop-predecessor') {
    effects.splice(k - 1, 1);
    return reindexed(body, effects);
  }
  const last = lastWriters(body);
  if (control === 'perturb') {
    for (let j = k - 1; j >= 0; j -= 1) {
      const e = effects[j]!;
      for (let w = e.publicDataWrites.length - 1; w >= 0; w -= 1) {
        const write = e.publicDataWrites[w]!;
        if (last.get(write.slot) !== j || lastIndexOfSlot(e.publicDataWrites, write.slot) !== w) continue;
        const altered = fieldKey((BigInt(write.value) + 1n) % Fr.MODULUS);
        const writes = e.publicDataWrites.map((x, i) => (i === w ? { slot: x.slot, value: altered } : x));
        effects[j] = { ...e, publicDataWrites: writes };
        return reindexed(body, effects);
      }
    }
    throw new IntraBlockControlNotApplicable(control, body.blockNumber, k,
      'no slot whose last writer in the body is a predecessor');
  }
  // reorder. A swap C2 can SEE: the pair must write one slot with different values (that is what
  // makes O_k wrong), and either the later of the two is that slot's last writer in the body (the
  // last-write check sees it) or one of the pair emitted a note hash (the padded indexes move and
  // the note-hash-index check sees it). A swap of two effects that commute at the block's end is
  // invisible to C2 — only C1 on a replay could see it — and is not offered as this control.
  for (let j = k - 2; j >= 0; j -= 1) {
    const a = effects[j]!;
    const b = effects[j + 1]!;
    const bValues = new Map(b.publicDataWrites.map((w) => [w.slot, w.value]));
    // `a`'s own LAST write of the slot is what it leaves behind, so that is the value compared.
    const differing = a.publicDataWrites.filter((w) => bValues.get(w.slot) !== undefined
      && a.publicDataWrites[lastIndexOfSlot(a.publicDataWrites, w.slot)]!.value !== bValues.get(w.slot));
    if (differing.length === 0) continue;
    const movesNoteHashes = [...a.noteHashes, ...b.noteHashes].some((c) => c !== ZERO_KEY);
    if (!movesNoteHashes && !differing.some((w) => last.get(w.slot) === j + 1)) continue;
    effects[j] = b;
    effects[j + 1] = a;
    return reindexed(body, effects);
  }
  throw new IntraBlockControlNotApplicable(control, body.blockNumber, k,
    'no two adjacent predecessors write one slot with different values in a way the boundary checks can see');
}

/**
 * Whether transaction k's replay READ a slot or a nullifier a predecessor wrote — the subjects on
 * which control N1 (`overlay-off`) must mismatch or refuse. Read from the replay's own seed, so it is
 * the AVM's read set and not a guess at one.
 */
export function readsPredecessorEffects(
  overlay: IntraBlockOverlay,
  seed: { readonly publicData: ReadonlyMap<string, unknown>; readonly nullifiers: ReadonlyMap<string, unknown> },
): { readonly slots: readonly string[]; readonly nullifiers: readonly string[] } {
  const slots = [...seed.publicData.keys()].map(fieldKey).filter((s) => overlay.publicData.has(s));
  const nullifiers = [...seed.nullifiers.keys()].map(fieldKey).filter((n) => overlay.nullifiers.has(n));
  return { slots, nullifiers };
}
