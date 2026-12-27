// replay_execution.ts — L2: THE AVM EXECUTING A SETTLED TRANSACTION, AND THE COMPARISON THAT SAYS
// WHETHER IT SAW WHAT THAT TRANSACTION SAW.
//
// `historical_state.ts` establishes WHERE the state comes from and why the milestone's two routes
// are closed. This module is the loop that uses it, the declaration of what the roots are NOT, and
// the comparison against the chain's own published answer.
//
// ────────────────────────────────────────────────────────────────────────────────────────────────
// THE ROOT CHECK EXISTS AND ITS ANSWER IS "NO", WHICH IS THE DELIVERABLE AND NOT A FAILURE.
//
// The milestone asks for "a root check: after hydration, the tree roots equal the block's state
// reference", with the reason "a wrong merkle root is worse than a missing one, because everything
// downstream believes it."
//
// THE ROOTS DO NOT MATCH AND THEY CANNOT. Route 3 seeds the leaves ONE TRANSACTION READS into a tree
// that starts at genesis with 128 prefilled leaves; the chain's tree at the same block holds over a
// million. A root is a function of every leaf, so a tree holding fifteen of them has a different
// root by construction, not by error.
//
// So the check is built, run, and REPORTS THE DIVERGENCE — and `declareTreeRoots` makes that
// statement a VALUE that travels with the outcome, because the milestone's own reason applies with
// the sign flipped: a recording that carried the chain's state reference in its metadata while its
// execution ran against a genesis-anchored tree would be a wrong root that everything downstream
// believes. L3 must render this, not hide it.
//
// WHAT IS ACTUALLY FAITHFUL, STATED PRECISELY SO NOBODY HAS TO INFER IT: the VALUES the transaction
// read are the chain's, at the settling block's parent, fetched per-slot; the MEMBERSHIP PROOFS
// around them are the resident tree's. Every AVM opcode this campaign's subjects use — SLOAD,
// SSTORE, NULLIFIEREXISTS, EMITNULLIFIER — is a question about a VALUE, and the AVM checks its
// proofs against its OWN tree's roots rather than against a root the transaction carries. That is
// why the execution is faithful and the roots are not, and it is a property to be measured per
// transaction rather than assumed: `compareToPublishedEffects` is the measurement.
//
// ────────────────────────────────────────────────────────────────────────────────────────────────
// A FRESH MODULE PER ROUND, AND THE REASON IS NOT TIDINESS.
//
// The resident DB has no reset. A round that reused the previous round's tree would execute against
// the UNION of two seedings, so "the loop converged" would mean "the accumulated tree eventually
// answered everything" rather than "this seed is sufficient" — and the final run, the one whose
// outcome is reported, would be the only one that had ever had the whole seed. Instantiating a new
// module each round makes the reported run a run against exactly the reported seed.

import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import { BlockNumber } from '@aztec-labs/foundation/branded-types';

import type { ExecutionStep } from '../../node-host/src/steps.ts';

import {
  HydrationDidNotConverge,
  IntraBlockPredecessorsUnavailable,
  L1ToL2MessageReadUnanswerable,
  ModuleRefusedReplay,
  NoteHashReadUnanswerable,
  answerQueries,
  emptySeed,
  seedSize,
  type HistoricalStateSource,
  type HydrationRound,
  type ResidentSeed,
  type SeededLeaf,
  type SkippedQuery,
  type WorldStateQuery,
} from './historical_state.ts';
import { checkReplayBudget, startReplayBudget, type ReplayBudget } from './replay_budget.ts';
import { provenStateSource, sameBlockHeader, WitnessNotProven, type ProvableNodeSource } from './witness_proof.ts';
import { exactLeafIndex } from './leaf_index.ts';
import { resolvePublicContracts, type SettledTransaction } from './settled_transaction.ts';
import {
  isVerifiedIntraBlockBody,
  noteHashLeafIndex,
  overlayForSubject,
  prestateViewOf,
  type IntraBlockOverlay,
  type IntraBlockProvenance,
  type PrestateView,
  type VerifiedIntraBlockBody,
} from './intra_block_prestate.ts';
import { MerkleTreeId } from '@aztec-labs/stdlib/trees';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import {
  applyL1ToL2Seed,
  checkConvergedL1ToL2Reads,
  confirmL1ToL2MessageReads,
  decodeL1ToL2MessageReads,
  type L1ToL2MessageNotConfirmed,
  type L1ToL2MessageWitnessSource,
} from './l1_to_l2_message_seed.ts';

/**
 * THE SEAM CONTRACT DISCOVERY REACHES, DECLARED RATHER THAN WIDENED INTO AN EXISTING ONE.
 *
 * `HistoricalStateSource` is deliberately two methods — the trees, and nothing else — and
 * discovery needs the two CONTRACT methods instead. Both of those are already
 * `CONTRACT_RESOLUTION_METHODS` and already on L0's permitted surface, so this adds no node method
 * to the campaign; it names a second narrow view rather than quietly making the first one wider.
 *
 * It is OPTIONAL on `ReplayOptions` for one reason: a loop run WITHOUT it is the control. Without
 * discovery the module aborts on `maybe_instance.has_value()`, and "discovery is what fixes that"
 * is worth nothing unless something demonstrates the abort it fixes.
 */
export type ContractDiscoverySource = Parameters<typeof resolvePublicContracts>[0];

// ---------------------------------------------------------------------------------------------
// The module, structurally
// ---------------------------------------------------------------------------------------------

/**
 * The narrow view of an AVM module a replay needs.
 *
 * STRUCTURAL, for the reason `AvmBoundary` and `ResidentPublicDataTree` are structural in the
 * sibling campaign: L4's browser host is a DIFFERENT IMPLEMENTATION over the same wasm, not a
 * subclass, and a nominal type would make the browser path a rewrite rather than an argument.
 *
 * `freshInstance` is a factory rather than an instance because of the per-round rule above: this
 * module must be able to get a module that has never been seeded, and only the host knows how.
 */
export interface ReplayAvmHost {
  /** A module with empty resident databases. Called once per hydration round. */
  freshInstance(): Promise<ReplayAvmInstance>;
}

/** One instantiated module, with its two resident database handles already made. */
export interface ReplayAvmInstance {
  registerContractClass(fields: {
    id: Fr; artifactHash: Fr; privateFunctionsRoot: Fr;
    packedBytecode: Buffer | Uint8Array; publicBytecodeCommitment: Fr;
  }): void;
  registerContractInstance(address: Fr, fields: Record<string, unknown>): void;
  insertNullifier(nullifier: Fr): void;
  insertPublicDataLeaf(slot: Fr, value: Fr): void;
  /**
   * Place a note hash at an ABSOLUTE leaf index of the resident note-hash tree (L6). Called in
   * ascending index order. The node and browser hosts implement it over two existing exports
   * (`replay/tools/note_hash_host_methods.ts`): read the tree's size, `avm_merkle_db_pad_tree` up to
   * the index, then `avm_merkle_db_append_leaves` with the one hash. The resident tree is sparse over
   * precomputed empty-subtree hashes, so padding hashes nothing and the append costs one leaf-path
   * update (tree depth 42), whatever the index. They refuse, as `NoteHashPlacementRefused`, a zero
   * hash, an index below the tree's current size and an index at or past 2^32.
   *
   * STILL OPTIONAL on this interface: a host without it (an older or a reduced host) gets
   * `NoteHashReadUnanswerable` naming the index as placeable, never an "absent" answer.
   */
  placeNoteHash?(index: number, noteHash: Fr): void;
  /**
   * Pad the resident note-hash tree to `size` leaves, so the next append lands at index `size`
   * (L6: the transaction's own note-hash start, `ResidentSeed.ownNoteHashStart`). NEVER PADS
   * BACKWARDS: a tree already at or past `size` is left as it is, and the answer says so
   * (`padded: 0`, `sizeBefore >= size`); the transaction's own note hashes then land at
   * `sizeBefore`, not at the chain's index. Refuses `size` at or past 2^32 as
   * `NoteHashPlacementRefused`. Optional with `placeNoteHash`, and for the same reason.
   */
  padNoteHashTreeTo?(size: number): { readonly sizeBefore: number; readonly padded: number };
  /**
   * The module's L1-to-L2 message checks from the LAST simulation: `(leafIndex, msgHash, exists)`
   * records, from the L1-to-L2 overlay's `avm_l1_to_l2_message_reads`. OPTIONAL: a host over an
   * older module has neither this nor `seedL1ToL2Message`, and a transaction that read the tree is
   * then refused as `L1ToL2MessageReadUnanswerable`. Returns `null` when the module lacks the export.
   */
  l1ToL2MessageReads?(): readonly unknown[] | null;
  /** Place one confirmed L1-to-L2 message leaf. Called in ascending index order. */
  seedL1ToL2Message?(leafIndex: bigint, msgHash: Fr): void;
  /** The four resident tree roots, as the module has them AFTER seeding. */
  treeRoots(): Record<string, unknown>;
  /** Upstream's msgpack input in, upstream's decoded result out. Throws on a module refusal. */
  simulate(input: Uint8Array): { revertCode: number; result: Record<string, unknown> };
  /**
   * The executed step stream of the LAST simulation, or `null` when collection was off.
   *
   * `null` RATHER THAN `[]`, and the distinction is upstream's own: `stepsFromOutcome` returns null
   * for "you did not ask" and an array for "this is what ran". Collapsing them would make a
   * misconfigured run indistinguishable from a transaction that executed nothing, which is exactly
   * the pair `ExecutedStepsUnusable` names separately.
   */
  executedSteps(): readonly ExecutionStep[] | null;
}

// ---------------------------------------------------------------------------------------------
// The roots, declared rather than compared away
// ---------------------------------------------------------------------------------------------

/** The four trees a `StateReference` names, in the order this module reports them. */
export const STATE_REFERENCE_TREES = [
  'noteHashTree', 'nullifierTree', 'publicDataTree', 'l1ToL2MessageTree',
] as const;

/**
 * What the resident tree's roots are, what the chain's were, and the statement that they differ.
 *
 * `agrees` is expected to be FALSE for every tree, and a check asserts that rather than tolerating
 * it — because the interesting failure is the other direction. A root that suddenly AGREED would
 * mean either that the module had grown a bulk import (in which case route 2 has reopened and the
 * milestone should say so) or, far more likely, that the comparison had degenerated into comparing
 * something with itself.
 */
export type TreeRootDeclaration = {
  readonly tree: string;
  readonly resident: string;
  readonly chain: string;
  readonly agrees: boolean;
};

export const TREE_ROOTS_DIVERGE_REASON =
  'The resident merkle DB starts at genesis with 128 prefilled indexed leaves and is seeded with '
  + 'ONLY the leaves this one transaction reads. The chain\'s trees at the same block hold over a '
  + 'million. A root is a function of every leaf, so these roots differ BY CONSTRUCTION. The VALUES '
  + 'the transaction read are the chain\'s, fetched per-slot at the settling block\'s parent; the '
  + 'MEMBERSHIP PROOFS around them are the resident tree\'s. Any consumer that renders this '
  + 'recording must say so: a trace carrying the chain\'s state reference beside an execution that '
  + 'ran against a genesis-anchored tree is a wrong root that everything downstream believes, which '
  + 'is the failure this campaign exists to prevent.';

/** Read both sets of roots and state the relationship. Never returns "matched" by omission. */
export function declareTreeRoots(
  instance: ReplayAvmInstance,
  settled: SettledTransaction,
): { readonly declarations: readonly TreeRootDeclaration[]; readonly anyAgrees: boolean; readonly reason: string } {
  const resident = instance.treeRoots();
  const state = settled.blockData.header.state;
  const chain: Record<string, string> = {
    noteHashTree: state.partial.noteHashTree.root.toString(),
    nullifierTree: state.partial.nullifierTree.root.toString(),
    publicDataTree: state.partial.publicDataTree.root.toString(),
    l1ToL2MessageTree: state.l1ToL2MessageTree.root.toString(),
  };
  const declarations = STATE_REFERENCE_TREES.map((tree) => {
    const residentRoot = normaliseRoot((resident as Record<string, unknown>)[tree]);
    const chainRoot = chain[tree]!.toLowerCase();
    return { tree, resident: residentRoot, chain: chainRoot, agrees: residentRoot === chainRoot };
  });
  return {
    declarations,
    anyAgrees: declarations.some((d) => d.agrees),
    reason: TREE_ROOTS_DIVERGE_REASON,
  };
}

function normaliseRoot(value: unknown): string {
  const root = (value as { root?: unknown })?.root ?? value;
  if (root instanceof Uint8Array) return `0x${Buffer.from(root).toString('hex')}`;
  return String(root).toLowerCase();
}

// ---------------------------------------------------------------------------------------------
// The comparison
// ---------------------------------------------------------------------------------------------

/** One field the chain published and the replay reproduced, or did not. */
export type EffectComparison = {
  readonly field: string;
  readonly published: string;
  readonly replayed: string;
  readonly matches: boolean;
};

export type ReplayVerdict = {
  readonly comparisons: readonly EffectComparison[];
  readonly matched: number;
  readonly mismatched: number;
  /** True only when EVERY comparison matched and there was at least one. Never true vacuously. */
  readonly reproduced: boolean;
};

/**
 * Compare the replay against the transaction's own published `TxEffect`.
 *
 * THE COMPARISON IS THE CHECK THAT SEEDING WAS RIGHT, and it is the only one there can be. Route 3
 * cannot prove it seeded the correct state directly — the roots are its own, so a root comparison
 * says nothing. What it CAN do is re-derive the chain's published answer: if the replay writes the
 * same nine slots with the same nine values, burns the same fee and emits the same nullifier, then
 * every value it read on the way was the value the transaction read, or the arithmetic would have
 * diverged.
 *
 * `reproduced` requires `comparisons.length > 0`. A transaction with no public half produces no
 * comparisons, and "zero mismatches" over zero comparisons is the vacuous green this campaign has
 * shipped twice.
 */
export function compareToPublishedEffects(
  settled: SettledTransaction,
  outcome: { revertCode: number; result: Record<string, unknown> },
): ReplayVerdict {
  const published = settled.txEffect.data;
  const replayed = (outcome.result['publicTxEffect'] ?? {}) as Record<string, unknown>;
  const comparisons: EffectComparison[] = [];

  const add = (field: string, a: unknown, b: unknown) => {
    const pa = hexish(a);
    const pb = hexish(b);
    comparisons.push({ field, published: pa, replayed: pb, matches: pa === pb });
  };

  add('revertCode', settled.revertCode, outcome.revertCode);
  add('transactionFee', published.transactionFee, replayed['transactionFee']);

  const publishedWrites = published.publicDataWrites;
  const replayedWrites = (replayed['publicDataWrites'] ?? []) as { leafSlot?: unknown; value?: unknown }[];
  add('publicDataWrites.length', publishedWrites.length, replayedWrites.length);
  for (let i = 0; i < Math.max(publishedWrites.length, replayedWrites.length); i += 1) {
    add(`publicDataWrites[${i}].leafSlot`, publishedWrites[i]?.leafSlot, replayedWrites[i]?.leafSlot);
    add(`publicDataWrites[${i}].value`, publishedWrites[i]?.value, replayedWrites[i]?.value);
  }

  const publishedNullifiers = published.nullifiers;
  const replayedNullifiers = (replayed['nullifiers'] ?? []) as unknown[];
  add('nullifiers.length', publishedNullifiers.length, replayedNullifiers.length);
  for (let i = 0; i < Math.max(publishedNullifiers.length, replayedNullifiers.length); i += 1) {
    add(`nullifiers[${i}]`, publishedNullifiers[i], replayedNullifiers[i]);
  }

  const matched = comparisons.filter((c) => c.matches).length;
  return {
    comparisons,
    matched,
    mismatched: comparisons.length - matched,
    // `comparisons.length > 0` IS UNREACHABLE TODAY AND IS KEPT ANYWAY, WHICH IS A STATEMENT AND
    // NOT AN OVERSIGHT. `revertCode`, `transactionFee` and the two length comparisons are pushed
    // unconditionally above, so the array is never empty for any input this function can be given —
    // not even a transaction with no public half, which still yields eighteen comparisons. L2's
    // mutation arm M5 removes this clause and NO CHECK CAN SEE IT; that is recorded as a surviving
    // mutation rather than papered over. It stays because the day the comparison set becomes
    // conditional on the public half being present, the guard becomes live and what it prevents is
    // "zero mismatches over zero comparisons" — the vacuous green this campaign has shipped twice.
    reproduced: comparisons.length > 0 && matched === comparisons.length,
  };
}

function hexish(value: unknown): string {
  if (value === undefined || value === null) return '(absent)';
  if (typeof value === 'number' || typeof value === 'bigint') return String(value);
  if (value instanceof Uint8Array) return `0x${Buffer.from(value).toString('hex')}`;
  return String(value).toLowerCase();
}

// ---------------------------------------------------------------------------------------------
// The loop
// ---------------------------------------------------------------------------------------------

/** Upstream's own hint field, read out of the result. The AVM's report of its own reads. */
export function queriesFrom(result: Record<string, unknown>): WorldStateQuery[] {
  const hints = (result['hints'] ?? {}) as Record<string, unknown>;
  const raw = (hints['getPreviousValueIndexHints'] ?? []) as {
    treeId?: unknown; value?: unknown; alreadyPresent?: unknown;
  }[];
  return raw.map((h) => ({
    treeId: Number(h.treeId),
    value: hexish(h.value),
    alreadyPresent: h.alreadyPresent === true,
  }));
}

/**
 * The L1->L2 message-tree leaf indexes the AVM read, ascending and without repeats.
 *
 * `getLeafValueHints` is the hint family for the two APPEND-ONLY trees, `NOTEHASHEXISTS` and
 * `L1TOL2MSGEXISTS`; `queriesFrom` reads the indexed trees' family and never saw these. Only the
 * L1->L2 tree is read here, because that is the read measured to produce wrong replays.
 */
export function l1ToL2MessageReadsFrom(result: Record<string, unknown>): number[] {
  const hints = (result['hints'] ?? {}) as Record<string, unknown>;
  const raw = (hints['getLeafValueHints'] ?? []) as { treeId?: unknown; index?: unknown }[];
  const indexes = new Set<number>();
  for (const h of raw) {
    if (Number(h.treeId) === MerkleTreeId.L1_TO_L2_MESSAGE_TREE) indexes.add(exactLeafIndex(h.index, 'an L1->L2 leaf-value hint'));
  }
  return [...indexes].sort((a, b) => a - b);
}

/**
 * The note-hash-tree leaf indexes the AVM read (`NOTEHASHEXISTS`), ascending and without repeats.
 *
 * The same hint family as `l1ToL2MessageReadsFrom`, the other append-only tree. Kept as its own
 * reader so the two refusals stay separate: L6 closes this one, and the L1->L2 one is unchanged.
 */
export function noteHashReadsFrom(result: Record<string, unknown>): number[] {
  const hints = (result['hints'] ?? {}) as Record<string, unknown>;
  const raw = (hints['getLeafValueHints'] ?? []) as { treeId?: unknown; index?: unknown }[];
  const indexes = new Set<number>();
  for (const h of raw) {
    if (Number(h.treeId) === MerkleTreeId.NOTE_HASH_TREE) indexes.add(exactLeafIndex(h.index, 'a note-hash leaf-value hint'));
  }
  return [...indexes].sort((a, b) => a - b);
}

export type ReplayOptions = {
  /** How many rounds the loop may take before refusing. A bound, not a target. */
  readonly maxRounds?: number;
  /**
   * CONTROL ONLY (L7's N4): never confirm or seed an L1-to-L2 read, and do not hold the converged
   * run to its L1-to-L2 reads. The claim then runs against an empty L1-to-L2 tree, so a replay of a
   * transaction that read it must diverge from the chain; that divergence is the control. Nothing a
   * replay publishes may set this: the driver accepts it only on an offline fixture replay, refuses
   * it beside any flag that reaches a node or writes an artifact, and marks its report as a control.
   */
  readonly skipL1ToL2SeedForControl?: boolean;
  /**
   * THE WALL-CLOCK BUDGET (`replay_budget.ts`). Over it, the loop refuses as `ReplayBudgetExceeded`
   * and reports no outcome. Omitted means a budget of `DEFAULT_REPLAY_BUDGET_MS` started when this
   * call begins; a caller that runs several replays for one request (a driver with a control pass)
   * starts one budget and passes it to each, so the request as a whole is bounded.
   */
  readonly budget?: ReplayBudget;
  /** Called after each round, so a caller can show progress without this module printing. */
  readonly onRound?: (round: HydrationRound) => void;
  /**
   * WHICH BLOCK THE PRE-STATE IS READ AT. Correct is the settling block's PARENT, which is the
   * default and the only value any real replay uses.
   *
   * EXPORTED FOR THE CONTROL AND FOR NOTHING ELSE, and named so that is impossible to miss —
   * `createUnguardedNodeClientForControls` and `resolvePublicContractsUnguardedForControls` are the
   * precedents and the reason is theirs: "re-execution reproduces the published effects" is worth
   * nothing unless something demonstrates what a replay against the WRONG state does. Set it to the
   * SETTLING block and every read returns the value the transaction ITSELF wrote, so a
   * read-modify-write increments an already-incremented counter and the comparison must fail.
   *
   * It is a MODE OF THE SUBJECT, not a second function: one loop, one seeding path, one comparison.
   * A control that ran different code would constrain the control's code and not the replay's.
   */
  readonly preStateBlockForControls?: 'parent' | 'settling-block';
  /**
   * WHERE UNDECLARED CALLEES ARE RESOLVED FROM. Omitted means no discovery, which is the control —
   * see `ContractDiscoverySource` and `discoverContractsFromSeed`.
   */
  readonly discovery?: ContractDiscoverySource;
  /**
   * L6: THE BLOCK BODY THE INTRA-BLOCK OVERLAY IS BUILT FROM. Required for a transaction at index
   * k > 0 — without it the replay refuses as `IntraBlockPredecessorsUnavailable` — and optional at
   * k = 0, whose overlay is empty but whose body still tells which contracts a SUCCESSOR deployed.
   * Only a body that passed the boundary checks (`verifyIntraBlockBody`) is accepted, so an
   * inconsistent overlay is refused before any outcome exists.
   */
  readonly intraBlock?: IntraBlockReplayInput;
  /**
   * WHERE AN L1-TO-L2 MESSAGE READ IS CONFIRMED: `getL1ToL2MessageMembershipWitness`, already on the
   * permitted node surface. Asked at the SETTLING block, because messages are inserted at the start
   * of a block and the tree does not change inside it. Without it a read is never confirmed, and a
   * converged run that read the tree is refused as `L1ToL2MessageReadUnanswerable`, as before.
   */
  readonly l1ToL2MessageSource?: L1ToL2MessageWitnessSource;
};

/** The verified body, and the two controls that are modes of the subject rather than of the body. */
export type IntraBlockReplayInput = {
  readonly verified: VerifiedIntraBlockBody;
  /**
   * CONTROL N1, EXPORTED FOR THE CONTROL AND FOR NOTHING ELSE: replay k > 0 against the parent
   * alone, which is exactly what L2 refused to do. A subject whose reads meet a predecessor's
   * writes must then mismatch; if none does, the overlay is not shown to be load-bearing.
   */
  readonly overlayForControls?: 'off';
  /** CONTROL N5: build the overlay from 0..k. `own-effects-excluded` must refuse it. */
  readonly includeOwnEffectsForControls?: boolean;
};

export type ReplayOutcome = {
  /** The block every pre-state read was taken at. CARRIED, so a caller cannot mistake a control
   * run for a real one — see `ReplayOptions.preStateBlockForControls`. */
  readonly preStateBlock: number;
  readonly revertCode: number;
  readonly result: Record<string, unknown>;
  readonly rounds: readonly HydrationRound[];
  readonly seed: ResidentSeed;
  readonly seedSize: { nullifiers: number; publicData: number };
  readonly roots: ReturnType<typeof declareTreeRoots>;
  readonly verdict: ReplayVerdict;
  /** The AVM's own count, not a length this module measured. */
  readonly instructionsExecuted: number;
  /**
   * The executed step stream, carried so L3 does not have to re-run to get it.
   *
   * It is the FINAL round's, which is the run every other field describes — a stream from an
   * earlier round would be an execution against a partially hydrated tree, and the recording would
   * step through a program that never happened.
   */
  readonly steps: readonly ExecutionStep[] | null;
  /**
   * L6: where the prestate came from beyond the parent block — the predecessors whose effects the
   * overlay held, every seeded leaf a predecessor wrote, and the block's boundary report. A trace
   * can then say "this value was written by transaction j of this block".
   */
  readonly intraBlock: IntraBlockProvenance;
};

/**
 * THE BOUND ON A LOOP THAT IS STILL MAKING PROGRESS. A loop that stops making progress has
 * converged and leaves on its own (see the `progress === 0` exit below), so this number only ever
 * stops a run that is still being given new state, and it stops it by NAME:
 * `HydrationDidNotConverge`, never an outcome.
 *
 * 12 WAS TOO LOW FOR REAL TRANSACTIONS. Each round reaches at most one undeclared callee before the
 * AVM halts on it (it is not deployed in the resident tree yet), and `discoverContractsFromSeed`
 * adds it for the next round. A transaction that calls N such contracts therefore needs about N
 * rounds. Measured on aztec mainnet (blocktracer, 2026-12-19, 20 rows replayed with the bound
 * raised): rows refused as HydrationDidNotConverge at blocks 89,250–89,321 converged in exactly
 * 22 rounds (11 of 12; the 12th hit a node outage), and older rows from blocks 60,641–79,293
 * converged in 2–29. Every round of every one of them added exactly one new leaf and one new,
 * distinct callee, so each was converging when 12 stopped it.
 *
 * 64 is twice the deepest measured run, and it still bounds a pathological loop. A round costs
 * about 6–30 s, mostly a fresh instance plus simulation, so 64 rounds is about 6–32 minutes. The
 * loop terminates anyway: every progressing round adds a leaf or a contract the seed did not hold,
 * and the state a transaction can read is finite.
 */
export const DEFAULT_MAX_ROUNDS = 64;

/**
 * Re-execute a settled transaction against the state it saw.
 *
 * Refuses rather than approximates, and every refusal is the campaign's own rule that a refusal is
 * a throw and never a plausible value:
 *
 *   * a transaction NOT first in its block with no verified body — `IntraBlockPredecessorsUnavailable`;
 *   * an overlay whose body is not this transaction's, or that holds its own effects —
 *     `IntraBlockOverlayInconsistent`, before the first round;
 *   * a converged run that read a note hash the overlay cannot place — `NoteHashReadUnanswerable`;
 *   * an L1->L2 message read the node does not confirm at the settling block — `L1ToL2MessageNotConfirmed`;
 *   * a converged run with an L1->L2 read it did not confirm and seed — `L1ToL2MessageReadUnanswerable`;
 *   * a loop that did not settle — `HydrationDidNotConverge`. The last round's outcome IS an
 *     execution and it IS well-formed, which is precisely why it must not be returned;
 *   * a loop that ran out of its wall-clock budget — `ReplayBudgetExceeded`, for the same reason.
 */
export async function replaySettledTransaction(
  host: ReplayAvmHost,
  source: ProvableNodeSource,
  settled: SettledTransaction,
  encodeInputs: (settled: SettledTransaction) => Uint8Array,
  options: ReplayOptions = {},
): Promise<ReplayOutcome> {
  // A PRIVATE-ONLY TRANSACTION HAS NOTHING FOR THE AVM: its kernel output is `forRollup`, with no
  // `forPublic`, and `AvmTxHint.fromTx` dies reading the absent half. Callers decide on
  // `settled.publicHalf` first (range.ts, the CLI); this is the named stop for one that did not.
  if (!settled.publicHalf.present) throw new NothingPublicToReplay(settled.txHash, settled.publicHalf.reason);
  const prestate = intraBlockPrestateFor(settled, options.intraBlock);
  // EVERY public-data and nullifier answer the loop takes is proven against the header root of the
  // block it was asked at (`witness_proof.ts`): the parent's for the subject, fetched once; the
  // settling block's, already held, for the wrong-block control. Nothing below reads the node
  // around it.
  //
  // ONE HEADER PER BLOCK. When a verified body came with the headers C2 was proven against, the
  // settling header must be the same as C2's N (else refused, header-unbound), and the parent's is
  // C2's N-1, not a second request.
  const c2 = options.intraBlock?.verified.headers;
  if (c2 !== undefined && !sameBlockHeader(c2.block.header, settled.blockData.header)) {
    throw new WitnessNotProven('header', settled.l2BlockNumber, `block ${settled.l2BlockNumber}'s header`, 'header-unbound');
  }
  const proven = provenStateSource(source, { l2BlockNumber: settled.l2BlockNumber, header: settled.blockData.header },
    c2 === undefined ? undefined : new Map([[settled.l2BlockNumber - 1, c2.parent]]));
  const outcome = await hydrateAndReplay(host, proven, settled, encodeInputs, options, prestate.view,
    ownNoteHashStartOf(prestate, settled));
  return { ...outcome, intraBlock: provenanceOf(prestate, settled, outcome.seed) };
}

/**
 * L6: THE INDEX THE CHAIN APPENDED THE TRANSACTION'S FIRST OWN NOTE HASH AT, or `undefined`.
 *
 * `parent.noteHashTree.nextAvailableLeafIndex + k*MAX_NOTE_HASHES_PER_TX` (`noteHashLeafIndex`,
 * the same formula the overlay places predecessors' note hashes by). The parent's leaf count comes
 * from the verified block body, so it is known whenever a body was given — for k > 0 always, and
 * for k = 0 when the caller passed one. Without a body (k = 0 replayed on its own) it is unknown
 * and the tree is not padded: the transaction's own note hashes then land from the resident tree's
 * size (0 on a fresh instance), as before L6. Their VALUES do not depend on the index (the nonce
 * comes from the first nullifier and the per-transaction counter), so that difference shows only in
 * a read-back by the chain's index.
 * Taken from the body under `overlayForControls: 'off'` too: that control removes the overlay's
 * ANSWERS, and where the transaction's own appends land is not one of them.
 */
function ownNoteHashStartOf(prestate: IntraBlockPrestate, settled: SettledTransaction): number | undefined {
  const parent = prestate.verified?.body.parent.noteHashes;
  return parent === undefined ? undefined : noteHashLeafIndex(Number(parent), settled.txIndexInBlock, 0);
}

/** The overlay a replay reads through, decided before the first round. See `ReplayOptions.intraBlock`. */
type IntraBlockPrestate = {
  readonly view: PrestateView | undefined;
  readonly overlay: IntraBlockOverlay | undefined;
  readonly mode: IntraBlockProvenance['overlay'];
  readonly verified: VerifiedIntraBlockBody | undefined;
};

function intraBlockPrestateFor(settled: SettledTransaction, input: IntraBlockReplayInput | undefined): IntraBlockPrestate {
  const k = settled.txIndexInBlock;
  if (input === undefined) {
    if (k !== 0) {
      throw new IntraBlockPredecessorsUnavailable(settled.txHash, settled.l2BlockNumber, k);
    }
    return { view: undefined, overlay: undefined, mode: 'empty', verified: undefined };
  }
  if (!isVerifiedIntraBlockBody(input.verified)) {
    // A body assembled by hand has not been held against the node at either boundary, and the
    // whole of L6's safety argument is that check. Refused as unavailable, not as inconsistent:
    // nothing was checked, so nothing can be said to have failed.
    throw new IntraBlockPredecessorsUnavailable(settled.txHash, settled.l2BlockNumber, k,
      'the body supplied did not come from verifyIntraBlockBody, so it was never checked against the node');
  }
  const data = settled.txEffect.data;
  const overlay = overlayForSubject(input.verified, {
    txHash: settled.txHash, l2BlockNumber: settled.l2BlockNumber, txIndexInBlock: k,
    nullifiers: data.nullifiers, noteHashes: data.noteHashes,
  }, input.includeOwnEffectsForControls === true ? { includeOwnEffectsForControls: true } : {});
  if (input.overlayForControls === 'off') {
    return { view: undefined, overlay, mode: k === 0 ? 'empty' : 'off', verified: input.verified };
  }
  return { view: prestateViewOf(overlay), overlay, mode: k === 0 ? 'empty' : 'applied', verified: input.verified };
}

function provenanceOf(prestate: IntraBlockPrestate, settled: SettledTransaction, seed: ResidentSeed): IntraBlockProvenance {
  const leaves: IntraBlockProvenance['leaves'][number][] = [];
  for (const leaf of seed.seeded) {
    if (leaf.fromTxIndex === undefined) continue;
    const key = leaf.tree === 'nullifier' ? leaf.nullifier.toString()
      : leaf.tree === 'public-data' ? leaf.slot.toString() : String(leaf.index);
    leaves.push({ tree: leaf.tree, key: key.toLowerCase(), fromTxIndex: leaf.fromTxIndex });
  }
  return {
    blockNumber: settled.l2BlockNumber,
    txIndexInBlock: settled.txIndexInBlock,
    overlay: prestate.mode,
    predecessors: prestate.overlay?.predecessors ?? [],
    leaves,
    boundary: prestate.verified?.report,
  };
}

/** The hydration loop. `view` is the intra-block overlay, or `undefined` for none. */
async function hydrateAndReplay(
  host: ReplayAvmHost,
  source: HistoricalStateSource,
  settled: SettledTransaction,
  encodeInputs: (settled: SettledTransaction) => Uint8Array,
  options: ReplayOptions,
  view: PrestateView | undefined,
  ownNoteHashStart: number | undefined,
): Promise<Omit<ReplayOutcome, 'intraBlock'>> {
  // `parent` keeps its name because that is what it is in every real call. The control's value is
  // the settling block itself, and the variable is still the thing every read is taken at, so a
  // reader of the loop below does not have to hold two names for one idea.
  const parent = options.preStateBlockForControls === 'settling-block'
    ? BlockNumber(settled.l2BlockNumber)
    : BlockNumber(settled.l2BlockNumber - 1);
  const maxRounds = options.maxRounds ?? DEFAULT_MAX_ROUNDS;
  const inputBytes = encodeInputs(settled);
  // THE BUDGET'S CHECKPOINTS. Three per round: before it starts, after the synchronous simulation
  // (which nothing can interrupt, so the overrun is at most that one step), and after the round's
  // asynchronous steps, which wait on the node and are where an unbounded wait would hide.
  const budget = options.budget ?? startReplayBudget();
  const spent = (rounds: number, phase: string) => checkReplayBudget(budget, settled.txHash, rounds, phase);

  const excluded = {
    nullifiers: new Set(settled.txEffect.data.nullifiers.map((n) => n.toString().toLowerCase())),
    slots: new Set(settled.txEffect.data.publicDataWrites.map((w) => w.leafSlot.toString().toLowerCase())),
  };

  const seed: ResidentSeed = ownNoteHashStart === undefined ? emptySeed() : { ...emptySeed(), ownNoteHashStart };
  const rounds: HydrationRound[] = [];
  let lastInstance: ReplayAvmInstance | undefined;
  let lastOutcome: { revertCode: number; result: Record<string, unknown> } | undefined;

  for (let round = 1; round <= maxRounds; round += 1) {
    spent(round - 1, `before round ${round}`);
    const instance = await host.freshInstance();
    await applySeed(instance, settled, seed);

    let outcome: { revertCode: number; result: Record<string, unknown> } | undefined;
    let queries: WorldStateQuery[] = [];
    let refusal: string | undefined;
    try {
      outcome = instance.simulate(inputBytes);
      queries = queriesFrom(outcome.result);
    } catch (err) {
      // A ROUND THAT THREW IS NOT NECESSARILY A ROUND THAT FAILED. The first round runs against an
      // empty tree and the module refuses it — "Not enough balance for fee payer" is the usual
      // shape — and that refusal carries no hints, which is why round one is seeded from the write
      // set below rather than from queries the module never got far enough to report.
      //
      // BUT THE REASON IS KEPT, and that is this campaign's own rule turned on this file. The first
      // version of this loop wrote `catch { queries = [] }`, and a live run then spent twelve rounds
      // reporting "0 queries, 0 seeded" and died with `HydrationDidNotConverge` — a diagnosis that
      // was true and useless, over a module that had been saying exactly what was wrong every time.
      // A swallowed refusal reads as a smaller round rather than a red one.
      refusal = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      queries = [];
    }
    spent(round - 1, `after the simulation of round ${round}`);

    if (round === 1) {
      // THE WRITE SET'S PRE-IMAGES AND THE DEPLOYMENT NULLIFIER, seeded once so the loop has
      // somewhere to start. Neither is a guess about what the transaction reads: a slot in the
      // write set was necessarily reachable, and M29 established that the AVM decides a contract
      // EXISTS by looking for its address nullifier.
      await seedOpeningPosition(source, parent, settled, seed, excluded.nullifiers, view);
    }

    const answered = await answerQueries(source, parent, queries, seed, excluded, view);
    const placedNoteHashes = outcome === undefined ? 0 : placeOverlayNoteHashes(view, instance, outcome.result, seed, settled);

    // UNDECLARED CALLEES, FOUND FROM WHAT THE ROUND ALREADY HAS. See
    // `discoverContractsFromSeed`: this is the difference between a replay that executes and one
    // that aborts on `maybe_instance.has_value()`, and it runs AFTER `answerQueries` because the
    // public-data value carrying the callee's address has to be in the seed before it can be a
    // candidate.
    const discovered = options.discovery === undefined
      ? { added: 0, addresses: [] as string[], unreachable: undefined as string | undefined }
      : await discoverContractsFromSeed(options.discovery, settled, seed, queries);
    // AFTER DISCOVERY, so a contract found this round has its update record by the next one.
    const updateRecords = await seedContractUpdateRecords(source, parent, settled, seed, view);

    // THE L1->L2 READS ARE DECIDED LAST, AND ONLY A ROUND THAT CHANGED NOTHING ELSE MAY REFUSE ONE.
    // The message hash an L1TOL2MSGEXISTS checks is computed by the contract, often from its own
    // storage: a bridge hashes its portal address into it. A round that has just fetched storage the
    // module did not have ran with zeros there, so its hash is not the transaction's, and the node
    // rightly holds no such message. Measured on two testnet bridge claims (blocks 80425, 81685):
    // round 4 first reached the portal-address slot, hashed with sender 0, and was refused before
    // round 5 could seed the slot. So on a round that made other progress an unconfirmable read is
    // DEFERRED to the next round, which re-runs it with that state; on a round that made none, it
    // refuses by name exactly as before.
    const otherProgress = answered.added + discovered.added + placedNoteHashes + updateRecords.added
      + (round === 1 ? seedSize(seed).nullifiers + seedSize(seed).publicData : 0);
    const deferredL1ToL2: L1ToL2MessageNotConfirmed[] = [];
    const confirmedL1ToL2 = outcome === undefined || options.skipL1ToL2SeedForControl === true
      ? 0
      : await confirmRoundL1ToL2Reads(options.l1ToL2MessageSource, instance, settled, seed,
        otherProgress > 0 ? deferredL1ToL2 : undefined);
    spent(round - 1, `after answering the queries of round ${round}`);

    const record: HydrationRound = {
      round, queries: queries.length, added: answered.added,
      seeded: [...answered.seeded, ...updateRecords.seeded], skipped: [...answered.skipped, ...updateRecords.skipped],
      ...(discovered.added === 0 ? {} : { discoveredContracts: discovered.addresses }),
      ...(discovered.unreachable === undefined ? {} : { discoveryUnreachable: discovered.unreachable }),
      ...(deferredL1ToL2.length === 0 ? {} : {
        deferredL1ToL2Reads: deferredL1ToL2.map((e) => ({ leafIndex: e.leafIndex.toString(), msgHash: e.msgHash, reason: e.reason })),
      }),
      ...(refusal === undefined ? {} : { refusal }),
      ...(round === 1 ? { openingSeed: seedSize(seed) } : {}),
    };
    rounds.push(record);
    options.onRound?.(record);

    // THE OPENING SEED COUNTS TOWARDS PROGRESS. Round 1's `answered.added` is over the queries the
    // module reported, and a module that refused before reporting any has none — so without this a
    // seeded opening position reads as no progress at all.
    // A DISCOVERED CONTRACT IS PROGRESS. It changes what the next round executes just as surely as
    // a seeded leaf does, and without this the loop can stop on the round that found one.
    const progress = otherProgress + confirmedL1ToL2;

    if (round > 1 && progress === 0 && outcome !== undefined) {
      // L6: A CONVERGED RUN THAT READ A NOTE HASH THE SEED DOES NOT HOLD. `UNANSWERABLE_TREES`
      // promised a refusal for this since L2 and nothing kept the promise: the resident note-hash
      // tree is empty, so the NOTEHASHEXISTS read answered "absent" whatever the chain held. A
      // SEPARATE block from the L1->L2 one below, on purpose: the two trees are refused for
      // different reasons and lifted by different work.
      refuseUnplacedNoteHashReads(view, outcome.result, seed, settled);
    }

    if (round > 1 && progress === 0 && outcome !== undefined) {
      // THE CONVERGED RUN'S L1->L2 READS. Every read the hints report must have a module record,
      // and every record must be a leaf this loop confirmed against the node and seeded, answered
      // `true`. Anything else is `L1ToL2MessageReadUnanswerable`: an older module without records,
      // a read the records miss, or a loop that converged without deciding one. Without this the
      // outcome below would be an execution whose L1TOL2MSGEXISTS answered "absent" off an empty
      // tree, whatever the chain held. Checked on the converged run only, because that is the run
      // that would be reported.
      if (options.skipL1ToL2SeedForControl !== true) {
        checkConvergedL1ToL2Reads(settled, outcome.result, instance.l1ToL2MessageReads?.() ?? null,
          seed.l1ToL2Messages);
      }
      return finish(instance, outcome, settled, rounds, seed, parent);
    }
    if (round > 1 && progress === 0 && outcome === undefined) {
      // THE LOOP HAS SETTLED AND THE MODULE STILL REFUSES. That is not "did not converge" — it is a
      // replay this route cannot perform, and the module's own sentence is the whole diagnosis. The
      // first version of this function reported the convergence error here and threw away the
      // refusal, which named the wrong thing in the one place a reader would look.
      throw new ModuleRefusedReplay(settled.txHash, refusal ?? '(the module threw without a message)',
        rounds.length, seedSize(seed));
    }

    lastInstance = instance;
    lastOutcome = outcome;
  }

  throw new HydrationDidNotConverge(rounds.length, rounds[rounds.length - 1]?.added ?? -1);
  // `lastInstance`/`lastOutcome` are deliberately NOT returned on the failure path. They are a
  // well-formed execution against a partially hydrated tree, which is the artefact this campaign
  // ships by accident when it ships one.
  void lastInstance; void lastOutcome;
}

/**
 * Confirms the round's L1->L2 reads that the seed does not hold yet; returns how many leaves it
 * added. Nothing is confirmed without a witness source or a host that can both report and seed: the
 * converged-round check then refuses by name. A read the node does not confirm throws
 * `L1ToL2MessageNotConfirmed` here, at the round that made it.
 */
async function confirmRoundL1ToL2Reads(
  source: L1ToL2MessageWitnessSource | undefined,
  instance: ReplayAvmInstance,
  settled: SettledTransaction,
  seed: ResidentSeed,
  deferred?: L1ToL2MessageNotConfirmed[],
): Promise<number> {
  if (source === undefined || typeof instance.seedL1ToL2Message !== 'function') return 0;
  const raw = instance.l1ToL2MessageReads?.() ?? null;
  if (raw === null || raw.length === 0) return 0;
  // Proven against the SETTLING block's own L1->L2 root (see l1_to_l2_message_seed.ts).
  const settling = {
    block: BlockNumber(settled.l2BlockNumber),
    l1ToL2MessageTreeRoot: settled.blockData.header.state.l1ToL2MessageTree.root,
  };
  return confirmL1ToL2MessageReads(source, settling, settled,
    decodeL1ToL2MessageReads(raw), seed.l1ToL2Messages, deferred);
}

function finish(
  instance: ReplayAvmInstance,
  outcome: { revertCode: number; result: Record<string, unknown> },
  settled: SettledTransaction,
  rounds: HydrationRound[],
  seed: ResidentSeed,
  preStateBlock: number,
): Omit<ReplayOutcome, 'intraBlock'> {
  const stats = (outcome.result['stats'] ?? {}) as Record<string, unknown>;
  return {
    steps: instance.executedSteps(),
    preStateBlock,
    revertCode: outcome.revertCode,
    result: outcome.result,
    rounds,
    seed,
    seedSize: seedSize(seed),
    roots: declareTreeRoots(instance, settled),
    verdict: compareToPublishedEffects(settled, outcome),
    instructionsExecuted: Number(stats['total_instructions_executed'] ?? -1),
  };
}

/**
 * Register the contracts and insert the seed into a fresh instance.
 *
 * ONE SEEDING PATH, SHARED BY THE HYDRATION LOOP AND THE RECORDING PASS. The two-pass design below
 * only means anything if the second pass runs against exactly the tree the first one converged on,
 * and "exactly" is a property of construction here rather than of two code paths agreeing.
 */
export async function applySeed(
  instance: ReplayAvmInstance,
  settled: SettledTransaction,
  seed: ResidentSeed,
): Promise<void> {
  // THE DECLARED TARGETS AND THE DISCOVERED ONES GO THROUGH ONE REGISTRATION PATH. A discovered
  // contract is resolved by the SAME `resolvePublicContracts` the declared ones are, at the same
  // reference block, so what is registered here cannot depend on how the address was found.
  for (const contract of [...settled.contracts, ...seed.contracts.values()]) {
    const cc = contract.contractClass!;
    instance.registerContractClass({
      id: cc.id, artifactHash: cc.artifactHash, privateFunctionsRoot: cc.privateFunctionsRoot,
      packedBytecode: cc.packedBytecode,
      publicBytecodeCommitment: await bytecodeCommitment(cc.packedBytecode),
    });
    const i = contract.instance!;
    instance.registerContractInstance(i.address as unknown as Fr, {
      salt: i.salt, deployer: i.deployer, currentContractClassId: i.currentContractClassId,
      originalContractClassId: i.originalContractClassId,
      initializationHash: i.initializationHash, immutablesHash: i.immutablesHash,
      publicKeys: i.publicKeys,
    });
  }
  for (const value of seed.nullifiers.values()) if (value !== null) instance.insertNullifier(value);
  for (const entry of seed.publicData.values()) {
    if (entry !== null) instance.insertPublicDataLeaf(entry.slot, entry.value);
  }
  // Ascending, because placing a leaf at an index pads the append-only tree up to it.
  const noteHashes = [...seed.noteHashes.entries()].sort(([a], [b]) => a - b);
  if (noteHashes.length > 0 && typeof instance.placeNoteHash !== 'function') {
    // Unreachable through `placeOverlayNoteHashes`, which never seeds one for such a host; kept so
    // a seed carried to a DIFFERENT host (the recording pass) cannot silently drop leaves.
    throw new Error(`applySeed: the seed holds ${noteHashes.length} placed note hash(es) and this host cannot place one`);
  }
  for (const [index, noteHash] of noteHashes) instance.placeNoteHash!(index, noteHash);
  // L6: THE TRANSACTION'S OWN NOTE HASHES LAND WHERE THE CHAIN PUT THEM. After the placements,
  // which are all predecessors' and so all below the start, never before them: padding first
  // would put every placement below the tree's size, which `placeNoteHash` refuses. A host that
  // cannot pad is left unpadded, as it was before L6; one whose tree is already past the start
  // reports it and is left as it is (see `padNoteHashTreeTo`).
  if (seed.ownNoteHashStart !== undefined && typeof instance.padNoteHashTreeTo === 'function') {
    instance.padNoteHashTreeTo(seed.ownNoteHashStart);
  }
  if (seed.l1ToL2Messages.size > 0) {
    if (typeof instance.seedL1ToL2Message !== 'function') {
      // Unreachable through the loop, which seeds none for such a host; kept so a seed carried to
      // a DIFFERENT host (the recording pass) cannot silently drop leaves.
      throw new Error(`applySeed: the seed holds ${seed.l1ToL2Messages.size} L1->L2 message(s) and this host cannot place one`);
    }
    applyL1ToL2Seed({ seedL1ToL2Message: (i, h) => instance.seedL1ToL2Message!(i, h) }, seed.l1ToL2Messages);
  }
}

/**
 * L6: SEED THE NOTE HASHES THE OVERLAY PLACES. A read at an index where a predecessor's note hash
 * sits is seeded there — when the host can place a note-hash leaf. Returns how many were added, which
 * counts as progress for the same reason a seeded nullifier does.
 */
function placeOverlayNoteHashes(
  view: PrestateView | undefined,
  instance: ReplayAvmInstance,
  result: Record<string, unknown>,
  seed: ResidentSeed,
  settled: SettledTransaction,
): number {
  if (view === undefined || typeof instance.placeNoteHash !== 'function') return 0;
  let added = 0;
  for (const index of noteHashReadsFrom(result)) {
    if (seed.noteHashes.has(index)) continue;
    const placed = view.noteHashAt(index);
    if (placed === undefined) continue;
    const noteHash = FrValue.fromHexString(placed.noteHash);
    seed.noteHashes.set(index, noteHash);
    seed.seeded.push({ tree: 'note-hash', index, noteHash,
      fromBlock: BlockNumber(settled.l2BlockNumber), fromTxIndex: placed.fromTxIndex });
    added += 1;
  }
  return added;
}

/** L6: refuse a converged run whose note-hash reads the seed does not hold. Never answers "absent". */
function refuseUnplacedNoteHashReads(
  view: PrestateView | undefined,
  result: Record<string, unknown>,
  seed: ResidentSeed,
  settled: SettledTransaction,
): void {
  const unplaced = noteHashReadsFrom(result).filter((index) => !seed.noteHashes.has(index));
  if (unplaced.length === 0) return;
  const placeable = view === undefined ? [] : unplaced.filter((index) => view.noteHashAt(index) !== undefined);
  throw new NoteHashReadUnanswerable(settled.txHash, settled.l2BlockNumber, unplaced, placeable);
}

/**
 * A PRIVATE-ONLY TRANSACTION WAS HANDED TO THE REPLAY. Not a refusal of the transaction: the chain's
 * answer for it is "private-only" (range.ts writes the same answer as its `no-public-half` row), and
 * it is no replay. A body that LOST its public half does not reach here: the transaction hash commits
 * to the kernel output, `forPublic` included, so such a body is refused by its hash first, from the
 * body store (BodyStoreRefused `hash-recomputation-failed`) and from a node or a recording
 * (SettledTransactionBodyMismatch), and is to be fetched again.
 */
export class NothingPublicToReplay extends Error {
  readonly kind = 'replay-private-only' as const;
  readonly txHash: string;

  constructor(txHash: string, reason: string) {
    super(`${txHash} is private-only: ${reason}`);
    this.name = 'NothingPublicToReplay';
    this.txHash = txHash;
  }
}

/**
 * THE TWO PASSES DISAGREED. A recording is not written over an execution nobody measured.
 *
 * The step pass runs with `collectHints` OFF (see `RECORDING_PASS_REASON`), so it is a genuinely
 * separate execution and not a re-read of the first one's result. That is exactly why it has to be
 * compared: two runs over one seed SHOULD be identical, and "should" is the word this campaign has
 * been burned by. Every field compared here is one a divergence would move.
 */
export class RecordingPassDiverged extends Error {
  readonly kind = 'replay-recording-pass-diverged' as const;
  readonly differences: readonly string[];

  constructor(txHash: string, differences: readonly string[]) {
    super(
      `the hydration pass and the step-collection pass of ${txHash} do not describe the same `
        + `execution: ${differences.join('; ')}. The two run over ONE seed and differ only in which `
        + `collection flags are set, so they must agree; a container written from the second pass `
        + `while the verdict came from the first would be a recording of one execution labelled `
        + `with another's outcome.`,
    );
    this.name = 'RecordingPassDiverged';
    this.differences = differences;
  }
}

/**
 * WHY THERE ARE TWO PASSES AT ALL, MEASURED IN THIS MILESTONE AND NOT EXPLAINED.
 *
 * The shipped module will not produce hints and an execution step stream in the same run. Measured
 * over the demo subject, four configurations, everything else held constant:
 *
 *   flags                         executionSteps   instructions   effects reproduced
 *   (none)                        array[181]       181            no
 *   statistics + publicInputs     array[181]       181            no
 *   hints                         NULL             345            YES
 *   hints + statistics + inputs   NULL             345            YES
 *
 * The 181/345 split is route 3 working: without hints the loop discovers nothing, the tree is
 * under-seeded and the transaction reverts early. The NULL is the finding — with `collect_hints`
 * on, `execution_steps` comes back absent rather than empty.
 *
 * THE CAUSE IS NOT ESTABLISHED AND IS NOT GUESSED AT HERE. `execution_steps` is not upstream's
 * field at all: `PublicSimulatorConfig` at `anchors.cpp` declares seven flags and
 * `collect_execution_steps` is not among them — it is M9's carried patch, gated on
 * `AVM_HAS_EXECUTION_OBSERVER`, and that patch's own harness sets the two flags independently
 * without declaring them exclusive. So this is recorded as a MEASUREMENT with the matrix above,
 * in the shape this campaign uses for `avm_steps_count()` answering 0 while the statistic says 345.
 *
 * The design follows the measurement rather than fighting it: pass one hydrates WITH hints, pass
 * two records WITHOUT them over the seed pass one converged on — and the two are compared, because
 * a second execution is a second execution.
 */
export const RECORDING_PASS_REASON =
  'The shipped module does not produce hints and an execution step stream in one run: with '
  + 'collectHints on, executionSteps comes back NULL. Measured over four configurations; cause not '
  + 'established. So hydration and recording are two passes over ONE seed, and their outcomes are '
  + 'compared rather than assumed equal.';

/** The step stream, plus the outcome the second pass produced, over an already-converged seed. */
export type RecordingPass = {
  readonly revertCode: number;
  readonly result: Record<string, unknown>;
  readonly steps: readonly ExecutionStep[] | null;
  readonly instructionsExecuted: number;
  readonly verdict: ReplayVerdict;
};

/**
 * Run the step-collection pass over a converged seed, and refuse if it is not the same execution.
 *
 * `encodeForRecording` is passed in for the same reason `encodeInputs` is: the encoder lives in
 * `replay_inputs.ts` and this module decides no field of it.
 */
export async function recordingPass(
  host: ReplayAvmHost,
  settled: SettledTransaction,
  hydrated: ReplayOutcome,
  encodeForRecording: (settled: SettledTransaction) => Uint8Array,
  options: { readonly budget?: ReplayBudget } = {},
): Promise<RecordingPass> {
  const instance = await host.freshInstance();
  await applySeed(instance, settled, hydrated.seed);
  const outcome = instance.simulate(encodeForRecording(settled));
  // THE BUDGET, AFTER THE RECORDING SIMULATION TOO: it is one more full simulation, so a replay
  // that converged inside its budget can still run past it here. Checked before anything is
  // compared or returned, so a refusal leaves no recording behind.
  if (options.budget !== undefined) {
    checkReplayBudget(options.budget, settled.txHash, hydrated.rounds.length, 'after the recording simulation');
  }
  const stats = (outcome.result['stats'] ?? {}) as Record<string, unknown>;
  const instructionsExecuted = Number(stats['total_instructions_executed'] ?? -1);
  const verdict = compareToPublishedEffects(settled, outcome);

  const differences: string[] = [];
  if (outcome.revertCode !== hydrated.revertCode) {
    differences.push(`revertCode ${hydrated.revertCode} vs ${outcome.revertCode}`);
  }
  if (instructionsExecuted !== hydrated.instructionsExecuted) {
    differences.push(
      `instructionsExecuted ${hydrated.instructionsExecuted} vs ${instructionsExecuted}`);
  }
  if (verdict.reproduced !== hydrated.verdict.reproduced) {
    differences.push(`reproduced ${hydrated.verdict.reproduced} vs ${verdict.reproduced}`);
  }
  if (verdict.matched !== hydrated.verdict.matched) {
    differences.push(`matched ${hydrated.verdict.matched} vs ${verdict.matched}`);
  }
  if (differences.length > 0) {
    throw new RecordingPassDiverged(settled.txHash, differences);
  }

  return {
    revertCode: outcome.revertCode,
    result: outcome.result,
    steps: instance.executedSteps(),
    instructionsExecuted,
    verdict,
  };
}

/**
 * THE CONTRACTS A TRANSACTION CALLS WITHOUT DECLARING, AND HOW THEY ARE FOUND.
 *
 * MEASURED, NOT ASSUMED. `fetchSettledTransaction` resolves contracts from `publicCallTargets(tx)`
 * — the transaction's DECLARED enqueued calls — and before this function existed `applySeed`
 * registered exactly that fixed set. On a live testnet transaction the declared set has ONE entry
 * and the execution reaches a SECOND contract, whose address the entry point reads out of its own
 * public storage. The capture shows it verbatim: `aztec_getPublicDataWitness(30540, 0x2e176738…)`
 * answers with `value: 0x2820c620…`, and `0x2820c620…` is the address the module then reports as
 * "is not deployed". Both contracts are served by the node; the second was simply never fetched.
 *
 * WHY THIS IS FATAL RATHER THAN MERELY INCOMPLETE. The hydration loop seeds that contract's
 * DEPLOYMENT NULLIFIER one round later, because the AVM asked about it and the node has it. So the
 * next round the module sees a contract that IS deployed — the nullifier is right there — with
 * nothing behind it, and stops being polite about it:
 *
 *     Assertion failed: (maybe_instance.has_value())
 *     Reason   : Contract instance should be found if nullifier exists
 *
 * That is a hard abort, not a revert. Under the old V2-derived `avm.wasm` this was invisible,
 * because execution never got far enough to resolve any bytecode at all.
 *
 * THE DISCOVERY IS BY HASH MATCH, WHICH IS WHY A WRONG CANDIDATE CANNOT GET IN.
 * `siloNullifier` is one-way, so a nullifier the AVM asked about cannot be turned back into an
 * address. It does not have to be: the candidate addresses are already in hand — every public-data
 * VALUE the loop has seeded, and every field of the transaction's public calldata — and a candidate
 * is accepted only when `deploymentNullifier(candidate)` equals a nullifier the AVM actually asked
 * about. Matching a Poseidon image is the proof; a field that merely looks like an address and is
 * not the one the module is checking produces a different nullifier and is dropped.
 *
 * SO THIS IS NOT A GUESS ABOUT WHAT THE TRANSACTION CALLS, in the same sense `seedOpeningPosition`
 * is not a guess about what it reads. The AVM names the question; this answers the one it asked.
 *
 * THE OBVIOUS ALTERNATIVE WAS MEASURED AND DOES NOT WORK. The module reports a `contractInstances`
 * hint family, which looks like it should name the instances the execution consulted and make all
 * of the above unnecessary. It does not: across the five rounds of the subject above it stays
 * `array[1]` — the one contract that WAS registered — while the module is simultaneously printing
 * `Contract 0x2820c620… is not deployed`. The hints record what the AVM found, not what it looked
 * for, so the instance that is missing is precisely the one the hints cannot name.
 *
 * A THIRD SOURCE: AN ADDRESS THE BYTECODE CARRIES AS A CONSTANT. Measured on testnet 0x0b18421d…
 * (block 111414): its one declared contract, 0x0b07eb97… (class 0x06ccac3d…), runs as teardown and
 * calls 0x120bf1fe… — an address that is a `SET_FF` immediate in that class's own bytecode, and is
 * in no seeded value and no calldata. The AVM asks for its deployment nullifier, the loop seeds it
 * (the contract IS deployed), and the next round aborts on `maybe_instance.has_value()` exactly as
 * above. Nineteen testnet and two mainnet rows were refused this way; with this source every one
 * replays with all its published effects. See `bytecodeFieldConstants` for how a constant is read.
 *
 * WHAT IT COSTS. Candidates cost a hash each and NO node question: only a candidate whose
 * deployment nullifier the AVM actually asked about goes to the node, and that is a contract the
 * replay would otherwise abort on. A transaction that calls no such contract asks nothing more.
 * Matched candidates are bounded per round by `MAX_DISCOVERED_PER_ROUND` (two node questions
 * each); any beyond it are taken the next round, which the discovery itself counts as progress.
 *
 * `refuseUnknown` is FALSE here, and that is deliberate. A declared target the node cannot serve is
 * a replay that must not proceed — that is what `MissingContractArtifact` is for. A *discovered*
 * candidate the node cannot serve is simply a field that was not a contract address after all, and
 * refusing on it would turn every coincidence into a dead replay.
 */
export const MAX_DISCOVERED_PER_ROUND = 8;

/**
 * PER REPLAY, keyed by its seed: the candidates already asked about that did NOT resolve, and the
 * deployment nullifier of every candidate hashed so far. The first is what makes the bound safe:
 * `asked` holds every nullifier the AVM queried, present or ABSENT, so a constant naming an address
 * the code checks but nobody deployed matches every round. Without this it would take a slot of
 * the bound every round and be asked about again, and eight of them sorting before a real callee
 * would keep that callee from ever being asked about. Asked once, it is never asked again. That is
 * right because a seed is one replay (`hydrate` makes it) and every resolution of a replay is at
 * the same reference block. A resolution that THROWS (the node unreachable) is not remembered, so
 * it is asked again the next round.
 */
const DISCOVERY_STATE = new WeakMap<ResidentSeed, { unresolved: Set<string>; nullifiers: Map<string, string> }>();

/** The `Opcode.SET_FF` byte and the `TypeTag.FIELD` byte; see `bytecodeFieldConstants`. */
const SET_FF_OPCODE = 0x2c;
const FIELD_TAG = 0x00;
const FIELD_MODULUS = 0x30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000001n;

/**
 * The field constants a public bytecode sets with `SET_FF`, as lowercase 0x-hex, distinct.
 *
 * THE WIRE FORM, from the simulator this repository keeps (`diffsim/src/public/avm/opcodes/
 * memory.ts`, `Set.wireFormatFF`): opcode `SET_FF` (44, `instruction_serialization.ts`), addressing
 * mode u8, destination u16, tag u8 (`TypeTag.FIELD` = 0), then the value as 32 big-endian bytes.
 * Confirmed on the chain's own bytecode: in class 0x06ccac3d… the 32 bytes of 0x120bf1fe… follow
 * `2c 00 00 45 00`.
 *
 * NOT A DECODER, ON PURPOSE. It does not walk instructions, so it needs no opcode-size table that
 * could drift from the AVM's. It reads every position where those five bytes could open a SET_FF.
 * A position that is really the middle of another instruction gives a candidate that is no address
 * the AVM asked about, and the nullifier match drops it; the scan can over-offer but not admit.
 * Every 32-byte window would be the same in principle and about 400 times the hashing (35,505
 * against 91 for a 92,000-byte class).
 */
export function bytecodeFieldConstants(packedBytecode: Uint8Array): string[] {
  const out = new Set<string>();
  for (let i = 5; i + 32 <= packedBytecode.length; i++) {
    if (packedBytecode[i - 5] !== SET_FF_OPCODE || packedBytecode[i - 1] !== FIELD_TAG) continue;
    const hex = Buffer.from(packedBytecode.subarray(i, i + 32)).toString('hex');
    const value = BigInt(`0x${hex}`);
    if (value === 0n || value >= FIELD_MODULUS) continue;
    out.add(`0x${hex}`);
  }
  return [...out];
}

export async function discoverContractsFromSeed(
  discovery: ContractDiscoverySource,
  settled: SettledTransaction,
  seed: ResidentSeed,
  queries: readonly WorldStateQuery[],
): Promise<{ added: number; addresses: string[]; unreachable?: string }> {
  // The nullifiers the AVM asked about this round, plus the ones already standing in the tree. The
  // second half matters: the round that SEEDS a deployment nullifier is the round before the one
  // that aborts on it, so a discovery keyed only on this round's queries would always be one round
  // too late on a re-entry.
  const asked = new Set<string>();
  for (const query of queries) {
    if (query.treeId === MerkleTreeId.NULLIFIER_TREE) asked.add(query.value.toLowerCase());
  }
  for (const key of seed.nullifiers.keys()) asked.add(key);
  if (asked.size === 0) return { added: 0, addresses: [] };

  const candidates = new Set<string>();
  const offer = (field: { toString(): string } | undefined | null) => {
    if (field === undefined || field === null) return;
    const text = field.toString().toLowerCase();
    // Zero is the module's own "no contract" sentinel — it reports `Contract 0x0 is not deployed`
    // on a failed call — and it is never an address worth a round trip.
    if (/^0x0*$/.test(text)) return;
    // Well-formed as an address, which is a cheap filter and NOT the test that admits a candidate.
    // The test is the nullifier match below; this only keeps a malformed field out of it.
    if (!AztecAddress.isAddress(text)) return;
    candidates.add(text);
  };
  for (const entry of seed.publicData.values()) if (entry !== null) offer(entry.value);
  for (const request of settled.tx.getPublicCallRequestsWithCalldata()) {
    for (const field of request.calldata) offer(field);
  }
  const teardown = settled.tx.getTeardownPublicCallRequestWithCalldata();
  if (teardown !== undefined) for (const field of teardown.calldata) offer(field);
  for (const contract of [...settled.contracts, ...seed.contracts.values()]) {
    const code = contract.contractClass?.packedBytecode;
    if (code !== undefined) for (const constant of bytecodeFieldConstants(code)) offer(constant);
  }

  let state = DISCOVERY_STATE.get(seed);
  if (state === undefined) {
    state = { unresolved: new Set(), nullifiers: new Map() };
    DISCOVERY_STATE.set(seed, state);
  }
  const already = new Set<string>(settled.contracts.map((c) => c.address.toLowerCase()));
  for (const key of seed.contracts.keys()) already.add(key);
  for (const key of state.unresolved) already.add(key);

  const matched: string[] = [];
  for (const candidate of candidates) {
    if (already.has(candidate)) continue;
    let nullifier = state.nullifiers.get(candidate);
    if (nullifier === undefined) {
      nullifier = (await deploymentNullifier(candidate)).toString().toLowerCase();
      state.nullifiers.set(candidate, nullifier);
    }
    if (asked.has(nullifier)) matched.push(candidate);
  }
  if (matched.length === 0) return { added: 0, addresses: [] };
  // THE BOUND ON NODE QUESTIONS. In address order, so which ones wait a round does not depend on
  // the order the candidates were offered in.
  matched.sort();
  matched.length = Math.min(matched.length, MAX_DISCOVERED_PER_ROUND);

  // ONE RESOLUTION PATH. These go through the same `resolvePublicContracts` the declared targets
  // do, at the same reference block, so a discovered contract and a declared one are registered
  // from identical evidence.
  //
  // A SOURCE THAT CANNOT ANSWER IS "NOTHING DISCOVERED", NOT A FAILED REPLAY, and the case is
  // concrete rather than defensive. A FIXTURE captured BEFORE discovery existed holds no
  // `getContract` call for an undeclared callee — it could not, the run that recorded it never
  // asked — so `settled_fixture.ts` throws `FixtureMiss`, which the client re-throws as
  // `NodeUnreachable`. Measured on `cap-sub2.json`, captured minutes before this function was
  // written: the merged code fails that fixture outright.
  //
  // That is the same invalidation hazard `settled_transaction.ts` already records for
  // `pinToSettlingBlock` — "adding it to an existing recording INVALIDATES the recording … every
  // committed L1 fixture would become a `FixtureMiss`" — arriving by a different door, and the
  // answer is the same one that file chose: do not make an old recording unplayable.
  //
  // IT IS NOT A BLANKET SWALLOW. `refuseUnknown` is already FALSE here, so this call site has
  // ALREADY declared that a candidate the source cannot serve is a field that was not an address
  // rather than a fault. Catching the source's own refusal is that same statement one layer down.
  // A DECLARED target is unaffected: it resolves in `fetchSettledTransaction` with
  // `refuseUnknown: true` and still stops the replay by name.
  let resolutions;
  try {
    resolutions = await resolvePublicContracts(
      discovery,
      // `fromStringUnsafe` skips the "is this a valid address" check, which this call site has
      // ALREADY made in two stronger forms: `isAddress` on the way into `candidates`, and — the one
      // that matters — the AVM itself asking about this exact address's deployment nullifier.
      matched.map((address) => AztecAddress.fromStringUnsafe(address)),
      {
        refuseUnknown: false,
        txHash: settled.txHash,
        referenceBlock: settled.contracts[0]?.resolvedAsOf,
      },
    );
  } catch (err) {
    // The reason travels, for the same reason a refused hydration round keeps the module's
    // sentence: "discovered nothing" and "could not ask" are different facts, and a reader of a
    // replay that then aborts on `maybe_instance.has_value()` needs to know which this was.
    return {
      added: 0,
      addresses: [],
      unreachable: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
    };
  }

  const addresses: string[] = [];
  for (const resolution of resolutions) {
    if (!resolution.resolved) {
      state.unresolved.add(resolution.address.toLowerCase());
      continue;
    }
    seed.contracts.set(resolution.address.toLowerCase(), resolution);
    addresses.push(resolution.address);
  }
  return { added: addresses.length, addresses };
}

/**
 * The opening seed. Kept separate so a check can assert it is not where the answers came from.
 *
 * L6: BOTH HALVES READ THROUGH THE OVERLAY. A slot the transaction writes that a predecessor also
 * wrote is seeded with the predecessor's value, not the parent's. A declared contract's deployment
 * nullifier is seeded only when the contract existed when the transaction ran: one a predecessor
 * deployed is seeded with that provenance, one only a SUCCESSOR deployed reads as absent (as it did
 * on chain, though `getContract` at the settling block resolves it), and one the transaction itself
 * deployed is never seeded — its own nullifiers are excluded, as everywhere else.
 *
 * ASKED AT THE PARENT, PROVEN. A declared contract the overlay does not place is not taken as
 * deployed because the node resolved it: its deployment nullifier is asked at the parent through
 * the proven source (present: its leaf and path; absent: the low leaf that brackets it), so the
 * seed says what the parent's nullifier tree says. One request per such contract, and one more
 * when it is absent. Absent, it is seeded absent, as the chain had it when the transaction ran.
 */
async function seedOpeningPosition(
  source: HistoricalStateSource,
  parent: BlockNumber,
  settled: SettledTransaction,
  seed: ResidentSeed,
  ownNullifiers: ReadonlySet<string>,
  view: PrestateView | undefined,
): Promise<void> {
  const writeSetQueries: WorldStateQuery[] = settled.txEffect.data.publicDataWrites.map((w) => ({
    treeId: 2, value: w.leafSlot.toString().toLowerCase(), alreadyPresent: false,
  }));
  // The write-set slots go through `answerQueries` with an EMPTY exclusion set, because here they
  // are being read at the PARENT — which is the one place the published slots are legitimate input.
  await answerQueries(source, parent, writeSetQueries, seed,
    { nullifiers: new Set<string>(), slots: new Set<string>() }, view);

  for (const contract of settled.contracts) {
    const nullifier = await deploymentNullifier(contract.address);
    const key = nullifier.toString().toLowerCase();
    if (seed.nullifiers.has(key) || ownNullifiers.has(key)) continue;
    const inBlock = view?.nullifierExists(key);
    if (inBlock?.from === 'later-in-block') {
      seed.nullifiers.set(key, null);
      seed.skipped.push({ treeId: MerkleTreeId.NULLIFIER_TREE, value: key, reason: 'absent-on-chain-at-parent',
        detail: `contract ${contract.address} was deployed by transaction ${inBlock.emittedByTxIndex} of `
          + `block ${settled.l2BlockNumber}, after this one, so it did not exist when this transaction ran.` });
      continue;
    }
    if (inBlock?.from === 'overlay') {
      seed.nullifiers.set(key, nullifier);
      seed.seeded.push({ tree: 'nullifier', nullifier, fromBlock: BlockNumber(settled.l2BlockNumber), fromTxIndex: inBlock.fromTxIndex });
      continue;
    }
    const atParent = await source.getNullifierMembershipWitness(parent, nullifier);
    if (atParent === undefined || atParent === null) {
      seed.nullifiers.set(key, null);
      seed.skipped.push({ treeId: MerkleTreeId.NULLIFIER_TREE, value: key, reason: 'absent-on-chain-at-parent',
        detail: `contract ${contract.address}'s deployment nullifier is not in the nullifier tree at block `
          + `${parent} (proven by its low leaf), so it was not deployed when this transaction ran.` });
      continue;
    }
    seed.nullifiers.set(key, nullifier);
    seed.seeded.push({ tree: 'nullifier', nullifier, fromBlock: parent });
  }
}

/**
 * AN UPGRADED CONTRACT'S UPDATE RECORD, read at the parent for every resolved contract — declared
 * or discovered — whose current class is not its original one. Returns the leaves it added.
 *
 * WHY. The AVM does not take an instance's current class on trust: it re-derives it from the
 * contract's update record in the ContractInstanceRegistry, a delayed public mutable of three
 * value slots (metadata with the change's timestamp, the class before, the class after) and a hash
 * slot (`bytecode/update_check.pil`). A zero hash means "never updated", and then the current
 * class must be the original. The node's instance carries the class after the upgrade, so with
 * the record unseeded every transaction touching an upgraded contract aborted with "Current class
 * id does not match expected class id" before reporting a single query (mainnet 0x054f7cc5…, block
 * 107418, and 13 more in December's runs).
 *
 * WHICH CONTRACTS. Exactly those whose current class differs from the original. When they are
 * equal the unseeded record is already right: the AVM's zero-hash path expects the original, and
 * a record that exists but is not in effect yet (a scheduled first upgrade) names the original
 * too, either as its class-before or as a zero that falls back to it. So a transaction touching
 * no upgraded contract asks the node nothing more, and an upgraded one costs four leaves, once:
 * `answerQueries` skips a leaf the seed already holds, so calling this every round is free after
 * the first.
 *
 * WHERE THE INSTANCE WAS RESOLVED MATTERS. The test "current differs from original" reads the
 * node's instance, so it is right when that instance was resolved at the settling block, which every
 * live path does (`pinToSettlingBlock`; discovery at the declared contracts' `resolvedAsOf`). An
 * instance resolved at `latest` — only recordings made before the pin — can name a later class:
 * a contract upgraded for this block and back to its original class by the tip would read as never
 * upgraded, and run its original code. Seeding every contract for such a recording would make it
 * unplayable (its node conversation holds no update leaves), so it is left as it is.
 *
 * THE VALUES, NOT THE DECISION. Which class is in effect is the AVM's to compute from these values
 * and the block's timestamp (before the change's timestamp the class before, from it on the class
 * after); nothing here decides it. The leaves are read at the parent through the overlay, as the
 * write set is, so a predecessor in the block that changed the record is seen. What was seeded
 * and skipped goes into the round's record with the round's own answers.
 */
export async function seedContractUpdateRecords(
  source: HistoricalStateSource,
  parent: BlockNumber,
  settled: SettledTransaction,
  seed: ResidentSeed,
  view: PrestateView | undefined,
): Promise<{ added: number; seeded: SeededLeaf[]; skipped: SkippedQuery[] }> {
  const queries: WorldStateQuery[] = [];
  for (const contract of [...settled.contracts, ...seed.contracts.values()]) {
    const instance = contract.instance;
    // Compared by value as text: a resolution's class ids are `Fr`s from the node client, and other
    // callers' are hex strings; `.equals` exists only on the first.
    if (instance === undefined
      || BigInt(instance.currentContractClassId.toString()) === BigInt(instance.originalContractClassId.toString())) continue;
    const { delayedPublicMutableSlot, delayedPublicMutableHashSlot } =
      await DelayedPublicMutableValuesWithHash.getContractUpdateSlots(instance.address);
    const slots = [0, 1, 2].map((i) => delayedPublicMutableSlot.add(new FrValue(i)));
    slots.push(delayedPublicMutableHashSlot);
    for (const slot of slots) {
      const leaf = await computePublicDataTreeLeafSlot(ProtocolContractAddress.ContractInstanceRegistry, slot);
      queries.push({ treeId: MerkleTreeId.PUBLIC_DATA_TREE, value: leaf.toString().toLowerCase(), alreadyPresent: false });
    }
  }
  if (queries.length === 0) return { added: 0, seeded: [], skipped: [] };
  // An EMPTY exclusion set, as for the write set: this is the parent's state, which is input.
  return answerQueries(source, parent, queries, seed,
    { nullifiers: new Set<string>(), slots: new Set<string>() }, view);
}

// The upstream helpers this module needs, imported at the bottom so the header above reads as
// documentation. All are upstream's own; nothing here derives a hash.
import { computePublicBytecodeCommitment } from '@aztec-labs/stdlib/contract';
import { siloNullifier, computePublicDataTreeLeafSlot } from '@aztec-labs/stdlib/hash';
import { DelayedPublicMutableValuesWithHash } from '@aztec-labs/stdlib/delayed-public-mutable';
import { ProtocolContractAddress } from '@aztec-labs/protocol-contracts';
import { Fr as FrValue } from '@aztec-labs/foundation/curves/bn254';

function bytecodeCommitment(packedBytecode: Buffer): Promise<Fr> {
  return computePublicBytecodeCommitment(packedBytecode);
}

/** How the AVM decides a contract exists: its address, siloed by the instance registry. */
export function deploymentNullifier(address: string): Promise<Fr> {
  return siloNullifier(ProtocolContractAddress.ContractInstanceRegistry, FrValue.fromHexString(address));
}
