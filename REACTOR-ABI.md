# `avm.wasm` — the standalone AVM reactor and its host ABI

One WebAssembly module containing the AVM, its in-memory reference world state and nothing else, so
a page that only executes a public transaction never downloads the proving stack.

Everything below is **measured**, from a tree built by
`verification/lib_m12_reactor.sh` out of the pinned anchor `233d8e0993` plus nine patches: the four
of the `AVM_WASM` series, the prepared per-instruction observation hook, and the four downstream
overlays (`verification/m7`, `m8`, `m9`, `m12`). Every number here is re-derived by a check; nothing
is quoted from elsewhere in the campaign without saying which artefact it belongs to.

Reproduce with `just verify-m12`.

## What the module is

A **WASI reactor**: no `main`, no `_start`. It is instantiated once, initialised through
`_initialize`, and then called through its exports. `-mexec-model=reactor` is the flag that produces
it, and it is a **link-only** driver option — clang rejects it outright as a compile option
(`unsupported option '-mexec-model=' for target 'wasm32-wasip1'`).

It links `vm2_sim`, which pulls `world_state_reference`, `crypto_merkle_tree`, `aztec`, the
poseidon2 / sha256 / keccak gadgets, `ecc`, `numeric`, `common` and `env` — and nothing from the
proving stack. That closure is M6's measurement and this milestone does not restate it.

## The import surface: twelve, of which eleven are WASI

| import | why it is there |
|---|---|
| `env.memory` | `src/CMakeLists.txt` links **every** barretenberg wasm artefact with `-Wl,--import-memory`, so the host owns the linear memory. Declared minimum 130 pages, maximum 65536, **not shared**. |
| `wasi_snapshot_preview1.environ_get` | libc startup |
| `wasi_snapshot_preview1.environ_sizes_get` | libc startup |
| `wasi_snapshot_preview1.clock_time_get` | libc startup |
| `wasi_snapshot_preview1.fd_close` | stdio |
| `wasi_snapshot_preview1.fd_fdstat_get` | stdio |
| `wasi_snapshot_preview1.fd_prestat_get` | stdio |
| `wasi_snapshot_preview1.fd_prestat_dir_name` | stdio |
| `wasi_snapshot_preview1.fd_read` | stdio |
| `wasi_snapshot_preview1.fd_seek` | stdio |
| `wasi_snapshot_preview1.fd_write` | stdio — the AVM's own `vinfo` logging, on fd 2 |
| `wasi_snapshot_preview1.proc_exit` | the abort path |

**No filesystem beyond libc startup, no sockets, no threads, and no oracle or foreign-call surface
at all** — unlike the private ACVM/Brillig side. `verify_avm_wasm_import_surface` asserts the
absence of `sock_*`, `path_*`, `fd_pread`/`fd_pwrite`/`fd_readdir`, `poll_oneoff`, `random_get`,
`thread_spawn` and anything under `env.` but the memory, **by name** rather than by a count.

### The milestone's figure was re-measured, and it survived

The deliverable froze this surface at "eleven `wasi_snapshot_preview1` symbols" and named them.
Measured on this artefact, that list is **exactly right**: eleven functions, those eleven. What the
deliverable did not say is that there is a twelfth import — `env.memory`, the only non-WASI one.
Twelve in total.

### …AND IT IS A PROPERTY OF AN ARTEFACT, NOT OF "THE REACTOR" — M27's IMPORTS TWELVE WASI

The table above, and every "eleven" on this page, is measured on **M12's module** and holds for
M13's and M23's. It is **false of M27's**, and the export count already had this shape before the
import count did: M23 made that a property of a tree (39 / 49 / 51 / 55) rather than of "the
module", and this is the same correction one column over.

| overlay stack | exports | WASI imports | `random_get` |
|---|---|---|---|
| M12 (one overlay) | 39 | 11 | absent |
| M13 | 49 | 11 | absent |
| M23 (twelve overlays) | 51 | 11 | absent |
| **M27 (thirteen overlays)** | **55** | **12** | **present, and called once** |

The cause is M27's own patch. Exporting `avm_grumpkin_mul` / `avm_grumpkin_add` makes
`bb::numeric::RandomEngine` reachable, and its `get_random_uint{64,128,256}()` are **virtual**, so
the call sites are `call_indirect` through a vtable and `--gc-sections` cannot prove them dead
however unreachable they are in practice:

```
wasi_snapshot_preview1.random_get  <-  __wasi_random_get  <-  __getentropy
                                   <-  RandomEngine::get_random_uint{64,128,256}()
```

`verify_avm_wasm_import_surface` asserts `random_get`'s absence **by name** and is right to: it
measures M12's artefact, which does not import it. Nothing here repoints that check — doing so
would move a number the check does not re-derive — so the two statements are scoped instead. The
full account, with the four-point counter reading that also killed a comment claiming the import was
never *called*, is `DRIFT.md` **D21**, `BROWSER-PACKAGING.md` §4 and `browser/src/wasi.ts`'s header.

### The eleven are a consequence of the link options, not only of the code

This is the check's most useful result, and it took **two** corrections to get right.

The first version of the assertion said "pruning changes exports, not imports". Measured, that is
false: **the `--export-dynamic` control imports fifteen**, adding `fd_fdstat_set_flags`, `path_open`
and `poll_oneoff`.

The second version credited `--gc-sections` with removing them. Measured, that is false too, and
the linker says so itself — `wasm-ld --help` reads
`--gc-sections  Enable garbage collection of unused sections (defualt)`, upstream LLVM's own typo
included, and the check matches both spellings because a needle written from memory of what that
line ought to say is the same mistake as any other prefix match. **The collector is on in
both modules.** Omitting the flag from a link line changes nothing. What that control actually
varies is `--export-dynamic`, which turns every `visibility("default")` symbol in the closure into a
GC **root** and therefore *retains* the code that pulls those three WASI functions in.

So there are two options and they need two controls, one each:

| module | the one thing it changes | WASI imports | raw | gzipped |
|---|---|---|---|---|
| **`avm.wasm`** | — | **11** | 1,568,960 | 351,193 |
| `avm-unpruned.wasm` | `--export-dynamic` | 14¹ | 1,920,653 | 420,613 |
| `avm-nogc.wasm` | `-Wl,--no-gc-sections` | 45 | 2,721,990 | 620,254 |

The sizes are those of the published module `ce867cfb…` (sha256
`ce867cfb8d6439dae8805dfaf027bdf841a4a3b4921418f255e9013fc307f123`, the v6 tree `677e5417` with the
L1-to-L2 overlay), measured in three independent cold builds that agree byte for byte, the third
of which (2026-12-20, from runtime `8c096aa3`) also built both controls and re-measured every row of
this table. ¹ Fourteen WASI functions, fifteen imports in all with `env.memory`: the reactor's eleven
plus `fd_fdstat_set_flags`, `path_open` and `poll_oneoff`, which is what "imports fifteen" below
counts. An earlier version of this table put the total in the WASI column.

The collector is worth far more than the export list, on both axes, and neither number could be
read off a single control. `path_open` and `poll_oneoff` — exactly what "no filesystem, no polling"
is a claim about — are imported by **both** controls, which makes their absence from `avm.wasm` a
discrimination rather than an observation.

`-Wl,--gc-sections` on the reactor's own link line is therefore **a restatement of the default, not
a switch that turns something on** — barretenberg passes it nowhere else in `barretenberg/cpp`, and
the anchor has no other occurrence of it. It is kept deliberately: a toolchain whose default changed
would silently cost 1,153,030 bytes and thirty-four WASI imports, and the flag is what says the
build did not mean to rely on a default. What it is not is the thing that produced the difference
the `--export-dynamic` control measures.

M7's "18 functions plus one memory, 19 in total" is a **different artefact**, and both numbers are
right. `vm2_sim_tests` is a WASI *command*: it carries gtest's own `main`, argv and environ
handling, file output and an exit path, and a command pulls more of wasi-libc than a reactor with no
`main` needs. The check builds **both** modules from the same tree and asserts both surfaces, so the
difference is measured here rather than reconciled in prose. The reactor imports nothing the command
does not.

## The export surface: thirty-nine, of which thirty-seven are written out in the link line

> **THE COUNT IS A PROPERTY OF A TREE, NOT OF THIS DOCUMENT.** Thirty-nine is M12's module. M13's
> overlay adds `avm_contract_db_register_class` and `avm_contract_db_register_instance` and eight
> more, making **forty-nine**; M23's overlay adds two more, making **fifty-one**. Each is a
> separate artefact measured separately, exactly as M13 did for its tenth overlay, and an export
> appearing is as much a finding as one disappearing. See "The archive, added in M23" below.


`--export-dynamic` is deliberately **not** passed. Each name below is given to the linker as
`-Wl,--export=` and is therefore also a `--gc-sections` root; the two options together are what
"exports pruned" means here — the reachable set is exactly what these names reach.

| group | exports |
|---|---|
| toolchain | `_initialize`, `memory` |
| linear memory | `avm_alloc`, `avm_free`, `avm_result_ptr`, `avm_result_len` |
| version | `avm_abi_version` |
| simulate | `avm_simulate`, `avm_simulate_with_hinted_dbs` |
| step stream | `avm_steps_count`, `avm_steps_batch` |
| contract DB lifecycle | `avm_contract_db_create`, `avm_contract_db_destroy` |
| **`ContractDBInterface`, the eight methods** | `avm_contract_db_get_contract_instance`, `avm_contract_db_get_contract_class`, `avm_contract_db_get_bytecode_commitment`, `avm_contract_db_get_debug_function_name`, `avm_contract_db_add_contracts`, `avm_contract_db_create_checkpoint`, `avm_contract_db_commit_checkpoint`, `avm_contract_db_revert_checkpoint` |
| contract DB population | `avm_contract_db_register_class`, `avm_contract_db_register_instance` |
| merkle DB lifecycle | `avm_merkle_db_create`, `avm_merkle_db_destroy` |
| **`LowLevelMerkleDBInterface`, the fourteen methods** | `avm_merkle_db_get_tree_roots`, `avm_merkle_db_get_sibling_path`, `avm_merkle_db_get_low_indexed_leaf`, `avm_merkle_db_get_leaf_value`, `avm_merkle_db_get_leaf_preimage_public_data_tree`, `avm_merkle_db_get_leaf_preimage_nullifier_tree`, `avm_merkle_db_insert_indexed_leaves_public_data_tree`, `avm_merkle_db_insert_indexed_leaves_nullifier_tree`, `avm_merkle_db_append_leaves`, `avm_merkle_db_pad_tree`, `avm_merkle_db_create_checkpoint`, `avm_merkle_db_commit_checkpoint`, `avm_merkle_db_revert_checkpoint`, `avm_merkle_db_get_checkpoint_id` |

**`HighLevelMerkleDBInterface` is not exposed**, and its absence is asserted by naming methods
rather than by counting exports — the fifteen of its nineteen that do not share a name with a
`LowLevelMerkleDBInterface` method. The other four are `create_checkpoint`, `commit_checkpoint`,
`revert_checkpoint` and `get_checkpoint_id`, which both interfaces declare and which are exported
for the low-level one; naming those as forbidden would have made the check contradict itself. It is internal to vm2: `simulate_fast_internal`
builds a `PureMerkleDB` itself, exactly as it wraps whatever raw contract DB it is handed in
`PureContractDB`. Both facts are read out of the fork at the anchor on every run.

### The archive, added in M23 — and it is TWO exports, not one

**`REACTOR-ABI.md` mentioned the archive zero times until M23, and that is how the decision got
lost.** M14 decided to extend `world_state_reference` with the archive tree (RI-53), prepared the
patch, and put "whether the reactor should export archive operations at all" in its own /Out of
scope/ as **M15's boundary decision**. M15 never took it. M22 then needed it to seal a block,
measured four ways that it was not carried, and refused rather than inventing a `lastArchive`. So
the decision sat unowned across three milestones while the document that describes this boundary
did not name the subject. It is named now.

| group | exports |
|---|---|
| **the archive (M23's overlay)** | `avm_merkle_db_update_archive`, `avm_merkle_db_get_archive_snapshot` |

* `avm_merkle_db_update_archive(handle, args, len)` — args: msgpack `[TreeSnapshots, FF]`, the
  block's four-tree state reference and its header hash. No result. It refuses, with
  `WorldState::update_archive`'s own message *"Can't update archive tree: Block state does not
  match world state"*, when the state reference is not the world state's current one.
* `avm_merkle_db_get_archive_snapshot(handle)` — result: msgpack `AppendOnlyTreeSnapshot`.

**Why two and not one.** M22's Outstanding Tasks priced the remaining work at "one reactor
export". Appending is half of it: the next header's `lastArchive` is a **read** of the archive, so
a module that can only append gives a caller no way to anchor block N+1 against block N — and the
read is where `makeTXEBlockHeader` actually stopped, at `getTreeInfo(ARCHIVE)`, not at
`updateArchive`.

**Neither is on `LowLevelMerkleDBInterface`, and the fourteen stay fourteen.** The AVM never reads
the archive: `MerkleTreeId::ARCHIVE` appears in `vm2/` only in a tree-name switch, and the AVM's
own column-serialised `TreeSnapshots` carries four trees. So both are non-virtual methods on the
vm2 *adapter* (`bb::avm2::simulation::MemoryMerkleDB`) rather than additions to the interface, and
every count pinned against that interface is untouched.

**Why the argument is `TreeSnapshots` and not `world_state::TreeRoots`.** `TreeSnapshots` is
declared with `MSGPACK_CAMEL_CASE_FIELDS` and already crosses this boundary — it is what
`avm_merkle_db_get_tree_roots` returns. `world_state::TreeRoots` has no msgpack declaration at all.
The `TreeRoots` the adapter builds from the argument leaves its archive field at the default and
never reads it: `state_reference_equals` compares the four StateReference trees and ignores the
fifth, which is why M14 wrote it.

**One thing that does NOT move.** M14's patch adds a fifth member to `world_state::TreeRoots`, and
M22's Outstanding Tasks expected that to ripple. It does not: `avm_merkle_db_get_tree_roots` packs
the vm2 adapter's `TreeSnapshots`, which has four members and is a different type, so the msgpack
keys crossing this boundary are still exactly `l1ToL2MessageTree`, `noteHashTree`, `nullifierTree`
and `publicDataTree`.

### Why the host interfaces are exports and not imports

A host-**implemented** `ContractDBInterface` would be an imported callback, and the deliverable's own
"no oracle or foreign-call surface at all" would then be false of this artefact. So the two
interfaces are exposed as exports over implementations resident in the module. The
host-implemented, imported-callback shape is M15's *chatty* arm; nothing here forecloses it.

**Corrected by M15**, because a document that promises a measurement somebody else will make is a
document that drifts: M15 did **not** measure the imported-callback shape. It measured the two
entry points below and the twenty-two exported interface methods, found the crossing count to be
18–22 per transaction and a crossing to cost 19 ns, and decided on the payload instead. The
imported-callback arm is **prepared and not measured** — `verification/m15/avm_chatty_dbs.{hpp,cpp}`,
written against upstream's own `WsdbIpcMerkleDB`. See `BOUNDARY-SHAPE.md`.

### The raw contract DB was provisional here, and M13 has since answered it

In **this** artefact — the nine-patch M12 tree these numbers are measured from — the raw
`ContractDBInterface` is `TestContractDB` from `vm2/testing/`. `PureContractDB` is a decorator over
a raw one, and `get_debug_function_name` returns `nullopt` in `TestContractDB`, which the check
asserts rather than papers over. The module names the raw store in one place so the decision was a
one-line change.

**M13 made it, and two things this section used to say were wrong.** The enumeration found **eight**
implementations of `ContractDBInterface` upstream, not the three the question was framed around —
including `FuzzerContractDB` under `avm_fuzzer/`, a barretenberg subdirectory rather than anything
under `vm2/`. And upstream's shippable raw one is **not** the native `cdb` module: `cdb` is a
*transport adapter*, `CdbIpcContractDB` translating eight method calls into IPC, and on the far side
`yarn-project/simulator/src/public/cdb_ipc_server.ts` serves all eight out of the **TypeScript**
`PublicContractsDB`. So the shape upstream ships is store in TypeScript, adapter in C++, and the
wasm analogue of it is M15's *chatty* arm rather than anything C++ resident.

The answer taken is `simulation::MemoryContractDB` under `vm2/simulation/standalone/`, beside the
decorator that had never had a raw store to decorate, with a `CheckpointCoordinator` owning both
checkpoint stacks. That tree is **not** this one: it carries a tenth overlay and exports forty-nine
names rather than thirty-nine, and it is measured in
[`CONTRACT-DB.md`](CONTRACT-DB.md) and reproduced by `just verify-m13`. The identity above is held
to thirty-nine for **this** artefact on purpose — an export appearing is as much a finding as one
disappearing — so the two trees are built and checked separately rather than reconciled in prose.

## The host ABI is upstream's msgpack TYPES — and NOT upstream's generated IPC schemas

*(The heading used to end at "schemas", which is the sentence the subsection below retires.
A heading is what a scanning reader takes away, so the correction belongs in it and not only
37 lines further down: measured field for field, upstream's own generated wsdb and
bb-avm-sim schemas and this reactor's exports agree on eleven declared pairs and DIFFER on
seven — `DRIFT.md` D26.)*

Enumerated **by execution**: `avm_msgpack_coverage` builds a populated instance of every crossed
type, packs it, unpacks it, re-packs it and compares the **bytes**, and requires a copy with one
field changed to encode differently. A type with no schema does not fail there — it fails to
*compile*, which is the point of asking the question in C++ rather than by grepping for a macro.

The comparison is on re-packed bytes rather than `operator==` because several crossed types declare
no `operator==` at all — `SequentialInsertionResult` is the first — so an equality-based check would
have silently narrowed the enumeration to the types that happen to have one.

**42 types, 0 failures, identical on x86-64 and on wasm32-wasip1 down to every encoded byte count.**

| origin | count | what it means |
|---|---|---|
| `origin=upstream` | 33 | declared in a file no overlay of ours touches, and read out of the fork at the anchor to prove it |
| `origin=msgpack-adaptor` | 7 | msgpack-c's own `std::tuple`, `std::optional` and `std::vector` adaptors over types already covered. Not a schema; an encoding msgpack provides |
| `origin=prepared-patch` | 1 | `ExecutionStep`, added by the prepared per-instruction observation hook — an upstream contribution, not an overlay |
| `origin=ours` | 1 | `AvmReactorError` |

The upstream schemas cover, among others: `AvmFastSimulationInputs`, `AvmProvingInputs`,
`PublicInputs`, `ExecutionHints`, `TxSimulationResult`, `PublicSimulatorConfig`, `Tx`,
`PublicTxEffect`, `CallStackMetadata`, `ContractInstance`, `ContractClass`,
`ContractClassWithCommitment`, `PublicKeys`, `ContractDeploymentData`, `GlobalVariables`,
`TreeSnapshots`, `AppendOnlyTreeSnapshot`, `GasSettings`, `GasUsed`, `ProtocolContracts`,
`DebugLog`, `IndexedLeaf<NullifierLeafValue>`, `IndexedLeaf<PublicDataLeafValue>`,
`LeafUpdateWitnessData`, `SequentialInsertionResult`, `GetLowIndexedLeafResponse`,
`WorldStateRevision`, and the enums `MerkleTreeId`, `RevertCode` and `CoarseTransactionPhase`.

**The step stream needed nothing of ours.** `ExecutionStep` is already
`MSGPACK_CAMEL_CASE_FIELDS(context_id, contract_address, pc, opcode, gas_used)` and
`TxSimulationResult` already carries `std::optional<std::vector<ExecutionStep>> execution_steps` —
both added by the prepared observation-hook contribution rather than by us.

### …AND "UPSTREAM'S SCHEMAS" IS TRUE OF THE TYPES AND NOT OF UPSTREAM'S GENERATED IPC SCHEMAS

**M37 made the comparison this section's sentence had been standing in for, and the answer is no.**
The paragraph above is about upstream's C++ *declarations* — 33 of the 42 crossed types are declared
in files no overlay of ours touches, established by execution. What it does **not** say, and what
`DRIFT.md` D20's account of upstream's move to a msgpack IPC boundary made it easy to read as saying,
is that upstream's **generated** IPC schemas describe the same fields.

`ipc-codegen` generates the `aztec-wsdb` and `bb-avm-sim` services from two files —
`barretenberg/cpp/src/barretenberg/wsdb/wsdb_schema.jsonc` and
`barretenberg/cpp/src/barretenberg/avm/avm_schema.json`. Compared against the C++ types this
module's exports pack and unpack, both read out of the fork's object store at `anchors.cpp`, over
eighteen declared pairs: **eleven agree — with identical field ORDER, not merely equal sets — and
seven differ.**

| kind | pairs | what differs |
|---|---|---|
| a spelling upstream disagrees with itself about | `SequentialInsertionResult{Nullifier,PublicData}` | the schema says `lowLeafWitnessData` / `insertionWitnessData`; upstream's own struct uses `SERIALIZATION_FIELDS`, which emits `low_leaf_witness_data` / `insertion_witness_data` |
| a name, not only a case | `FindLowLeaf`'s response | `alreadyPresent` against `GetLowIndexedLeafResponse::is_already_present` — the `is_` prefix is dropped too, so no case transform reconciles them |
| a shape | `GetTreeInfo`, `GetStateReference` | upstream's IPC models the trees as a list keyed by id (`[treeId, root, size, depth]`, `TreeStateReference[]`); the AVM models them as a record (`AppendOnlyTreeSnapshot` `[root, nextAvailableLeafIndex]`, one `TreeSnapshots` with four named members) |
| an opaque payload | `Simulate`, `SimulateWithHints` | `avm_schema.json` is twenty-four lines; both commands take `{inputs: "bytes"}` and return `{result: "bytes"}`, so the schema declares **no AVM field at all**, while the two entry points below take `AvmFastSimulationInputs` and `AvmProvingInputs` |

The eleven that agree are every leaf type (`NullifierLeafValue`, `PublicDataLeafValue`,
`IndexedLeaf<…>` in both instantiations, `LeafUpdateWitnessData<…>` in both, `SiblingPathAndIndex`),
the revision envelope (`WorldStateRevision`), and the error envelope `[message]` — the last against
**both** services' schemas and against upstream's own `bb::bbapi::ErrorResponse`, which is the
control saying that agreement is about a shape rather than about our copy.

So: our reactor's types **are** upstream's, and upstream's own generated IPC description of a subset
of them is a second, independently-written spelling that disagrees in seven places. "Two transports
over one schema" is true of the transport and false of the declaration. Re-derived on every run by
`verify_msgpack_schemas_match_field_for_field`, which pins the agreeing and differing sets by NAME
rather than as totals, with a fabricated field planted on the schema side of an agreeing pair as the
negative control. `DRIFT.md` **D26** carries the full account.

### The one type that is ours, and why

`AvmReactorError { std::string message; SERIALIZATION_FIELDS(message); }`.

Upstream **has** an error envelope: `bb::bbapi::ErrorResponse` in `bbapi/bbapi_shared.hpp`, with the
same single `message` field and the same `SERIALIZATION_FIELDS`. It is not usable here, and the
reason is a fact about upstream's build graph rather than a preference:

- the `bbapi` module's own line is
  `barretenberg_module(bbapi common chonk dsl crypto_poseidon2 crypto_pedersen_commitment crypto_pedersen_hash crypto_blake2s crypto_aes128 crypto_schnorr crypto_ecdsa ecc srs)`
  — `chonk`, `dsl`, `ecc` and `srs` are the proving stack this artefact exists to exclude, and `srs`
  is on M6's own forbidden list;
- the header does not stand alone: it names `ChonkStepProcessor` and `acir_format::AcirFormat`.

Ours is shaped identically, so a host decoder written for upstream's `ErrorResponse` decodes it
unchanged and deleting ours in favour of upstream's is a one-line change if `bbapi` is ever split.
Both halves of that reason are re-derived from the fork at the anchor on every run.

### The calling convention

Every call that produces bytes leaves them in a module-owned buffer and returns a status; the host
then reads `avm_result_ptr()` / `avm_result_len()` and copies them out before the next call. One
buffer, reused, owned by the module: returning a freshly allocated pointer the host must free makes
every error path a leak.

| status | meaning |
|---|---|
| 0 | success; the result buffer holds the msgpack result, or is empty for a void method |
| 1 | a `std::exception` escaped — including an input that is not decodable. The buffer holds an `AvmReactorError` |
| 2 | a non-`std::exception` escaped |
| 3 | no such DB handle |

**A revert is not an error.** It comes back as status 0 with a `TxSimulationResult` whose
`revertCode` is non-zero. A C++ exception is never allowed to unwind out of an export — it would
trap the instance, and a trapped instance and a reverted transaction are different things. M17
enforces that distinction on the host side; this is its C++ half.

Method arguments that are more than one value are packed as a msgpack **array** of types already
covered — msgpack-c's own `std::tuple` adaptor. That is an encoding msgpack provides, not a schema
we declared, and it is enumerated as such.

## The two entry points, both built and measured

| | `avm_simulate` | `avm_simulate_with_hinted_dbs` |
|---|---|---|
| input | `AvmFastSimulationInputs` | `AvmProvingInputs` |
| DBs | host-named resident handles | none; everything is in the hints |
| public inputs / tree roots | yes, when the config asks | **no** |
| statistics | yes, when the config asks | **no** |
| input size, `add` | 1,951 bytes | 186,712 bytes |
| input size, `burn` | 1,951 bytes | 187,651 bytes |
| input size, `storage` (the largest) | 1,951 bytes | 191,807 bytes |

The hinted path collects neither public inputs nor statistics because upstream's own
`AvmSimAPI::simulate_with_hinted_dbs` constructs `const PublicSimulatorConfig config = {}` for it
(`vm2/avm_sim_api.cpp`). That is asserted, not worked around. On the fields it does produce — revert
code, all four gas dimensions, the transaction fee, the nullifier and data-write counts — it agrees
with the driver and with the resident path exactly, for all seven corpus programs.

The choice between them is **M15's**, and this milestone records the two measurements it will need
rather than making it. **M15 made it: resident.** Not on the crossing count, which turned out to be
18–22 per transaction at 19 ns each, but on the payload — the hinted arm's 186,712–191,807 bytes
against 1,951 — and on the host having no way to hold the trees. `BOUNDARY-SHAPE.md` carries the
numbers and the rejected shape's.

## The step stream

`TxSimulationResult.execution_steps` already carries the whole stream, so a host that decodes the
result has all 38,903 of `burn`'s records after **one** call and **zero** further crossings. That is
the strongest form of the deliverable's "one call per batch" and it is upstream's own field.

`avm_steps_batch(from, count)` exists for the host that does not want to decode the whole result, or
that wants to stream records into a trace writer as it goes (M24, M25). Drained at batch size *B* it
costs exactly `ceil(38903 / B)` crossings, asserted at four batch sizes:

| batch | crossings |
|---|---|
| 1 | 38,903 |
| 512 | 76 |
| 4,096 | 10 |
| 65,536 | 1 |

The window is **clamped by subtraction, not by addition**: `size_t` is 32 bits on `wasm32` and
`count` is a `uint32` the *host* chooses, so `begin + count` wraps for a count near `2^32 - begin`
and a wrapped `end` below `begin` would construct a vector from a reversed range — undefined
behaviour reachable straight from the boundary, which `guarded()` cannot catch because it is not an
exception. Reading past the end returns an empty batch, and `count = 2^32 - 1` returns the whole
remaining window from wherever it starts; both are asserted.

There is deliberately **no per-step export**. Measuring the rejected shape does not need one:
`avm_steps_batch(i, 1)` *is* one crossing per record, through the same export, so the comparison is
between two call patterns and not between two APIs, and the encode/decode work is identical on both
sides.

**Per-event crossings are rejected on measurement.** Three interleaved repetitions of each arm, the
minimum of each taken, on an idle machine — the check exits 3, a code of its own, if the machine is
busy, and on this run it waited 15 s for the load average to come down before it would measure.

| session | arm | rep 0 | rep 1 | rep 2 | minimum |
|---|---|---|---|---|---|
| 1 | batched, B = 4,096 | 88,933 us | 84,570 us | 97,411 us | **84,570 us** |
| 1 | per event, B = 1 | 114,395 us | 109,869 us | 109,724 us | **109,724 us** |
| 2 | batched, B = 4,096 | 86,807 us | 84,844 us | 98,187 us | **84,844 us** |
| 2 | per event, B = 1 | 113,636 us | 108,553 us | 109,896 us | **108,553 us** |
| 3 | batched, B = 4,096 | 90,997 us | 84,851 us | 98,089 us | **84,851 us** |
| 3 | per event, B = 1 | 111,477 us | 109,567 us | 112,393 us | **109,567 us** |

Per-event costs **1.29x**, **1.27x** and **1.29x** the batched arm across three sessions, over
**38,893 extra crossings**, which puts the marginal cost of one boundary crossing at **646 ns**,
**609 ns** and **635 ns** respectively. Three sessions are quoted rather than one because that is
the spread this measurement has on this host; the check asserts the ordering and the crossing-count
identities, not a particular ratio.

The ratio is not larger than it is, and the reason is worth stating rather than hiding: **both arms
encode and decode all 38,903 records**, and that work dominates. What the difference isolates is the
crossing itself. So the number to carry into M15 is the 600-650 ns per crossing, not the 1.3x — a
transaction that crosses the boundary per storage read pays that per read, and a shape that crosses
once per transaction pays it once.

**M15 re-measured the crossing on its own and got 19 ns**, and the two numbers are not in conflict:
this one is a crossing that carries a batch of records and re-encodes them, M15's is
`avm_abi_version()` returning a constant. The 600-650 ns is what a crossing costs *here*, with this
payload; the 19 ns is what a crossing costs with none. M15 needed the second, because what it was
pricing was the per-DB-operation overhead of a shape, not the cost of draining a step stream.

Only `x86_64-linux` was exercised, as in M6 through M9.

All 38,903 records are compared **per record** against the native driver's own `steps` transcript —
context id, pc, opcode, cumulative L2 and DA gas, contract address — and the comparator is shown to
find a single altered record, so a zero is a measurement rather than an absence.

## Size

Measured, stripped, with the observation hook compiled in, on the published module `ce867cfb…`
(see the import table above for the builds it was measured in); every row, the linker's unstripped
output and `barretenberg.wasm` included, is from the third of them:

| artefact | raw | gzipped |
|---|---|---|
| **`avm.wasm`** | **1,568,960** | **351,193** |
| `avm-unpruned.wasm` (control 1: `--export-dynamic`) | 1,920,653 | 420,613 |
| `avm-nogc.wasm` (control 2: `-Wl,--no-gc-sections`) | 2,721,990 | 620,254 |
| `avm-reactor-debug.wasm` (the linker's output, unstripped) | 10,004,857 | — |
| `barretenberg.wasm` from the same tree and toolchain | 19,152,172 | ~4,201,713 |

**The budget: 1800000 raw and 400000 gzipped.**

It is deliberately not the measurement — a budget equal to the measurement fails on any change at
all and therefore gets raised rather than read — and it is deliberately not a round number pulled
out of the air. It is chosen so that **both controls fail it**, on both axes. A budget the controls
pass is a budget that would not notice either link option going away.

`avm.wasm.gz` is 11.9 times smaller than `barretenberg.wasm.gz` from the same tree (measured
ratio 119/10). The milestone's
comparison figure of 2.93 MiB gzipped is for `barretenberg-threads.wasm`, a preset this tree does
not configure; what is measured above is the single-threaded `barretenberg.wasm` from the `wasm-avm`
preset.

**That figure is quoted with a `~` because `barretenberg.wasm` is not byte-reproducible.** Measured
on the M12 tree: two builds of the same tree with the same toolchain, in two different work directories, produce a
`barretenberg.wasm` of the same size (18,017,075) that differs in **64 bytes**, which gzip turns
into 4,046,715 and 4,046,721 in two different work directories. `avm.wasm` itself **is** byte-identical across those same two
builds, so this is a property of the comparison artefact and not of the module under test. An
earlier version of `verify_avm_wasm_size_budget` required this page to carry the gzipped figure
verbatim and therefore failed on a correct build from a clean work directory; it is asserted with a
1% tolerance instead.

### The milestone's size figure was stale and is corrected

The deliverable states "1,259,737 bytes raw and 272,661 gzipped". That figure predates this
artefact. It was taken from the vm2-wasm spike's reactor, which had no msgpack host ABI, no
resident-DB export surface and no `testing/` translation units in its link closure. The measured
figures above replace it.

### Each of the four size measures is measured separately

- **`-Oz`** — read off every one of barretenberg's own compile commands in the wasm build's compile
  database, including the reactor's own four entries (`avm_reactor.cpp` is compiled three times, once
  for the module and once for each control, plus `avm_msgpack_coverage.cpp`), with `-O2` asserted
  absent.
- **pruned exports** — the difference between `avm.wasm` and `avm-unpruned.wasm`, which adds
  `--export-dynamic` and nothing else: 351,693 bytes raw and 69,420 gzipped, **2,077 exports down to
  39, and three WASI imports** (`fd_fdstat_set_flags`, `path_open`, `poll_oneoff`).
- **`--gc-sections`** — the difference between `avm.wasm` and `avm-nogc.wasm`, which adds
  `-Wl,--no-gc-sections` and nothing else: 1,153,030 bytes raw and 269,061 gzipped, and **45 WASI
  imports down to 11** with the export list unchanged at 39. It needs its own control because
  wasm-ld collects by default.
- **symbols stripped** — the difference between `avm.wasm` and the linker's own output: 8,424,685
  bytes.

`avm.wasm.gz` is produced by the build with `gzip -9 -n`, and the check re-runs that and requires
byte-identical output, so the gzipped figure is not a property of whichever gzip a script found.

## Two modules, deliberately: `vm2_sim` is not added to `BARRETENBERG_TARGET_OBJECTS`

`barretenberg.wasm` is assembled from `BARRETENBERG_TARGET_OBJECTS` in
`barretenberg/cpp/src/CMakeLists.txt`. Adding `vm2_sim_objects` to that list would give one module
instead of two — and would couple public execution to a `barretenberg.wasm.gz`-sized download that a
public-only page currently avoids entirely, an eleven-fold cost for nothing it needs. The decision is
to ship two modules. `verify_avm_wasm_size_budget` asserts that `vm2_sim` is absent from that list
both in the fork at the anchor and after M12's overlay, so the decision cannot be reversed silently.

## The transcript agreement

The native `avm_differential` — x86-64, one process, `PublicTxSimulationTester` driving `AvmSimAPI`
directly in C++ — against `avm.wasm` on V8 driven from JavaScript across the msgpack boundary. 147
result lines for the seven corpus programs, of which 56 are tree roots and sizes. **Zero
mismatches.**

This is not "the wasm build agrees with the native build" — that is M8's number and M8's coverage
statement. It is "the ABI does not lose or alter anything on the way through", across a different
target, a different language and a serialisation round trip.

The comparison is directional and the exceptions are enumerated rather than filtered: the driver
emits `.beforeDeploy`, `.afterDeploy` and `.afterSimulate` lines, which are the *tester's* own DB —
a C++ harness object with no counterpart on the reactor's ABI — and a `.bytes` line per program,
which is the bytecode length rather than a result field.

The seeding the host replays into the resident DBs is **read back out of the tester's own trees** at
the index the values landed at, not re-derived from `DOM_SEP__*` constants and a fee-payer balance
restated downstream. `fund_fee_payer` is private on the tester precisely because it is upstream's
business, and a constant restated downstream is a constant that can drift away from upstream's
silently.

## Coverage, stated so no number here can be quoted as another milestone's

The transcript half is the **same seven hand-assembled corpus programs** M8 compares, driven this
time through the reactor's msgpack ABI from JavaScript. That is an integration check across a
boundary. Breadth is M7's 391 upstream tests; semantics is M19's 77-comparison oracle; the
per-record step agreement is M9's 39,086 across eight programs, of which this milestone re-checks
`burn`'s 38,903 across the boundary.

## CI

`.github/workflows/avm-wasm.yml` carries a third job, `avm-reactor`, running `just verify-m12`.

**It has run in CI.** The `avm-reactor` job first passed in run 34152022353 (2026-09-07, job
101836102306), once the CI token blocker recorded in `avm-wasm.yml` was resolved, and every job in
that workflow passed together in run 43170349830 (2026-11-12). Measured from the GitHub API on
2026-11-26. The check asserts that the job exists, is wired and names this check; the newest result
is GitHub's to report.
