// node_avm_host.ts — `ReplayAvmHost` over `node-host`'s reactor.
//
// IN `tools/` AND NOT `src/`, FOR L0'S REASON. `verify_client_uses_upstream_schema` asserts that
// nothing in `replay/src` declares a wire type, and this file declares the msgpack SHAPES the
// resident databases take — `{ nullifier }`, `{ slot, value }`, the class map and the instance
// tuple. Those are the C++ structs' own field names, which is exactly the kind of thing that check
// exists to keep out of the client. `settled_fixture.ts` was moved here by the same check for the
// same reason; `tsconfig` includes `tools/`, so this still type-checks.
//
// It is also the right place on the merits: `ReplayAvmHost` is STRUCTURAL, and L4's browser path
// supplies a different implementation over the same wasm. A Node host that imports `node:wasi` has
// no business inside a package DD-9 wants shippable to a browser.
//
// THE SHAPES ARE LIFTED, NOT INVENTED. `avm_merkle_db_insert_indexed_leaves_nullifier_tree` takes a
// MAP `{ nullifier }` and `avm_contract_db_register_instance` takes a TUPLE — there is no house rule
// to fall back on, which is why `orchestration/src/resident_db.ts` says so explicitly. These are
// that file's shapes, re-expressed against this package's `@aztec/stdlib` install because the two
// installs' `Fr` classes are not interchangeable (see `replay_inputs.ts`).

import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import { serializeWithMessagePack } from '@aztec-labs/stdlib/avm';

import { compileAvm, instantiateAvm } from '../../node-host/src/loader.ts';
import { stepsFromOutcome, type ExecutionStep } from '../../node-host/src/steps.ts';
import type { ReplayAvmHost, ReplayAvmInstance } from '../src/replay_execution.ts';
import type { L1ToL2MessageCapableInstance } from '../src/l1_to_l2_message_seed.ts';

/** The L1-to-L2 overlay's two exports. A module without them is an older module, not a broken one. */
const L1_TO_L2_READS_EXPORT = 'avm_l1_to_l2_message_reads';
const L1_TO_L2_SEED_EXPORT = 'avm_merkle_db_seed_l1_to_l2_message';

/** The four resident tree roots, read back as the module has them. */
const TREE_ROOTS_EXPORT = 'avm_merkle_db_get_tree_roots';

/**
 * A host that compiles the module ONCE and instantiates a fresh one per round.
 *
 * The split matters: compilation is the expensive half (a megabyte and a half of wasm) and
 * instantiation is what has to be fresh, because the resident databases have no reset and the
 * hydration loop's whole meaning depends on each round running against exactly its own seed. Twelve
 * rounds therefore cost one compile and twelve instantiations rather than twelve compiles.
 */
export async function createNodeAvmHost(modulePath: string): Promise<ReplayAvmHost> {
  const compiled = await compileAvm(modulePath);
  return {
    async freshInstance(): Promise<ReplayAvmInstance & L1ToL2MessageCapableInstance> {
      const reactor = await instantiateAvm(compiled);
      const contractDb = reactor.createContractDb();
      const merkleDb = reactor.createMerkleDb();
      // THE ZERO-EXTRA-CROSSING PATH. `TxSimulationResult.execution_steps` already carries the whole
      // stream, so `stepsFromOutcome` decodes it out of the result this instance already holds
      // rather than draining it back through `avm_steps_batch`. `steps.ts`'s header records that
      // both paths are upstream's and that this one costs no further crossings.
      //
      // NOT `avm_steps_count()`. Measured on this very subject: with the three collection flags on,
      // that export answered 0 in the same run in which `stats.total_instructions_executed` said
      // 345 and the result carried 345 records. The count is read from the AVM's own statistic
      // instead, and `buildSettledRecording` asserts the two agree — so the disagreement is a
      // refusal rather than a shorter container.
      let lastSteps: readonly ExecutionStep[] | null = null;
      return {
        registerContractClass(fields) {
          reactor.callWithBlob('avm_contract_db_register_class', contractDb,
            serializeWithMessagePack(fields));
        },
        registerContractInstance(address, fields) {
          reactor.callWithBlob('avm_contract_db_register_instance', contractDb,
            serializeWithMessagePack([address, fields]));
        },
        insertNullifier(nullifier: Fr) {
          reactor.callWithBlob('avm_merkle_db_insert_indexed_leaves_nullifier_tree', merkleDb,
            serializeWithMessagePack({ nullifier }));
        },
        insertPublicDataLeaf(slot: Fr, value: Fr) {
          reactor.callWithBlob('avm_merkle_db_insert_indexed_leaves_public_data_tree', merkleDb,
            serializeWithMessagePack({ slot, value }));
        },
        treeRoots() {
          return (reactor.callWithHandle(TREE_ROOTS_EXPORT, merkleDb) ?? {}) as Record<string, unknown>;
        },
        simulate(input: Uint8Array) {
          const outcome = reactor.simulate(input, contractDb, merkleDb);
          lastSteps = stepsFromOutcome(outcome as never);
          return {
            revertCode: outcome.revertCode,
            result: (outcome.result ?? {}) as Record<string, unknown>,
          };
        },
        executedSteps() {
          return lastSteps;
        },
        l1ToL2MessageReads() {
          // `null` when the export is absent: an older module, which the converged-round check turns
          // into `L1ToL2MessageReadUnanswerable` only if the transaction actually read the tree.
          const fn = (reactor.exports as unknown as Record<string, unknown>)[L1_TO_L2_READS_EXPORT];
          if (typeof fn !== 'function') return null;
          reactor.callGuarded(L1_TO_L2_READS_EXPORT, () => (fn as () => number)());
          const decoded = reactor.decodedResult();
          if (!Array.isArray(decoded)) {
            throw new Error(`${L1_TO_L2_READS_EXPORT} returned ${typeof decoded}, not an array`);
          }
          return decoded as readonly unknown[];
        },
        seedL1ToL2Message(leafIndex: bigint, msgHash: Fr) {
          // The C++ side unpacks `std::tuple<uint64_t, FF>`. The index goes as a msgpack integer, so it
          // must be a safe JS integer; the L1-to-L2 tree is nowhere near 2^53 leaves, and a larger
          // index is refused here rather than rounded.
          if (leafIndex < 0n || leafIndex > BigInt(Number.MAX_SAFE_INTEGER)) {
            throw new Error(`L1->L2 leaf index ${leafIndex} cannot be encoded exactly`);
          }
          reactor.callWithBlob(L1_TO_L2_SEED_EXPORT, merkleDb,
            serializeWithMessagePack([Number(leafIndex), msgHash]));
        },
      };
    },
  };
}
