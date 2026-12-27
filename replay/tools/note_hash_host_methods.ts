// The two note-hash calls a replay host makes on the module (L6), shared by the Node and the browser
// host: `placeNoteHash` (a predecessor's note hash at its absolute index) and `padNoteHashTreeTo`
// (the transaction's own note-hash start).
//
// IN `tools/` FOR node_avm_host.ts's REASON: it declares msgpack shapes (`[treeId, count]`,
// `[treeId, leaves]`), which `verify_client_uses_upstream_schema` keeps out of `replay/src`. Both
// hosts drive the same `Reactor` class (node-host/src/reactor.ts), so one implementation serves both,
// as `l1_to_l2_host_methods.ts` does for the L1-to-L2 pair.
//
// TWO EXISTING EXPORTS, NO MODULE CHANGE. `avm_merkle_db_pad_tree` and `avm_merkle_db_append_leaves`
// are two of the fourteen `LowLevelMerkleDBInterface` exports every reactor module carries
// (REACTOR-ABI.md). The resident note-hash tree is an append-only tree over a sparse node map with
// precomputed empty-subtree hashes: padding only advances its size, and appending one leaf rewrites
// one leaf path (depth 42). So placing a leaf costs the same at index 10 as at 10^6.
//
// WHAT THE MODULE DOES NOT CHECK, AND THIS FILE DOES. Each refusal is a `NoteHashPlacementRefused`
// with its own `reason`, raised BEFORE any crossing that would change the tree:
//   * `zero-note-hash` — `append_leaves` takes a zero leaf, and an empty leaf already is zero;
//   * `index-below-tree-size` — an append lands at the size, so a lower index would be misplaced;
//   * `index-beyond-wasm32-pad-range` — `pad_tree` casts its uint64 count to the wasm32 `size_t`,
//     so a pad reaching 2^32 would be truncated and the leaf would land somewhere else.
// The 2^32 bound is far below the tree's own capacity (2^42) and far above a live chain's size
// (~1.25*10^6 leaves on the testnet subjects this campaign replays), so it refuses nothing real.

import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import { serializeWithMessagePack } from '@aztec-labs/stdlib/avm';

import type { Reactor } from '../../node-host/src/reactor.ts';
import { NOTE_HASH_PAD_LIMIT, NoteHashPlacementRefused } from '../src/historical_state.ts';
import type { ReplayAvmInstance } from '../src/replay_execution.ts';

/** `MerkleTreeId::NOTE_HASH_TREE` (fork `world_state_reference/merkle_tree_id.hpp`; upstream's enum agrees). */
export const NOTE_HASH_TREE_ID = 1;
export const TREE_ROOTS_EXPORT = 'avm_merkle_db_get_tree_roots';
export const PAD_TREE_EXPORT = 'avm_merkle_db_pad_tree';
export const APPEND_LEAVES_EXPORT = 'avm_merkle_db_append_leaves';

/** The narrow part of `Reactor` these methods use, so a test can supply a modelled module. */
export type NoteHashReactor = Pick<Reactor, 'callWithBlob' | 'callWithHandle'>;

export type NoteHashHostMethods = Required<Pick<ReplayAvmInstance, 'placeNoteHash' | 'padNoteHashTreeTo'>>;

export function noteHashHostMethods(reactor: NoteHashReactor, merkleDb: number): NoteHashHostMethods {
  /** The resident note-hash tree's `nextAvailableLeafIndex`, as the module reports it. */
  const treeSize = (): number => {
    const roots = reactor.callWithHandle(TREE_ROOTS_EXPORT, merkleDb) as Record<string, unknown> | null;
    const raw = (roots?.['noteHashTree'] as { nextAvailableLeafIndex?: unknown } | undefined)?.nextAvailableLeafIndex;
    if (typeof raw !== 'number' && typeof raw !== 'bigint') {
      throw new Error(`${TREE_ROOTS_EXPORT} returned no noteHashTree.nextAvailableLeafIndex (got ${typeof raw})`);
    }
    const size = Number(raw);
    if (!Number.isSafeInteger(size) || size < 0) {
      throw new Error(`${TREE_ROOTS_EXPORT} returned note-hash tree size ${String(raw)}, not a leaf count`);
    }
    return size;
  };
  // `isInteger`, not `isSafeInteger`: an integral index above 2^53 is still an index, and it must
  // reach the 2^32 guard below to be refused by name rather than as a type error.
  const requireIndex = (what: string, index: number): void => {
    if (!Number.isInteger(index) || index < 0) {
      throw new TypeError(`${what}: ${index} is not a note-hash leaf index`);
    }
  };
  const pad = (count: number): void => {
    // `[treeId, uint64]`: a msgpack integer, which `serializeWithMessagePack` writes exactly for any
    // count below 2^32 — the only counts the guards let through.
    reactor.callWithBlob(PAD_TREE_EXPORT, merkleDb, serializeWithMessagePack([NOTE_HASH_TREE_ID, count]));
  };

  return {
    placeNoteHash(index: number, noteHash: Fr) {
      requireIndex('placeNoteHash', index);
      // The guards that need no crossing first, so a refused call leaves the module untouched.
      if (BigInt(noteHash.toString()) === 0n) throw new NoteHashPlacementRefused('zero-note-hash', index);
      if (index >= NOTE_HASH_PAD_LIMIT) throw new NoteHashPlacementRefused('index-beyond-wasm32-pad-range', index);
      const size = treeSize();
      if (index < size) throw new NoteHashPlacementRefused('index-below-tree-size', index, size);
      if (index > size) pad(index - size);
      reactor.callWithBlob(APPEND_LEAVES_EXPORT, merkleDb, serializeWithMessagePack([NOTE_HASH_TREE_ID, [noteHash]]));
    },
    padNoteHashTreeTo(target: number) {
      requireIndex('padNoteHashTreeTo', target);
      // A tree of `target` leaves has its next append at index `target`, which is the index the
      // 2^32 bound is about. The size may reach 2^32 - 1 and no further.
      if (target >= NOTE_HASH_PAD_LIMIT) throw new NoteHashPlacementRefused('index-beyond-wasm32-pad-range', target);
      const sizeBefore = treeSize();
      // NEVER BACKWARDS: an append-only tree cannot shrink, and a tree already past the target is
      // reported (`padded: 0`) rather than refused — see `ReplayAvmInstance.padNoteHashTreeTo`.
      if (sizeBefore >= target) return { sizeBefore, padded: 0 };
      pad(target - sizeBefore);
      return { sizeBefore, padded: target - sizeBefore };
    },
  };
}
