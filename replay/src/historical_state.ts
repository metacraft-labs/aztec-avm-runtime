// historical_state.ts — L2: THE STATE A SETTLED TRANSACTION SAW, AND THE THREE ROUTES TO IT OF
// WHICH ONLY THE THIRD EXISTS.
//
// ────────────────────────────────────────────────────────────────────────────────────────────────
// THE MILESTONE OFFERED TWO ROUTES AND SAID "DO NOT CHOOSE BY ARGUMENT. MEASURE BOTH." THE
// MEASUREMENT IS THAT NEITHER OF THEM IS IMPLEMENTABLE AGAINST TODAY'S ARTEFACT, AND THAT IS THE
// ANSWER RATHER THAN A DEFERRAL.
//
//   ROUTE 1 — "per-read membership witnesses from the node".
//     THERE IS NO SEAM AT WHICH THE AVM ASKS TYPESCRIPT FOR A WORLD-STATE READ. The AVM reads
//     through a `MemoryMerkleDB` that lives INSIDE `avm.wasm`, named by an integer handle
//     (`avm_merkle_db_create`); TypeScript can only WRITE into it. A witness fetched from a node has
//     nowhere to be delivered mid-execution. There is exactly one entry point that takes hints
//     instead of a database — `avm_simulate_with_hinted_dbs` — and it cannot be used, because
//     upstream constructs its configuration internally:
//
//         // barretenberg/cpp/src/barretenberg/vm2/avm_sim_api.cpp:45-47, at anchors.cpp
//         // Placeholder for future use of config from inputs.
//         const PublicSimulatorConfig config = {};
//
//     so `collect_execution_steps` cannot be switched on through it, so it produces NO STEP STREAM,
//     so it cannot produce a `.ct`. A route that cannot record is not a route for this campaign.
//
//   ROUTE 2 — "seed the resident trees from the block's state reference".
//     `MemoryMerkleDB` (barretenberg/cpp/src/barretenberg/world_state_reference/memory_merkle_db.hpp,
//     class at :213) has a constructor taking two PREFILL COUNTS and nothing else. No root setter,
//     no bulk import, no construction from a `StateReference`, no revision parameter. Its whole
//     mutating surface is `insert_indexed_leaves_*`, `append_leaves` and `pad_tree`. The only way to
//     a given root is to append every leaf that produces it, and at testnet block 62639 that is
//     1,106,368 note hashes, 1,106,496 nullifiers and 33,808 public-data leaves — whose VALUES no
//     node method serves in bulk. Reconstructing them is a block-ingestion engine, which is the one
//     thing this campaign was told not to build first.
//
//     WORLD-STATE.md predicted this exactly, in M14's Gap B: "the reference holds exactly one view…
//     it cannot be asked for a genesis-anchored read", disposition NOT NEEDED, with the flag
//     "what would change this is a consumer that needs to simulate a transaction against a
//     historical state." L2 is that consumer, and the disposition it names is now reopened — as a
//     COSTED item below rather than as work this milestone did.
//
// ────────────────────────────────────────────────────────────────────────────────────────────────
// ROUTE 3, AND IT IS THE ONE THE ARTEFACT ADMITS: LET THE AVM NAME ITS OWN READS.
//
// `PublicSimulatorConfig.collectHints` makes the module report EVERY world-state query it made —
// `getPreviousValueIndexHints` carries `(treeId, value, alreadyPresent)` for each. So:
//
//   1. run with an empty tree and `collectHints: true`;
//   2. read out the queries the run made;
//   3. answer each one FROM THE NODE, at the SETTLING BLOCK'S PARENT, through methods already on
//      L0's permitted fourteen (`getPublicDataWitness`, `getNullifierMembershipWitness`);
//   4. seed the answers and run again;
//   5. stop when a round asks for nothing new.
//
// Nothing here guesses which slots a transaction reads. The AVM says. That is the property that
// makes this different from "seed what the TxEffect published", which was the obvious first idea and
// is WRONG in a way that would not have shown: a `TxEffect` lists what a transaction WROTE, and a
// transaction that READS a slot it does not write — this campaign's own demo subject reads four —
// would replay against a zero and produce a confident wrong trace.
//
// THE PARENT BLOCK, NOT THE SETTLING BLOCK. `getPublicDataWitness(n, slot)` answers with the state
// at the END of block n. The state a transaction SAW is the state before its own block, so the read
// is at `settlingBlock - 1`. Asking at the settling block would return the value the transaction
// ITSELF wrote, and the replay would then "reproduce" its own inputs — green, and measuring nothing.
// On its own this is sound only for a transaction at index 0 of its block. For index k > 0 (L6) the
// reads go through an INTRA-BLOCK OVERLAY first — the published effects of transactions 0..k-1 of
// the same block, `intra_block_prestate.ts` — and only what no predecessor touched is asked of the
// node at the parent. A k > 0 replay with no verified block body is refused by name
// (`IntraBlockPredecessorsUnavailable`) rather than answered from the parent alone.
//
// ────────────────────────────────────────────────────────────────────────────────────────────────
// AND THE TWO THINGS A REPLAY MUST NOT SEED, WHICH ARE THE SHARP EDGES.
//
//   * ITS OWN NULLIFIERS. They are in the `TxEffect` because the transaction EMITTED them. Seeding
//     one makes the AVM's duplicate check find it and revert — a replay failing precisely because
//     the transaction succeeded. `EXCLUDED_BECAUSE_EMITTED`.
//   * ITS OWN WRITES' POST-VALUES. What a transaction wrote is not what it saw. The slots are
//     seeded, from the PARENT, with their pre-images; the published values are the YARDSTICK and
//     never an input. Feeding them in is how a comparison comes to compare a value with itself.

import { BlockNumber } from '@aztec-labs/foundation/branded-types';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { MerkleTreeId } from '@aztec-labs/stdlib/trees';

import type { PrestateView } from './intra_block_prestate.ts';
import type { MembershipWitnessSource } from './membership_witness_source.ts';
import type { L1ToL2Seed } from './l1_to_l2_message_seed.ts';
import type { ContractResolution } from './settled_transaction.ts';

// ---------------------------------------------------------------------------------------------
// What route 3 measured, recorded here so it is a citation and not a memory
// ---------------------------------------------------------------------------------------------

/**
 * Why each of the milestone's two routes is closed, in one place, with the source that closes it.
 *
 * A check reads these rather than restating them, so a build in which either sentence stopped being
 * true — upstream threading `config` through `simulate_with_hinted_dbs`, or `MemoryMerkleDB` growing
 * an import — makes the check go red instead of leaving this comment quietly wrong.
 */
export const ROUTE_DISPOSITIONS = Object.freeze({
  'per-read-witnesses': Object.freeze({
    verdict: 'closed' as const,
    because:
      'the AVM reads through a MemoryMerkleDB resident inside avm.wasm and never calls out to '
      + 'TypeScript, so a witness fetched from a node has no delivery point; and the one hint-taking '
      + 'entry point, avm_simulate_with_hinted_dbs, builds `const PublicSimulatorConfig config = {}` '
      + 'internally, so it cannot collect execution steps and therefore cannot produce a .ct.',
    source: 'barretenberg/cpp/src/barretenberg/vm2/avm_sim_api.cpp:45-47',
  }),
  'seed-from-state-reference': Object.freeze({
    verdict: 'closed' as const,
    because:
      'MemoryMerkleDB takes two prefill counts and nothing else — no root setter, no bulk import, no '
      + 'construction from a StateReference. Reaching a published root means appending every leaf '
      + 'that produces it, which for a recent testnet block is over a million leaves whose values no '
      + 'node method serves in bulk. That is a block-ingestion engine.',
    source: 'barretenberg/cpp/src/barretenberg/world_state_reference/memory_merkle_db.hpp:213-260',
  }),
  'avm-named-reads': Object.freeze({
    verdict: 'implemented' as const,
    because:
      'PublicSimulatorConfig.collectHints makes the module report every world-state query it made, '
      + 'so the reads can be discovered from the execution itself and answered from the node at the '
      + 'settling block\'s parent. Bounded to one transaction by construction.',
    source: 'PublicSimulatorConfig.collectHints; result.hints.getPreviousValueIndexHints',
  }),
});

// ---------------------------------------------------------------------------------------------
// The refusals
// ---------------------------------------------------------------------------------------------

/**
 * The transaction is not the first in its block, and the BLOCK BODY its prestate is built from
 * could not be obtained.
 *
 * NARROWED BY L6, NOT RETIRED. For transaction k>0 the state seen is the parent block's state plus
 * the effects of transactions 0..k-1. No node method serves that view, but the block body does
 * determine it, and `intra_block_prestate.ts` builds it as an overlay. What remains refused is a
 * k>0 replay for which no verified body was supplied — `getBlock(n, { includeTransactions: true })`
 * or the parent's `getBlockData(n-1)` answered nothing, or the caller had none to give. Replaying
 * against the parent block alone would read a stale value for every slot an earlier transaction in
 * the block touched, with nothing failing: a confident wrong trace rather than an error.
 */
export class IntraBlockPredecessorsUnavailable extends Error {
  readonly kind = 'replay-intra-block-predecessors-unavailable' as const;
  readonly txHash: string;
  readonly l2BlockNumber: number;
  readonly txIndexInBlock: number;
  /** Why no body was available, when the caller knows. */
  readonly reason: string;

  constructor(txHash: string, l2BlockNumber: number, txIndexInBlock: number,
              reason = 'no verified block body was supplied to the replay') {
    super(
      `transaction ${txHash} is at index ${txIndexInBlock} of block ${l2BlockNumber}, and the state `
        + `it saw is block ${l2BlockNumber - 1}'s state PLUS the effects of the ${txIndexInBlock} `
        + `transaction(s) before it in the same block. That view is built from the block body, and `
        + `the body is not available: ${reason}. REFUSING rather than replaying against block `
        + `${l2BlockNumber - 1} alone: every slot an earlier transaction in this block touched would `
        + `be read at a stale value, nothing would fail, and the trace would be confidently wrong — `
        + `which is the class of defect this campaign exists to prevent.`,
    );
    this.name = 'IntraBlockPredecessorsUnavailable';
    this.txHash = txHash;
    this.l2BlockNumber = l2BlockNumber;
    this.txIndexInBlock = txIndexInBlock;
    this.reason = reason;
  }
}

/**
 * The seed has settled and the module still will not run this transaction.
 *
 * DISTINCT FROM `HydrationDidNotConverge` ON PURPOSE, and the distinction was paid for: the first
 * version of the loop reported non-convergence here, so a run whose module had said
 * "Not enough balance for fee payer to pay for transaction" twelve times in a row was diagnosed as
 * a loop that kept discovering new state. Non-convergence means the query set is still growing.
 * THIS means the query set stopped growing and the answer is still no — which is a statement about
 * the transaction, or about route 3's reach, and the module's own words are the whole of it.
 */
export class ModuleRefusedReplay extends Error {
  readonly kind = 'replay-module-refused' as const;
  readonly txHash: string;
  readonly refusal: string;
  readonly rounds: number;
  readonly seeded: { nullifiers: number; publicData: number };

  constructor(txHash: string, refusal: string, rounds: number,
              seeded: { nullifiers: number; publicData: number }) {
    super(
      `the AVM refused to replay ${txHash} after ${rounds} hydration round(s), with `
        + `${seeded.nullifiers} nullifier(s) and ${seeded.publicData} public-data leaf/leaves seeded `
        + `and the query set no longer growing. The module said: ${refusal}. This is NOT a loop that `
        + `failed to converge — it converged, and the answer is still no. Either this transaction `
        + `reads state route 3 cannot reach (see UNANSWERABLE_TREES) or the seed is right and the `
        + `refusal is about something else; the module's own sentence is the place to start.`,
    );
    this.name = 'ModuleRefusedReplay';
    this.txHash = txHash;
    this.refusal = refusal;
    this.rounds = rounds;
    this.seeded = seeded;
  }
}

/**
 * A converged run READ THE L1->L2 MESSAGE TREE in a way the L1-to-L2 seed could not decide.
 * Refused by name.
 *
 * WHAT IT COVERS NOW. Since L7 the tree IS answered, by the seed (`l1_to_l2_message_seed.ts`): a
 * module with the L1-to-L2 overlay records each read as (index, hash), the node confirms it at the
 * settling block, and the leaf is seeded; a read the node does not confirm is
 * `L1ToL2MessageNotConfirmed` (on a round that changed nothing else; deferred otherwise). This
 * refusal is what remains: the converged run's module keeps no records (a module without the
 * overlay), a read the hints report has no record, or a record the seed does not hold
 * (`checkConvergedL1ToL2Reads`).
 *
 * WHY IT EXISTED FIRST, kept for the history it records. `UNANSWERABLE_TREES` below says why route
 * 3 cannot place a leaf in this tree (append-only: a leaf at index i needs the i leaves before it).
 * Before this refusal existed nothing kept the promise to refuse such a read: the AVM reports `L1TOL2MSGEXISTS` reads in the `getLeafValueHints` hint family, the
 * loop read only `getPreviousValueIndexHints`, and nothing looked at the read at all. The resident
 * tree is empty, so the read answered 0, a bridge claim's `assert` failed, and the loop REPORTED a
 * replay that reverted where the chain had not. Measured on aztec-testnet on 2026-11-26: 43 of 276
 * attempted transactions, published revertCode 0, replayed 1, 1 of 21 effects matching.
 *
 * ANY READ OF THE TREE REFUSED, NOT ONLY ONE BELOW THE CHAIN'S TREE SIZE (before L7). An index at or past the
 * chain's `nextAvailableLeafIndex` would be a correct "absent", but the size that matters is the
 * tree as the transaction saw it inside its block, after the block's messages were inserted, and
 * route 3 does not have that view. A refusal here loses a replay; a wrong guess publishes a wrong
 * one, which is the failure this campaign exists to prevent.
 *
 * WHAT LIFTED IT: the message HASH at the index. The hint carries only `(index, value read)`, and
 * every permitted node method looks a message up BY VALUE; the overlay's record supplies the hash,
 * and the module's seed export places the leaf at the index without padding the tree.
 */
export class L1ToL2MessageReadUnanswerable extends Error {
  readonly kind = 'replay-l1-to-l2-message-read-unanswerable' as const;
  readonly txHash: string;
  readonly l2BlockNumber: number;
  /** The leaf indexes the AVM read, ascending, without repeats. */
  readonly indexes: readonly number[];

  constructor(txHash: string, l2BlockNumber: number, indexes: readonly number[]) {
    super(
      `transaction ${txHash} (block ${l2BlockNumber}) read the L1->L2 message tree at leaf `
        + `index ${indexes.join(', ')} (L1TOL2MSGEXISTS). Route 3 cannot seed that tree: it is `
        + `append-only, a leaf at index i needs the i leaves before it, and no permitted node method `
        + `serves a message by index. The resident tree is empty, so the read would answer "absent" `
        + `whatever the chain held, and a message the transaction consumed would make the replay `
        + `revert where the chain did not. REFUSING rather than reporting that replay.`,
    );
    this.name = 'L1ToL2MessageReadUnanswerable';
    this.txHash = txHash;
    this.l2BlockNumber = l2BlockNumber;
    this.indexes = [...indexes];
  }
}

/** The discovery loop did not settle. Named so it cannot be mistaken for a replay that ran. */
export class HydrationDidNotConverge extends Error {
  readonly kind = 'replay-hydration-did-not-converge' as const;
  readonly rounds: number;
  readonly lastAdded: number;

  constructor(rounds: number, lastAdded: number) {
    super(
      `the hydration loop ran ${rounds} round(s) and the AVM was still asking for state it had not `
        + `been given (${lastAdded} new leaf/leaves in the last round). A replay is NOT reported from `
        + `a loop that did not settle: the last round's outcome is an execution against a partially `
        + `hydrated tree, which is exactly a well-formed answer to a question nobody asked.`,
    );
    this.name = 'HydrationDidNotConverge';
    this.rounds = rounds;
    this.lastAdded = lastAdded;
  }
}

/**
 * The replay ran out of its wall-clock budget. Refused by name, NEVER an outcome.
 *
 * The same discipline as `HydrationDidNotConverge`, for the same reason: a loop stopped before it
 * settled holds an execution against a partially hydrated tree, which is a well-formed trace of a
 * question nobody asked. So no outcome exists on this path, only the refusal. It says nothing about
 * the TRANSACTION: a later run with a larger budget, or on a faster host, may replay it, so a caller
 * must file it as repairable.
 *
 * `phase` is the checkpoint that noticed (`replay_budget.ts`). The AVM's `simulate()` is synchronous
 * and cannot be interrupted from inside the process, so a round that started in budget runs to its
 * end, and `elapsedMs` may exceed `budgetMs` by at most the step in flight between two checkpoints
 * (one simulation, or one round's node calls; see `replay_budget.ts`). A caller that must bound that
 * too kills the process (blocktracer's `tools/chain/lib/replay.mjs` does, at budget + grace).
 */
export class ReplayBudgetExceeded extends Error {
  readonly kind = 'replay-budget-exceeded' as const;
  readonly txHash: string;
  readonly budgetMs: number;
  readonly elapsedMs: number;
  readonly rounds: number;
  readonly phase: string;
  /** Process CPU time (user + system) spent since the budget started, where the host reports it. */
  readonly cpuMs: number | null;

  constructor(txHash: string, budgetMs: number, elapsedMs: number, rounds: number, phase: string,
              cpuMs: number | null) {
    super(
      `${txHash} was not replayed within the time budget: ${Math.round(elapsedMs / 1000)} s elapsed `
        + `of ${Math.round(budgetMs / 1000)} s after ${rounds} hydration round(s), noticed ${phase}`
        + (cpuMs === null ? '' : ` (${Math.round(cpuMs / 1000)} s of CPU)`)
        + `. No outcome is reported from a run that was stopped: it is an execution against a `
        + `partially hydrated tree. The transaction may replay under a larger budget.`,
    );
    this.name = 'ReplayBudgetExceeded';
    this.txHash = txHash;
    this.budgetMs = budgetMs;
    this.elapsedMs = elapsedMs;
    this.rounds = rounds;
    this.phase = phase;
    this.cpuMs = cpuMs;
  }
}

/**
 * The intra-block overlay failed a consistency check. Refused by name, BEFORE any replay outcome.
 *
 * L6's checks (`intra_block_prestate.ts`): the per-block boundary checks C2 — the body's last write
 * per slot against the node at N, the block's nullifiers present at N and absent at N-1, the leaf
 * count deltas between the headers at N-1 and N, and each note hash at its padded index — and the
 * two per-subject checks, that the body's transaction at index k is the one being replayed and that
 * the overlay holds none of its own effects. Aztec publishes no intermediate root, so these are
 * the only way a wrong, short or reordered body can be told from a right one; an overlay that fails
 * one would seed values the transaction never saw.
 *
 * `failures` carries EVERY failed check, not the first, so one refusal says everything that is
 * wrong; `check` is the first, for a caller that maps a refusal to one member.
 */
export class IntraBlockOverlayInconsistent extends Error {
  readonly kind = 'replay-intra-block-overlay-inconsistent' as const;
  readonly l2BlockNumber: number;
  /** The subject's index, or `undefined` when a block-level check failed before any subject. */
  readonly txIndexInBlock: number | undefined;
  readonly check: string;
  readonly failures: readonly { readonly check: string; readonly detail: string }[];

  constructor(l2BlockNumber: number, txIndexInBlock: number | undefined,
              failures: readonly { readonly check: string; readonly detail: string }[]) {
    const checks = [...new Set(failures.map((f) => f.check))];
    super(
      `the intra-block overlay of block ${l2BlockNumber}`
        + `${txIndexInBlock === undefined ? '' : ` for the transaction at index ${txIndexInBlock}`} `
        + `failed ${failures.length} consistency check(s) (${checks.join(', ')}): `
        + `${failures.slice(0, 3).map((f) => `${f.check}: ${f.detail}`).join('; ')}`
        + `${failures.length > 3 ? `; and ${failures.length - 3} more` : ''}. The overlay is the `
        + `published effects of the transactions before the subject, and a body that does not agree `
        + `with the node at the block's two boundaries would seed values the transaction never saw. `
        + `REFUSING before any replay is reported.`,
    );
    this.name = 'IntraBlockOverlayInconsistent';
    this.l2BlockNumber = l2BlockNumber;
    this.txIndexInBlock = txIndexInBlock;
    this.check = failures[0]?.check ?? '(none)';
    this.failures = failures.map((f) => ({ check: f.check, detail: f.detail }));
  }
}

/**
 * The execution READ THE NOTE-HASH TREE at an index route 3 cannot place. Refused by name.
 *
 * `UNANSWERABLE_TREES[NOTE_HASH_TREE]` has always promised this refusal, and until L6 nothing kept
 * the promise: `NOTEHASHEXISTS` reads arrive in `getLeafValueHints`, the loop read only the indexed
 * trees' hints, and the converged-run guard looked at the L1->L2 tree alone. The resident note-hash
 * tree is empty, so the read answered "absent" whatever the chain held, and the replay was
 * reported. That held for index 0 as much as for k > 0.
 *
 * A read the INTRA-BLOCK OVERLAY places (a predecessor's note hash at its padded index) is seeded
 * at that index when the AVM host can place a note-hash leaf, and is not refused. `placeable` names
 * the indexes the overlay could place but the host could not, so a reader can tell "the chain's
 * state is unknown here" from "the state is known and this host has no way to seed it".
 */
export class NoteHashReadUnanswerable extends Error {
  readonly kind = 'replay-note-hash-read-unanswerable' as const;
  readonly txHash: string;
  readonly l2BlockNumber: number;
  /** Every note-hash leaf index the AVM read and the seed does not hold, ascending, no repeats. */
  readonly indexes: readonly number[];
  /** The subset the overlay knows the value of, unseeded only because the host cannot place it. */
  readonly placeable: readonly number[];

  constructor(txHash: string, l2BlockNumber: number, indexes: readonly number[], placeable: readonly number[] = []) {
    super(
      `transaction ${txHash} (block ${l2BlockNumber}) read the note-hash tree at leaf index `
        + `${indexes.join(', ')} (NOTEHASHEXISTS). The tree is append-only, a leaf at index i needs `
        + `the i leaves before it, and no permitted node method serves a note hash by index; `
        + (placeable.length === 0
          ? 'no transaction before this one in its block placed a note hash there. '
          : `index ${placeable.join(', ')} holds a note hash an earlier transaction in this block `
            + `emitted, but this AVM host cannot place a note-hash leaf. `)
        + `The resident tree is empty there, so the read would answer "absent" whatever the chain `
        + `held. REFUSING rather than reporting that replay.`,
    );
    this.name = 'NoteHashReadUnanswerable';
    this.txHash = txHash;
    this.l2BlockNumber = l2BlockNumber;
    this.indexes = [...indexes];
    this.placeable = [...placeable];
  }
}

/**
 * Why a host refused to place a note hash or to pad the resident note-hash tree. Each is a case the
 * module's own exports do NOT refuse, which is why the host has to:
 *
 *   * `zero-note-hash` — an empty leaf IS zero, so "placing" zero is indistinguishable from not
 *     placing anything, and `avm_merkle_db_append_leaves` accepts it without complaint;
 *   * `index-below-tree-size` — the tree is append-only: a leaf below its size has already been
 *     decided, and appending would put the hash at the size instead, i.e. at the wrong index;
 *   * `index-beyond-wasm32-pad-range` — `avm_merkle_db_pad_tree` takes a uint64 count but casts it
 *     to the wasm32 `size_t`, so a pad that reaches 2^32 or past it would be silently truncated and
 *     the leaf would land at a different index from the one asked for.
 */
export type NoteHashPlacementRefusal = 'zero-note-hash' | 'index-below-tree-size' | 'index-beyond-wasm32-pad-range';

/** The resident note-hash tree's first index a wasm32 `pad_tree` cannot reach. */
export const NOTE_HASH_PAD_LIMIT = 2 ** 32;

/**
 * A host refused to place a note-hash leaf, or to pad the note-hash tree, at an index (L6).
 *
 * A HOST-LEVEL refusal, raised by `ReplayAvmInstance.placeNoteHash` / `padNoteHashTreeTo` before any
 * crossing into the module, so a refused placement leaves the resident tree as it was. The replay
 * never catches it: a placement that cannot be made faithfully is a replay that is not reported.
 */
export class NoteHashPlacementRefused extends Error {
  readonly kind = 'replay-note-hash-placement-refused' as const;
  readonly reason: NoteHashPlacementRefusal;
  /** The absolute leaf index asked for. */
  readonly index: number;
  /** The tree's size (`nextAvailableLeafIndex`) when the host refused, when it had read it. */
  readonly treeSize: number | undefined;

  constructor(reason: NoteHashPlacementRefusal, index: number, treeSize?: number) {
    const why = reason === 'zero-note-hash'
      ? 'the note hash is zero, which is what an empty leaf already holds'
      : reason === 'index-below-tree-size'
        ? `the tree already holds ${treeSize} leaves, so index ${index} is decided and an append would land at ${treeSize}`
        : `index ${index} is at or past 2^32, and avm_merkle_db_pad_tree's wasm32 size_t would truncate the pad`;
    super(`refusing to place a note-hash leaf at index ${index} (${reason}): ${why}.`);
    this.name = 'NoteHashPlacementRefused';
    this.reason = reason;
    this.index = index;
    this.treeSize = treeSize;
  }
}

// ---------------------------------------------------------------------------------------------
// The queries, and what a round did with them
// ---------------------------------------------------------------------------------------------

/** One world-state question the AVM reported having asked. Upstream's own hint fields. */
export type WorldStateQuery = {
  readonly treeId: number;
  /** A nullifier for the nullifier tree; a SILOED leaf slot for the public-data tree. */
  readonly value: string;
  /** What the AVM found in the tree it was given — not what the chain holds. */
  readonly alreadyPresent: boolean;
};

/** The two trees route 3 can answer. The other three are enumerated below with reasons. */
export const ANSWERABLE_TREES: readonly number[] = Object.freeze([
  MerkleTreeId.NULLIFIER_TREE,
  MerkleTreeId.PUBLIC_DATA_TREE,
]);

/**
 * The trees route 3 does NOT answer, each with the reason, so an unanswered query is a named gap
 * rather than a silent one.
 *
 * `NOTE_HASH_TREE` and `L1_TO_L2_MESSAGE_TREE` are append-only: the AVM's `NOTEHASHEXISTS` and
 * `L1TOL2MSGEXISTS` opcodes ask for membership at an INDEX, and seeding a leaf at an index in an
 * append-only tree means appending every leaf before it. `ARCHIVE` is not read by the AVM at all —
 * L0 measured that from the opcode set and it is asserted by name in
 * `verify_node_client_surface_narrow`.
 */
export const UNANSWERABLE_TREES: Readonly<Record<number, string>> = Object.freeze({
  [MerkleTreeId.NOTE_HASH_TREE]:
    'append-only: a leaf at index i cannot be placed without the i leaves before it, and no node '
    + 'method serves them in bulk. A transaction that reads a note hash is out of scope for this '
    + 'route and is refused by name rather than replayed against an absent leaf: the AVM reports '
    + 'NOTEHASHEXISTS reads in `getLeafValueHints`, and a converged run that made one the '
    + 'intra-block overlay cannot place is refused as `NoteHashReadUnanswerable`.',
  [MerkleTreeId.L1_TO_L2_MESSAGE_TREE]:
    'append-only, for the same reason as the note hash tree, so this route cannot place a leaf '
    + 'here. The L1-to-L2 seed answers these reads instead (`l1_to_l2_message_seed.ts`): a module '
    + 'with the L1-to-L2 overlay records each L1TOL2MSGEXISTS read as (index, hash), the node '
    + 'confirms that hash at that index at the settling block, and the leaf is seeded. A read the '
    + 'node does not confirm is refused as `L1ToL2MessageNotConfirmed` on a round that changed '
    + 'nothing else, and deferred to the next round on a round that seeded other state, since its '
    + 'hash can depend on that state. What still refuses as `L1ToL2MessageReadUnanswerable`: a '
    + 'converged run on a module without the record export, a read its records miss, or a record '
    + 'the seed does not hold.',
  [MerkleTreeId.ARCHIVE]:
    'the AVM never reads the archive — L0 established this from the opcode set at anchors.cpp and '
    + 'verify_node_client_surface_narrow asserts it by name. A query here would mean that '
    + 'measurement is wrong.',
});

/** Why a value the AVM asked about was not seeded. Never absent; a skip always has a reason. */
export const SEED_SKIP_REASONS = [
  'emitted-by-this-transaction',
  'absent-on-chain-at-parent',
  'tree-not-answerable',
  'already-seeded',
] as const;
export type SeedSkipReason = (typeof SEED_SKIP_REASONS)[number];

/**
 * One value seeded into the resident tree, and where it came from.
 *
 * `fromTxIndex` is present when the value came from the INTRA-BLOCK OVERLAY: transaction
 * `fromTxIndex` of the settling block wrote it, and `fromBlock` is then the settling block rather
 * than its parent. Absent means the node answered it at `fromBlock`.
 */
export type SeededLeaf =
  | { readonly tree: 'nullifier'; readonly nullifier: Fr; readonly fromBlock: BlockNumber; readonly fromTxIndex?: number }
  | { readonly tree: 'public-data'; readonly slot: Fr; readonly value: Fr; readonly fromBlock: BlockNumber; readonly fromTxIndex?: number }
  | { readonly tree: 'note-hash'; readonly index: number; readonly noteHash: Fr; readonly fromBlock: BlockNumber; readonly fromTxIndex: number };

/** One value the AVM asked about and this module did not seed, with the reason it did not. */
export type SkippedQuery = {
  readonly treeId: number;
  readonly value: string;
  readonly reason: SeedSkipReason;
  readonly detail: string;
};

/**
 * The accumulated seed. A MAP KEYED BY VALUE, so a round can say what it ADDED rather than what it
 * holds — a loop whose termination condition is "the set stopped growing" needs the difference and
 * not the total.
 *
 * An entry whose payload is `null` is REMEMBERED-AS-ABSENT rather than missing. Without that the
 * loop asks the node the same unanswerable question every round and never terminates, and the
 * failure would read as "the AVM keeps asking for new state" rather than as a loop that cannot stop.
 */
export type ResidentSeed = {
  readonly nullifiers: Map<string, Fr | null>;
  readonly publicData: Map<string, { slot: Fr; value: Fr } | null>;
  /**
   * CONTRACTS DISCOVERED DURING HYDRATION, keyed by lowercase address.
   *
   * These are NOT the transaction's declared call targets — those come from `publicCallTargets`
   * and live on `SettledTransaction`. These are contracts the transaction turned out to CALL
   * without declaring, and they are part of the seed for the same reason a nullifier is: they are
   * resident state the next round's execution runs against, discovered by the round before it.
   *
   * See `discoverContractsFromSeed` for why this exists and how an address gets in here. The short
   * version: an enqueued call declares one entry point, the entry point reads a callee's address
   * out of its OWN public storage, and nothing in the declared set names that callee.
   */
  readonly contracts: Map<string, ContractResolution>;
  /**
   * NOTE HASHES PLACED AT AN ABSOLUTE LEAF INDEX, keyed by that index. Only the intra-block overlay
   * can supply one (a predecessor's note hash at its padded index), and only a host that can place
   * a note-hash leaf takes it — see `ReplayAvmInstance.placeNoteHash`.
   */
  readonly noteHashes: Map<number, Fr>;
  /**
   * L1-TO-L2 MESSAGES PLACED AT THE INDEX A READ TESTED, keyed by `index:hash`. Each one was
   * confirmed against the node at the settling block (`l1_to_l2_message_seed.ts`) before it got
   * here, and only a host with `seedL1ToL2Message` takes it.
   */
  readonly l1ToL2Messages: L1ToL2Seed;
  /**
   * WHERE THE TRANSACTION'S OWN NOTE HASHES START: `parent.noteHashTree.nextAvailableLeafIndex +
   * k*MAX_NOTE_HASHES_PER_TX`, the index the chain appended its first note hash at (L6). Set when
   * the replay was given a verified block body, which is where the parent's leaf count comes from;
   * absent otherwise. `applySeed` pads the resident note-hash tree to it AFTER the placed note
   * hashes, which all sit below it, so every instance built from this seed runs the transaction's
   * own appends at the chain's indexes. Part of the seed, not of the loop, so the recording pass
   * pads exactly as the hydration pass did.
   */
  readonly ownNoteHashStart?: number;
  readonly seeded: SeededLeaf[];
  readonly skipped: SkippedQuery[];
};

export function emptySeed(): ResidentSeed {
  return {
    nullifiers: new Map(), publicData: new Map(), contracts: new Map(), noteHashes: new Map(),
    l1ToL2Messages: new Map(), seeded: [], skipped: [],
  };
}

/** How many leaves are actually IN the tree, as opposed to how many questions have been answered. */
export function seedSize(
  seed: ResidentSeed,
): { nullifiers: number; publicData: number; contracts: number } {
  let nullifiers = 0;
  let publicData = 0;
  for (const v of seed.nullifiers.values()) if (v !== null) nullifiers += 1;
  for (const v of seed.publicData.values()) if (v !== null) publicData += 1;
  return { nullifiers, publicData, contracts: seed.contracts.size };
}

// ---------------------------------------------------------------------------------------------
// Answering a round's queries from the node
// ---------------------------------------------------------------------------------------------

/**
 * The node methods this module reaches. Both are already on L0's permitted fourteen and both are
 * members of `MembershipWitnessSource` — the seam L0 declared for exactly this, so L2 needs no
 * widening of the surface and no adapter.
 */
export const HYDRATION_METHODS = ['getPublicDataWitness', 'getNullifierMembershipWitness'] as const;

/** The witness source plus the block parameter shape both of its methods take. */
export type HistoricalStateSource = Pick<MembershipWitnessSource, (typeof HYDRATION_METHODS)[number]>;

/** What one round of answering did. `added` is the loop's termination signal and nothing else is. */
export type HydrationRound = {
  readonly round: number;
  readonly queries: number;
  readonly added: number;
  readonly seeded: readonly SeededLeaf[];
  readonly skipped: readonly SkippedQuery[];
  /**
   * The module's own sentence, when this round's simulate threw. PRESENT RATHER THAN SWALLOWED:
   * a round that refuses and says nothing reads as a smaller round instead of a red one, which is
   * this campaign's most-repeated defect and was live in this very loop until a live run spent
   * twelve rounds reporting "0 queries, 0 seeded" over a module that had been naming the problem
   * every time.
   */
  readonly refusal?: string;
  /**
   * The undeclared callees this round found, if any. Present only when the round found one, so a
   * reader does not have to tell an empty array from a round where discovery was off.
   */
  readonly discoveredContracts?: readonly string[];
  /**
   * Present when discovery could not ASK — a fixture that predates it, or a source that refused.
   * "Discovered nothing" and "could not ask" are different facts, and a reader of a replay that
   * then aborts on `maybe_instance.has_value()` needs to know which of the two this round was.
   */
  readonly discoveryUnreachable?: string;
  /**
   * L1-to-L2 reads this round could not confirm and DEFERRED, because the round also seeded other
   * state its message hash may depend on. Present only when there were some. A deferred read is
   * decided again next round; on a round with no other progress it refuses by name.
   */
  readonly deferredL1ToL2Reads?: readonly { leafIndex: string; msgHash: string; reason: string }[];
  /** Round 1 only: what the opening position seeded before any query had been reported. */
  readonly openingSeed?: { nullifiers: number; publicData: number; contracts: number };
};

/**
 * Answer every query a round made that has not been answered before, at `parentBlock`.
 *
 * `excludedNullifiers` and `excludedSlots` are the transaction's OWN emissions — see the module
 * header. They are passed in rather than derived here so that the exclusion is visible at the call
 * site: a caller that forgot them would get a replay that reverts on its own nullifier, and "the
 * replay reverted" is a much less informative failure than "this module was not told what the
 * transaction emitted".
 */
export async function answerQueries(
  source: HistoricalStateSource,
  parentBlock: BlockNumber,
  queries: readonly WorldStateQuery[],
  seed: ResidentSeed,
  excluded: { readonly nullifiers: ReadonlySet<string>; readonly slots: ReadonlySet<string> },
  /**
   * L6: the intra-block overlay, consulted BEFORE the node. Omitted for a transaction at index 0
   * without a body, and for control N1 (`overlay: 'off'`). The exclusions above are applied first,
   * so the transaction's own emissions never reach it.
   */
  overlay?: PrestateView,
): Promise<{ added: number; seeded: SeededLeaf[]; skipped: SkippedQuery[] }> {
  // The block an overlay value belongs to: the settling block, whose transaction `fromTxIndex`
  // wrote it. The node's answers keep `parentBlock`.
  const settlingBlock = BlockNumber(Number(parentBlock) + 1);
  const seeded: SeededLeaf[] = [];
  const skipped: SkippedQuery[] = [];
  let added = 0;

  for (const query of queries) {
    const value = query.value.toLowerCase();

    if (!ANSWERABLE_TREES.includes(query.treeId)) {
      skipped.push({
        treeId: query.treeId,
        value,
        reason: 'tree-not-answerable',
        detail: UNANSWERABLE_TREES[query.treeId] ?? `tree id ${query.treeId} is not a tree this module knows`,
      });
      continue;
    }

    if (query.treeId === MerkleTreeId.NULLIFIER_TREE) {
      if (excluded.nullifiers.has(value)) {
        skipped.push({ treeId: query.treeId, value, reason: 'emitted-by-this-transaction',
          detail: 'this transaction emitted it; seeding it would make the AVM find its own nullifier '
            + 'already present and revert — a replay failing because the transaction succeeded.' });
        continue;
      }
      if (seed.nullifiers.has(value)) { continue; }
      const fromOverlay = overlay?.nullifierExists(value);
      if (fromOverlay?.from === 'overlay') {
        seed.nullifiers.set(value, valueAsFr(value));
        const leaf: SeededLeaf = { tree: 'nullifier', nullifier: valueAsFr(value), fromBlock: settlingBlock,
          fromTxIndex: fromOverlay.fromTxIndex };
        seed.seeded.push(leaf);
        seeded.push(leaf);
        added += 1;
        continue;
      }
      if (fromOverlay?.from === 'later-in-block') {
        // Emitted by a SUCCESSOR in this block (the subject's own are excluded above). Absent when
        // the subject ran; the node at the parent would say the same, which C2 checks per block.
        seed.nullifiers.set(value, null);
        skipped.push({ treeId: query.treeId, value, reason: 'absent-on-chain-at-parent',
          detail: `transaction ${fromOverlay.emittedByTxIndex} of block ${settlingBlock}, a successor, `
            + `emitted it, so it was absent when this transaction ran.` });
        continue;
      }
      const witness = await source.getNullifierMembershipWitness(parentBlock, valueAsFr(value));
      if (witness === undefined || witness === null) {
        seed.nullifiers.set(value, null);
        skipped.push({ treeId: query.treeId, value, reason: 'absent-on-chain-at-parent',
          detail: `the chain did not hold this nullifier at block ${parentBlock}, so the AVM's own `
            + `"not present" answer is the CORRECT one and there is nothing to seed.` });
        continue;
      }
      seed.nullifiers.set(value, valueAsFr(value));
      const leaf: SeededLeaf = { tree: 'nullifier', nullifier: valueAsFr(value), fromBlock: parentBlock };
      seed.seeded.push(leaf);
      seeded.push(leaf);
      added += 1;
      continue;
    }

    // PUBLIC_DATA_TREE
    if (excluded.slots.has(value)) {
      // NOT a skip in the "nothing to do" sense: the slot IS seeded, from the parent, by
      // `seedWriteSetPreImages`. What is excluded is taking the PUBLISHED value, which is the answer
      // and not the input.
      continue;
    }
    if (seed.publicData.has(value)) { continue; }
    const fromOverlay = overlay?.readPublicData(value);
    if (fromOverlay?.from === 'overlay') {
      // A PREDECESSOR IN THIS BLOCK WROTE IT, so the parent's value is stale. Seeded with the last
      // value written before the subject — including a zero, which is a real leaf on chain.
      const entry = { slot: valueAsFr(value), value: valueAsFr(fromOverlay.value) };
      seed.publicData.set(value, entry);
      const leaf: SeededLeaf = { tree: 'public-data', slot: entry.slot, value: entry.value,
        fromBlock: settlingBlock, fromTxIndex: fromOverlay.fromTxIndex };
      seed.seeded.push(leaf);
      seeded.push(leaf);
      added += 1;
      continue;
    }
    const witness = await source.getPublicDataWitness(parentBlock, valueAsFr(value));
    // UPSTREAM'S TYPES, NOT JSON. Through the client the response has been through upstream's own
    // zod, so `leafPreimage.leaf.slot` is an `Fr` and not a hex string — which is the whole point of
    // going through the client rather than raw `fetch`. A first version of this read
    // `typeof slot !== 'string'` and treated EVERY witness as absent: nine slots silently unseeded,
    // and the failure surfaced four layers away as the module refusing on the fee payer's balance.
    // `hexOf` reads either shape and refuses neither silently.
    const leafPreimage = (witness as { leafPreimage?: { leaf?: { slot?: unknown; value?: unknown } } } | undefined)
      ?.leafPreimage?.leaf;
    const witnessSlot = hexOf(leafPreimage?.slot);
    const witnessValue = hexOf(leafPreimage?.value);
    if (witnessSlot === undefined || witnessValue === undefined) {
      seed.publicData.set(value, null);
      skipped.push({ treeId: query.treeId, value, reason: 'absent-on-chain-at-parent',
        detail: `no public-data witness at block ${parentBlock}` });
      continue;
    }
    if (witnessSlot !== value) {
      // THE INDEXED TREE ANSWERED WITH THE PREDECESSOR, WHICH MEANS THE SLOT WAS EMPTY. Seeding the
      // predecessor's value would put a plausible number at the wrong slot — the exact shape of
      // wrong answer `resident_db.ts` compares the decoded slot to guard against, one layer up.
      seed.publicData.set(value, null);
      skipped.push({ treeId: query.treeId, value, reason: 'absent-on-chain-at-parent',
        detail: `the tree at block ${parentBlock} answered with the predecessor leaf `
          + `${witnessSlot}, so this slot was EMPTY. The AVM's zero is the correct value.` });
      continue;
    }
    const entry = { slot: valueAsFr(witnessSlot), value: valueAsFr(witnessValue) };
    seed.publicData.set(value, entry);
    const leaf: SeededLeaf = { tree: 'public-data', slot: entry.slot, value: entry.value, fromBlock: parentBlock };
    seed.seeded.push(leaf);
    seeded.push(leaf);
    added += 1;
  }

  return { added, seeded, skipped };
}

/**
 * `Fr` from a hex string, through the install this module is in.
 *
 * ONE CLASS OF `Fr` PER PROCESS — `resident_db.ts`'s header records the hazard and it applies here
 * verbatim: `serializeWithMessagePack` recognises an `Fr` by the class object of its OWN install, so
 * a value built anywhere else serialises as a plain object and the C++ side reads a field that is
 * not there. Everything this module hands a caller is built here.
 */
function valueAsFr(hex: string): Fr {
  return Fr.fromHexString(hex);
}

/**
 * A field element as either upstream's `Fr` or a hex string, normalised to lowercase hex.
 *
 * `undefined` for anything that is neither, and the caller turns that into a NAMED skip. It must
 * not answer `'0x0'` for an unreadable value: a zero is a legitimate leaf value on this chain — four
 * of the demo subject's nine writes are zeros — so a coerced zero would be indistinguishable from a
 * real one and would seed the right slot with a plausible wrong number.
 */
function hexOf(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') return value.toLowerCase();
  if (typeof value === 'bigint' || typeof value === 'number') {
    return `0x${value.toString(16).padStart(64, '0')}`;
  }
  if (value instanceof Uint8Array) return `0x${Buffer.from(value).toString('hex')}`;
  if (typeof (value as { toString?: unknown }).toString === 'function') {
    const text = String(value).toLowerCase();
    return /^0x[0-9a-f]+$/.test(text) ? text : undefined;
  }
  return undefined;
}
