# The browser gate — what it prevents, and why it is not skippable

M28's write-up. **Every figure below is re-derived from an artefact by `ci_browser_gate.sh` §6 on
every run, and each one is looked for on the line that names its subject** — not anywhere in the
file. That sentence is a promise this repository has broken once already: `BROWSER-PACKAGING.md`
opened with the same claim, no check opened it, and eleven of its figures had rotted by the time
M27's review measured them. The check that reads this document is named in §6 below and you can run
it: `just verify-ci-browser-gate`.

---

## 1. The decay this prevents, named

DD-5 exists because **upstream's own browser story decayed exactly this way**. The pattern is not
that somebody decided to require Node; it is that nobody decided anything:

- a dependency is added for a good reason in a Node-only code path;
- it pulls a transitive dependency that reaches `fs`, or `worker_threads`, or a prebuilt `.node`;
- everything keeps working, because everything is tested under Node — which is this plan's own
  stated testing order, *Node first, browser last*;
- months later a page is opened, the bundler fails on an unresolved builtin, and the fix is no
  longer local: the dependency is now load-bearing and the browser path has to be rebuilt around
  it.

Each of those four steps is individually reasonable. The gate exists because **the point at which
this is cheap to fix is the pull request that introduces it**, and nothing but a check that runs on
that pull request can be there.

**Three concrete things in this repository would have decayed silently without it**, and all three
are measured rather than imagined:

1. **`msgpackr` optionally depends on `msgpackr-extract`**, a prebuilt-`.node` family with six
   platform packages. The Node bundle reaches it. The browser bundle does not — but nothing except
   `verify_browser_bundle_no_native_deps` would notice the day it did, because msgpackr's own
   fallback is silent by design and the page would simply get slower or fail at run time.
2. **`@aztec/simulator` is published at the exact nightly this repository pins**, and importing it
   would be the natural thing to do. `npm view` lists `@aztec/native` and `@aztec/world-state` as
   hard dependencies of it. One import, and DD-9's boundary is gone.
3. **The differential harness lives in the same checkout as the runtime.** `diffsim/` reaches
   `@aztec/native`, `@aztec/world-state` and `@aztec/telemetry-client`, and a relative import from
   `browser/src` to it is four characters of `../`.

## 2. What the gate is

**The gate recipe runs 7 checks.** The CI job `browser-gate` in `.github/workflows/avm-wasm.yml`
invokes that same recipe, `just ci-browser-gate`, by name rather than listing the checks again. A
parallel copy in the workflow is how a gate comes to test something slightly different from what a
developer runs.

| check | what it gates |
|---|---|
| `just ci-browser-gate` (`ci_browser_gate.sh`) | the gate's own composition, its CI wiring, and that it cannot be skipped |
| `verify_browser_bundle_no_node_builtins` | the shipped bundle's graph and emitted bytes reach no Node builtin |
| `verify_browser_bundle_no_native_deps` | no `@aztec/native`, `@aztec/world-state`, telemetry client, `cpp_*` file or native-addon loader |
| `verify_npm_pack_no_optional_native` | the packed tarball declares no optional native dependency and holds no binary |
| `verify_verification_code_unreachable_from_browser` | no browser entry point reaches `differential/` or the real `WorldState` binding |
| `verify_browser_entry_points_are_dd5_shaped` | DD-5: browser is the reference, Node is a declared superset (M27's check, run by the gate) |
| `smoke_browser_headless_full_flow` | a real headless Chromium loads, executes, blocks and emits a parseable `.ct` |

**The verify-m28 recipe runs 6 checks** — the gate minus
`verify_browser_entry_points_are_dd5_shaped`, whose assertions are counted in M27. Running it in
both lists would double-count it in a campaign sweep, which is the defect that once made M1 read
316 when it is 141.

## 3. The measurements the static gates rest on

Each is taken from one of the two metafiles `browser/build.mjs` writes, and each is re-derived by
§6 from the line that names it — one figure per line, because a table row carrying two numbers can
have them swapped and still contain both.

**M34 moved one of the figures below, by three.** It adds an EIGHTH entry point to the browser pass
— `wallet-demo.js`, the page that drives the wallet — and `m28_scan` reads the whole PASS's metafile
rather than one entry's, so that page's own three modules join the count: **1135 -> 1138 inputs**.
*(M35 takes it to **1188**: fifty vendored files — upstream's `WASMSimulator` and the private-execution
oracle wire layer — plus the three anchor-versus-pin shims and the two new modules of ours. The number
is re-derived from the metafile on every run, which is why it moved here rather than rotting.)*
*(M36 takes it to **1197**: three new modules of ours — the note database, the tagging half and the
boundary — two more vendored files (`pick_notes.ts` and `execution_tagging_index_cache.ts`, RI-98),
and four `@aztec/stdlib/logs` and `@aztec/stdlib/note` subpath modules the tagging derivation reaches
for the first time. **M36 installs nothing**, so the dependency closure stays at 272 and
`optionalDependencies` stays at 3.)*
Nothing else moved: the `util` edge count stays 45 (the wallet demo reaches no new Node shim), the
declared dependency closure stays 271 (M34 installs nothing), and `optionalDependencies` stays 3.

**M33 moved three of the figures below and each movement is attributable.** The browser pass gained
a seventh entry point — `wallet.js`, the wallet protocol boundary — and `m28_scan` reads the whole
PASS's metafile rather than one entry's, so the wallet entry's own graph joins the count:
**1068 -> 1135 inputs**, and the two `util` edges its closure adds take **43 -> 45**. The third is
the dependency closure: M33 declares `@aztec/aztec.js`, which npm installs together with
`@aztec/entrypoints` and `@aztec/standard-contracts`, so **268 -> 271 packages** — three, exactly.
*(M35 takes it to **272**: `@aztec/noir-acvm_js`, whose own declared dependency list is EMPTY — one
package, exactly, and RI-64 priced it at one four milestones before it was spent.)*
None of the three is a native-addon family and `optionalDependencies` stays at 3, which is the
figure D22 is about. All three were found by §6 re-deriving them, which is what §6 is for.

- The browser bundle's module graph has 1200 inputs.
- The node bundle's module graph has 971 inputs.
- Node builtins left external in the browser bundle: 0.
- Node builtins left external in the node bundle: 22.
- The browser bundle reaches `msgpackr-extract` 0 times.
- The node bundle reaches `msgpackr-extract` 1 time.

The two bundles are built from the same sources, against the same installed `node_modules`, by the
same `browser/build.mjs`, and differ only in esbuild's `platform`. **That is what makes the zeroes
measurements rather than absences from a tree that excludes their subject** — the campaign's own
most-repeated defect, which it has shipped twice.

The browser graph draws from exactly 6 distinct directory roots (`browser`, `browser-probe`,
`ct-host`, `node-host`, `orchestration/node_modules`, `orchestration/src`) and the partition is
total: every input is attributed to exactly one, so a seventh root is a red line rather than
something an allow-list failed to mention.

## 4. What "no Node builtin" means precisely, and what it does not

Four builtins ARE imported by this graph and are aliased to shims the build declares in
`.build-config.json`. The graph carries 45 `util` import edges, and `assert`, `tty` and `module`
account for the rest. A fifth name, `buffer`, resolves to npm's `buffer` package, which is the
browser implementation rather than Node's. The gate asserts that the set of aliased names is
EXACTLY the set the build declares, in
both directions, and that every alias is actually exercised — a declared alias nothing imports
would satisfy a subset test while doing nothing.

So the claim is not "this graph never says `util`". It is: **every builtin name in the shipped
graph resolves to a declared shim, none is left external, and none survives into the emitted
bytes.** The node bundle leaves 22 of them external and its emitted bytes carry them, which is what
says the browser bundle's zero is a measurement.

## 5. The packed package, and the honest part

`npm pack` is run for real — a `.tgz`, not `--dry-run` — for all **3** shipped packages
(`orchestration`, `node-host`, `ct-host`), and the manifest read is the one INSIDE the archive,
because npm rewrites it on pack. No member is a prebuilt binary, checked by extension AND by
requiring every member to decode as UTF-8, which is the arm that does not depend on having
enumerated the right suffixes.

**And the transitive closure is a different question with a different answer.** Two figures, and
they are on separate lines for the reason §3 gives — a line carrying two of them can have them
swapped and still contain both, which is precisely how this section passed a review mutation that
made it state the reverse of the data:

- The declared dependency closure of the shipped package is 272 packages.
- Manifests in that closure declaring `optionalDependencies`: 3.

All three are native-addon families — `msgpackr`, `msgpackr-extract` and
`@crate-crypto/node-eth-kzg`. That is `DRIFT.md` D22. The narrower true statement ("the published
package declares none") is not allowed to stand in for the wider one; what the gate owns is the
consequence, which is that the browser bundle reaches none of them.

## 6. What re-derives this document

`verification/ci_browser_gate.sh` §6 opens this file, takes each figure from the artefact it comes
from, and looks for it **on the line that names its subject** — the correction M24's review had to
make to an OQ-6 check that once passed a document with two table rows swapped, every figure present
and every figure re-derived. A subject line this document does not contain is a `ROW-MISSING`
failure rather than a silent pass.

Re-derived, thirteen figures: §2's two recipe sizes, from the Justfile recipes themselves; §3's six
bundle figures and the root count, from the two metafiles; §5's package count, its closure size and
the number of manifests in that closure declaring `optionalDependencies`, from the packed packages
and one closure walk; §4's `util` edge count, from the browser metafile. The instrument that judges
this document is itself controlled — a wrong figure on a line that exists and a subject line that
does not exist are both required to be reported.

**And a size is not a composition.** §2's table names the seven checks, and until M28's review only
the size (7) and the existence of each name were re-derived — so replacing one row with a
*different* check that exists passed everything. The table's set of check names is compared against
the recipe's set now, with a non-emptiness assertion beside it, and the first cell only, so a name
appearing in a row's description cannot stand in for the row's subject.

## 7. Why it cannot be skipped

The deliverable is "*the gate fails the build. It does not warn, and it is not skippable by a
flag*". Three things are asserted about the text of the recipe and of the CI job, each with a
negative control that plants the violation in a scratch copy and requires the same predicate to
report it:

- the recipe collects failures and `exit "$rc"`s; there is no `|| true` anywhere in it;
- the CI job and its gate step carry no `continue-on-error:` and no `if:`;
- no check in the gate has an early `exit 0` — `lib.sh`'s first design rule is that a check which
  cannot run in this environment FAILS, and never prints a SKIP line and exits 0.

The gate step also uses `shell: bash` rather than the default `bash -e {0}`, because the default has
no `pipefail` and the step pipes into `tee`: without it a failing gate hands the step `tee`'s exit
status and reports a green job. That is a recorded defect in this campaign, not a precaution.

## 8. What this gate does NOT establish

Stated here because a gate that is believed to cover more than it does is worse than one that is
known to be narrow.

- **It does not establish that the newest CI run is green.** The gate has run in CI and passed
  there, but its newest result is GitHub's to report. Measured from the GitHub API on 2026-11-26:
  the `browser-gate` job first passed in run 43020850685 (2026-11-11, `pull_request`, job
  130753581055), and it passed on `dev` in runs 43187738545 (2026-11-12, job 131079051542) and
  43804430103 (2026-11-16, job 133091829135). In run 45111948416 (2026-11-23, job 137486073639)
  six of its seven checks passed, and `smoke_browser_headless_full_flow` failed a Nix fetch with
  `401 Bad credentials` 69 minutes after the job's CI token was minted. That is a CI credential
  defect, not a gate failure: no `setup-dev-env` step passed `app-id` and `app-private-key`, so
  the job credential broker that re-mints the token was never started. No `setup-dev-env`
  step passes a token now: the pinned version needs none for public flake inputs, and refuses a
  `gh-token` that comes without `repositories`. `ci_browser_gate.sh` §4b asserts over every job
  of `avm-wasm.yml` that no such step passes one like that.

  How it got there. For eight milestones `Generate CI token` failed on `Input required and not
  supplied`. The repository secret THE CI TOKEN, DIAGNOSED asked for was then set, and in run
  33489777448 (`dev`, `29bd9cf`, 2026-09-01) that step was green for the first time and this job
  reached step 7.

  It failed there, at `Setup Dev Environment`, and the cause was one omitted line rather than
  anything about the gate:

  ```
  configure-git-auth.sh: line 88: GH_TOKEN: configure-git-auth: GH_TOKEN is required
  ```

  with the runner's own `env:` echo above it reading `GH_TOKEN:` — empty. Three of the file's
  twelve jobs at the time — `browser-gate`, `form-a-external-transactions` and
  `differential-oracle`, the three most recently added — omitted `gh-token:` from their
  `setup-dev-env` step; the other nine passed it. The `action.yml` of that version declared the
  input `required: false` while its description said it was required for `env-flavor: nix`, so
  nothing refused the omission until a runner reached `configure-git-auth.sh`.

  **The three gate steps after it were `skipped`, and the job's reporting step printed
  "no gate run to report" and exited 0.** A gate that is composed correctly, unskippable by a
  flag, and never reached is the campaign's own most-repeated defect wearing a new hat, which is
  why `ci_browser_gate.sh` §4b checks the setup step's token inputs over EVERY job in the file,
  with the count of steps asserted beside the residue and a copy with three wrong steps as the
  control.
- **It is a check on the artefact this repository builds**, not on a published npm package: nothing
  here is published, and all three packed packages are `private: true`.
- **It says nothing about a Web Worker**, because there is none — the design document says main
  thread by default and a worker wrapper is a follow-up.
- **It does not gate the step stream's fidelity.** The container the browser downloads carries the
  artifact's own mapped program counters rather than the instructions the transaction executed;
  `test_trace_step_count_matches_instruction_count` is `pending` for that, in Node as well as in a
  browser.
