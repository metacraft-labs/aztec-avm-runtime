// The two L1-to-L2 calls a replay host makes on the module, shared by the Node and the browser host.
//
// IN `tools/` FOR node_avm_host.ts's REASON: it declares a msgpack shape (`[index, hash]`), which
// `verify_client_uses_upstream_schema` keeps out of `replay/src`. Both hosts drive the same
// `Reactor` class (node-host/src/reactor.ts), so one implementation serves both.

import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import { serializeWithMessagePack } from '@aztec-labs/stdlib/avm';

import type { Reactor } from '../../node-host/src/reactor.ts';
import type { L1ToL2MessageCapableInstance } from '../src/l1_to_l2_message_seed.ts';

/** The L1-to-L2 overlay's two exports. A module without them is an older module, not a broken one. */
export const L1_TO_L2_READS_EXPORT = 'avm_l1_to_l2_message_reads';
export const L1_TO_L2_SEED_EXPORT = 'avm_merkle_db_seed_l1_to_l2_message';

export function l1ToL2HostMethods(reactor: Reactor, merkleDb: number): L1ToL2MessageCapableInstance {
  return {
    l1ToL2MessageReads() {
      // `null` when the export is absent: an older module. The converged-round check refuses by name
      // only if the transaction actually read the tree.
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
      // must be a safe JS integer; the L1-to-L2 tree is nowhere near 2^53 leaves, and a larger index
      // is refused here rather than rounded.
      if (leafIndex < 0n || leafIndex > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new Error(`L1->L2 leaf index ${leafIndex} cannot be encoded exactly`);
      }
      reactor.callWithBlob(L1_TO_L2_SEED_EXPORT, merkleDb, serializeWithMessagePack([Number(leafIndex), msgHash]));
    },
  };
}
