# Pins and the re-pin policy

Every upstream pin lives in [`pins.json`](pins.json). **This file declares no version numbers**,
on purpose: if a number appeared here as well as there, one of the two would eventually be wrong.
This file says *when* pins move and *what a move must record*.

Enforced by `just verify-pinned-nightly` (`verification/verify_pinned_nightly_single_source.sh`).

## What is pinned

| pin | what it anchors |
|---|---|
| `anchors.cpp` | the C++ side: every prepared upstream patch's base, the `AVM_WASM` build, and all of `reference/` except the historical specs |
| `anchors.ts` | the TypeScript side: the last commit carrying the TS AVM and the public orchestration, vendored into `spike/src`, `diffsim/src`, `drift/src` and checked out as `upstream/tsavm` |
| `anchors.historical-protocol-specs` | `reference/historical-protocol-specs/`, the only commit at which the deleted protocol specs still exist |
| `npm.current` | **the** pinned `@aztec/*` nightly — what new work uses |
| `npm.deletion_era` | frozen evidence: the published line that is byte-comparable with `anchors.ts` |
| `npm.aztec_labs_v6` | the live-chain follower's runtime: the working tree's `replay/`, on upstream's v6 release, which publishes under the `@aztec-labs` and `@aztec-foundation` scopes instead of `@aztec` (adopted 2026-11-26, `DRIFT.md` D36) |
| `historical_runtimes.replay_v5` | a commit of THIS repository that the Live-Chain-Replay floors and `verify-noir-frames` execute instead of the working tree's `replay/`, because the committed corpus is v5 and the v6 schemas cannot read it (`DRIFT.md` D36). Its package files, read out of the object store, are held to `npm.current` |
| `anchors.trace_format` | the Rust trace-format tree: DD-7's **Path A** writer, materialised into `ct-writer/build-wasm-deps/ctf` — built for the differential checks, no longer shipped |
| `anchors.trace_format_nim` | the **READER** role: the `ct-print` this repository verifies containers with, and its control — a published ancestor that cannot read this runtime's containers |
| `anchors.trace_format_nim_writer` | the **WRITER** role: the Nim source `ct-writer/build.rs` cross-compiles for DD-7's **Path B** — the writer the runtime ships since M41 |
| `toolchain.nim` | the Nim compiler version `ct-writer/build.rs` REFUSES to build Path B without |
| `toolchain.rust` | the Rust toolchain every build of a crate WITHOUT its own `rust-toolchain.toml` installs by exact version and REFUSES to run without (`verification/lib_toolchain.sh`); a crate WITH one is held to that file's channel instead |

## Why there are two npm lines and only one of them is "the pin"

`npm.current` is the pin. `npm.deletion_era` is an **artefact**, not a dependency choice.

The TypeScript AVM was deleted upstream. It runs here only because the npm packages published on
the day of the deletion still ship the whole tree, so `spike/` and `diffsim/` can resolve
`@aztec/simulator`'s siblings at exactly the version their sources were written against. That line
also still carries the *in-process* NAPI AVM, which is the only reason the differential oracle runs
without a barretenberg build. Bumping it does not update the evidence — it destroys it.

So the two are separated by role rather than by accident, `pins.json` says which tree uses which,
and the check fails if a tree drifts onto the wrong one. `drift/` exists precisely to answer "what
would happen on the current line", which is why it is the one working-tree directory on
`npm.current`; the other consumer of that line is `historical_runtimes.replay_v5`, below.

## The third line is a different scope, and it was adopted rather than bumped

`npm.aztec_labs_v6` is not a newer nightly of the same packages. Upstream's v6 release moved the
protocol packages to `@aztec-labs/*` and the cryptography and Noir bindings to `@aztec-foundation/*`;
nothing under `@aztec/*` describes the chain the follower reads any more. Every npm line therefore
names the scopes it governs (`scopes`, default `["@aztec"]`), and `tools/repin.py` holds a tree to its
own line in those scopes **and refuses a package from another line's scopes in the same tree**,
because two generations in one install is a class-identity hazard rather than a version detail.

The line entered `pins.json` on the operator's decision of 2026-11-26, after `replay/` had already
moved, so it did not follow rule 1's cadence; rule 5's record is `DRIFT.md` D36 and `pins.json`'s
history entry of 2026-11-27. The committed v5 corpus did not move with it: the offline floors replay
it on `historical_runtimes.replay_v5`, which `just materialize-historical-replay` builds from that
commit and its own lockfile and `verification/lib_historical_replay.sh` proves on every run. Moving
that commit is not a cadence bump either — it changes which runtime the floors certify, and needs the
operator.

## The published module has its own base, `cpp_v6_publish`

`anchors.cpp` (233d8e0993) is the base of every other prepared tree, of the vm2 suites and of
`reference/`. The live chains run protocol v6, and a module built on a V2 tree cannot resolve a live
contract (contract addresses derive with `DOM_SEP__CONTRACT_ADDRESS_V3` in v6). So M12's tree
(`verification/lib_m12_reactor.sh` `m12_tree`), the one the node-host job publishes `avm.wasm` from,
is built on `anchors.cpp_v6_publish` (0219f11d81, tag v6.0.0).

HOW NARROW THAT IS, PRECISELY. One function reads the anchor, `m12_tree`, but `m12_tree` is not used
by publication alone: every check that prepares M12's tree runs on the v6 base too. That is all of
`verify-m12`, all of `verify-m17` (whose work directory chains to M12's), the node-host CI job, and
`test_l7_v6_sim_tests.sh`. Every other prepared tree (M3-M11, M13 and later, the differential and
browser arms, the vm2 suites) stays on `cpp`. `verify_v6_publish_anchor.sh` checks that no other file
reads the anchor; it does not, and cannot, stop a check from calling `m12_tree`.

Every input of that tree is pinned in the anchor's entry, and `m12_tree` refuses by name when one
does not match: the base; each of the twelve patches by sha256 in application order, with the
codetracer-specs commit five of them are read from (`patch_source`; never the moving `latest`); the
fork commit whose flake is the build toolchain (`fork`; `m6_in_devshell` runs `nix develop` in the
fork), whose working tree must also be clean; and the prepared tree's git tree hash, through 0003
and through 0002 for the RED arm (`prepared_tree`), checked after every prepare. The published tree's
name takes only the full series. `verify_v6_publish_anchor.sh` (`just verify-v6-publish-anchor`)
recomputes the digests and both tree hashes without a build, exercises the refusals, and checks the
anchor's readers.

A change to any published input is a change to this entry: new digests, and new tree hashes from
the same `git read-tree` + `git apply --cached` computation the check repeats.

## Single source, and what that honestly means

`pins.json` is the only file that **declares** a pin. Three other kinds of file **contain** pin
values, and each is held to the declaration rather than trusted:

| kind | how it is held to `pins.json` |
|---|---|
| `*/package.json` | every dependency in the scopes of the line declared for that tree in `npm_consumers` must equal that line's version, and no dependency may be in another line's scopes. `tools/repin.py --apply` rewrites them; `--check` fails on any disagreement |
| `*/package-lock.json` | every entry in those scopes — its resolved `version`, and the version embedded in its `resolved` tarball URL — must equal the same pin, with the same cross-line refusal |
| a historical runtime's `package.json` and lockfile | read out of the object store at the declared commit and held to its `npm_pin` by the same two rules. They cannot be rewritten, so `--apply` leaves them alone |
| tracked prose (`*.md`) | any `x.y.z-nightly.YYYYMMDD` literal it mentions must be one of the declared pins. A stale number in a README therefore fails the check instead of quietly misinforming |

The literal cannot be reduced to one physical occurrence: npm requires a version in each
`package.json`, and a lockfile repeats it per entry. What *can* be — and is — guaranteed is that
there is exactly one **authority**, and that nothing anywhere disagrees with it.

## The re-pin policy

**Bump on a schedule, not opportunistically.**

1. **Cadence.** `npm.current` and `anchors.cpp` are re-pinned **at most once per calendar month**,
   and only at a milestone boundary. Between bumps the pin does not move, even if a nightly with a
   wanted fix appears. A bump mid-milestone changes the ground under a measurement that is still
   being taken.
2. **The two exceptions**, and they are the only ones: a security fix in a pinned package, or a pin
   that no longer resolves (a yanked nightly). Both are recorded in `history` with the exception
   named.
3. **`npm.deletion_era` and `anchors.ts` do not move at all.** They are frozen evidence. Moving
   `anchors.ts` forward means the TS AVM is gone; the correct response to wanting a newer TS side is
   to record *why* in `DRIFT.md`, not to re-pin.
4. **`anchors.historical-protocol-specs` does not move.** There is nothing to move it to — the path
   was deleted.
4a. **`trace_format_nim` and `trace_format_nim_writer` are TWO ROLES of ONE REPOSITORY and they move
   independently — which includes moving to the same commit.** Each carries its own `control_commit`,
   chosen for what it DOES rather than where it sits: the reader's must be a published ancestor of
   the reader that FAILS to read this runtime's container in a way
   `test_ct_container_roundtrip_ct_print` can name (REFUSED: non-zero and says why; or SILENT: exit 0
   with a decode that misses the step count the reader recovers). It used to be the reader fix's
   parent, a one-commit difference; that was retired by M41 because a control chosen by graph
   position breaks at every non-adjacent fix, and the check asserts the property and the ancestry
   instead. So the reader anchor no longer has to sit on a particular commit: both roles named the
   `dev` tip from 2026-10-02 and, since 2026-10-03, the `agents` tip, where the 2026-10 format
   revision landed. **Do not collapse them into one field anyway**: that they agree is a fact about
   today's `agents`, and a single anchor would retire one of the two controls. `WRITER-SEAM.md` §6
   records when neither reader read both writers' containers, which held the runtime's default at
   Path A; both writers now emit container v5 and `meta.dat` v6, the reader anchor reads both, and the
   default is Path B (`WRITER-SEAM.md` §11). §13 there records the move to the `dev` tips and §14 the
   move to the `agents` tips.
4b. **`trace_format` and both Nim roles move TOGETHER.** From `codetracer-trace-format` `88e17ff`
   on, `codetracer_trace_writer_nim/build.rs` builds the Nim archive through the Nim repository's
   `build_ffi.nims` and refuses a Nim checkout older than `5241693`, so a Rust anchor at or past
   `88e17ff` with a Nim anchor before `5241693` is a pair that does not build. And each anchor's
   `branch_at_pin` names the branch the commit is the tip of when it is pinned; a move to another
   branch changes that field with the commit, as `dev` → `agents` did.
5. **A bump is not a version edit.** It is, in order:
   - `tools/repin.py --apply` (rewrites the `@aztec/*` versions in the affected trees),
   - `npm install` in each affected tree so the lockfile follows,
   - re-run the trees' suites and **record the measured before/after numbers**,
   - `just check-drift` and re-vendor `reference/` if `anchors.cpp` moved, updating
     `reference/PROVENANCE.md`'s dates — the point of that file is that its dates are true,
   - a new entry appended to `pins.json`'s `history`, and
   - a `DRIFT.md` entry for **every behavioural difference the bump surfaced**, including the ones
     that were absorbed silently. A bump that opens no drift entry and changed no measured number
     is a bump that was not verified.
6. **Every bump is recorded**, in `pins.json`'s `history` array, with the date, the milestone, what
   moved, why it moved now rather than later, and the drift entries it opened. The array is the
   record; `verify_pinned_nightly_single_source` asserts it is non-empty and that its newest entry
   names the values currently declared.

## Why a schedule rather than "keep current"

The differential oracle's value comes from comparing two things that are *pinned relative to each
other*. `@aztec/bb.js`'s prebuilt NAPI AVM, the vendored TypeScript sources and the C++ anchor form
one consistent set; moving any of them independently produces a green suite that is comparing a
newer implementation against an older expectation, or a red one whose failure is a version gap
rather than a defect. The cost of being a month behind is known and small. The cost of not knowing
which versions a measurement was taken against is the thing `DRIFT.md` exists to prevent.
