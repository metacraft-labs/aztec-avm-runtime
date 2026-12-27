# The prepared patch series

The five patches to `AztecProtocol/aztec-packages` that the CI jobs of this
repository apply before they build. The jobs set `PATCH_SERIES_ROOT` to this
directory; the checks and tools find the patches under `upstream-bugs/`.

Each file is a `git format-patch` against
`233d8e099336c1773b89e939100af047ed9c4f71` (branch `next`, 2026-08-19;
`anchors.cpp` in [`pins.json`](../pins.json)). The published module applies the
same files to `0219f11d8133970df3974fe5ae65e006bf8c193a` (tag `v6.0.0`;
`anchors.cpp_v6_publish`), which also pins the sha256 of each file: a changed
byte is refused.

Each patch is also a branch of the public fork
[`metacraft-labs/aztec-packages`](https://github.com/metacraft-labs/aztec-packages),
with the same commit message and the same change.

| Order | Directory | Branch of the fork | Needs |
| --- | --- | --- | --- |
| 1 | `aztec-merkle-tree-lmdb-split` | `pr/1-crypto-merkle-tree-lmdb-split` | nothing |
| 2 | `aztec-wasi-sdk-33` | `pr/2-wasi-sdk-33` | nothing |
| 3 | `aztec-bytecode-size-shift-32bit` | `pr/3-widen-before-shifting` | nothing |
| 4 | `aztec-execution-observer-hook` | `pr/4-execution-observation-hook` | nothing |
| 5 | `aztec-avm-wasm-cmake` | `pr/5-avm-wasm-module-split` | 1 to apply; 2 and 3 to build |

The order is the one in [`carry/series.json`](../carry/series.json). None of the
patches is filed upstream. The commit message of patch 4 names a `verify.sh`
that is not part of this directory.

`fallback-triggers.org` holds the values the fallback check compares
[`FALLBACK.md`](../FALLBACK.md) with.
