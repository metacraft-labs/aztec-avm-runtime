# Provenance: `avm-wasm-ce867cfb`

The AVM reactor module `avm.wasm` with the L1-to-L2 message overlay. This file is the
human-readable record of what it is and how it was reproduced. It is attached to the
release `avm-wasm-ce867cfb`, and its machine-readable twin is
[`avm-wasm-ce867cfb.json`](avm-wasm-ce867cfb.json), which
`verification/test_release_manifest_matches_pins.py` holds to `pins.json`.

## The files

| File | sha256 | Bytes |
| --- | --- | --- |
| `avm.wasm` | `ce867cfb8d6439dae8805dfaf027bdf841a4a3b4921418f255e9013fc307f123` | 1,568,960 |
| `avm.wasm.gz` (`gzip -9 -n avm.wasm`) | `b58413c95b8f3a4e736b0314e6861fe951abb8c19f150150bc9f6f00192f5a02` | 351,193 |

Nix SRI hash of `avm.wasm` (`nix hash file --type sha256 --sri`):
`sha256-zoZ8+41kOdrogF368Ce9+EGko7SSFBjyVekBP8MH8SM=`.

`avm.wasm.gz` is derived: `gzip -9 -n` writes no name and no timestamp, so it is a
function of `avm.wasm` alone and anyone can recompute it.

## What builds it

The release is cut at runtime commit `8c096aa39329959bbf5e9e9e755e345ea8494833`. Its
`pins.json` anchor `anchors.cpp_v6_publish` names every input; the anchor's canonical
digest (`sha256` of `json.dumps(anchor, sort_keys=True, separators=(',', ':'),
ensure_ascii=False)`) is
`9ea122d3bfbd65f8271c1ae922224080d501f61d85fc6dec209b0310676075e9`.

| Input | Value |
| --- | --- |
| Upstream base | `AztecProtocol/aztec-packages` `0219f11d8133970df3974fe5ae65e006bf8c193a` (tag v6.0.0) |
| Build toolchain | `metacraft-labs/aztec-packages` `68e3265edec08567f358c0cf1469af44dc782d05` (its flake: wasi-sdk 33, cmake, clang) |
| Patch source for the first five | `anchors.cpp_v6_publish.patch_source`, commit `a7607eb1ddb88c73282fb05b1c7ed79f0a1102f9` |
| Patched tree | `677e54172e0dad7675e0cd0f9681551e0588309e` (`HEAD^{tree}` after the twelve patches below) |
| Build | `verification/lib_m12_reactor.sh`: `m12_tree`, then `m12_build_wasm` (preset `wasm-avm`, build dir `build-wasm-avm`) |

The twelve patches, applied in this order, each pinned by sha256:

| # | Patch | sha256 |
| --- | --- | --- |
| 1 | `upstream-bugs/aztec-merkle-tree-lmdb-split/0001-…` | `bfd037ec86aa28811ad4a6649472e093643541781987a0d34a9c1983ce163d96` |
| 2 | `upstream-bugs/aztec-wasi-sdk-33/0001-…` | `d755f6da0d1b3c15488ff2c05ea2a1e50af86b359c222a90b5e2e46c0b9628f4` |
| 3 | `upstream-bugs/aztec-bytecode-size-shift-32bit/0001-…` | `421287487bbf5492f0e1c0356fa0b0e4570d8db810bb1b51eb0b0e6005d11d19` |
| 4 | `upstream-bugs/aztec-avm-wasm-cmake/0001-…` | `c21f25531872db40930e9369a60ccaafc7d0db073e1bb0c8efda66a3b9ac01db` |
| 5 | `upstream-bugs/aztec-execution-observer-hook/0001-…` | `01f441b79e8721f7513e0d2bc3307a8a65c3e65050a61bc1d47de57258d8154d` |
| 6 | `verification/m7/0001-…` | `4475d39c080ef27df4e89abaffb4ec989bca19d2a55f1617381a9671beb63986` |
| 7 | `verification/m8/0001-…` | `e1fb5bb78c899fec9c763db4aae10e0b64348805b951cebb8da35a1fef74016f` |
| 8 | `verification/m9/0001-…` | `321a1ff6e8000a5f4cde650e18edca86b7730b6e371365ebe596598e94898265` |
| 9 | `verification/m12/0001-…` | `8c17b50f544ced31ace8d57baf9d1e002e8cb87cd032d2f8fea8fce62a943631` |
| 10 | `verification/l7-v6/0001-…` | `e3b569bcb5f1832094cc0b94bbf5738976a8d8dc49fd897151d7e337c2a6be63` |
| 11 | `verification/l7-v6/0002-…` | `74628359ed639eca2172231363586c72034316484738b57c9a0265f2bc4bc5d9` |
| 12 | `verification/l7-v6/0003-…` | `9c91fdad716b429c4b7d4e402c3115b529ca5d10ce23013e6479ade1b7af0c90` |

Full file names are in `pins.json`. Patches 10–12 are the L1-to-L2 overlay, ours and not
filed upstream (`CARRY-LEDGER.md`).

## Three reproductions

Each was a cold build: compiler cache disabled and empty, a fresh build directory, the
tree prepared from the pinned inputs and checked against `677e5417` before building. All
three produced the same `avm.wasm`, byte for byte.

| Build | Date | Independence | Module sha256 | Also verified |
| --- | --- | --- | --- | --- |
| A | 2026-12-19 | the first build | `ce867cfb…f123` | the anchor check (every patch digest and both tree hashes, with three negative controls); the L1-to-L2 simulation tests green (10 passed); the red arm (the tree through patch 11) fails exactly the two hint-path tests; the module checks of verify-m17, size and memory included |
| B | 2026-12-20 | a second machine; fresh clones of every input; nothing copied from A | `ce867cfb…f123` | the patched tree recomputed; the toolchain checkout clean and at its pinned commit before and after; 41 exports, 12 imports, 11 of them WASI; the L1-to-L2 simulation tests green (10 passed) |
| C | 2026-12-20 | a third machine; the toolchain fetched there at its pinned commit; the runtime and the patch files shipped to it and checked against pinned sha256s before use; nothing copied from A or B | `ce867cfb…f123` | the patched tree is `677e5417` with exactly twelve patches on the base; the module's import surface, host ABI and reactor checks of verify-m12; L7's R1 and R2 on the native reactor built from the same tree, 3 of 3, and on this `avm.wasm`, 3 of 3; the mutation that records the message hash as 0 turns all three red |

Build C ran at runtime commit `9d0e0c8fadd45964e98cbb716579001ee2257f4f`, whose
`pins.json`, overlay patches and `verification/lib_m12_reactor.sh` are identical to
`8c096aa3`'s. Its run also reported one size-budget figure out of date (the proving
stack's gzipped size); that figure was re-measured and re-recorded afterwards, and it
does not concern `avm.wasm`.

## Checking it yourself

```sh
sha256sum avm.wasm avm.wasm.gz              # the two sha256s above
gzip -9 -n -c avm.wasm | sha256sum          # recomputes avm.wasm.gz
nix hash file --type sha256 --sri avm.wasm  # the SRI hash above
just verify-release-manifest avm.wasm       # the manifest, pins.json and these bytes agree
```

To rebuild it, check out `8c096aa3` and follow `verification/lib_m12_reactor.sh`
(`m12_tree`, then `m12_build_wasm`) with the inputs above.

## Status

Not the latest release: consumers pin it by URL and sha256. The one known defect is the
replay's, not this module's; see `status.known_defects` in the manifest.
