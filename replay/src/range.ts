// range.ts — L4: EVERY REPLAYABLE TRANSACTION, WITH A PER-TRANSACTION OUTCOME TABLE.
//
// ────────────────────────────────────────────────────────────────────────────────────────────────
// WHAT "A RANGE" CAN MEAN HERE IS DECIDED BY MEASUREMENT, AND THE MEASUREMENT IS NARROW.
//
// The milestone asks for "a block, or a range of blocks, replayed unattended", and already knows
// the bound: "'every public transaction in a block' is only possible for blocks above
// `getBlockNumber('finalized')`, and a range over older ones meets `SettledTransactionNotFound` for
// transactions the block body still lists. That is the refusal behaving correctly, it is a
// PRECONDITION L4 CAN READ IN ONE PERMITTED CALL rather than discover per transaction, and it needs
// its own row in the outcome table."
//
// So the range is not a parameter to be chosen. **THE RANGE IS THE REPLAYABLE WINDOW**, and its two
// ends are read in two calls that are already among L0's permitted fourteen:
// `getBlockNumber('finalized') + 1` and `getBlockNumber()`. Anything older is unreplayable by
// construction, and offering a caller a `--from` that reaches below it would be offering a
// parameter whose only effect is to fill the table with one row repeated.
//
// MEASURED ON 2026-08-30, both chains, at the same minute:
//
//   testnet  tip 62830, finalized 62798 → window 32 blocks → 3 transactions, ALL at index 0,
//            one per active block, gaps of exactly 11 blocks
//   mainnet  tip 66477, finalized 66436 → window 41 blocks → 1 transaction, at index 0
//
// **A DEMO-SHAPED RANGE IS THEREFORE THE WINDOW ITSELF: tens of blocks and a handful of
// transactions.** That is not a limitation of this module, it is what the chain contains. A range
// over a thousand blocks would be a block-ingestion engine whose extra nine hundred and sixty
// blocks are all `below-finalized`.
//
// `IntraBlockPredecessorsUnavailable` WAS SAID HERE TO COST NOTHING, AND THAT PREMISE EXPIRED. In
// the windows measured above every active block held exactly one transaction, so refusing every
// transaction after the first excluded zero of four. By 2026-12 BlockTracer had filed 11,572 mainnet
// and 1,820 testnet rows as `not-first-in-block` (counts from the L6 campaign brief). L6 lifts the
// refusal: a block is replayed in ONE PASS, every transaction in index order against its own
// intra-block overlay (`intra_block_prestate.ts`), with one body fetch and one boundary report (C2)
// per block. `IntraBlockPredecessorsUnavailable` remains only for a block whose body cannot be had,
// and it is still a row, named, never an absence.
//
// ────────────────────────────────────────────────────────────────────────────────────────────────
// FAILURES ARE ISOLATED, AND "ISOLATED" MEANS THE TABLE HAS A ROW, NOT THAT THE ERROR WAS SWALLOWED.
//
// Every outcome carries a discriminant from `OUTCOME_KINDS` and, when it is a refusal, the refusal's
// own `kind` and message. A range that met three failures and completed reports three rows saying
// what happened; it never reports two rows and a shorter range, which is the shape this campaign
// calls "a count that drops".

import type { BlockNumber } from '@aztec-labs/foundation/branded-types';
import { TxHash } from '@aztec-labs/stdlib/tx/tx-hash';

import type { ReplayNodeClient } from './node_client.ts';
import {
  fetchIntraBlockBody,
  fetchSettledTransaction,
  publicCallTargets,
  type SettledTransaction,
} from './settled_transaction.ts';
import {
  deploymentNullifier,
  replaySettledTransaction,
  type IntraBlockReplayInput,
  type ReplayAvmHost,
  type ReplayOutcome,
} from './replay_execution.ts';
import { IntraBlockPredecessorsUnavailable, ReplayBudgetExceeded } from './historical_state.ts';
import { provenBoundarySource, WitnessNotProven, type HeldBlockData, type ProvableNodeSource } from './witness_proof.ts';
import { DEFAULT_BLOCK_BUDGET_MS, DEFAULT_REPLAY_BUDGET_MS, replayBudgetElapsedMs, startReplayBudget } from './replay_budget.ts';
import {
  buildIntraBlockOverlay,
  intraBlockBodyFrom,
  perturbBodyForControls,
  readsPredecessorEffects,
  verifyIntraBlockBody,
  type BoundarySource,
  type BoundaryReport,
  type IntraBlockBody,
  type IntraBlockControl,
  type StateReferenceLike,
  type TxEffectLike,
  type VerifiedIntraBlockBody,
} from './intra_block_prestate.ts';

// ---------------------------------------------------------------------------------------------
// The window
// ---------------------------------------------------------------------------------------------

/** The two node methods the window is read with. Both already on L0's permitted fourteen. */
export const WINDOW_METHODS = ['getBlockNumber'] as const;

export type ReplayableWindow = {
  /** The moving tip. */
  readonly tip: number;
  /** The finalized tip. Everything at or below it has had its transaction bodies pruned. */
  readonly finalized: number;
  /** `finalized + 1`. The oldest block whose transactions can still be fetched. */
  readonly from: number;
  /** The tip. */
  readonly to: number;
  readonly blocks: number;
};

/**
 * Read the replayable window. TWO CALLS, and it is a PRECONDITION rather than a discovery.
 *
 * The milestone's own point: meeting `SettledTransactionNotFound` per transaction is the refusal
 * behaving correctly and is also a waste of a round trip per transaction, when one call bounds the
 * whole range. A table row for `below-finalized` is produced from this, not from a failed fetch.
 */
export async function readReplayableWindow(client: ReplayNodeClient): Promise<ReplayableWindow> {
  const tip = Number(await client.getBlockNumber());
  const finalized = Number(await client.getBlockNumber('finalized'));
  const from = finalized + 1;
  return { tip, finalized, from, to: tip, blocks: Math.max(0, tip - from + 1) };
}

// ---------------------------------------------------------------------------------------------
// The outcome table
// ---------------------------------------------------------------------------------------------

/**
 * Every way a transaction in the range can end up, enumerated.
 *
 * A CLOSED SET, so an outcome this module did not anticipate cannot be written as a blank. The last
 * entry is the escape hatch and it is named `failed` rather than `other`: a row that says "failed"
 * with the refusal's own class and message in it is a finding, and a row that says "other" is a
 * shrug.
 */
export const OUTCOME_KINDS = [
  'replayed',
  'below-finalized',
  /**
   * LEGACY, NO LONGER PRODUCED (L6). Kept in the closed set so a reader that tallies `byKind`
   * keeps its keys; a k > 0 transaction now replays against its overlay, and one whose block body
   * is unavailable is a `failed` row carrying `replay-intra-block-predecessors-unavailable`.
   */
  'not-first-in-block',
  'no-public-half',
  'failed',
] as const;
export type OutcomeKind = (typeof OUTCOME_KINDS)[number];

export type TransactionOutcome = {
  readonly kind: OutcomeKind;
  readonly txHash: string;
  readonly blockNumber: number;
  readonly txIndexInBlock: number;
  /** The chain's own published revert code, when the effect was readable. */
  readonly publishedRevertCode: number | undefined;
  /** Present only for `replayed`. */
  readonly replayedRevertCode: number | undefined;
  readonly reproduced: boolean | undefined;
  readonly instructionsExecuted: number | undefined;
  /** The refusal's own discriminant, when this row is one. NEVER a message alone. */
  readonly refusalKind: string | undefined;
  readonly detail: string;
  readonly elapsedMs: number;
  /**
   * L6, `replayed` rows only: how the overlay was used (`applied` / `empty` / `off`), how many
   * seeded leaves a predecessor supplied, and — for the controls — whether the replay READ a slot
   * or nullifier a predecessor wrote. Absent on every other row.
   */
  readonly intraBlock?: {
    readonly overlay: 'applied' | 'off' | 'empty';
    readonly leavesFromPredecessors: number;
    readonly readsPredecessorEffects: boolean;
  };
  /**
   * L6 (implementation finding 5): the contracts this transaction calls AND deploys — those whose
   * deployment nullifier (`deploymentNullifier`) is among the transaction's OWN nullifiers: its
   * declared public call targets, plus the contracts the hydration loop discovered for a `replayed`
   * row. Non-empty `contracts` is a deploy-and-call subject, which the heavy run reports in its own
   * row, never folded into the totals. PRESENT ONCE THE TRANSACTION'S BODY WAS READ (with
   * `contracts: []` when it deploys nothing it calls); ABSENT on a row refused before that
   * (below-finalized, a failed C2, a body the store refused, a body the node did not serve), which
   * therefore cannot be classified and is counted as such.
   */
  readonly deployAndCall?: { readonly contracts: readonly string[] };
};

/**
 * L6's per-block record: one body fetch, one boundary report (C2), and how many links of the
 * block's chain of transactions were checked by C1 (`reproduced` replays) against how many
 * contributed their effects unchecked (private-only, refused, divergent).
 */
export type BlockPassReport = {
  readonly blockNumber: number;
  readonly transactions: number;
  readonly boundary:
    | { readonly status: 'consistent'; readonly report: BoundaryReport }
    | { readonly status: 'inconsistent'; readonly refusalKind: string; readonly detail: string; readonly checks: readonly string[] }
    | { readonly status: 'body-unavailable'; readonly detail: string }
    // The block's effects could not be read into a body (a field the overlay cannot decode).
    // Like 'inconsistent', it refuses every transaction after the first; the first still replays.
    | { readonly status: 'body-malformed'; readonly refusalKind: string; readonly detail: string };
  readonly checkedByC1: number;
  readonly uncheckedLinks: number;
};

export type RangeReport = {
  readonly window: ReplayableWindow;
  readonly blocksScanned: number;
  readonly blocksWithTransactions: number;
  readonly transactions: number;
  readonly outcomes: readonly TransactionOutcome[];
  /** L6: one entry per block that held transactions. */
  readonly blockPasses: readonly BlockPassReport[];
  readonly byKind: Readonly<Record<OutcomeKind, number>>;
  /** THE RATE THE MILESTONE ASKS FOR, and where the time went. */
  readonly elapsedMs: number;
  readonly transactionsPerMinute: number;
  readonly timing: {
    readonly enumerateMs: number;
    readonly replayMs: number;
    readonly slowestTransactionMs: number;
  };
};

// ---------------------------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------------------------

export type RangeOptions = {
  /** Called per row, so a caller can show progress without this module printing. */
  readonly onOutcome?: (outcome: TransactionOutcome) => void;
  /** Called once the window is known. */
  readonly onWindow?: (window: ReplayableWindow) => void;
  /**
   * Stop after this many transactions. A BOUND FOR A DEMO, not a filter: the rows it does not
   * reach are simply not in the table, and `transactions` counts what was enumerated rather than
   * what was replayed, so a truncated run is visible as a difference between the two.
   */
  readonly maxTransactions?: number;
  /**
   * REACH BELOW THE FINALIZED TIP. EXPORTED FOR THE CONTROL AND FOR NOTHING ELSE.
   *
   * "Failures isolated: one transaction that cannot be replayed does not abort the range" is a
   * claim about behaviour, and on a healthy chain the window contains no failures at all — the
   * measured run had three rows and all three were `replayed`. So "isolation works" would be a
   * sentence about code nothing had exercised.
   *
   * This widens the range by `blocks` BELOW the finalized tip, where the node has pruned every
   * transaction body. Those rows come back `below-finalized`, THE RANGE STILL COMPLETES, and the
   * replayable rows above the tip still replay — which is the deliverable, demonstrated rather than
   * asserted. It is a MODE OF THE SUBJECT: one option, one enumeration, one table.
   *
   * It is not a feature. A caller who wanted a genuinely older range would be asking for a block
   * ingestion engine, and would get a table of one row repeated.
   */
  readonly reachBelowFinalizedForControls?: number;
};

/**
 * Replay every transaction in the replayable window, isolating failures.
 *
 * THE ENUMERATION IS CHEAP-FIRST. `getBlock(n)` WITHOUT `{ includeTransactions: true }` answers a
 * BODY-LESS block — the artefact L0 met live and L1 captured — so a caller that counted
 * `body.txEffects` on it would see zero for every block. This repository has already made that
 * mistake once, on a range that in fact held thirteen transactions. `header.totalManaUsed` is
 * non-zero exactly when a block did work, so it is read first and the body is fetched only then.
 */
export async function replayReplayableWindow(
  client: ReplayNodeClient,
  host: ReplayAvmHost,
  source: ProvableNodeSource,
  encodeInputs: (settled: SettledTransaction) => Uint8Array,
  options: RangeOptions = {},
): Promise<RangeReport> {
  const startedAt = Date.now();
  const measured = await readReplayableWindow(client);
  const reach = options.reachBelowFinalizedForControls ?? 0;
  const window: ReplayableWindow = reach === 0 ? measured : {
    ...measured,
    from: Math.max(1, measured.from - reach),
    blocks: measured.blocks + Math.min(reach, measured.from - 1),
  };
  options.onWindow?.(window);

  // ---- enumerate, then one pass per block ------------------------------------------------------
  // L6 MERGES THE TWO PHASES PER BLOCK: the body fetched to enumerate a block IS the body its
  // overlay is built from, so the block is fetched once. `enumerateMs` keeps the time spent
  // finding work (the header probes and the body fetches); `replayMs` the rest.
  const outcomes: TransactionOutcome[] = [];
  const blockPasses: BlockPassReport[] = [];
  let enumerateMs = 0;
  let replayMs = 0;
  let transactions = 0;
  let blocksWithTransactions = 0;
  let slowestTransactionMs = 0;
  const limit = options.maxTransactions ?? Number.POSITIVE_INFINITY;

  for (let n = window.from; n <= window.to; n += 1) {
    const enumerateStart = Date.now();
    const head = await client.getBlock(n as unknown as BlockNumber);
    if (head === undefined || head === null) { enumerateMs += Date.now() - enumerateStart; continue; }
    // `totalManaUsed` crosses upstream's zod as an `Fr`, not as a number, so it is read through
    // its own `toString()` rather than handed to `BigInt` directly — which is a type error, and was.
    const manaText = String((head as { header?: { totalManaUsed?: unknown } }).header?.totalManaUsed ?? '0');
    if (manaText === '0' || /^0x0*$/.test(manaText)) { enumerateMs += Date.now() - enumerateStart; continue; }
    const full = await client.getBlock(n as unknown as BlockNumber, { includeTransactions: true });
    const effects = (full as { body?: { txEffects?: TxEffectLike[] } } | undefined)?.body?.txEffects ?? [];
    enumerateMs += Date.now() - enumerateStart;
    if (effects.length === 0) continue;
    blocksWithTransactions += 1;
    transactions += effects.length;
    if (outcomes.length >= limit) continue;

    const replayStart = Date.now();
    const pass = await replayBlockPass(client, host, source, encodeInputs, {
      blockNumber: n,
      effects,
      blockState: (full as { header: { state: unknown } }).header.state as StateReferenceLike,
      blockHeader: { header: (full as { header: unknown }).header, archive: (full as { archive?: unknown }).archive },
      finalized: window.finalized,
      maxTransactions: limit - outcomes.length,
      ...(options.onOutcome === undefined ? {} : { onOutcome: options.onOutcome }),
    });
    replayMs += Date.now() - replayStart;
    outcomes.push(...pass.outcomes);
    blockPasses.push(pass.block);
    for (const o of pass.outcomes) slowestTransactionMs = Math.max(slowestTransactionMs, o.elapsedMs);
  }
  const elapsedMs = Date.now() - startedAt;

  const byKind = Object.fromEntries(OUTCOME_KINDS.map((k) => [k, 0])) as Record<OutcomeKind, number>;
  for (const o of outcomes) byKind[o.kind] += 1;

  return {
    window,
    blocksScanned: window.blocks,
    blocksWithTransactions,
    transactions,
    outcomes,
    blockPasses,
    byKind,
    elapsedMs,
    transactionsPerMinute: elapsedMs === 0 ? 0 : (outcomes.length / elapsedMs) * 60000,
    timing: { enumerateMs, replayMs, slowestTransactionMs },
  };
}

// ---------------------------------------------------------------------------------------------
// L6: one block, every transaction in index order against its own overlay
// ---------------------------------------------------------------------------------------------

export type BlockPassOptions = {
  readonly blockNumber: number;
  /** The block's body, in body order — what `getBlock(n, { includeTransactions: true })` answered. */
  readonly effects: readonly TxEffectLike[];
  /** `header.state` of block n, from the same response. */
  readonly blockState: StateReferenceLike;
  /**
   * Block n's header and the archive after it, from the same response: what C2's answers at n are
   * proven against. Omitted, it is fetched (`getBlockData(n)`, one request).
   */
  readonly blockHeader?: HeldBlockData;
  /** The finalized tip, when known: rows at or below it are `below-finalized`. */
  readonly finalized?: number;
  readonly maxTransactions?: number;
  readonly onOutcome?: (outcome: TransactionOutcome) => void;
  /**
   * ONE OF L6's CONTROLS, applied to every k > 0 transaction of the block. EXPORTED FOR THE
   * CONTROLS AND FOR NOTHING ELSE: `drop-predecessor`, `perturb` and `reorder` perturb the body
   * before `verifyIntraBlockBody`, which must refuse; `leak-own` builds the overlay from 0..k, which
   * `own-effects-excluded` must refuse; `overlay-off` replays against the parent alone, which must
   * mismatch wherever the replay read a predecessor's write. k = 0 is replayed unperturbed.
   */
  readonly control?: IntraBlockControl;
  /**
   * Transactions whose BODY was refused before the pass, by transaction hash (lowercase): each is a
   * `failed` row carrying that refusal's own kind, before any fetch or replay of it. The block
   * driver's `--body-store` prefetch fills it with `BodyStoreRefused` (a body whose label, data hash
   * or calldata binding does not verify). The block's effects, and so every later overlay, are
   * unaffected: they come from the block body, not from transaction bodies.
   */
  readonly bodyRefusals?: ReadonlyMap<string, unknown>;
  /** Each transaction's own wall-clock budget, in milliseconds (default `DEFAULT_REPLAY_BUDGET_MS`). */
  readonly budgetMs?: number;
  /** The whole block's budget, in milliseconds (default `DEFAULT_BLOCK_BUDGET_MS`): each replay
   *  gets its own budget or what is left of the block's, whichever is less, and a transaction
   *  reached once it is spent is refused `ReplayBudgetExceeded` without a replay. */
  readonly blockBudgetMs?: number;
  /** The budgets' clock. Injected by tests; `performance.now()` otherwise. */
  readonly clock?: { readonly now?: () => number; readonly cpuNowMs?: () => number | null };
};

/**
 * Replay every transaction of one block, in index order, each against its own overlay (L6, C3).
 *
 * ONE BODY, ONE C2. The body comes in with the call (the range already fetched it); the parent's
 * header is the one extra call, and the boundary checks run once. If C2 fails, every k > 0 row is
 * refused with the block's `IntraBlockOverlayInconsistent`, before any of them is replayed;
 * transaction 0, whose overlay is empty, is replayed as L2 replayed it — its prestate does not
 * depend on the body.
 *
 * Private-only transactions are `no-public-half` rows and still contribute their effects to every
 * later overlay, because the overlay is built from the body, not from the replays.
 */
export async function replayBlockPass(
  client: ReplayNodeClient,
  host: ReplayAvmHost,
  source: ProvableNodeSource,
  encodeInputs: (settled: SettledTransaction) => Uint8Array,
  options: BlockPassOptions,
): Promise<{ readonly outcomes: readonly TransactionOutcome[]; readonly block: BlockPassReport }> {
  const n = options.blockNumber;
  const outcomes: TransactionOutcome[] = [];

  // ---- the body, and C2 once for the block -----------------------------------------------------
  let body: IntraBlockBody | undefined;
  let verified: VerifiedIntraBlockBody | undefined;
  let boundarySource: BoundarySource | undefined;
  let boundary: BlockPassReport['boundary'];
  let blockRefusal: unknown;
  const parent = n < 1 ? undefined : await client.getBlockData((n - 1) as unknown as BlockNumber);
  if (parent === undefined || parent === null) {
    const detail = `getBlockData(${n - 1}) — the parent's header — returned nothing`;
    boundary = { status: 'body-unavailable', detail };
    blockRefusal = new IntraBlockPredecessorsUnavailable('(each transaction after the first)', n, -1, detail);
  } else {
    // ONE BAD FIELD IS A BLOCK-LEVEL REFUSAL, NOT A LOST BLOCK. Building the body was outside the
    // guard below, so a field it could not read (an effect it cannot decode) threw out of the
    // whole pass and no transaction of the block was even recorded. It now refuses the k > 0
    // rows by name, as an inconsistent body does, and the first transaction, which needs no
    // overlay, is still replayed.
    try {
      body = intraBlockBodyFrom({
        blockNumber: n, txEffects: options.effects,
        parentState: parent.header.state as unknown as StateReferenceLike, blockState: options.blockState,
      });
    } catch (err) {
      blockRefusal = err;
      boundary = { status: 'body-malformed', refusalKind: kindOf(err), detail: messageOf(err) };
    }
    if (body === undefined) {
      // `boundary` was set in the catch above; restated for the type checker's flow analysis.
      boundary ??= { status: 'body-malformed', refusalKind: 'unknown', detail: 'no body was built' };
    } else try {
      // C2's answers PROVEN against N's and N-1's headers (`provenBoundarySource`): C2 is what the
      // overlay's body-seeded values stand on.
      // A header fetched here must carry the leaf counts `blockState` gave (one block, one state).
      const blockHeader = options.blockHeader ?? await headerMatching(client, n, options.blockState);
      boundarySource = provenBoundarySource(client, n, { block: blockHeader, parent });
      verified = await verifyIntraBlockBody(boundarySource, body, { block: blockHeader, parent });
      boundary = { status: 'consistent', report: verified.report };
    } catch (err) {
      blockRefusal = err;
      boundary = { status: 'inconsistent', refusalKind: kindOf(err), detail: messageOf(err),
        checks: ((err as { failures?: { check: string }[] }).failures ?? []).map((f) => f.check) };
    }
  }

  // THE BLOCK'S BUDGET starts here, with the first transaction's turn.
  const blockBudget = startReplayBudget(options.blockBudgetMs ?? DEFAULT_BLOCK_BUDGET_MS, options.clock ?? {});
  const limit = options.maxTransactions ?? options.effects.length;
  for (const [index, effect] of options.effects.entries()) {
    if (outcomes.length >= limit) break;
    const at = Date.now();
    const e = effect as unknown as { txHash: { toString(): string }; revertCode?: { getCode?: () => number } };
    const base = {
      txHash: e.txHash.toString(),
      blockNumber: n,
      txIndexInBlock: index,
      publishedRevertCode: e.revertCode?.getCode?.() ?? -1,
    };
    const record = (o: Omit<TransactionOutcome, 'elapsedMs'>): void => {
      const row = { ...o, elapsedMs: Date.now() - at };
      outcomes.push(row);
      options.onOutcome?.(row);
    };
    const refused = (err: unknown) => record({ ...base, kind: 'failed', replayedRevertCode: undefined,
      reproduced: undefined, instructionsExecuted: undefined, refusalKind: kindOf(err), detail: messageOf(err) });

    // THE PRECONDITION, READ FROM THE WINDOW RATHER THAN DISCOVERED PER TRANSACTION.
    if (options.finalized !== undefined && n <= options.finalized) {
      record({ ...base, kind: 'below-finalized', replayedRevertCode: undefined, reproduced: undefined,
        instructionsExecuted: undefined, refusalKind: undefined,
        detail: `block ${n} is at or below the finalized tip ${options.finalized}, so the node has `
          + `pruned this transaction's BODY while still serving its effect. It is visible and unreplayable.` });
      continue;
    }
    // A block-level refusal applies to every k > 0 row, BEFORE it is replayed.
    if (index > 0 && verified === undefined) {
      refused(blockRefusal instanceof IntraBlockPredecessorsUnavailable
        ? new IntraBlockPredecessorsUnavailable(base.txHash, n, index, blockRefusal.reason)
        : blockRefusal);
      continue;
    }

    const bodyRefusal = options.bodyRefusals?.get(base.txHash.toLowerCase());
    if (bodyRefusal !== undefined) { refused(bodyRefusal); continue; }

    // THIS TRANSACTION'S SHARE OF THE BLOCK'S BUDGET, started before its fetches so they count.
    const blockLeftMs = blockBudget.budgetMs - replayBudgetElapsedMs(blockBudget);
    if (blockLeftMs < 1000) {
      refused(new ReplayBudgetExceeded(base.txHash, blockBudget.budgetMs, replayBudgetElapsedMs(blockBudget), 0,
        `before its replay started: block ${n}'s budget was spent on the transactions before it`, null));
      continue;
    }
    const txBudget = startReplayBudget(Math.min(options.budgetMs ?? DEFAULT_REPLAY_BUDGET_MS, blockLeftMs),
      options.clock ?? {});

    // Finding 5's row: does this transaction deploy a contract it calls? Known once its BODY is in
    // hand, which is the first call `fetchSettledTransaction` makes; the body is observed on its
    // way through (no extra node call), so a row refused later — contract resolution, the replay —
    // still carries the tag. A `replayed` row adds what the hydration loop discovered, below.
    const ownNullifiers = options.effects[index]!.nullifiers;
    let declaredDeployAndCall: string[] = [];
    let bodyRead = false;
    const tagged = (contracts: readonly string[]) => (bodyRead ? { deployAndCall: { contracts } } : {});
    const refusedAfterFetch = (err: unknown) => record({ ...base, kind: 'failed', replayedRevertCode: undefined,
      reproduced: undefined, instructionsExecuted: undefined, refusalKind: kindOf(err), detail: messageOf(err),
      ...tagged(declaredDeployAndCall) });

    let settled: SettledTransaction;
    try {
      settled = await fetchSettledTransaction(observingBody(client, async (tx) => {
        declaredDeployAndCall = await deployedAndCalled(ownNullifiers,
          publicCallTargets(tx).map((a) => a.toString()));
        bodyRead = true;
      }), TxHash.fromString(base.txHash), { pinToSettlingBlock: true });
    } catch (err) { refusedAfterFetch(err); continue; }

    if (!settled.publicHalf.present) {
      record({ ...base, kind: 'no-public-half', replayedRevertCode: undefined, reproduced: undefined,
        instructionsExecuted: undefined, refusalKind: undefined,
        detail: `${settled.publicHalf.reason} Its effects still feed every later transaction's overlay.`,
        ...tagged(declaredDeployAndCall) });
      continue;
    }

    let intraBlock: IntraBlockReplayInput | undefined;
    try {
      intraBlock = verified === undefined ? undefined
        : await controlledInput(boundarySource!, verified, body!, index, index === 0 ? undefined : options.control);
    } catch (err) { refusedAfterFetch(err); continue; }

    let outcome: ReplayOutcome;
    try {
      outcome = await replaySettledTransaction(host, source, settled, encodeInputs,
        { l1ToL2MessageSource: client, budget: txBudget, ...(intraBlock === undefined ? {} : { intraBlock }) });
    } catch (err) {
      // ISOLATED: the block continues. The row says which transaction and why.
      refusedAfterFetch(err);
      continue;
    }

    const reads = body === undefined || index === 0 ? { slots: [], nullifiers: [] }
      : readsPredecessorEffects(buildIntraBlockOverlay(body, index), outcome.seed);
    record({ ...base, kind: 'replayed', replayedRevertCode: outcome.revertCode,
      reproduced: outcome.verdict.reproduced, instructionsExecuted: outcome.instructionsExecuted,
      refusalKind: undefined,
      detail: `${outcome.verdict.matched}/${outcome.verdict.comparisons.length} comparisons matched `
        + `over ${outcome.rounds.length} hydration round(s)`,
      intraBlock: {
        overlay: outcome.intraBlock.overlay,
        leavesFromPredecessors: outcome.intraBlock.leaves.length,
        readsPredecessorEffects: reads.slots.length + reads.nullifiers.length > 0,
      },
      ...tagged(await deployedAndCalled(ownNullifiers,
        [...settled.contracts.map((c) => c.address.toString()), ...outcome.seed.contracts.keys()])) });
  }

  const checkedByC1 = outcomes.filter((o) => o.kind === 'replayed' && o.reproduced === true).length;
  return {
    outcomes,
    block: {
      blockNumber: n,
      transactions: options.effects.length,
      boundary,
      checkedByC1,
      uncheckedLinks: options.effects.length - checkedByC1,
    },
  };
}

/**
 * The replay input for transaction k, with the requested control applied. The three body controls
 * go back through `verifyIntraBlockBody`, so their refusal is C2's own and not a second code path.
 */
/**
 * Block n's `getBlockData`, for a caller that passed no header: refused (header-unbound) unless its
 * leaf counts are those of `blockState`, the response the body came with.
 */
async function headerMatching(client: ReplayNodeClient, n: number, blockState: StateReferenceLike): Promise<HeldBlockData> {
  const data = await client.getBlockData(n as unknown as BlockNumber);
  if (data === undefined || data === null) throw new WitnessNotProven('header', n, `block ${n}'s header`, 'no-header');
  const counts = (s: unknown) => ['noteHashTree', 'nullifierTree', 'publicDataTree']
    .map((t) => String((s as { partial?: Record<string, { nextAvailableLeafIndex?: unknown }> })?.partial?.[t]?.nextAvailableLeafIndex))
    .join('/');
  if (counts(data.header.state) !== counts(blockState)) {
    throw new WitnessNotProven('header', n, `block ${n}'s header`, 'header-unbound');
  }
  return data;
}

async function controlledInput(
  client: BoundarySource,
  verified: VerifiedIntraBlockBody,
  body: IntraBlockBody,
  index: number,
  control: IntraBlockControl | undefined,
): Promise<IntraBlockReplayInput> {
  switch (control) {
    case undefined:
      return { verified };
    case 'overlay-off':
      return { verified, overlayForControls: 'off' };
    case 'leak-own':
      return { verified, includeOwnEffectsForControls: true };
    default:
      return { verified: await verifyIntraBlockBody(client, perturbBodyForControls(body, index, control), verified.headers) };
  }
}

/**
 * `client`, with `fetchSettledTx`'s answer handed to `observe` before it is returned. Every other
 * member is the client's own, bound to it. The call is made exactly once, as without the wrapper.
 */
function observingBody(
  client: ReplayNodeClient,
  observe: (tx: Awaited<ReturnType<ReplayNodeClient['fetchSettledTx']>>) => Promise<void>,
): ReplayNodeClient {
  return new Proxy(client, {
    get(target, prop, receiver) {
      if (prop === 'fetchSettledTx') {
        return async (txHash: TxHash) => {
          const tx = await target.fetchSettledTx(txHash);
          await observe(tx);
          return tx;
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/**
 * The contracts among `called` whose deployment nullifier is one of `ownNullifiers`: the ones this
 * transaction deploys AND calls. Lowercase, deduplicated, in first-seen order.
 */
async function deployedAndCalled(
  ownNullifiers: readonly { toString(): string }[],
  called: readonly string[],
): Promise<string[]> {
  const own = new Set(ownNullifiers.map((n) => n.toString().toLowerCase()));
  if (own.size === 0) return [];
  const out: string[] = [];
  for (const address of new Set(called.map((a) => a.toLowerCase()))) {
    if (own.has((await deploymentNullifier(address)).toString().toLowerCase())) out.push(address);
  }
  return out;
}

/** A thrown value's own discriminant, never a message parsed for one. */
function kindOf(err: unknown): string {
  const k = (err as { kind?: unknown })?.kind;
  if (typeof k === 'string') return k;
  return `foreign:${(err as { constructor?: { name?: string } })?.constructor?.name ?? 'unknown'}`;
}

function messageOf(err: unknown): string {
  const m = err instanceof Error ? err.message : String(err);
  return m.length > 400 ? `${m.slice(0, 400)}…` : m;
}
