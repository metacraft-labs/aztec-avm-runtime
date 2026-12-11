// avm_runtime.ts — the facade. One object in front of the chain, the world state and the AVM.
//
// ITS SHAPE IS UPSTREAM'S AND THE MAPPING IS RECORDED. RI-41's verdict is that
// `AztecNodeDebug` — `yarn-project/stdlib/src/interfaces/aztec-node-debug.ts`, an anvil-style
// JavaScript facade exposed over JSON-RPC behind `--node-debug` — fixes the shape unless a
// divergence is written down, and TXE's `TXEOracleTopLevelContext` (1,024 lines) is the fuller
// prior art. `CHAIN-LOOP.md` maps every method below to its TXE and `AztecNodeDebug` counterpart
// or marks it as having none, and `verify_facade_surface_compared_against_txe` re-derives that
// mapping from the fork rather than reading it here.
//
// TWO FACTS ABOUT THOSE TWO SURFACES ARE MEASURED RATHER THAN QUOTED, and both matter:
//
//   * `AztecNodeDebug` has FIVE methods at the `cpp` anchor and THREE in the `@aztec/stdlib` this
//     package actually installs. `warpL2TimeAtLeastTo` and `warpL2TimeAtLeastBy` were added in
//     `c6a6dbd8bb00` (2026-07-08), after the `deletion_era` pin this package is on. So "follow
//     `AztecNodeDebug`" names different surfaces depending on which artefact is meant.
//   * TXE's `registerContractAndAddAccount` is `private`. The milestone's table lists it beside
//     four public ones.
//
// §8.4 IS THE HONESTY SURFACE AND IT IS NOT SUPPRESSIBLE. Somebody will eventually point this
// runtime at something that matters. Every receipt carries `simulated: true`, the pinned protocol
// version and `proving: 'none'`; `AvmRuntime.create` emits one disclosure line naming the version
// and stating that no proofs are produced, through a sink that cannot be set to nothing —
// `disclose()` writes to the caller's sink AND records the disclosure on the runtime, so a caller
// who discards the sink still cannot produce a runtime that never disclosed.
// `test_receipt_declares_no_proving` asserts both halves, including that passing a no-op sink does
// not stop the record.
//
// WHAT IS NOT HERE. No prover. No L1. No P2P. No node: `settled_read_source.ts` established in
// M21 that what this needs from an `AztecNode` is ONE method out of sixty-two, and §8.4 forbids
// exporting a type named `AztecNode`. `test_no_aztec_node_type_exported` still asserts that and
// this file adds nothing that would break it.

import type { AztecAddress } from '@aztec/stdlib/aztec-address';
import type { Fr } from '@aztec/foundation/curves/bn254';
import { jsonStringify } from '@aztec/foundation/json-rpc';
import type { StateReference, Tx } from '@aztec/stdlib/tx';
import type { AppendOnlyTreeSnapshot } from '@aztec/stdlib/trees';
import type { ContractClassPublic, ContractInstanceWithAddress } from '@aztec/stdlib/contract';

import {
  AvmChain,
  type BlockProductionConfig,
  type ChainBlock,
  type ChainDeps,
  type TraceEvent,
  type TxEvent,
  type ProduceBlockOptions,
  type TxOutcomeRecord,
} from './chain.ts';
import { executeExternallySettledTx, type FormAOutcome, type PublicTxSimulatorLike } from './form_a.ts';
import { fundFeeJuice, type ResidentPublicDataTree } from './fee_juice.ts';
import { externalTx } from './submitted_tx.ts';
import type { SubmittedTx } from './submitted_tx.ts';
import { PINNED_PROTOCOL_VERSION, DISCLOSURE_LINE, type Disclosure } from './disclosure.ts';

/**
 * The receipt every submission returns.
 *
 * THE THREE §8.4 FIELDS ARE ON THE RECEIPT AND NOT IN A HEADER COMMENT, because a receipt is what
 * travels: it is what a caller logs, stores and shows somebody else. A disclosure that lives only
 * at construction time is a disclosure the second reader never sees.
 */
export interface TxReceipt {
  readonly txHash: string;
  /**
   * What the block did with it. `queued` until a block has been produced — which is immediate
   * under `automine` and at the next tick otherwise. It is a distinct value rather than `null` so
   * that "no block yet" and "the block dropped it" cannot be confused.
   */
  readonly outcome: TxOutcomeRecord;
  /** The block this transaction landed in, once one has been produced. */
  readonly blockNumber: number | null;
  /** §8.4. Always `true`. There is no arrangement of arguments that makes it false. */
  readonly simulated: true;
  /** §8.4. The pinned protocol version, from `pins.json` by way of `disclosure.ts`. */
  readonly protocolVersion: string;
  /** §8.4. Always `'none'`. This runtime contains no prover. */
  readonly proving: 'none';
}

/** What a dry run returns. Same execution path, no queue, no block. */
export interface SimulationResult {
  readonly outcome: FormAOutcome;
  readonly simulated: true;
  readonly protocolVersion: string;
  readonly proving: 'none';
}

/**
 * A chain snapshot.
 *
 * IT IS A REPLAY LOG AND NOT A STATE DUMP, and that is a decision with a measured reason rather
 * than a convenience. The milestone asks that the existing pieces be checked before a format is
 * defined. They were, and the answer is in two parts:
 *
 *   * `world_state_reference`'s `get_snapshot()` returns `{root, next_available_leaf_index}` — the
 *     protocol's `AppendOnlyTreeSnapshot` shape. It is the right vocabulary for a state REFERENCE
 *     and it is used as such below (`stateReference`, `archive`), unchanged and not redeclared.
 *     It cannot carry an export: it is a commitment to a state, not the state.
 *   * The only whole-state carrier upstream has is `NativeWorldStateService.backupTo()`, which
 *     calls `copyStores()` and copies LMDB files, with `stdlib/src/snapshots/`'s
 *     `SnapshotDataKeys` as its transport vocabulary. Both are behind `@aztec/world-state` and
 *     `@aztec/native`, which DD-9 forbids, and neither has a wasm counterpart: the module exports
 *     no whole-tree serialisation, and nothing in `crypto/merkle_tree/` or
 *     `foundation/src/trees/` serialises a tree's leaves to a portable blob at all.
 *
 * So there is no state format to reuse and inventing one would mean defining a serialisation for
 * somebody else's merkle trees — the parallel-type mistake, one level up from the one the
 * `TreeSnapshot` deliverable names. What IS reusable is upstream's transaction and block
 * serialisation, so the export carries what PRODUCED the state and the import re-derives it by
 * replaying: the transactions in their blocks, the L1-to-L2 messages at their boundaries, in
 * order. `e2e_chain_snapshot_export_import_roundtrip` asserts that a fresh runtime reloaded from
 * one reaches an identical state reference, block number and archive root.
 *
 * IT CARRIES EVERYTHING NEEDED TO RESUME EXACTLY, NOT ONLY THE SEALED BLOCKS. Version 1 wrote the
 * blocks and a funding list and nothing else, so a live chain lost its queued transactions (one a
 * block returned `unprocessed` among them), the L1-to-L2 messages injected since its last block
 * and every contract registered through the facade — and the import funded every payer before
 * block 1, whatever boundary the funding had actually preceded, so a chain funded after its first
 * block came back with a different block 1. Version 2 records the facade-side inputs in call order,
 * each tagged with the block it preceded, and the unsealed tail: the queue in queue order and the
 * pending messages in injection order. The import refuses version 1 rather than restore a chain
 * without its tail. Each part has its own arm in `e2e_chain_snapshot_export_import_roundtrip`.
 *
 * WHAT IT DOES NOT CARRY: a block's FAILED transactions. A block keeps only the transactions it
 * processed, so after a restore a failed one is in no block and no queue, and its receipt reads
 * `queued` where the source's reads `failed`. `CHAIN-LOOP.md` section 5 states the limit.
 */
export interface ChainSnapshot {
  readonly format: 'avm-runtime-replay-log';
  readonly version: 2;
  readonly protocolVersion: string;
  readonly config: BlockProductionConfig;
  /** One entry per produced block, in order. */
  readonly blocks: readonly {
    readonly number: number;
    readonly timestamp: string;
    readonly empty: boolean;
    /** Upstream's own `Tx.toBuffer()`, hex-encoded. Not a format of ours. */
    readonly txs: readonly string[];
    readonly l1ToL2Messages: readonly string[];
    readonly archiveAfter: { readonly root: string; readonly nextAvailableLeafIndex: number };
  }[];
  /** Every `fundFeeJuice` and `registerContract`, in call order, each tagged with its boundary. */
  readonly inputs: readonly ChainSnapshotInput[];
  /** The queued transactions, in queue order, as upstream's own `Tx.toBuffer()` hex. */
  readonly queued: readonly string[];
  /** The L1-to-L2 messages injected since the last block, in injection order. */
  readonly pendingL1ToL2Messages: readonly string[];
}

/**
 * One facade-side input, as a snapshot records it.
 *
 * `beforeBlock` is the number of the block the call PRECEDED: the chain's next block number when
 * the call was made. A replay applies it after block `beforeBlock - 1` is sealed and before block
 * `beforeBlock` is built, which is where it happened. An input that followed the last block is
 * tagged with the block after it, and the replay applies it once every block is back.
 */
export type ChainSnapshotInput =
  | {
      readonly kind: 'fund';
      readonly beforeBlock: number;
      readonly feePayer: string;
      readonly amount: string;
    }
  | {
      readonly kind: 'register';
      readonly beforeBlock: number;
      /**
       * What the call was given, in upstream's own JSON-RPC encoding (`jsonStringify`, the one the
       * worker protocol carries `registerContract` in), or `null` where it was given none.
       */
      readonly contractClass: string | null;
      readonly instance: string | null;
    };

/**
 * Upstream's decoders for a registration, handed in like the others.
 *
 * `jsonParseWithSchema` with `ContractClassPublicSchema` and `ContractInstanceWithAddressSchema` —
 * the schemas the worker protocol declares `registerContract`'s arguments with.
 */
export interface ChainSnapshotContractDecoders {
  contractClass(json: string): ContractClassPublic;
  instance(json: string): ContractInstanceWithAddress;
}

/**
 * A contract class as a snapshot records it: upstream's JSON-RPC encoding, bytecode as base64.
 *
 * `jsonStringify` writes a `Buffer` as base64 and a plain `Uint8Array` as an object keyed by index,
 * which `ContractClassPublicSchema` refuses. Callers hand `registerContract` both: a loaded
 * artifact's bytecode is a Buffer, and a raw artifact's, decoded from its base64 text in the page,
 * is a plain `Uint8Array`. So the recorded copy's bytecode is made a Buffer; the registration
 * itself is given what the caller gave.
 */
function encodeContractClass(contractClass: ContractClassPublic): string {
  const bytecode: Uint8Array = contractClass.packedBytecode;
  return jsonStringify(
    Buffer.isBuffer(bytecode) ? contractClass : { ...contractClass, packedBytecode: Buffer.from(bytecode) },
  );
}

export interface AvmRuntimeOptions {
  readonly production?: Partial<BlockProductionConfig>;
  /**
   * Where the §8.4 disclosure is written.
   *
   * Optional, and supplying a no-op does NOT suppress the disclosure — it only redirects it. The
   * record is kept on the runtime either way and `disclosure` is a public getter.
   */
  readonly disclosureSink?: (line: string) => void;
}

/** What the facade needs underneath it. Structural; M28's browser host supplies the same shape. */
export interface AvmRuntimeDeps extends ChainDeps {
  readonly simulator: PublicTxSimulatorLike;
  /** The public-data tree view `fundFeeJuice` writes through. */
  readonly publicDataTree: ResidentPublicDataTree;
}

/**
 * The runtime.
 *
 * `create` is a static async factory rather than a constructor because the disclosure has to
 * happen before anything else can, and a constructor that logs is a constructor with a side
 * effect a caller can skip by using the class differently.
 */
export class AvmRuntime {
  readonly chain: AvmChain;
  readonly disclosure: Disclosure;

  private readonly deps: AvmRuntimeDeps;
  /** Every facade-side input, in call order. See `ChainSnapshotInput`. */
  private readonly inputs: ChainSnapshotInput[] = [];
  private readonly receiptBlock = new Map<string, number>();
  private readonly provenanceOf = new Map<string, string>();

  /**
   * THE DISCLOSURE IS MADE HERE AND NOT IN `create`, and the reason was MEASURED rather than
   * chosen for style.
   *
   * `private` on a constructor is a TypeScript annotation and nothing else. This package runs its
   * `.ts` sources directly under Node's type stripping, which erases it, and `AvmRuntime` is a
   * public export of `index.ts` — so `new AvmRuntime(deps, options)` is reachable from any caller
   * in the language the runtime actually executes in. With the disclosure in the static factory,
   * M23's review obtained a working runtime by that route with **no line written to any sink** and
   * a **forged `disclosure` record** (`simulated: false`, `proving: 'groth16'`) — and
   * `runtime.disclosure` is the object `test_receipt_declares_no_proving` treats as the evidence
   * that a disclosure was made. "Unsuppressible" was false of the one route the check never took.
   *
   * Disclosing as the constructor's FIRST act closes it: there is no way to obtain an instance of
   * this class without the line being written and the record being the real one, because there is
   * no other way to obtain an instance at all. A sink that throws still propagates, so a caller
   * cannot get a runtime by breaking the disclosure either.
   */
  private constructor(deps: AvmRuntimeDeps, options: AvmRuntimeOptions) {
    this.disclosure = Object.freeze({
      simulated: true,
      protocolVersion: PINNED_PROTOCOL_VERSION,
      proving: 'none',
      line: DISCLOSURE_LINE,
      disclosedAt: 'create',
    });
    const sink = options.disclosureSink ?? ((l: string) => console.warn(l));
    sink(this.disclosure.line);
    this.deps = deps;
    this.chain = new AvmChain(deps, options.production ?? {});
    this.chain.subscribe('block', block => {
      for (const hash of block.txHashes) {
        this.receiptBlock.set(hash, block.number);
      }
    });
  }

  /**
   * Build a runtime, and disclose.
   *
   * ONE LINE, ALWAYS, AND IT NAMES THE VERSION AND THE ABSENCE OF PROOFS. The sink is where it is
   * written; the `disclosure` record is that it was made. A caller who passes `() => {}` has
   * chosen not to display it and has not made it untrue, which is the distinction
   * `test_receipt_declares_no_proving` measures.
   */
  static create(deps: AvmRuntimeDeps, options: AvmRuntimeOptions = {}): AvmRuntime {
    return new AvmRuntime(deps, options);
  }

  // -- lifecycle -----------------------------------------------------------------------------

  start(): void {
    this.chain.start();
  }

  stop(): Promise<void> {
    return this.chain.stop();
  }

  // -- submission ----------------------------------------------------------------------------

  /**
   * Form A — an externally-settled transaction.
   *
   * DD-1 IS SATISFIED STRUCTURALLY HERE AND THAT IS STRONGER THAN THE SEAL. `executeExternally-
   * SettledTx` proves that no frame it reaches OBSERVED the provenance, by sealing the object and
   * tripping a wire on any read. A submission does better: the chain's queue holds `Tx` and
   * nothing else, and the block loop is upstream's `PublicProcessor`, which has never heard of a
   * `SubmittedTx`. So the provenance does not travel to the executing path at all — there is no
   * object for a frame to read. What this method keeps is the RECORD: which provenance a
   * transaction arrived under, on the runtime, keyed by hash, never handed downwards.
   *
   * A TRANSACTION IS EXECUTED EXACTLY ONCE, IN ITS BLOCK. The first version of this method called
   * `executeExternallySettledTx` and THEN queued the transaction, so every submission ran twice —
   * and the second run collided with the nullifiers the first had inserted, which is how it was
   * found rather than shipped. `simulateTx` is where the single-transaction path lives now, and it
   * is a dry run by construction.
   */
  submitExternal(tx: Tx): Promise<TxReceipt> {
    return this.submitSubmitted(externalTx(tx));
  }

  /** Form B — a transaction whose private half this runtime ran. Same queue, same block loop. */
  submitLocal(submitted: SubmittedTx<Tx>): Promise<TxReceipt> {
    return this.submitSubmitted(submitted);
  }

  private async submitSubmitted(submitted: SubmittedTx<Tx>): Promise<TxReceipt> {
    const txHash = submitted.tx.getTxHash().toString();
    this.provenanceOf.set(txHash, submitted.provenance.kind);
    await this.chain.submit(submitted.tx);
    return this.receipt(txHash);
  }

  /** Which provenance a transaction arrived under. A record; never read during execution. */
  provenanceKind(txHash: string): string | null {
    return this.provenanceOf.get(txHash) ?? null;
  }

  /**
   * A DRY RUN: the same execution, no queue, no block, AND NO LASTING STATE.
   *
   * This is where M20's `executeExternallySettledTx` is called, because it is the single-
   * transaction entry point and a dry run is a single transaction. The provenance seal is
   * therefore still exercised on the one path where a `SubmittedTx` exists.
   *
   * THE STATE IS PUT BACK, and both stacks move together. Upstream's own loop pairs
   * `ForkCheckpoint.new(fork)` with `contractsDB.createCheckpoint()` and reverts both; a dry run
   * needs the same pairing for the same reason, and moving only one is M13's two-stacks hazard.
   * The revert is in a `finally`, so a throw from the simulator does not leave a checkpoint open
   * for the next block to inherit.
   */
  async simulateTx(tx: Tx): Promise<SimulationResult> {
    await this.deps.merkleDb.createCheckpoint();
    this.deps.contractsDb.createCheckpoint();
    try {
      const outcome = await executeExternallySettledTx(externalTx(tx), this.deps.simulator);
      return {
        outcome,
        simulated: true,
        protocolVersion: this.disclosure.protocolVersion,
        proving: 'none',
      };
    } finally {
      this.deps.contractsDb.revertCheckpoint();
      await this.deps.merkleDb.revertCheckpoint();
    }
  }

  // -- world -----------------------------------------------------------------------------------

  /**
   * Register a contract class and instance in the module's own resident store.
   *
   * RECORDED, LIKE `fundFeeJuice`. The registration lives in the module's contract DB and nowhere
   * else, so a snapshot that did not carry the call would restore a runtime unable to call a
   * contract the exporter could. What is recorded is what the call was given, in upstream's own
   * encoding, with the block boundary it preceded.
   */
  async registerContract(
    contractClass: ContractClassPublic | null,
    instance: ContractInstanceWithAddress | null,
  ): Promise<{ classes: number; instances: number }> {
    let classes = 0;
    let instances = 0;
    if (contractClass && (await this.deps.contractsDb.registerClass(contractClass))) {
      classes += 1;
    }
    if (instance && this.deps.contractsDb.registerInstance(instance)) {
      instances += 1;
    }
    this.inputs.push({
      kind: 'register',
      beforeBlock: this.chain.nextBlockNumber,
      contractClass: contractClass ? encodeContractClass(contractClass) : null,
      instance: instance ? jsonStringify(instance) : null,
    });
    return { classes, instances };
  }

  /**
   * Credit a fee payer's fee-juice balance. Upstream's own leaf-slot derivation, M20's.
   *
   * Recorded with the block boundary it preceded, because WHEN a payer was funded is part of the
   * chain: the write lands in the public-data tree, and the next block's header commits to it.
   */
  async fundFeeJuice(feePayer: AztecAddress, amount: Fr): Promise<Fr> {
    const slot = await fundFeeJuice(this.deps.publicDataTree, feePayer, amount);
    this.inputs.push({
      kind: 'fund',
      beforeBlock: this.chain.nextBlockNumber,
      feePayer: feePayer.toString(),
      amount: amount.toString(),
    });
    return slot;
  }

  /** Append an L1-to-L2 message at the next block boundary. TXE's `sendL1ToL2Message` semantics. */
  injectL1ToL2Message(leaf: Fr): void {
    this.chain.injectL1ToL2Message(leaf);
  }

  // -- state queries ---------------------------------------------------------------------------

  get blockNumber(): number {
    return this.chain.blockNumber;
  }

  /** TXE's `getNextBlockNumber`. */
  get nextBlockNumber(): number {
    return this.chain.nextBlockNumber;
  }

  /** TXE's `getLastBlockTimestamp`. */
  get lastBlockTimestamp(): bigint {
    return this.chain.lastBlockTimestamp;
  }

  /** TXE's `getNextBlockTimestamp`. */
  get nextBlockTimestamp(): bigint {
    return this.chain.nextBlockTimestamp;
  }

  get blocks(): readonly ChainBlock[] {
    return this.chain.blocks;
  }

  /** Upstream's `AppendOnlyTreeSnapshot`, not a type of ours. */
  archive(): AppendOnlyTreeSnapshot {
    return this.chain.archive();
  }

  stateReference(): Promise<StateReference> {
    return this.chain.stateReference();
  }

  /** `AztecNodeDebug.mineBlock`, and TXE's. Produces one block on demand. */
  produceBlock(options: ProduceBlockOptions = {}): Promise<ChainBlock | null> {
    return this.chain.produceBlock(options);
  }

  /**
   * The receipt for a transaction as it now stands.
   *
   * A receipt returned by `submitExternal` is a value, not a live view: with `automine` off the
   * transaction is `queued` at that moment and lands later. Re-reading is how a caller learns what
   * the block did, and it is a separate call rather than a mutable receipt so that a receipt a
   * caller stored keeps saying what it said.
   */
  receiptFor(txHash: string): TxReceipt {
    return this.receipt(txHash);
  }

  /** TXE's `advanceBlocksBy`. Produces `n` blocks, each awaited before the next. */
  async advanceBlocksBy(n: number): Promise<ChainBlock[]> {
    const out: ChainBlock[] = [];
    for (let i = 0; i < n; i++) {
      const block = await this.chain.produceBlock();
      if (block) {
        out.push(block);
      }
    }
    return out;
  }

  // -- subscriptions ---------------------------------------------------------------------------

  subscribe(kind: 'block', fn: (event: ChainBlock) => void): () => void;
  subscribe(kind: 'tx', fn: (event: TxEvent) => void): () => void;
  subscribe(kind: 'trace', fn: (event: TraceEvent) => void): () => void;
  subscribe(kind: 'block' | 'tx' | 'trace', fn: (event: never) => void): () => void {
    return (this.chain.subscribe as (k: string, f: (e: never) => void) => () => void)(kind, fn);
  }

  // -- snapshot --------------------------------------------------------------------------------

  /** See `ChainSnapshot`: a replay log, not a state dump, for a measured reason. */
  exportSnapshot(): ChainSnapshot {
    return {
      format: 'avm-runtime-replay-log',
      version: 2,
      protocolVersion: this.disclosure.protocolVersion,
      config: this.chain.config,
      blocks: this.chain.blocks.map(b => ({
        number: b.number,
        timestamp: b.timestamp.toString(),
        empty: b.empty,
        txs: b.txs.map(t => Buffer.from(t.toBuffer()).toString('hex')),
        l1ToL2Messages: [...b.l1ToL2Messages],
        archiveAfter: {
          root: b.archiveAfter.root.toString(),
          nextAvailableLeafIndex: Number(b.archiveAfter.nextAvailableLeafIndex),
        },
      })),
      inputs: this.inputs.map(i => ({ ...i })),
      queued: this.chain.pending.map(t => Buffer.from(t.toBuffer()).toString('hex')),
      pendingL1ToL2Messages: this.chain.pendingL1ToL2Messages.map(m => m.toString()),
    };
  }

  /**
   * Replay a snapshot into THIS runtime.
   *
   * The runtime must be fresh — block number 0, nothing queued, no message pending and no input
   * recorded — because a replay onto a runtime that already holds any of those would produce a
   * state neither the snapshot nor the target describes. That is checked rather than documented.
   * It must also produce blocks by the exporter's rules: the snapshot's protocol version and its
   * `automine`, `maxTxsPerBlock`, `produceEmptyBlocks` and `minBlockSpacingSeconds` must be this
   * runtime's, and an automine runtime takes no snapshot with a transaction in it. Each mismatch is
   * refused by name rather than replayed into a chain whose next block is not the exporter's.
   *
   * EVERYTHING IS READ BEFORE ANYTHING IS APPLIED: the snapshot's shape first, then every input,
   * block, transaction and message, through the decoders. A snapshot refused at either step leaves
   * the runtime as it was, still fresh, so a corrected one can be imported into it. Only a block the
   * chain itself fails to rebuild stops a replay part-way, with the blocks before it in place.
   *
   * THE ORDER IS THE SOURCE'S. Before each block, the facade-side inputs that preceded it; then the
   * block, at its recorded timestamp. After the last block, the inputs that followed it; then the
   * queued transactions, re-queued in queue order WITHOUT being executed — each will run once, in
   * the block that takes it, as it would have on the source — and the pending messages, in
   * injection order. Their receipts read `queued`: no block of this runtime has seen them yet.
   */
  async importSnapshot(
    snapshot: ChainSnapshot,
    decodeTx: (bytes: Buffer) => Promise<Tx>,
    decodeAddress: (s: string) => Promise<AztecAddress>,
    decodeField: (s: string) => Fr,
    decodeContract?: ChainSnapshotContractDecoders,
  ): Promise<void> {
    if (snapshot.format !== 'avm-runtime-replay-log' || snapshot.version !== 2) {
      const why = (snapshot.version as number) === 1
        ? ' — version 1 carried neither the queued transactions, the pending L1-to-L2 messages nor the '
          + 'registered contracts, and did not record when its funding happened; export it again from '
          + 'the source runtime'
        : '';
      throw new Error(`unrecognised chain snapshot: ${snapshot.format} v${snapshot.version}${why}`);
    }
    for (const part of ['blocks', 'inputs', 'queued', 'pendingL1ToL2Messages'] as const) {
      if (!Array.isArray(snapshot[part])) {
        throw new Error(`chain snapshot v2 has no ${part} list`);
      }
    }
    // THE SAME RULES OR NO REPLAY. A replay rebuilds the source's blocks and hands back its queue,
    // and the target then produces the next block under ITS rules: under another `maxTxsPerBlock`
    // that block takes a different set from the queue, under another `produceEmptyBlocks` an empty
    // block is or is not sealed, under another spacing the next timestamp moves, and under another
    // protocol version nothing about the replay is the source's. Each would restore a chain that
    // then diverges from the exporter's, silently, so each is refused by name. `intervalMs` is not
    // compared: it paces the timer and decides nothing about what a block holds.
    if (snapshot.protocolVersion !== this.disclosure.protocolVersion) {
      throw new Error(
        `chain snapshot was exported under protocol version ${JSON.stringify(snapshot.protocolVersion)}; `
          + `this runtime is ${JSON.stringify(this.disclosure.protocolVersion)}`,
      );
    }
    const target = this.chain.config;
    const recorded = (snapshot.config ?? {}) as Partial<BlockProductionConfig>;
    for (const field of ['automine', 'maxTxsPerBlock', 'produceEmptyBlocks', 'minBlockSpacingSeconds'] as const) {
      if (recorded[field] !== target[field]) {
        throw new Error(
          `chain snapshot was exported with ${field} ${JSON.stringify(recorded[field])}; this runtime has `
            + `${field} ${JSON.stringify(target[field])}, and its next block would not be the exporter's`,
        );
      }
    }
    // AN AUTOMINE TARGET SEALS ON EVERY SUBMISSION, so the replay's own resubmissions would seal
    // blocks the source never produced, at the clock's time rather than the recorded one, and the
    // queue would be executed instead of handed back. A snapshot with no transaction in it submits
    // nothing and replays the same on either.
    if (target.automine && (snapshot.queued.length > 0 || snapshot.blocks.some(b => (b.txs?.length ?? 0) > 0))) {
      throw new Error(
        'importSnapshot cannot replay transactions into an automine runtime: every resubmission would seal '
          + 'a block of its own, and the queued transactions would be executed rather than re-queued',
      );
    }
    if (this.chain.blockNumber !== 0) {
      throw new Error(
        `importSnapshot needs a fresh chain; this one is at block ${this.chain.blockNumber}`,
      );
    }
    if (this.chain.pending.length > 0 || this.chain.pendingL1ToL2Messages.length > 0 || this.inputs.length > 0) {
      throw new Error(
        `importSnapshot needs a fresh runtime; this one has ${this.chain.pending.length} queued `
          + `transaction(s), ${this.chain.pendingL1ToL2Messages.length} pending message(s) and `
          + `${this.inputs.length} facade-side input(s)`,
      );
    }
    const last = snapshot.blocks.length;
    snapshot.blocks.forEach((b, i) => {
      if (b.number !== i + 1) {
        throw new Error(`chain snapshot block ${i} is numbered ${b.number}; a replay produces block ${i + 1} there`);
      }
    });
    let previous = 1;
    snapshot.inputs.forEach((input, i) => {
      const kind: unknown = input.kind;
      if (kind !== 'fund' && kind !== 'register') {
        throw new Error(
          `chain snapshot input ${i} is of kind ${JSON.stringify(kind)}; a snapshot records only 'fund' and 'register'`,
        );
      }
      if (!Number.isInteger(input.beforeBlock) || input.beforeBlock < previous || input.beforeBlock > last + 1) {
        throw new Error(
          `chain snapshot input ${i} (${input.kind}) is tagged before block ${input.beforeBlock}; inputs are `
            + `in call order, so their tags run from ${previous} up to ${last + 1}, the block after the last`,
        );
      }
      if (input.kind === 'register' && decodeContract === undefined) {
        throw new Error(`chain snapshot input ${i} registers a contract, and no contract decoders were given`);
      }
      previous = input.beforeBlock;
    });

    // THE DECODE, IN FULL, BEFORE THE FIRST APPLY. A payload that failed to decode half-way through
    // the replay used to leave a runtime that was no longer fresh and so could not be imported into
    // again. A decoder's own message is kept, and says which entry it came from.
    const read = async <T>(what: string, decode: () => T | Promise<T>): Promise<T> => {
      try {
        return await decode();
      } catch (e) {
        throw new Error(`chain snapshot ${what} does not decode: ${e instanceof Error ? e.message : String(e)}`);
      }
    };
    const decodeTxs = (hexes: readonly string[]) => Promise.all(hexes.map(hex => decodeTx(Buffer.from(hex, 'hex'))));
    const toApply: { beforeBlock: number; apply: () => Promise<unknown> }[] = [];
    for (const [i, input] of snapshot.inputs.entries()) {
      const what = `input ${i} (${input.kind})`;
      if (input.kind === 'fund') {
        const feePayer = await read(what, () => decodeAddress(input.feePayer));
        const amount = await read(what, () => decodeField(input.amount));
        toApply.push({ beforeBlock: input.beforeBlock, apply: () => this.fundFeeJuice(feePayer, amount) });
      } else {
        const { contractClass, instance } = input;
        const decoders = decodeContract!;
        const cls = contractClass === null ? null : await read(what, () => decoders.contractClass(contractClass));
        const inst = instance === null ? null : await read(what, () => decoders.instance(instance));
        toApply.push({ beforeBlock: input.beforeBlock, apply: () => this.registerContract(cls, inst) });
      }
    }
    const blocks: { number: number; timestamp: string; l1ToL2Messages: Fr[]; txs: Tx[] }[] = [];
    for (const b of snapshot.blocks) {
      await read(`block ${b.number}`, () => BigInt(b.timestamp));
      blocks.push({
        number: b.number,
        timestamp: b.timestamp,
        l1ToL2Messages: await read(`block ${b.number}`, () => b.l1ToL2Messages.map(m => decodeField(m))),
        txs: await read(`block ${b.number}`, () => decodeTxs(b.txs)),
      });
    }
    const queued = await read('queue', () => decodeTxs(snapshot.queued));
    const pendingMessages = await read('pending messages', () =>
      snapshot.pendingL1ToL2Messages.map(m => decodeField(m)),
    );

    let applied = 0;
    const applyInputsBefore = async (blockNumber: number): Promise<void> => {
      for (; applied < toApply.length && toApply[applied].beforeBlock <= blockNumber; applied++) {
        await toApply[applied].apply();
      }
    };

    for (const b of blocks) {
      await applyInputsBefore(b.number);
      for (const m of b.l1ToL2Messages) {
        this.chain.injectL1ToL2Message(m);
      }
      // EXECUTED ONCE, IN ITS BLOCK, as `submitExternal` executes a submission. Running it here
      // first as well applied its effects outside the block, and the block's own run then failed
      // on the nullifiers that first run had inserted: the trees and the archive came out right,
      // and the restored block held a failed transaction where the source's held a processed one.
      for (const tx of b.txs) {
        await this.chain.submit(tx);
      }
      await this.chain.produceBlock({ timestamp: BigInt(b.timestamp) });
    }
    await applyInputsBefore(last + 1);
    for (const tx of queued) {
      await this.chain.submit(tx);
    }
    for (const m of pendingMessages) {
      this.chain.injectL1ToL2Message(m);
    }
  }

  // -- internals -------------------------------------------------------------------------------

  private receipt(txHash: string): TxReceipt {
    return {
      txHash,
      outcome: this.chain.outcomeOf(txHash),
      blockNumber: this.receiptBlock.get(txHash) ?? null,
      simulated: true,
      protocolVersion: this.disclosure.protocolVersion,
      proving: 'none',
    };
  }
}
