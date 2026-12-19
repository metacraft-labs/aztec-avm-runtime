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
  type WorldStateQuery,
} from './historical_state.ts';
import { resolvePublicContracts, type SettledTransaction } from './settled_transaction.ts';
import {
  isVerifiedIntraBlockBody,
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
   * ascending index order. OPTIONAL, and absent from every host at the time of writing: placing a
   * leaf at a chain index means padding the resident tree to it (`avm_merkle_db_pad_tree`, then
   * `avm_merkle_db_append_leaves`, both existing exports), whose cost at a live chain's ~10^6 leaves
   * has not been measured. A host without it gets `NoteHashReadUnanswerable` naming the index as
   * placeable, never an "absent" answer.
   */
  placeNoteHash?(index: number, noteHash: Fr): void;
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
    if (Number(h.treeId) === MerkleTreeId.L1_TO_L2_MESSAGE_TREE) indexes.add(Number(h.index));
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
    if (Number(h.treeId) === MerkleTreeId.NOTE_HASH_TREE) indexes.add(Number(h.index));
  }
  return [...indexes].sort((a, b) => a - b);
}

export type ReplayOptions = {
  /** How many rounds the loop may take before refusing. A bound, not a target. */
  readonly maxRounds?: number;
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
   * Prefetch undeclared callees (`prefetchCandidateContracts`). On unless set to `false`, and it does
   * nothing without `discovery`. `false` is the control: one callee per round, as before.
   */
  readonly prefetchCallees?: boolean;
  /**
   * The first round that prefetches (default `PREFETCH_FROM_ROUND`). A transaction that converges
   * before it is replayed exactly as without the prefetch; one still discovering callees by then is
   * the case the prefetch is for.
   */
  readonly prefetchFromRound?: number;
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
 * PREFETCH ONLY WHEN DISCOVERY HAS PROVED SEQUENTIAL. Most transactions converge in 2–4 rounds, and
 * for them a prefetch costs rounds instead of saving them: a never-called candidate is dropped, and
 * the seed is reordered, each with one more full run (`dropUncalledPrefetches`,
 * `reorderSeedAsDiscovered`). Measured on mainnet 0x1c2efabe… (block 85,446): 4 rounds without the
 * prefetch, 6 with it from round 1, identical recordings. From round 3 on, such rows never prefetch,
 * while a row that needed 22 rounds still collapses to a handful.
 */
export const PREFETCH_FROM_ROUND = 3;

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
 *     execution and it IS well-formed, which is precisely why it must not be returned.
 */
export async function replaySettledTransaction(
  host: ReplayAvmHost,
  source: HistoricalStateSource,
  settled: SettledTransaction,
  encodeInputs: (settled: SettledTransaction) => Uint8Array,
  options: ReplayOptions = {},
): Promise<ReplayOutcome> {
  const prestate = intraBlockPrestateFor(settled, options.intraBlock);
  const outcome = await hydrateAndReplay(host, source, settled, encodeInputs, options, prestate.view);
  return { ...outcome, intraBlock: provenanceOf(prestate, settled, outcome.seed) };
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
): Promise<Omit<ReplayOutcome, 'intraBlock'>> {
  // `parent` keeps its name because that is what it is in every real call. The control's value is
  // the settling block itself, and the variable is still the thing every read is taken at, so a
  // reader of the loop below does not have to hold two names for one idea.
  const parent = options.preStateBlockForControls === 'settling-block'
    ? BlockNumber(settled.l2BlockNumber)
    : BlockNumber(settled.l2BlockNumber - 1);
  const maxRounds = options.maxRounds ?? DEFAULT_MAX_ROUNDS;
  const inputBytes = encodeInputs(settled);

  const excluded = {
    nullifiers: new Set(settled.txEffect.data.nullifiers.map((n) => n.toString().toLowerCase())),
    slots: new Set(settled.txEffect.data.publicDataWrites.map((w) => w.leafSlot.toString().toLowerCase())),
  };

  const seed = emptySeed();
  const rounds: HydrationRound[] = [];
  const triedCandidates = new Set<string>();
  // Prefetched contracts the AVM never asks about are dropped before the outcome is reported (see
  // `dropUncalledPrefetches`); these two remember what was prefetched and what the AVM asked.
  const prefetchedNullifier = new Map<string, string | null>();
  const askedNullifiers = new Set<string>();
  let openingNullifiers: readonly string[] = [];
  let reordered = false;
  let lastInstance: ReplayAvmInstance | undefined;
  let lastOutcome: { revertCode: number; result: Record<string, unknown> } | undefined;

  for (let round = 1; round <= maxRounds; round += 1) {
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

    if (round === 1) {
      // THE WRITE SET'S PRE-IMAGES AND THE DEPLOYMENT NULLIFIER, seeded once so the loop has
      // somewhere to start. Neither is a guess about what the transaction reads: a slot in the
      // write set was necessarily reachable, and M29 established that the AVM decides a contract
      // EXISTS by looking for its address nullifier.
      await seedOpeningPosition(source, parent, settled, seed, excluded.nullifiers, view);
      openingNullifiers = [...seed.nullifiers.keys()];
    }

    const answered = await answerQueries(source, parent, queries, seed, excluded, view);
    const placedNoteHashes = outcome === undefined ? 0 : placeOverlayNoteHashes(view, instance, outcome.result, seed, settled);
    const confirmedL1ToL2 = outcome === undefined
      ? 0
      : await confirmRoundL1ToL2Reads(options.l1ToL2MessageSource, instance, settled, seed);

    // UNDECLARED CALLEES, FOUND FROM WHAT THE ROUND ALREADY HAS. See
    // `discoverContractsFromSeed`: this is the difference between a replay that executes and one
    // that aborts on `maybe_instance.has_value()`, and it runs AFTER `answerQueries` because the
    // public-data value carrying the callee's address has to be in the seed before it can be a
    // candidate.
    const discovered = options.discovery === undefined
      ? { added: 0, addresses: [] as string[], unreachable: undefined as string | undefined }
      : await discoverContractsFromSeed(options.discovery, settled, seed, queries);
    // ...AND EVERY OTHER ONE ALREADY IN VIEW, admitted by the chain's deployment record
    // (`prefetchCandidateContracts`), so a transaction calling N contracts does not take N rounds.
    const prefetched = options.discovery === undefined || options.prefetchCallees === false
      || round < (options.prefetchFromRound ?? PREFETCH_FROM_ROUND)
      ? { added: 0, addresses: [] as string[] }
      : await prefetchCandidateContracts(options.discovery, source, parent, settled, seed, triedCandidates,
        prefetchedNullifier);
    for (const q of queries) if (q.treeId === MerkleTreeId.NULLIFIER_TREE) askedNullifiers.add(q.value.toLowerCase());

    const record: HydrationRound = {
      round, queries: queries.length, added: answered.added,
      seeded: answered.seeded, skipped: answered.skipped,
      ...(discovered.added === 0 ? {} : { discoveredContracts: discovered.addresses }),
      ...(prefetched.added === 0 ? {} : { prefetchedContracts: prefetched.addresses }),
      ...(discovered.unreachable === undefined ? {} : { discoveryUnreachable: discovered.unreachable }),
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
    const progress = answered.added + discovered.added + prefetched.added + placedNoteHashes + confirmedL1ToL2
      + (round === 1 ? seedSize(seed).nullifiers + seedSize(seed).publicData : 0);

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
      checkConvergedL1ToL2Reads(settled, outcome.result, instance.l1ToL2MessageReads?.() ?? null,
        seed.l1ToL2Messages);
      // A PREFETCHED CONTRACT THE TRANSACTION NEVER CALLED IS NOT PART OF ITS REPLAY. It changed
      // nothing that executed, but it would be registered in the recording and listed among its
      // artifacts. So it is dropped, and the run is taken once more without it, which is the run
      // that is reported. That round cannot add it back: each prefetch candidate is tried once.
      if (await dropUncalledPrefetches(seed, prefetchedNullifier, askedNullifiers) > 0) {
        lastInstance = instance;
        lastOutcome = outcome;
        continue;
      }
      // AND THE SEED IS PUT BACK IN THE ORDER DISCOVERY ALONE WOULD HAVE BUILT IT. The nullifier tree
      // is an indexed tree: the order leaves are inserted fixes their indices, and the recording
      // carries them. Without the prefetch, each callee's deployment nullifier is seeded in the round
      // execution first reaches it, which is execution order; the prefetch seeds them in candidate
      // order. Measured: same execution, 2,715 recording bytes different (mainnet 0x1c2efabe…). So
      // when the prefetch contributed anything, the seed is reordered (opening seed first, then
      // by first appearance in this converged run's queries) and the run is taken once more.
      if (prefetchedNullifier.size > 0 && !reordered) {
        reordered = true;
        if (await reorderSeedAsDiscovered(seed, openingNullifiers, queries)) {
          lastInstance = instance;
          lastOutcome = outcome;
          continue;
        }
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
): Promise<number> {
  if (source === undefined || typeof instance.seedL1ToL2Message !== 'function') return 0;
  const raw = instance.l1ToL2MessageReads?.() ?? null;
  if (raw === null || raw.length === 0) return 0;
  return confirmL1ToL2MessageReads(source, BlockNumber(settled.l2BlockNumber), settled,
    decodeL1ToL2MessageReads(raw), seed.l1ToL2Messages);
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
): Promise<RecordingPass> {
  const instance = await host.freshInstance();
  await applySeed(instance, settled, hydrated.seed);
  const outcome = instance.simulate(encodeForRecording(settled));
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
 * `refuseUnknown` is FALSE here, and that is deliberate. A declared target the node cannot serve is
 * a replay that must not proceed — that is what `MissingContractArtifact` is for. A *discovered*
 * candidate the node cannot serve is simply a field that was not a contract address after all, and
 * refusing on it would turn every coincidence into a dead replay.
 */
/**
 * Every value the replay holds that is shaped like a contract address: the seeded public-data
 * VALUES and every field of the transaction's public calldata. A cheap filter, never the test that
 * admits a contract — `discoverContractsFromSeed` admits by nullifier match, and
 * `prefetchCandidateContracts` by the chain's own deployment record.
 */
function addressCandidates(settled: SettledTransaction, seed: ResidentSeed): Set<string> {
  const candidates = new Set<string>();
  const offer = (field: { toString(): string } | undefined | null) => {
    if (field === undefined || field === null) return;
    const text = field.toString().toLowerCase();
    // Zero is the module's own "no contract" sentinel — it reports `Contract 0x0 is not deployed`
    // on a failed call — and it is never an address worth a round trip.
    if (/^0x0*$/.test(text)) return;
    // Well-formed as an address, which is a cheap filter and NOT the test that admits a candidate.
    if (!AztecAddress.isAddress(text)) return;
    candidates.add(text);
  };
  for (const entry of seed.publicData.values()) if (entry !== null) offer(entry.value);
  for (const request of settled.tx.getPublicCallRequestsWithCalldata()) {
    for (const field of request.calldata) offer(field);
  }
  const teardown = settled.tx.getTeardownPublicCallRequestWithCalldata();
  if (teardown !== undefined) for (const field of teardown.calldata) offer(field);
  return candidates;
}

/**
 * PREFETCH: register every undeclared callee the replay can already see, instead of one per round.
 *
 * `discoverContractsFromSeed` admits a candidate only once the AVM has asked about its deployment
 * nullifier, and the AVM halts at the FIRST contract it cannot find, so it finds one per round. A
 * transaction that calls N such contracts took about N rounds, each a full re-simulation. Measured
 * on aztec mainnet (blocktracer, 2026-12-19): rows that took 22 rounds and 442–512 s took 2 rounds
 * and 140–217 s with this pass, with byte-identical recordings. In the first round, 20 of 22
 * candidates were deployed contracts.
 *
 * THE ADMISSION TEST IS THE CHAIN'S, NOT A GUESS. A candidate is registered only when the node
 * holds its DEPLOYMENT NULLIFIER at the parent block, the same fact the AVM itself checks to decide
 * a contract exists. So:
 *   - a value that is not a deployed contract address has no such nullifier and is dropped;
 *   - a contract deployed IN the settling block (or later) has none at the parent and is dropped,
 *     so the pre-state is never given a contract the transaction could not have seen;
 *   - an admitted contract is resolved through the same `resolvePublicContracts` as a declared or
 *     discovered one, and its nullifier is seeded exactly as `answerQueries` would seed it.
 * A registered contract the execution never calls changes nothing it executes.
 *
 * Each candidate is tried at most once per replay (`tried`), so the node calls are bounded by the
 * number of distinct address-shaped values, not by rounds × values.
 */
async function prefetchCandidateContracts(
  discovery: ContractDiscoverySource,
  source: HistoricalStateSource,
  parent: BlockNumber,
  settled: SettledTransaction,
  seed: ResidentSeed,
  tried: Set<string>,
  prefetched: Map<string, string | null>,
): Promise<{ added: number; addresses: string[] }> {
  const already = new Set<string>(settled.contracts.map((c) => c.address.toLowerCase()));
  for (const key of seed.contracts.keys()) already.add(key);
  const deployed: { address: string; nullifier: Fr; key: string }[] = [];
  for (const candidate of addressCandidates(settled, seed)) {
    if (already.has(candidate) || tried.has(candidate)) continue;
    tried.add(candidate);
    const nullifier = await deploymentNullifier(candidate);
    const witness = await source.getNullifierMembershipWitness(parent, nullifier);
    if (witness === undefined || witness === null) continue;
    deployed.push({ address: candidate, nullifier, key: nullifier.toString().toLowerCase() });
  }
  if (deployed.length === 0) return { added: 0, addresses: [] };
  let resolutions;
  try {
    resolutions = await resolvePublicContracts(
      discovery,
      deployed.map((d) => AztecAddress.fromStringUnsafe(d.address)),
      { refuseUnknown: false, txHash: settled.txHash, referenceBlock: settled.contracts[0]?.resolvedAsOf },
    );
  } catch {
    // Same rule as `discoverContractsFromSeed`: a source that cannot answer is "nothing prefetched".
    // The AVM-asked discovery still runs every round, so nothing is lost but the shortcut.
    return { added: 0, addresses: [] };
  }
  const addresses: string[] = [];
  for (const resolution of resolutions) {
    if (!resolution.resolved) continue;
    const key = resolution.address.toLowerCase();
    const d = deployed.find((x) => x.address === key);
    if (d === undefined) continue;
    // THE RECORD MUST BE THIS ADDRESS'S. The nullifier proved the address was deployed; this proves
    // the instance the node handed back is the one at that address. A node answering with another
    // contract's instance would otherwise register code the transaction never ran under that name.
    const instanceAddress = resolution.instance?.address?.toString().toLowerCase();
    if (instanceAddress !== key) continue;
    seed.contracts.set(key, resolution);
    // The nullifier key is remembered only when THIS pass seeded it, so dropping the contract
    // later never removes a leaf the AVM's own queries put there.
    let seededHere: string | null = null;
    if (!seed.nullifiers.has(d.key)) {
      seed.nullifiers.set(d.key, d.nullifier);
      seed.seeded.push({ tree: 'nullifier', nullifier: d.nullifier, fromBlock: parent });
      seededHere = d.key;
    }
    prefetched.set(key, seededHere);
    addresses.push(resolution.address);
  }
  return { added: addresses.length, addresses };
}

/**
 * Drop every prefetched contract whose deployment nullifier the AVM never asked about, and the
 * nullifier leaf the prefetch seeded for it. The AVM checks a contract's deployment nullifier
 * whenever execution reaches it, so a contract that was called was asked about and is kept. Returns
 * how many were dropped.
 */
async function dropUncalledPrefetches(
  seed: ResidentSeed,
  prefetched: Map<string, string | null>,
  asked: ReadonlySet<string>,
): Promise<number> {
  let dropped = 0;
  for (const [address, seededKey] of [...prefetched]) {
    const key = (await deploymentNullifier(address)).toString().toLowerCase();
    if (asked.has(key)) continue;
    seed.contracts.delete(address);
    if (seededKey !== null) {
      seed.nullifiers.delete(seededKey);
      const at = seed.seeded.findIndex((l) => l.tree === 'nullifier' && l.nullifier.toString().toLowerCase() === seededKey);
      if (at >= 0) seed.seeded.splice(at, 1);
    }
    prefetched.delete(address);
    dropped += 1;
  }
  return dropped;
}

/**
 * Reorder the seed's nullifiers, and its discovered contracts, into the order a run without the
 * prefetch inserts them: the opening seed first (as it was), then by first appearance in `queries`
 * (the converged run's own reads, in execution order), then anything else as it was. Contracts
 * follow their deployment nullifier's position. Returns whether anything moved.
 */
async function reorderSeedAsDiscovered(
  seed: ResidentSeed,
  opening: readonly string[],
  queries: readonly WorldStateQuery[],
): Promise<boolean> {
  const rank = new Map<string, number>();
  opening.forEach((k, i) => rank.set(k, i));
  let next = opening.length;
  for (const q of queries) {
    if (q.treeId !== MerkleTreeId.NULLIFIER_TREE) continue;
    const k = q.value.toLowerCase();
    if (!rank.has(k)) rank.set(k, next++);
  }
  const order = (keys: string[], keyOf: (k: string) => string) => {
    const at = new Map(keys.map((k, i) => [k, i]));
    return [...keys].sort((a, b) => {
      const ra = rank.get(keyOf(a)) ?? Number.MAX_SAFE_INTEGER;
      const rb = rank.get(keyOf(b)) ?? Number.MAX_SAFE_INTEGER;
      return ra !== rb ? ra - rb : at.get(a)! - at.get(b)!;
    });
  };
  const nKeys = [...seed.nullifiers.keys()];
  const nSorted = order(nKeys, (k) => k);
  const cKeys = [...seed.contracts.keys()];
  const nfOf = new Map<string, string>();
  for (const a of cKeys) nfOf.set(a, (await deploymentNullifier(a)).toString().toLowerCase());
  const cSorted = order(cKeys, (a) => nfOf.get(a)!);
  const moved = nSorted.some((k, i) => k !== nKeys[i]) || cSorted.some((k, i) => k !== cKeys[i]);
  if (!moved) return false;
  const nEntries = nSorted.map((k) => [k, seed.nullifiers.get(k)!] as const);
  seed.nullifiers.clear();
  for (const [k, v] of nEntries) seed.nullifiers.set(k, v);
  const cEntries = cSorted.map((k) => [k, seed.contracts.get(k)!] as const);
  seed.contracts.clear();
  for (const [k, v] of cEntries) seed.contracts.set(k, v);
  const pos = new Map(nSorted.map((k, i) => [k, i]));
  seed.seeded.sort((a, b) => (a.tree === 'nullifier' && b.tree === 'nullifier')
    ? (pos.get(a.nullifier.toString().toLowerCase()) ?? 0) - (pos.get(b.nullifier.toString().toLowerCase()) ?? 0)
    : 0);
  return true;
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

  const candidates = addressCandidates(settled, seed);

  const already = new Set<string>(settled.contracts.map((c) => c.address.toLowerCase()));
  for (const key of seed.contracts.keys()) already.add(key);

  const matched: string[] = [];
  for (const candidate of candidates) {
    if (already.has(candidate)) continue;
    const nullifier = (await deploymentNullifier(candidate)).toString().toLowerCase();
    if (asked.has(nullifier)) matched.push(candidate);
  }
  if (matched.length === 0) return { added: 0, addresses: [] };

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
    if (!resolution.resolved) continue;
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
    seed.nullifiers.set(key, nullifier);
    seed.seeded.push(inBlock?.from === 'overlay'
      ? { tree: 'nullifier', nullifier, fromBlock: BlockNumber(settled.l2BlockNumber), fromTxIndex: inBlock.fromTxIndex }
      : { tree: 'nullifier', nullifier, fromBlock: parent });
  }
}

// The two upstream helpers this module needs, imported at the bottom so the header above reads as
// documentation. Both are upstream's own; nothing here derives a hash.
import { computePublicBytecodeCommitment } from '@aztec-labs/stdlib/contract';
import { siloNullifier } from '@aztec-labs/stdlib/hash';
import { ProtocolContractAddress } from '@aztec-labs/protocol-contracts';
import { Fr as FrValue } from '@aztec-labs/foundation/curves/bn254';

function bytecodeCommitment(packedBytecode: Buffer): Promise<Fr> {
  return computePublicBytecodeCommitment(packedBytecode);
}

/** How the AVM decides a contract exists: its address, siloed by the instance registry. */
export function deploymentNullifier(address: string): Promise<Fr> {
  return siloNullifier(ProtocolContractAddress.ContractInstanceRegistry, FrValue.fromHexString(address));
}
