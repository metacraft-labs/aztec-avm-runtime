#!/usr/bin/env node
// verify_aztec_debug_info_binding — an Aztec contract's debug information (`debug_symbols` and
// `file_map`) is shown at source level only when it is bound, and the binding is stated.
//
// WHAT "BOUND" MEANS HERE. The three checks in `verifyCandidate` (public bytecode byte-equal,
// artifact hash, class id) prove an artifact's BYTECODE. The artifact hash does not cover
// `debug_symbols` or `file_map`, so those checks say nothing about the debug information. Every
// resolved artifact therefore carries a `binding`:
//
//   rebuilt         a rebuild of the contract reproduced the class (not produced by this resolver)
//   pinned-package  the debug information is byte-identical to a package this repository's
//                   lockfile pins by integrity hash
//   unbound         any other origin; the recording stays at the bytecode level for that class
//
// and when two verified candidates carry different debug information the class is `unbound` with
// the refusal `debug-conflict`, whatever order the providers answered in. Corroboration counts
// source TYPES (a pinned package, an explorer), never distributor names.
//
// ARMS
//   T0  control: the installed protocol-contracts package, through the shipped offline provider
//       list, resolves FeeJuice with binding `pinned-package`, and its debug information reaches
//       the recording (positioned steps, rung 1).
//   T1  a candidate with the genuine bytecode, artifact hash and class id but different
//       `debug_symbols` / `file_map`, from an explorer provider alone: binding `unbound`, and no
//       debug information reaches the recording or the source bundles.
//   T2  the package's artifact and that candidate together, in both orders: refusal
//       `debug-conflict`, binding `unbound`, no debug information used, and the outcome is the same
//       in both orders.
//   T3  one candidate served under two distributor names of the explorer type: counted once, so not
//       corroborated.
//   T4  the same debug information from the package and from an explorer: corroborated, binding
//       `pinned-package` (the positive control for counting by type).
//   T5  the recorder path: the shipped driver resolves with the default policy and builds its
//       session rung, its source maps and its source bundles only through the binding-aware
//       helpers; driven through the real `buildSettledRecording`, an unbound class writes no source
//       position and declares rung 3, while a pinned-package class in the same transaction is
//       positioned.
//   T6  the lockfile pin: the check that marks a package `pinned-package` refuses a package whose
//       lockfile entry does not match what is installed, and a package release with no pin is
//       offered as type `other`, which resolves `unbound`.
//   T7  the recorder: `buildSettledRecording` refuses, as ContractSourceNotBound, a source list
//       holding any source that is unbound, states no binding or no refusal field, carries a
//       refusal such as `debug-conflict`, or names an unknown binding; and it refuses before any
//       rung is declared.
//   T8  an unbound resolution (explorer only, or debug-conflict) carries no debug fields at all on
//       its artifact or its agreeing candidates, and no altered source text or function name is
//       readable from it; the proved bytecode, artifact hash and digest stay.
//   T9  two candidates that differ only in `function_locations` have different debug digests and
//       refuse as `debug-conflict` in either provider order; the same function locations listed in
//       another order have the package's digest and corroborate it.
//   T10 a location whose byte offset is outside its file is refused as SourceLocationOutOfRange
//       (past the end, before the start, not an integer), the end of the file itself is accepted,
//       and the recorder leaves such a step unpositioned and names the refusal in the rung reason.
//   T11 the two L5 arms tools read debug information only through the runtime's binding-aware
//       helpers (a source-text arm, as in T5).
//   T12 every refusal branch of `lockfilePinOf`, one arm each, over a scratch copy of the four files
//       it reads; the unchanged copy pins (the control).
//   T13 a pinned and an unpinned release with identical package.json fields (so identical origin
//       strings) resolve `pinned-package` with the lockfile pin { name, version, integrity } and
//       `unbound` with no pin; the source bundle, the contract source, the class bindings and the
//       container's provenance record carry the same values; a `pinned-package` claim without a
//       complete pin is type `other`; the driver reports the resolution's binding and pin.
//   T14 a release pinned as a fixed-output fetch of its registry tarball
//       (replay/pinned-release-fetches.json, nix/pinned-release-fetches.nix, read from
//       AZTEC_PINNED_RELEASE_FETCHES): the tree carries exactly the reviewed pin; its FeeJuice passes
//       the three checks against the class the chain registered (replay/fixtures/
//       chain_contract_classes.json, class 0x1f85d8b9…11a4) under a 5.x loader, and resolves
//       `pinned-package` with pin { name, version, integrity } exactly; the shipped provider list
//       offers it as `pinned-package`; a tree whose pin.json differs from the list is refused.
//   T15 control for T16: an admitted class (the installed 6.0.0 and the fetched 5.3.0-nightly)
//       keeps its Noir function frames, frame paths, positions and its pin in the provenance.
//   T16 a class bound `pinned-package` by a release that is NOT on the source-display list
//       (version, integrity or name different, or nothing matching) is recorded with the
//       recorder's own frames only: no Noir frame, no frame path, no position, rung 3, no source
//       map built, and no origin, pin, path or function name in any record the recording writes;
//       a hand-built such source is refused as ContractSourceNotAdmitted before any rung;
//       `isAdmittedPin` compares every field and fails closed; the driver opens rung 1 only over
//       admitted classes; such a class gets no source bundle, an empty `--sources` file when it is
//       the only bound class, and a report entry that keeps its binding and pin but lists no sources.
//   T18 over a mixed set (admitted, bound and not admitted, unbound, unresolved), the recorded
//       admission (report, class binding, container) equals bundle published, sources listed and
//       Noir names emitted, for every class.
//   T19 the loader for each release major (artifact_sources.mjs `artifactLoaders`): exactly {5, 6},
//       each recorded as `verifiedWith` {name, version, integrity} from its own lockfile; the 5.x one
//       is orchestration/'s pinned @aztec/stdlib 5.0.0-nightly.20260626 and is not loaded when any
//       part of its lock record fails (stdlib, foundation, any @aztec package the recursive walk
//       reaches, @aztec/noir-types included); through
//       the driver's resolver path the chain's FeeJuice 0x1f85d8b9… resolves pinned-package,
//       admitted, all three checks; a 6.x class is unchanged; a 5.x pin not on the list is not
//       admitted; an unknown major is refused; each artifact is refused through the other major's
//       loader, and both majors work in one process in either load order
//       (_loader_isolation_probe.mjs).
//   T21 the 5.x lock walk over a synthetic tree: an @aztec package at depth 4 behind non-@aztec
//       ones, a nested layout, a cycle, optional and peer dependencies (absent ones allowed only when
//       optional), and an npm alias checked under its real name (one that disagrees with the lock is
//       refused); a tampered deep record refuses the 5.x loader. The real 5.x stdlib's closure has an
//       alias (viem = npm:@aztec/viem), which T19's control asserts is checked.
//   T20 the runtime names its exact commit (runtime_identity.mjs) and the report carries it.
//   T23 an admitted class's source bundle carries `debugSymbols.public_dispatch` (the stored base64)
//       and `fileMap` (the stored file_map), and its debugDigest recomputes from them alone without
//       the stdlib; altering either breaks the recomputation; a non-admitted or unbound class
//       carries none of them.
//   T24 verifyCandidate refuses stored debug symbols that are not a string (camelCase shape:
//       an array, a number, an object) as undecodable-debug-symbols, a public_dispatch with other
//       than exactly one debug_infos entry as debug-infos-count, and inputs whose stored form does
//       not reproduce the digest as debug-digest-unreproducible; a camelCase functionLocations
//       entry is read by both the digest and the bundle recipe.
//   T25 the shared digest vector verification/fixtures/debug-digest-vector.json (synthetic cases,
//       and the real releases' preimage length, sha256 and digest through the real resolver).
//   T17 the vendored source-display list equals blocktracer's tools/chain/source-display.json:
//       always against an embedded canonical form kept in this file, and against the file's exact
//       bytes (sha256) and releases when BLOCKTRACER_SOURCE_DISPLAY names it; each one-sided edit
//       of either leg goes red.
//
// MOCKS, AND WHY EACH IS NEEDED
//   * THE EXPLORER'S HTTP ANSWER is a `fetchImpl` handed to the SHIPPED `aztecscanArtifactProvider`,
//     answering the candidate built here. This check runs offline (no Aztec network in tests), and
//     what is under test is how the resolver treats an explorer's answer, not the explorer.
//   * THE RECORDING WRITER is a stand-in `RecordingWriter` that records `declareRung` and the
//     position passed with each `push`. The ct writer is a wasm module this host does not build;
//     every position and rung it is handed is computed by the real `replay/src` code under test
//     (`contractSourcesFor`, `ContractSourceMap`, `buildSettledRecording`). That the real writer
//     encodes a position it is given is covered by the L5 recording arms.
//   * THE CONTRACT CLASS is the one the installed FeeJuice artifact itself registers (see the two
//     measured constants below), not a captured chain class: the installed release
//     does not reproduce the deployed FeeJuice class, and the property under test is a property of
//     the resolver, not of one deployment.
//   * THE ALTERED CANDIDATE is the installed FeeJuice with every `public_dispatch` debug span
//     shifted, every source text changed and every function location renamed, and its bytecode
//     untouched. It passes the three bytecode checks, which T1 asserts first so the arm cannot pass
//     on a candidate that never verified. T9's candidate changes only the function names, and T9
//     asserts the same precondition.
//   * THE OUT-OF-RANGE DEBUG MAP (T10) is a two-pc map over a one-line file, hand-built because no
//     shipped artifact carries that defect; the map and the recorder that read it are the real ones.
//   * THE 5.x LOADER (T14) is orchestration/'s @aztec/stdlib, bound through the shipped
//     `stdlibArtifactCrypto`: the shipped 6.x loader cannot load a 5.x artifact (T14 asserts that
//     too), so the checks are the real ones over the install that can read the artifact.
//   * THE NOT-LISTED RELEASES (T16) are the installed artifacts re-labelled with another pin, so the
//     only thing that differs from the admitted control is the pin.
//   * THE LOCKFILE TREE (T12) is a scratch copy of the real manifest, lockfile, installed
//     package.json and npm install record, each changed one field at a time, because the real
//     files must not be edited by a check.
//
// MUTATIONS THAT MUST TURN THIS RED (each measured by hand when the check was written):
//   * drop the `debug-conflict` refusal in `resolveContractArtifact`           -> T2
//   * count corroboration by distributor name instead of source type          -> T3
//   * make `sourceLevelResolutions` ignore the binding (keep every resolved)   -> T1, T2, T5
//   * have the driver hand contractSourcesFor anything but its resolutions     -> T5 (the driver
//     arm is a SOURCE-TEXT match on the driver, not a run of it: the driver needs a node fixture
//     and the ct writer, neither available offline)
//   * type the explorer provider's candidates `pinned-package`                -> T1, T3, T4
//   * drop the install-record comparison from `lockfilePinOf`                 -> T6
//   * drop the registry-tarball comparison from `lockfilePinOf`               -> T6
//   * let `buildSettledRecording` record a source that is not bound            -> T7
//   * return an unbound resolution with its debug information                  -> T8
//   * leave `function_locations` out of the debug digest                       -> T9
//   * digest the function locations in their list order (drop the sort)       -> T9
//   * clamp an out-of-range offset in `lineColumnOf` instead of refusing it    -> T10
//   * build the L5 arms' sources by hand, or read resolution.artifact there    -> T11
//   * drop any one refusal of `lockfilePinOf` (thirteen measured)              -> T12 (or T6)
//   * derive the binding from the origin string, or type a release
//     pinned-package from its package.json fields                             -> T6, T13
//   * drop the pin from the contract source or the source bundle, or accept
//     a pinned-package claim without a pin                                    -> T13
//   * drop the non-string debug_symbols refusal, the debug_infos count check, the
//     stored-inputs reproducibility check or its functionLocations fallback    -> T24
//   * order the digest preimage's files lexically                             -> T23, T24, T25
//   * drop the admission check from contractSourcesFor / buildSettledRecording -> T16
//   * drop the admission filter from sourceBundlesFor, or the admission gate
//     on the report's `sources` (capture_outputs.mjs)                         -> T16
//   * state the report's `admitted` (or the container's admitted=yes) from
//     any expression other than admissionOf                                   -> T16, T18
//   * read every candidate with the 6.x loader, map 5 to the 6.x loader, give
//     an unknown major a loader, or admit any 5.x pin                          -> T19
//   * drop any of the 5.x loader's lock checks                                -> T19
//   * cap the lock walk at depth 2 or 3, drop its cycle guard (the step budget
//     then fails it by name), or skip optionalDependencies                    -> T21
//   * admit a pin by its name only, or ignore its integrity                    -> T16
//   * drop the pin.json comparison from pinnedReleaseFetches                   -> T14
//   * drop the list comparison or the sha256 comparison from
//     sourceDisplayAgreement                                                  -> T17
//
// Offline: no network, no avm.wasm, no ct writer. Writes only scratch copies of a lockfile and its
// neighbours under $TMPDIR (or the OS temp directory) for T6 and T12.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync, inflateRawSync } from 'node:zlib';

import { harness, mod, root } from './_intra_block_fixtures.mjs';

const NM = 'replay/node_modules';
const { loadContractArtifact } = await mod(`${NM}/@aztec-labs/stdlib/dest/abi/index.js`);
const { computeArtifactHash, computeContractClassId, computePublicBytecodeCommitment } =
  await mod(`${NM}/@aztec-labs/stdlib/dest/contract/index.js`);
const { Fr } = await mod(`${NM}/@aztec-labs/foundation/dest/curves/bn254/index.js`);
const resolution = await mod('replay/src/artifact_resolution.ts');
const providers = await mod('replay/src/artifact_providers.ts');
const recording = await mod('replay/src/recording.ts');
const sourceMapModule = await mod('ct-host/src/source_map.ts');
const { ContractSourceMap } = sourceMapModule;
const sources = await mod('replay/tools/artifact_sources.mjs');
const sourceDisplay = await mod('replay/src/source_display_releases.ts');
const agreement = await mod('replay/tools/source_display_agreement.mjs');
const { resolveContractArtifact } = resolution;
const { artifactCrypto } = sources;
const { A, arm, done } = harness('verify_aztec_debug_info_binding');

// ---------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------

const PACKAGE_ROOT = join(root, NM, '@aztec-labs', 'protocol-contracts');
const rawText = readFileSync(join(PACKAGE_ROOT, 'artifacts', 'FeeJuice.json'), 'utf8');
const genuine = () => JSON.parse(rawText);
const fnOf = (raw, name) => raw.functions.find((f) => f.name === name);

// The class the installed artifact registers, as the four strings the resolver reads.
//
// `privateFunctionsRoot` and the class id are the values upstream's `getContractClassFromArtifact`
// returns for the installed @aztec-labs/protocol-contracts 6.0.0 FeeJuice (measured 2026-12-19 under
// Node 26). That function is not called here: it hashes the private functions' verification keys
// through bb.js, which throws `Unknown type name in NamedUnion deserialization: MegaAppVkAsFields`
// under the dev shell's Node 24. The resolver takes `privateFunctionsRoot` as given, so the rest is
// recomputed live and the class id is checked against the measured one before any arm runs.
const REGISTERED_PRIVATE_FUNCTIONS_ROOT = '0x056ab6386ea8654985dc89dc9f083b0e002df2459f12866bf498b0b5546412ff';
const REGISTERED_CLASS_ID = '0x1fa4d16bbcc242b144b07ee9a424083ee404ed9ce11037b24c465057b6a92c59';
const loadedGenuine = loadContractArtifact(genuine());
const dispatchBytecode = Buffer.from(fnOf(genuine(), 'public_dispatch').bytecode, 'base64');
const genuineArtifactHash = (await computeArtifactHash(loadedGenuine)).toString();
const derivedClassId = (await computeContractClassId({
  artifactHash: Fr.fromHexString(genuineArtifactHash),
  privateFunctionsRoot: Fr.fromHexString(REGISTERED_PRIVATE_FUNCTIONS_ROOT),
  publicBytecodeCommitment: await computePublicBytecodeCommitment(dispatchBytecode),
})).toString();
if (derivedClassId !== REGISTERED_CLASS_ID) {
  throw new Error(`the installed FeeJuice no longer registers class ${REGISTERED_CLASS_ID} `
    + `(derived ${derivedClassId}); re-measure the two constants above`);
}
const contractClass = {
  id: derivedClassId,
  artifactHash: genuineArtifactHash,
  privateFunctionsRoot: REGISTERED_PRIVATE_FUNCTIONS_ROOT,
  packedBytecode: dispatchBytecode.toString('base64'),
};

/** The installed FeeJuice with its debug information changed and its bytecode left alone. */
function altered() {
  const raw = genuine();
  const dispatch = fnOf(raw, 'public_dispatch');
  const symbols = JSON.parse(inflateRawSync(Buffer.from(dispatch.debug_symbols, 'base64')).toString('utf8'));
  for (const info of symbols.debug_infos) {
    for (const loc of info.location_tree.locations) {
      loc.value.span.start += 7;
      loc.value.span.end += 7;
    }
  }
  dispatch.debug_symbols = deflateRawSync(Buffer.from(JSON.stringify(symbols))).toString('base64');
  for (const entry of Object.values(raw.file_map)) {
    entry.source = `// different text\n${entry.source}`;
    for (const loc of entry.function_locations ?? []) loc.name = `other_${loc.name}`;
  }
  return raw;
}

const ADDRESS_A = `0x${'0'.repeat(63)}5`;
const ADDRESS_B = `0x${'0'.repeat(63)}6`;

// The shipped offline provider list: the installed package, through the lockfile check.
const packageProvider = () => sources.liveChainProviders()[0];

// The shipped explorer provider over an answer built here (see MOCKS).
function explorerProvider(raw, baseUrl = 'https://explorer.invalid/v1/key') {
  const fetchImpl = async () => new Response(JSON.stringify(raw), {
    status: 200, headers: { 'content-type': 'application/json' },
  });
  return providers.aztecscanArtifactProvider({ baseUrl, fetchImpl });
}

// A hand-built provider of one explorer-type candidate under a distributor name of our choosing.
const namedExplorer = (distributor, raw) => async () => [{
  distributor, sourceType: 'explorer', origin: `${distributor}:test`, raw,
}];

const resolve = (address, providerList, options) =>
  resolveContractArtifact(address, contractClass, providerList, artifactCrypto, options);

/** The fields an outcome is compared on across provider orders. */
const outcomeOf = (r) => JSON.stringify({
  resolved: r.resolved, binding: r.binding, refusal: r.bindingRefusal,
  corroboration: r.corroboration, types: r.agreeingSourceTypes,
});

/** Every pc the artifact's `brillig_locations` keys, sorted. */
const mappedPcsOf = (debugInfo) => [...new Set(
  Object.values(debugInfo.brillig_locations).flatMap((o) => Object.keys(o).map(Number)),
)].sort((a, b) => a - b);

/** `buildSettledRecording` through a writer that records the rungs and positions it is handed. */
const reasons = new Map();
const logs = new Map();
function recordThrough(sourceList, stepsByAddress, bindings = []) {
  const rungs = new Map();
  const pushes = [];
  // Every frame the recorder opens, with the contract and the options it was opened with, and
  // every text the recording writes (rung reasons and log events), so an arm can assert what a
  // class did NOT get.
  const calls = [];
  const texts = [];
  let pathIds = 0;
  const writer = {
    declareRung: (address, rung, reason) => {
      rungs.set(Buffer.from(address).toString('hex'), rung);
      reasons.set(Buffer.from(address).toString('hex'), reason);
      texts.push(reason);
    },
    call: (name, opts = {}) => calls.push({ name, pathId: opts.pathId, line: opts.line,
      address: opts.contractAddress === undefined ? null : Buffer.from(opts.contractAddress).toString('hex') }),
    returnFrame: () => {},
    push: (event, position) => pushes.push({ address: Buffer.from(event.contractAddress).toString('hex'), position }),
    logEvent: (key, text) => { logs.set(key, text); texts.push(text); },
    internPath: () => pathIds++,
    close: () => ({ container: new Uint8Array(0), events: pushes.length, callsOpened: 0, logEvents: 0,
      stepsPositioned: pushes.filter((p) => p.position !== undefined).length,
      stepsUnpositioned: pushes.filter((p) => p.position === undefined).length, writerKind: 0 }),
  };
  const bytesOf = (address) => Buffer.from(address.slice(2).padStart(64, '0'), 'hex');
  const steps = [];
  // One call context per contract, in order.
  stepsByAddress.forEach(([address, pcs], contextId) => {
    for (const pc of pcs) {
      steps.push({ contextId, pc, opcode: 1, gasUsed: { l2Gas: 1, daGas: 0 },
        contractAddress: new Uint8Array(bytesOf(address)) });
    }
  });
  const settled = {
    txHash: `0x${'1'.repeat(64)}`, l2BlockNumber: 1, l2BlockHash: `0x${'0'.repeat(64)}`, txIndexInBlock: 0,
    revertCode: 0, source: { url: 'offline://verify_aztec_debug_info_binding' },
    contracts: stepsByAddress.map(([address]) => ({ address, resolvedAsOf: 1 })),
    privateHalf: { status: 'unavailable', origin: 'offline', reason: 'not part of this check' },
  };
  const outcome = {
    instructionsExecuted: steps.length, preStateBlock: 0, revertCode: 0,
    verdict: { reproduced: true, matched: 0, mismatched: 0, comparisons: [] },
    roots: { declarations: [], reason: 'not compared in this check', anyAgrees: false },
    rounds: [],
  };
  recording.buildSettledRecording(writer, settled, outcome, steps, sourceList, bindings);
  return { rungs, pushes, calls, texts, hexOf: (address) => address.slice(2).padStart(64, '0') };
}

const makeMap = (debugInfo, length, files) => new ContractSourceMap(debugInfo, length, files, () => 0);

// ---------------------------------------------------------------------------------------------
// T0 — control
// ---------------------------------------------------------------------------------------------
let pinned;
await arm('T0 the pinned package resolves FeeJuice with binding pinned-package', async () => {
  pinned = await resolve(ADDRESS_A, [packageProvider()]);
  A.equal(pinned.resolved, true, `the installed FeeJuice did not resolve: ${pinned.reason}`);
  A.equal(pinned.artifact.sourceType, 'pinned-package', 'the installed package was not offered as pinned-package');
  A.equal(pinned.binding, 'pinned-package', `binding is ${pinned.binding}`);
  A.equal(pinned.bindingRefusal, null, `refusal is ${pinned.bindingRefusal}`);
  A.ok(pinned.artifact.files.size > 0, 'the control artifact carries no source files');
  A.equal(resolution.sourceLevelResolutions([pinned]).length, 1, 'a pinned-package class is not source level');
});

await arm('T0 the pinned package\'s debug information reaches the recording', async () => {
  A.equal(typeof recording.contractSourcesFor, 'function', 'recording.ts exports no contractSourcesFor');
  const list = recording.contractSourcesFor([pinned], makeMap);
  A.equal(list.length, 1);
  A.equal(list[0].binding, 'pinned-package');
  const pcs = mappedPcsOf(pinned.artifact.debugInfo).slice(0, 8);
  const { rungs, pushes, hexOf } = recordThrough(list, [[ADDRESS_A, pcs]]);
  A.equal(rungs.get(hexOf(ADDRESS_A)), recording.RUNG_SOURCE_VALUE);
  A.ok(pushes.every((p) => p.position !== undefined), 'a step of the pinned class carries no position');
});

// ---------------------------------------------------------------------------------------------
// T1 — explorer alone
// ---------------------------------------------------------------------------------------------
let explorerOnly;
await arm('T1 the altered candidate passes the three bytecode checks (precondition)', async () => {
  const v = await resolution.verifyCandidate(
    { distributor: 'aztecscan', sourceType: 'explorer', origin: 'test', raw: altered() },
    contractClass, artifactCrypto);
  A.equal(v.fault, undefined, `the altered candidate did not verify: ${v.fault} ${v.detail}`);
  A.notEqual(v.debugDigest, pinned.artifact.debugDigest, 'the altered candidate has the same debug digest');
});

await arm('T1 an explorer-only class resolves unbound', async () => {
  explorerOnly = await resolve(ADDRESS_B, [explorerProvider(altered())]);
  A.equal(explorerOnly.resolved, true, 'the bytecode-level proof was lost');
  A.equal(explorerOnly.artifact.sourceType, 'explorer', `source type is ${explorerOnly.artifact.sourceType}`);
  A.equal(explorerOnly.binding, 'unbound', `binding is ${explorerOnly.binding}`);
});

await arm('T1 no debug information from an unbound class reaches the recorder or the bundles', async () => {
  A.equal(typeof resolution.sourceLevelResolutions, 'function', 'artifact_resolution.ts exports no sourceLevelResolutions');
  A.deepEqual(resolution.sourceLevelResolutions([explorerOnly]), []);
  A.equal(typeof recording.contractSourcesFor, 'function', 'recording.ts exports no contractSourcesFor');
  A.deepEqual(recording.contractSourcesFor([explorerOnly], makeMap), []);
  A.equal(typeof resolution.sourceBundlesFor, 'function', 'artifact_resolution.ts exports no sourceBundlesFor');
  A.deepEqual(resolution.sourceBundlesFor([explorerOnly]), []);
});

// ---------------------------------------------------------------------------------------------
// T2 — conflicting debug information
// ---------------------------------------------------------------------------------------------
await arm('T2 package + explorer with different debug information refuses as debug-conflict, either order', async () => {
  const packageFirst = await resolve(ADDRESS_A, [packageProvider(), explorerProvider(altered())]);
  const explorerFirst = await resolve(ADDRESS_A, [explorerProvider(altered()), packageProvider()]);
  for (const [label, r] of [['package first', packageFirst], ['explorer first', explorerFirst]]) {
    A.equal(r.resolved, true, `${label}: the bytecode-level proof was lost`);
    A.equal(r.bindingRefusal, 'debug-conflict', `${label}: refusal is ${r.bindingRefusal}`);
    A.equal(r.binding, 'unbound', `${label}: binding is ${r.binding}`);
    A.deepEqual(resolution.sourceLevelResolutions([r]), [], `${label}: a conflicting class is source level`);
    A.deepEqual(recording.contractSourcesFor([r], makeMap), [], `${label}: debug information was used`);
  }
  A.equal(outcomeOf(packageFirst), outcomeOf(explorerFirst), 'the provider order changed the outcome');
  A.equal(packageFirst.artifact.debugDigest, explorerFirst.artifact.debugDigest,
    'the provider order changed which candidate is reported');
});

// ---------------------------------------------------------------------------------------------
// T3 — two names, one type
// ---------------------------------------------------------------------------------------------
await arm('T3 one candidate under two explorer names is not corroborated', async () => {
  const r = await resolve(ADDRESS_B, [explorerProvider(altered()), namedExplorer('explorer-mirror', altered())]);
  A.equal(r.resolved, true);
  A.deepEqual([...r.agreeingDistributors].sort(), ['aztecscan', 'explorer-mirror'],
    'the precondition (two names) does not hold');
  A.equal(r.corroboration, 'single-distributor', `corroboration is ${r.corroboration}`);
  A.deepEqual(r.agreeingSourceTypes, ['explorer'], `agreeing source types are ${JSON.stringify(r.agreeingSourceTypes)}`);
  A.equal(r.binding, 'unbound', `binding is ${r.binding}`);
  const strict = await resolve(ADDRESS_B, [explorerProvider(altered()), namedExplorer('explorer-mirror', altered())],
    { requireCorroboration: true });
  A.equal(strict.resolved, false, 'requireCorroboration accepted two names of one type');
});

// ---------------------------------------------------------------------------------------------
// T4 — two types, same debug information
// ---------------------------------------------------------------------------------------------
await arm('T4 the same debug information from a package and an explorer is corroborated', async () => {
  const r = await resolve(ADDRESS_A, [packageProvider(), explorerProvider(genuine())]);
  A.equal(r.resolved, true);
  A.equal(r.corroboration, 'corroborated', `corroboration is ${r.corroboration}`);
  A.deepEqual(r.agreeingSourceTypes, ['explorer', 'pinned-package'],
    `agreeing source types are ${JSON.stringify(r.agreeingSourceTypes)}`);
  A.equal(r.bindingRefusal, null, `refusal is ${r.bindingRefusal}`);
  A.equal(r.binding, 'pinned-package', `binding is ${r.binding}`);
  const strict = await resolve(ADDRESS_A, [packageProvider(), explorerProvider(genuine())],
    { requireCorroboration: true });
  A.equal(strict.resolved, true, `requireCorroboration refused two source types: ${strict.reason}`);
});

// ---------------------------------------------------------------------------------------------
// T5 — the recorder path
// ---------------------------------------------------------------------------------------------
await arm('T5 the driver resolves with the default policy and records only through the binding-aware helpers', async () => {
  const driver = readFileSync(join(root, 'replay/tools/replay_settled_transaction.mjs'), 'utf8');
  const calls = [...driver.matchAll(/resolveContractArtifact\(([\s\S]*?)\);/g)].map((m) => m[1]);
  A.equal(calls.length, 1, `expected one resolveContractArtifact call, found ${calls.length}`);
  const args = calls[0].split(',').map((s) => s.trim()).filter(Boolean);
  A.equal(args.length, 4, `the driver passes ${args.length} argument(s); the default policy is four`);
  A.match(driver, /sourceLevelResolutions\(artifactResolutions\)/, 'the session rung is not taken from sourceLevelResolutions');
  A.match(driver, /contractSourcesFor\(artifactResolutions,/, 'the source maps are not built by contractSourcesFor');
  A.match(driver, /sourcesDocumentFor\(\{\s*txHash: settled\.txHash, sourceLevel: recording\.sourceLevel, resolutions: artifactResolutions \}\)/,
    'the --sources file is not built by sourcesDocumentFor over the resolutions');
  A.match(readFileSync(join(root, 'replay/tools/capture_outputs.mjs'), 'utf8'), /bundles: sourceBundlesFor\(resolutions\)/,
    'the source bundles are not built by sourceBundlesFor');
  A.doesNotMatch(driver, /artifact\.debugInfo/, 'the driver reads debugInfo directly, around the binding');
});

await arm('T5 an unbound class writes no source position; a pinned class in the same transaction does', async () => {
  const both = [pinned, { ...explorerOnly, address: ADDRESS_B }];
  const list = recording.contractSourcesFor(both, makeMap);
  A.deepEqual(list.map((s) => s.address), [ADDRESS_A], 'contractSourcesFor kept an unbound class');
  const pcs = mappedPcsOf(pinned.artifact.debugInfo).slice(0, 8);
  const { rungs, pushes, hexOf } = recordThrough(list, [[ADDRESS_A, pcs], [ADDRESS_B, pcs]]);
  const ofB = pushes.filter((p) => p.address === hexOf(ADDRESS_B));
  const ofA = pushes.filter((p) => p.address === hexOf(ADDRESS_A));
  A.equal(ofB.length, pcs.length);
  A.ok(ofB.every((p) => p.position === undefined), 'a step of the unbound class carries a source position');
  A.equal(rungs.get(hexOf(ADDRESS_B)), recording.RUNG_BYTECODE_VALUE);
  A.ok(ofA.every((p) => p.position !== undefined), 'the pinned class lost its positions');
  const bundles = resolution.sourceBundlesFor(both);
  A.deepEqual(bundles.map((b) => [b.address, b.binding]), [[ADDRESS_A, 'pinned-package']]);
});

// ---------------------------------------------------------------------------------------------
// T6 — the lockfile pin
// ---------------------------------------------------------------------------------------------
await arm('T6 the lockfile check pins the installed package and refuses a mismatched lockfile', async () => {
  A.equal(typeof sources.lockfilePinOf, 'function', 'artifact_sources.mjs exports no lockfilePinOf');
  const name = sources.PROTOCOL_CONTRACTS_PACKAGE;
  const ok = sources.lockfilePinOf(PACKAGE_ROOT, name);
  A.equal(ok.pinned, true, `the installed package is not pinned: ${ok.reason}`);
  A.match(ok.integrity, /^sha512-/);
  const scratch = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'debug-binding-'));
  try {
    const lock = JSON.parse(readFileSync(join(root, 'replay/package-lock.json'), 'utf8'));
    lock.packages[`node_modules/${name}`].integrity = `sha512-${Buffer.alloc(64).toString('base64')}`;
    const altLock = join(scratch, 'package-lock.json');
    writeFileSync(altLock, JSON.stringify(lock));
    const refused = sources.lockfilePinOf(PACKAGE_ROOT, name, { lockfilePath: altLock });
    A.equal(refused.pinned, false, 'a lockfile whose integrity differs from the install was accepted');
    A.match(refused.reason, /integrity/);
    // A lock entry at the right version and integrity, but resolved from somewhere other than the
    // registry's tarball for that release, is not a pin.
    const local = JSON.parse(readFileSync(join(root, 'replay/package-lock.json'), 'utf8'));
    local.packages[`node_modules/${name}`].resolved = 'file:../vendor/protocol-contracts-6.0.0.tgz';
    const localLock = join(scratch, 'package-lock.local.json');
    writeFileSync(localLock, JSON.stringify(local));
    const notRegistry = sources.lockfilePinOf(PACKAGE_ROOT, name, { lockfilePath: localLock });
    A.equal(notRegistry.pinned, false, 'a lock entry resolved from a file: tarball was accepted');
    A.match(notRegistry.reason, /resolves node_modules\/\S+ from "file:/, `refused for another reason: ${notRegistry.reason}`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

await arm('T6 a package release without a pin is type other and resolves unbound', async () => {
  const release = sources.readPackageArtifacts(PACKAGE_ROOT, sources.PROTOCOL_CONTRACTS_PACKAGE);
  const r = await resolve(ADDRESS_A, [providers.packageArtifactProvider([release])]);
  A.equal(r.resolved, true);
  A.equal(r.artifact.sourceType, 'other', `source type is ${r.artifact.sourceType}`);
  A.equal(r.binding, 'unbound', `binding is ${r.binding}`);
});

// ---------------------------------------------------------------------------------------------
// T7 — the recorder refuses a source that is not bound
// ---------------------------------------------------------------------------------------------
/** A contract source over the pinned artifact's own debug information, with the binding fields given. */
function handBuiltSource(fields) {
  const a = pinned.artifact;
  return { address: ADDRESS_A, map: makeMap(a.debugInfo, a.bytecode.length, a.files),
    proof: pinned.reason, corroboration: pinned.corroboration, origin: a.origin, pin: pinned.pin,
    admitted: true, ...fields };
}

await arm('T7 buildSettledRecording refuses, by name, a source that is not bound', async () => {
  A.equal(typeof recording.ContractSourceNotBound, 'function', 'recording.ts exports no ContractSourceNotBound');
  const pcs = mappedPcsOf(pinned.artifact.debugInfo).slice(0, 4);
  const cases = [
    ['binding unbound', { binding: 'unbound', bindingRefusal: null }],
    ['binding missing', { bindingRefusal: null }],
    ['refusal debug-conflict', { binding: 'pinned-package', bindingRefusal: 'debug-conflict' }],
    ['refusal missing', { binding: 'pinned-package' }],
    ['binding not a known value', { binding: 'explorer', bindingRefusal: null }],
  ];
  for (const [label, fields] of cases) {
    let refused = null;
    let rungs = null;
    try {
      ({ rungs } = recordThrough([handBuiltSource(fields)], [[ADDRESS_A, pcs]]));
    } catch (err) {
      refused = err;
    }
    A.ok(refused !== null, `${label}: the source was recorded (rungs ${JSON.stringify([...(rungs ?? [])])})`);
    A.equal(refused.name, 'ContractSourceNotBound', `${label}: refused as ${refused.name}: ${refused.message}`);
    A.ok(refused instanceof recording.ContractSourceNotBound, `${label}: not a ContractSourceNotBound`);
  }
  // A bound source is still recorded at source level when it is in a list with nothing else.
  const { rungs } = recordThrough([handBuiltSource({ binding: 'pinned-package', bindingRefusal: null })],
    [[ADDRESS_A, pcs]]);
  A.equal(rungs.get(ADDRESS_A.slice(2).padStart(64, '0')), recording.RUNG_SOURCE_VALUE,
    'a bound source was not recorded at source level');
});

await arm('T7 one unbound source refuses the whole list, before any rung is declared', async () => {
  const pcs = mappedPcsOf(pinned.artifact.debugInfo).slice(0, 4);
  const declared = [];
  const list = [
    handBuiltSource({ binding: 'pinned-package', bindingRefusal: null }),
    { ...handBuiltSource({ binding: 'unbound', bindingRefusal: 'debug-conflict' }), address: ADDRESS_B },
  ];
  const writer = { declareRung: (a, r) => declared.push(r), call() {}, returnFrame() {}, push() {},
    logEvent() {}, internPath: () => 0, close() { throw new Error('closed'); } };
  const steps = pcs.map((pc) => ({ contextId: 0, pc, opcode: 1, gasUsed: { l2Gas: 1, daGas: 0 },
    contractAddress: new Uint8Array(Buffer.from(ADDRESS_A.slice(2).padStart(64, '0'), 'hex')) }));
  A.throws(() => recording.buildSettledRecording(writer, {
    txHash: `0x${'2'.repeat(64)}`, contracts: [{ address: ADDRESS_A }, { address: ADDRESS_B }],
  }, { instructionsExecuted: steps.length }, steps, list), (err) => err.name === 'ContractSourceNotBound'
    && err.address === ADDRESS_B);
  A.deepEqual(declared, [], 'a rung was declared before the refusal');
});

// ---------------------------------------------------------------------------------------------
// T8 — an unbound resolution carries no debug information at all
// ---------------------------------------------------------------------------------------------
/** Every debug field a resolution's artifacts carry, by name. */
const debugFieldsOf = (r) => [r.artifact, ...r.agreeing].flatMap((a) =>
  ['debugInfo', 'files', 'debug_symbols', 'debugSymbols', 'file_map', 'fileMap', 'function_locations']
    .filter((k) => k in a));

await arm('T8 the debug information of an unbound resolution is removed when the resolver returns', async () => {
  const conflict = await resolve(ADDRESS_A, [explorerProvider(altered()), packageProvider()]);
  for (const [label, r] of [['explorer only', explorerOnly], ['debug-conflict', conflict]]) {
    A.equal(r.binding, 'unbound', `${label}: binding is ${r.binding}`);
    A.deepEqual(debugFieldsOf(r), [], `${label}: the resolution still carries debug fields`);
    const text = JSON.stringify(r, (k, v) => (v instanceof Map ? [...v.values()] : v));
    A.ok(!text.includes('// different text'), `${label}: an altered source text is readable from the resolution`);
    A.ok(!text.includes('other_'), `${label}: an altered function location is readable from the resolution`);
    // What was proved stays: the bytecode, the hashes and the digest a conflict is reported with.
    A.ok(r.artifact.bytecode.length > 0, `${label}: the proved bytecode was removed too`);
    A.equal(r.artifact.artifactHash, contractClass.artifactHash, `${label}: the artifact hash was removed`);
    A.match(r.artifact.debugDigest, /^[0-9a-f]{64}$|^0x[0-9a-f]+$/i, `${label}: the debug digest was removed`);
  }
  // The control: a pinned-package resolution keeps its debug information.
  A.ok('debugInfo' in pinned.artifact && 'files' in pinned.artifact, 'the pinned resolution lost its debug information');
});

// ---------------------------------------------------------------------------------------------
// T9 — function locations are part of the debug digest
// ---------------------------------------------------------------------------------------------
/** The installed FeeJuice with only its function locations renamed. */
function renamedFunctionsOnly() {
  const raw = genuine();
  let renamed = 0;
  for (const entry of Object.values(raw.file_map)) {
    for (const loc of entry.function_locations ?? []) {
      loc.name = `renamed_${loc.name}`;
      renamed += 1;
    }
  }
  if (renamed === 0) throw new Error('the installed FeeJuice has no function_locations to rename');
  return raw;
}

await arm('T9 candidates that differ only in function_locations refuse as debug-conflict, either order', async () => {
  const v = await resolution.verifyCandidate(
    { distributor: 'aztecscan', sourceType: 'explorer', origin: 'test', raw: renamedFunctionsOnly() },
    contractClass, artifactCrypto);
  A.equal(v.fault, undefined, `the renamed candidate did not verify: ${v.fault} ${v.detail}`);
  // Precondition: the debug symbols and the source texts are the package's own.
  A.deepEqual(v.debugInfo, pinned.artifact.debugInfo, 'the debug symbols differ, not only the function locations');
  A.deepEqual([...v.files.values()].map((f) => [f.path, f.source]),
    [...pinned.artifact.files.values()].map((f) => [f.path, f.source]), 'the source texts differ');
  A.notEqual(v.debugDigest, pinned.artifact.debugDigest, 'the digest does not cover function_locations');
  for (const order of [
    [packageProvider(), explorerProvider(renamedFunctionsOnly())],
    [explorerProvider(renamedFunctionsOnly()), packageProvider()],
  ]) {
    const r = await resolve(ADDRESS_A, order);
    A.equal(r.bindingRefusal, 'debug-conflict', `refusal is ${r.bindingRefusal}`);
    A.equal(r.binding, 'unbound', `binding is ${r.binding}`);
    A.notEqual(r.corroboration, 'corroborated', 'differing function names counted as agreeing');
  }
});

// The same function locations listed in another order are the same debug information: the digest
// sorts them, so a producer's list order neither conflicts nor changes the digest.
function reorderedFunctionLocations() {
  const raw = genuine();
  let reordered = 0;
  for (const entry of Object.values(raw.file_map)) {
    const locs = entry.function_locations ?? [];
    if (locs.length > 1) {
      locs.reverse();
      reordered += 1;
    }
  }
  if (reordered === 0) throw new Error('the installed FeeJuice has no file with two function_locations');
  return raw;
}

await arm('T9 the same function_locations in another order have the same digest and corroborate', async () => {
  const v = await resolution.verifyCandidate(
    { distributor: 'aztecscan', sourceType: 'explorer', origin: 'test', raw: reorderedFunctionLocations() },
    contractClass, artifactCrypto);
  A.equal(v.fault, undefined, `the reordered candidate did not verify: ${v.fault} ${v.detail}`);
  A.equal(v.debugDigest, pinned.artifact.debugDigest, 'the digest depends on the function locations\' order');
  const r = await resolve(ADDRESS_A, [explorerProvider(reorderedFunctionLocations()), packageProvider()]);
  A.equal(r.bindingRefusal, null, `a reordering refused as ${r.bindingRefusal}`);
  A.equal(r.binding, 'pinned-package', `binding is ${r.binding}`);
  A.equal(r.corroboration, 'corroborated', `corroboration is ${r.corroboration}`);
});

// ---------------------------------------------------------------------------------------------
// T10 — a location outside its file is refused, not clamped
// ---------------------------------------------------------------------------------------------
// A two-pc debug map over a one-line file: pc 0 names offset 3 (inside), pc 1 names an offset past
// the end of the file. Hand-built because no shipped artifact carries a defect like this.
const SHORT_FILE = { path: '/src/main.nr', source: 'fn main() {}\n' };
const OUT_OF_RANGE_DEBUG_INFO = {
  brillig_locations: { 0: { 0: 1, 1: 2 } },
  location_tree: { locations: [
    { parent: null, value: { file: 0, span: { start: 0, end: 0 } } },
    { parent: 0, value: { file: 1, span: { start: 3, end: 4 } } },
    { parent: 0, value: { file: 1, span: { start: 9999, end: 10000 } } },
  ] },
};

await arm('T10 an offset outside its file is refused by name, and the end of the file is accepted', async () => {
  const { lineColumnOf, SourceLocationOutOfRange } = sourceMapModule;
  A.equal(typeof SourceLocationOutOfRange, 'function', 'source_map.ts exports no SourceLocationOutOfRange');
  const src = SHORT_FILE.source;
  for (const offset of [src.length + 1, src.length + 1000, -1, 1.5]) {
    A.throws(() => lineColumnOf(src, offset), (err) => err.name === 'SourceLocationOutOfRange',
      `offset ${offset} was not refused (answered ${JSON.stringify((() => { try { return lineColumnOf(src, offset); } catch { return null; } })())})`);
  }
  A.deepEqual(lineColumnOf(src, src.length), { line: 2, column: 1 }, 'the end of the file is not a position');
  A.deepEqual(lineColumnOf(src, 3), { line: 1, column: 4 });
});

await arm('T10 the recorder leaves a step whose location is outside its file unpositioned, and says why', async () => {
  const files = new Map([[1, SHORT_FILE]]);
  const map = makeMap(OUT_OF_RANGE_DEBUG_INFO, 2, files);
  A.notEqual(map.positionFor(0), null, 'the in-range pc lost its position');
  A.equal(map.positionFor(1), null, 'the out-of-range pc was given a position');
  A.equal(map.framesFor(1), null, 'the out-of-range pc was given frames');
  A.equal(map.outOfRangeLocations, 2, `outOfRangeLocations is ${map.outOfRangeLocations}`);
  const source = { address: ADDRESS_A, map: makeMap(OUT_OF_RANGE_DEBUG_INFO, 2, files), proof: 'test',
    corroboration: 'single-distributor', binding: 'pinned-package', bindingRefusal: null, origin: 'test',
    pin: pinned.pin, admitted: true };
  const { rungs, pushes, hexOf } = recordThrough([source], [[ADDRESS_A, [0, 1]]]);
  A.notEqual(pushes[0].position, undefined, 'the in-range step lost its position');
  A.equal(pushes[1].position, undefined, 'the out-of-range step carries a position');
  A.equal(rungs.get(hexOf(ADDRESS_A)), recording.RUNG_FUNCTION_VALUE);
  A.match(reasons.get(hexOf(ADDRESS_A)) ?? '', /SourceLocationOutOfRange/, 'the rung reason does not name the refusal');
});

// ---------------------------------------------------------------------------------------------
// T11 — the L5 arms tools read debug information only through the binding-aware helpers
// ---------------------------------------------------------------------------------------------
// A SOURCE-TEXT arm, like T5's driver arm: both tools need the pinned historical runtime's corpus
// and the recording one needs the ct writer, neither available offline here.
await arm('T11 the L5 arms tools take debug information only through the binding-aware helpers', async () => {
  for (const tool of ['tools/run_l5_artifact_arms.mjs', 'tools/run_l5_recording_arms.mjs']) {
    const text = readFileSync(join(root, tool), 'utf8');
    A.doesNotMatch(text, /\bresolution\.(artifact|agreeing)\b/, `${tool} reads resolution.artifact directly`);
    A.match(text, /replay\.sourceLevelResolutions\(\[resolution\]\)/, `${tool} does not gate on sourceLevelResolutions`);
    A.match(text, /BINDING_AWARE && [^\n]*typeof replay\.\w+ !== 'function'/,
      `${tool} does not refuse a binding-aware runtime that lacks the helpers`);
  }
  const rec = readFileSync(join(root, 'tools/run_l5_recording_arms.mjs'), 'utf8');
  A.match(rec, /const sourcesFor = \(makeMap\) => \(BINDING_AWARE\s*\? replay\.contractSourcesFor\(\[resolution\], makeMap\)/,
    'the recording arms do not build their sources with contractSourcesFor');
  A.match(rec, /\? sourcesFor\(/, 'the arms hand buildSettledRecording something other than sourcesFor');
  A.match(rec, /namingMap = sourcesFor\(/, 'the expectation map is not built with contractSourcesFor');
});

// ---------------------------------------------------------------------------------------------
// T12 — every lockfilePinOf refusal, one arm each
// ---------------------------------------------------------------------------------------------
// A scratch copy of the four files lockfilePinOf reads (the manifest, the lockfile, the installed
// package.json and npm's record of the install), laid out as a node_modules tree, so each one can be
// changed alone. The unchanged copy must pin (the control), so a refusal below is the change's.
const PIN_NAME = sources.PROTOCOL_CONTRACTS_PACKAGE;
const PIN_KEY = `node_modules/${PIN_NAME}`;
function scratchPinTree() {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'debug-binding-pin-'));
  const packageRoot = join(dir, 'node_modules', ...PIN_NAME.split('/'));
  mkdirSync(packageRoot, { recursive: true });
  const files = {
    manifest: [join(dir, 'package.json'), join(root, 'replay/package.json')],
    lock: [join(dir, 'package-lock.json'), join(root, 'replay/package-lock.json')],
    installed: [join(packageRoot, 'package.json'), join(PACKAGE_ROOT, 'package.json')],
    record: [join(dir, 'node_modules', '.package-lock.json'), join(root, NM, '.package-lock.json')],
  };
  for (const [to, from] of Object.values(files)) writeFileSync(to, readFileSync(from));
  const edit = (which, f) => {
    const path = files[which][0];
    const json = JSON.parse(readFileSync(path, 'utf8'));
    f(json);
    writeFileSync(path, JSON.stringify(json));
  };
  const pin = () => sources.lockfilePinOf(packageRoot, PIN_NAME,
    { lockfilePath: files.lock[0], manifestPath: files.manifest[0] });
  return { dir, files, edit, pin, drop: (which) => rmSync(files[which][0]) };
}
const LOCKFILE_REFUSALS = [
  ['the manifest is unreadable', (t) => t.drop('manifest'), /the manifest is unreadable/],
  ['the manifest declares a range', (t) => t.edit('manifest', (m) => {
    (m.dependencies?.[PIN_NAME] !== undefined ? m.dependencies : m.devDependencies)[PIN_NAME] = '^6.0.0';
  }), /does not declare an exact version/],
  ['the lockfile is unreadable', (t) => t.drop('lock'), /the lockfile is unreadable/],
  ['the lockfile has no entry', (t) => t.edit('lock', (l) => { delete l.packages[PIN_KEY]; }), /has no entry/],
  ['the lockfile locks another version', (t) => t.edit('lock', (l) => { l.packages[PIN_KEY].version = '0.0.1'; }),
    /locks 0\.0\.1 and the manifest declares/],
  ['the lockfile records no sha512 integrity', (t) => t.edit('lock', (l) => {
    l.packages[PIN_KEY].integrity = 'sha1-AAAAAAAAAAAAAAAAAAAAAAAAAAA=';
  }), /records no sha512 integrity/],
  ['the lock entry is a link', (t) => t.edit('lock', (l) => { l.packages[PIN_KEY].link = true; }), /resolves node_modules/],
  ['the installed package is unreadable', (t) => t.drop('installed'), /the installed package is unreadable/],
  ['the installed package is another version', (t) => t.edit('installed', (p) => { p.version = '9.9.9'; }),
    /the installed package is \S+@9\.9\.9/],
  ['the installed package has another name', (t) => t.edit('installed', (p) => { p.name = '@other/protocol-contracts'; }),
    /the installed package is @other\/protocol-contracts@/],
  ['npm\'s record of the install is unreadable', (t) => t.drop('record'), /record of the install is unreadable/],
  ['npm\'s record names another source', (t) => t.edit('record', (r) => {
    r.packages[PIN_KEY].resolved = 'https://registry.invalid/other.tgz';
  }), /the integrity or the source does not match/],
];

await arm('T12 the unchanged scratch tree pins (control for the refusal arms)', async () => {
  const t = scratchPinTree();
  try {
    const r = t.pin();
    A.equal(r.pinned, true, `the scratch copy does not pin: ${r.reason}`);
    A.deepEqual([r.name, r.version], [PIN_NAME, JSON.parse(readFileSync(t.files.installed[0], 'utf8')).version]);
  } finally {
    rmSync(t.dir, { recursive: true, force: true });
  }
});

for (const [label, change, reason] of LOCKFILE_REFUSALS) {
  await arm(`T12 lockfilePinOf refuses when ${label}`, async () => {
    const t = scratchPinTree();
    try {
      change(t);
      const r = t.pin();
      A.equal(r.pinned, false, `${label}: accepted`);
      A.match(r.reason, reason, `${label}: refused for another reason: ${r.reason}`);
    } finally {
      rmSync(t.dir, { recursive: true, force: true });
    }
  });
}

// ---------------------------------------------------------------------------------------------
// T13 — the binding and the pin are explicit, and are never read from the origin string
// ---------------------------------------------------------------------------------------------
await arm('T13 a pinned and an unpinned release with identical package.json fields resolve differently', async () => {
  const unpinned = sources.readPackageArtifacts(PACKAGE_ROOT, PIN_NAME);
  const evidence = sources.lockfilePinOf(PACKAGE_ROOT, PIN_NAME);
  A.equal(evidence.pinned, true, `the installed package is not pinned: ${evidence.reason}`);
  const pinnedRelease = { ...unpinned, pin: { name: evidence.name, version: evidence.version,
    integrity: evidence.integrity, lockfile: evidence.lockfile } };
  const withPin = await resolve(ADDRESS_A, [providers.packageArtifactProvider([pinnedRelease])]);
  const withoutPin = await resolve(ADDRESS_A, [providers.packageArtifactProvider([unpinned])]);
  // Precondition: the human-readable origin cannot tell them apart.
  A.equal(withPin.artifact.origin, withoutPin.artifact.origin, 'the origin strings already differ');
  A.equal(withPin.binding, 'pinned-package', `pinned release: binding is ${withPin.binding}`);
  A.deepEqual(withPin.pin, { name: PIN_NAME, version: evidence.version, integrity: evidence.integrity },
    'the pinned release does not carry its lockfile pin');
  A.match(withPin.pin.integrity, /^sha512-/);
  A.equal(withoutPin.binding, 'unbound', `unpinned release: binding is ${withoutPin.binding}`);
  A.equal(withoutPin.pin, null, 'the unpinned release carries a pin');

  // The same decision, copied, in every record the runtime writes for the class.
  const [bundle] = resolution.sourceBundlesFor([withPin]);
  A.deepEqual([bundle.binding, bundle.pin], [withPin.binding, withPin.pin], 'the source bundle differs');
  A.deepEqual(resolution.sourceBundlesFor([withoutPin]), [], 'the unpinned release got a source bundle');
  const [src] = recording.contractSourcesFor([withPin], makeMap);
  A.deepEqual([src.binding, src.pin], [withPin.binding, withPin.pin], 'the contract source differs');
  A.deepEqual(resolution.classBindingsFor([withPin, withoutPin]).map((b) => [b.binding, b.pin]),
    [[withPin.binding, withPin.pin], ['unbound', null]], 'classBindingsFor differs from the resolutions');
  const pcs = mappedPcsOf(withPin.artifact.debugInfo).slice(0, 4);
  recordThrough([src], [[ADDRESS_A, pcs], [ADDRESS_B, pcs]],
    resolution.classBindingsFor([withPin, { ...withoutPin, address: ADDRESS_B }]));
  const provenance = logs.get(recording.RECORDING_METADATA_KEYS.sourceProvenance) ?? '';
  A.ok(provenance.includes(`${ADDRESS_A} rung=${recording.RUNG_SOURCE_VALUE} `)
    && provenance.includes(`binding=pinned-package pin=${PIN_NAME}@${evidence.version} integrity=${evidence.integrity}`),
  `the container does not state the pin: ${provenance.slice(0, 600)}`);
  A.ok(provenance.includes(`${ADDRESS_B} rung=${recording.RUNG_BYTECODE_VALUE} artifact=BYTECODE-ONLY binding=unbound`),
    `the container does not state the unbound class's binding: ${provenance.slice(0, 600)}`);
});

await arm('T13 the driver reports binding and pin from the resolution, not from the origin', async () => {
  const driver = readFileSync(join(root, 'replay/tools/replay_settled_transaction.mjs'), 'utf8');
  A.match(driver, /artifacts: artifactResolutions\.map\(artifactReportEntryFor\),/,
    'the --json artifact entries are not built by artifactReportEntryFor');
  A.match(readFileSync(join(root, 'replay/tools/capture_outputs.mjs'), 'utf8'),
    /binding: r\.binding, bindingRefusal: r\.bindingRefusal, pin: r\.pin,/,
    'the --json artifact entry does not carry the resolution\'s binding and pin');
  A.match(driver, /sources, classBindingsFor\(artifactResolutions\)\)/,
    'the recording is not handed the resolutions\' bindings');
  A.doesNotMatch(driver, /origin[^\n]*(?:startsWith|includes|match|test)\(/,
    'the driver reads something out of an origin string');
});

await arm('T13 a pinned-package claim without a complete pin is type other and resolves unbound', async () => {
  const claim = (pin) => async () => [{ distributor: 'npm', sourceType: 'pinned-package', origin: 'npm:test',
    raw: genuine(), ...(pin === undefined ? {} : { pin }) }];
  for (const [label, pin] of [
    ['no pin', undefined],
    ['no integrity', { name: PIN_NAME, version: '6.0.0' }],
    ['a sha1 integrity', { name: PIN_NAME, version: '6.0.0', integrity: 'sha1-AAAA' }],
    ['a truncated sha512 integrity', { name: PIN_NAME, version: '6.0.0', integrity: 'sha512-AAAA' }],
  ]) {
    const r = await resolve(ADDRESS_A, [claim(pin)]);
    A.equal(r.artifact.sourceType, 'other', `${label}: source type is ${r.artifact.sourceType}`);
    A.equal(r.binding, 'unbound', `${label}: binding is ${r.binding}`);
    A.equal(r.pin, null, `${label}: a pin was reported`);
  }
  // A release whose pin names another version than the release is not pinned either.
  const unpinned = sources.readPackageArtifacts(PACKAGE_ROOT, PIN_NAME);
  const mismatched = { ...unpinned, pin: { name: PIN_NAME, version: '0.0.1',
    integrity: `sha512-${Buffer.alloc(64).toString('base64')}`, lockfile: 'x' } };
  const r = await resolve(ADDRESS_A, [providers.packageArtifactProvider([mismatched])]);
  A.equal(r.binding, 'unbound', `a pin for another version bound the class: ${r.binding}`);
});

// ---------------------------------------------------------------------------------------------
// T14 — a release pinned as a fixed-output fetch reproduces the chain's FeeJuice class
// ---------------------------------------------------------------------------------------------
// The release is replay/pinned-release-fetches.json's, unpacked by nix/pinned-release-fetches.nix
// and named by the dev shell in AZTEC_PINNED_RELEASE_FETCHES. Its artifacts are read as JSON data
// only. The class is the one the chain registered, from a committed capture: privateFunctionsRoot
// comes from the chain, not from the artifact, so the class id recomputed here is a check and not
// a restatement.
const FETCHED_PIN = Object.freeze({
  name: '@aztec/protocol-contracts',
  version: '5.3.0-nightly.20260819',
  integrity: 'sha512-K7nhMmz4AmyXVFFV/9J6p0lhXbAX5WZR6N+9raCPYpx8CRdEFwFRxCBLfrcIkWvj0DeMRmVCG3MLsbHm5Ow0vg==',
});
const CHAIN_FEE_JUICE = JSON.parse(readFileSync(join(root, 'replay/fixtures/chain_contract_classes.json'), 'utf8'))
  .chains['aztec-testnet'].contracts.feeJuice;
const CHAIN_FEE_JUICE_CLASS = {
  id: CHAIN_FEE_JUICE.class.id,
  artifactHash: CHAIN_FEE_JUICE.class.artifactHash,
  privateFunctionsRoot: CHAIN_FEE_JUICE.class.privateFunctionsRoot,
  packedBytecode: CHAIN_FEE_JUICE.class.packedBytecode,
};
const FEE_JUICE_CLASS_ID = '0x1f85d8b901a87b3fa9b93a44ab569ca2f5eb62412dfd58c894fdfff218be11a4';

// THE LOADER IS A v5 ONE, AND THAT IS A MEASURED CONSTRAINT, NOT A CHOICE OF CONVENIENCE. The
// working tree's @aztec-labs/stdlib 6.0.0 cannot load a 5.x artifact at all: its storage-layout
// reader expects `outputs.globals.storage` entries of the 6.x shape and throws on the 5.x one
// ("Cannot read properties of undefined (reading 'kind')"), so `verifyCandidate` under the
// shipped `artifactCrypto` rejects the fetched FeeJuice as `unrecognised-key-shape` before any
// check runs. The checks below therefore run the real `verifyCandidate` and
// `resolveContractArtifact` over an `ArtifactCrypto` bound to the 5.x @aztec/stdlib of
// orchestration/'s install (pins.json `npm.deletion_era`), the same binding helper the shipped one
// uses. Measured 2026-12-19: that install, and the 5.3.0-nightly.20260819 install of the pinned
// historical runtime, both reproduce the chain's artifact hash, public bytecode and class id.
const OM = 'orchestration/node_modules/@aztec';
const v5Abi = await mod(`${OM}/stdlib/dest/abi/index.js`);
const v5Contract = await mod(`${OM}/stdlib/dest/contract/index.js`);
const v5Crypto = providers.stdlibArtifactCrypto({
  loadContractArtifact: v5Abi.loadContractArtifact,
  parseDebugSymbols: v5Abi.parseDebugSymbols,
  computeArtifactHash: v5Contract.computeArtifactHash,
  computePublicBytecodeCommitment: v5Contract.computePublicBytecodeCommitment,
  computeContractClassId: v5Contract.computeContractClassId,
  Fr: (await mod(`${OM}/foundation/dest/curves/bn254/index.js`)).Fr,
  sha256: (await mod(`${OM}/foundation/dest/crypto/sha256/index.js`)).sha256,
});

/** The fetched releases, or a failure naming the remedy. Never a skip. */
function fetchedReleases() {
  if (!process.env.AZTEC_PINNED_RELEASE_FETCHES) {
    throw new Error('AZTEC_PINNED_RELEASE_FETCHES is not set: run this check in the dev shell '
      + '(nix develop), which builds nix/pinned-release-fetches.nix and names its output');
  }
  return sources.pinnedReleaseFetches();
}

let fetched;
await arm('T14 the reviewed fetch list pins the release by its registry tarball and sha512', async () => {
  const manifest = JSON.parse(readFileSync(join(root, 'replay/pinned-release-fetches.json'), 'utf8'));
  A.deepEqual(manifest.releases.map((r) => ({ name: r.name, version: r.version, integrity: r.integrity })),
    [FETCHED_PIN], 'the reviewed list names another release');
  A.equal(manifest.releases[0].resolved,
    'https://registry.npmjs.org/@aztec/protocol-contracts/-/protocol-contracts-5.3.0-nightly.20260819.tgz');
  const releases = fetchedReleases();
  A.equal(releases.length, 1);
  [fetched] = releases;
  A.deepEqual(fetched.pin, FETCHED_PIN, 'the fetched release does not carry the reviewed pin');
  A.equal(fetched.packageName, FETCHED_PIN.name);
  A.equal(fetched.version, FETCHED_PIN.version);
  A.ok('FeeJuice' in fetched.artifacts, `the fetched release has no FeeJuice (${Object.keys(fetched.artifacts)})`);
});

await arm('T14 the fetched FeeJuice passes all three checks against the chain\'s registered class', async () => {
  A.equal(CHAIN_FEE_JUICE_CLASS.id, FEE_JUICE_CLASS_ID, 'the committed capture names another class');
  const v = await resolution.verifyCandidate({ distributor: 'npm', sourceType: 'pinned-package', pin: FETCHED_PIN,
    origin: 'test', raw: fetched.artifacts.FeeJuice }, CHAIN_FEE_JUICE_CLASS, v5Crypto);
  A.equal(v.fault, undefined, `the fetched FeeJuice did not verify: ${v.fault} ${v.detail}`);
  A.equal(Buffer.from(v.bytecode).toString('base64'), CHAIN_FEE_JUICE_CLASS.packedBytecode,
    'the public bytecode is not byte-equal to the chain\'s');
  A.equal(v.artifactHash, CHAIN_FEE_JUICE_CLASS.artifactHash, 'the recomputed artifact hash differs');
  A.equal(v.contractClassId, FEE_JUICE_CLASS_ID, 'the recomputed class id differs');
});

let fetchedResolution;
await arm('T14 the shipped loader cannot load the 5.x artifact (why the checks above use a 5.x one)', async () => {
  const v = await resolution.verifyCandidate({ distributor: 'npm', sourceType: 'pinned-package', pin: FETCHED_PIN,
    origin: 'test', raw: fetched.artifacts.FeeJuice }, CHAIN_FEE_JUICE_CLASS, artifactCrypto);
  A.equal(v.fault, 'unrecognised-key-shape', `the 6.x loader now answers ${v.fault}: re-measure and revisit T14`);
});

await arm('T14 the shipped provider list offers the fetched FeeJuice as pinned-package with exactly the fetch pin', async () => {
  const offered = await sources.liveChainProviders()[0](CHAIN_FEE_JUICE_CLASS);
  const fromFetch = offered.filter((c) => c.pin?.name === FETCHED_PIN.name);
  A.ok(fromFetch.length > 0, 'the default provider list does not offer the fetched release');
  for (const c of fromFetch) {
    A.equal(c.sourceType, 'pinned-package');
    A.deepEqual(c.pin, FETCHED_PIN, 'a fetched candidate carries another pin');
  }
});

await arm('T14 the resolver resolves the chain\'s FeeJuice pinned-package with exactly the fetch pin', async () => {
  const providerList = sources.liveChainProviders({ pinnedFetches: fetchedReleases() });
  fetchedResolution = await resolveContractArtifact(CHAIN_FEE_JUICE.address, CHAIN_FEE_JUICE_CLASS, providerList, v5Crypto);
  A.equal(fetchedResolution.resolved, true, `not resolved: ${fetchedResolution.reason}`);
  A.equal(fetchedResolution.contractClassId, FEE_JUICE_CLASS_ID);
  A.equal(fetchedResolution.binding, 'pinned-package', `binding is ${fetchedResolution.binding}`);
  A.equal(fetchedResolution.bindingRefusal, null);
  A.deepEqual(fetchedResolution.pin, FETCHED_PIN, 'the resolution does not state the fetch pin exactly');
  A.equal(fetchedResolution.artifact.sourceType, 'pinned-package');
});

await arm('T14 a fetched tree whose pin.json differs from the reviewed list is refused, not offered', async () => {
  const store = join(process.env.AZTEC_PINNED_RELEASE_FETCHES, sources.pinnedReleaseDirName(FETCHED_PIN));
  const scratch = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'pinned-fetch-'));
  try {
    const dir = join(scratch, sources.pinnedReleaseDirName(FETCHED_PIN));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'release.tgz'), readFileSync(join(store, 'release.tgz')));
    const pinJson = JSON.parse(readFileSync(join(store, 'pin.json'), 'utf8'));
    writeFileSync(join(dir, 'pin.json'), JSON.stringify(pinJson));
    A.equal(sources.pinnedReleaseFetches({ root: scratch }).length, 1, 'the unchanged scratch copy is refused (control)');
    for (const field of ['name', 'version', 'resolved', 'integrity']) {
      writeFileSync(join(dir, 'pin.json'), JSON.stringify({ ...pinJson, [field]: `${pinJson[field]}x` }));
      A.throws(() => sources.pinnedReleaseFetches({ root: scratch }), new RegExp(`records ${field}=`),
        `a pin.json with another ${field} was offered`);
    }
    A.throws(() => sources.pinnedReleaseFetches({ root: join(scratch, 'absent') }), /no readable pin\.json/);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// T15 — an admitted class keeps its Noir names and paths (the control for T16)
// ---------------------------------------------------------------------------------------------
const RECORDER_FRAME = /^(?:enqueued-call-\d+|context\d+)$/;

/** A `makeMap` that counts its calls, so an arm can assert no path of a class was interned. */
function countingMakeMap() {
  const counter = { calls: 0 };
  return { counter, makeMap: (d, n, f) => { counter.calls += 1; return makeMap(d, n, f); } };
}

/** The file paths and function names a resolution's debug information carries. */
function debugTextsOf(raw, files) {
  const paths = [...files.values()].map((f) => f.path).filter((p) => p.length > 0);
  const names = Object.values(raw.file_map).flatMap((e) => (e.function_locations ?? []).map((l) => l.name))
    .filter((n) => n.length >= 8);
  return { paths: [...new Set(paths)], names: [...new Set(names)] };
}

for (const [label, get, raw] of [
  ['the installed 6.0.0 release', () => pinned, genuine],
  ['the fetched 5.3.0-nightly release', () => fetchedResolution, () => fetched.artifacts.FeeJuice],
]) {
  await arm(`T15 an admitted class (${label}) is recorded with its Noir names, paths and lines`, async () => {
    const r = get();
    A.equal(sourceDisplay.isAdmittedForDisplay(r), true, `${label}: not admitted (pin ${JSON.stringify(r.pin)})`);
    const { counter, makeMap: mm } = countingMakeMap();
    const list = recording.contractSourcesFor([r], mm);
    A.equal(list.length, 1, `${label}: contractSourcesFor dropped an admitted class`);
    A.equal(counter.calls, 1);
    const pcs = mappedPcsOf(r.artifact.debugInfo).slice(0, 24);
    const { rungs, pushes, calls, hexOf } = recordThrough(list, [[r.address, pcs]]);
    A.equal(rungs.get(hexOf(r.address)), recording.RUNG_SOURCE_VALUE);
    A.ok(pushes.every((p) => p.position !== undefined), `${label}: a step lost its position`);
    const noirFrames = calls.filter((c) => !RECORDER_FRAME.test(c.name));
    A.ok(noirFrames.length > 0, `${label}: no Noir function frame was opened (${calls.map((c) => c.name)})`);
    A.ok(calls.some((c) => c.pathId !== undefined), `${label}: no frame carries a path`);
    const { names } = debugTextsOf(raw(), r.artifact.files);
    A.ok(noirFrames.some((c) => names.some((n) => c.name.includes(n))),
      `${label}: no frame is named from the artifact's function table (detector control)`);
    const provenance = logs.get(recording.RECORDING_METADATA_KEYS.sourceProvenance) ?? '';
    A.ok(provenance.includes(`artifact=${r.artifact.origin}`)
      && provenance.includes(`pin=${r.pin.name}@${r.pin.version} integrity=${r.pin.integrity}`),
    `${label}: the provenance does not name the admitted release`);
  });
}

// ---------------------------------------------------------------------------------------------
// T16 — a class bound from a release NOT on the list gets only the recorder's own frames
// ---------------------------------------------------------------------------------------------
const OTHER_INTEGRITY = `sha512-${Buffer.alloc(64, 7).toString('base64')}`;
const INSTALLED_PIN = () => pinned.pin;
const NOT_LISTED = [
  ['its version differs', () => ({ ...INSTALLED_PIN(), version: '6.0.1' })],
  ['its integrity differs', () => ({ ...INSTALLED_PIN(), integrity: OTHER_INTEGRITY })],
  ['its name differs', () => ({ ...INSTALLED_PIN(), name: '@aztec-labs/protocol-contracts-fork' })],
  ['no field matches', () => ({ name: '@example/protocol-contracts', version: '1.0.0', integrity: OTHER_INTEGRITY })],
];

/** The installed artifacts, re-labelled as a release that carries `pin` (so it is bound by it). */
const releaseWith = (pin) => ({ packageName: pin.name, version: pin.version,
  artifacts: sources.readPackageArtifacts(PACKAGE_ROOT, PIN_NAME).artifacts, pin: { ...pin, lockfile: 'test' } });

for (const [label, pinOf] of NOT_LISTED) {
  await arm(`T16 a class bound from a release whose ${label.replace(/^its /, '')} is recorded without debug information`, async () => {
    const pin = pinOf();
    const r = await resolve(ADDRESS_B, [providers.packageArtifactProvider([releaseWith(pin)])]);
    // Precondition: the class IS bound, by exactly that pin; only admission can withhold it.
    A.equal(r.binding, 'pinned-package', `${label}: binding is ${r.binding}`);
    A.deepEqual(r.pin, pin, `${label}: the resolution states another pin`);
    A.equal(sourceDisplay.isAdmittedPin(pin), false, `${label}: the pin is admitted`);
    // The recording first: what reaches the container is the property; the helpers after it are how.
    const { counter, makeMap: mm } = countingMakeMap();
    const list = recording.contractSourcesFor([pinned, r], mm);
    const pcs = mappedPcsOf(pinned.artifact.debugInfo).slice(0, 24);
    const { rungs, pushes, calls, texts, hexOf } = recordThrough(list, [[ADDRESS_A, pcs], [ADDRESS_B, pcs]],
      resolution.classBindingsFor([pinned, r]));
    const ofB = calls.filter((c) => c.address === hexOf(ADDRESS_B));
    A.ok(ofB.length > 0, 'precondition: no frame was opened for the class');
    A.deepEqual(ofB.filter((c) => !RECORDER_FRAME.test(c.name)).map((c) => c.name), [],
      `${label}: a Noir function frame was opened for a class that is not admitted`);
    A.ok(ofB.every((c) => c.pathId === undefined), `${label}: a frame of the class carries a path`);
    A.ok(pushes.filter((p) => p.address === hexOf(ADDRESS_B)).every((p) => p.position === undefined),
      `${label}: a step of the class carries a source position`);
    A.equal(rungs.get(hexOf(ADDRESS_B)), recording.RUNG_BYTECODE_VALUE);
    // The admitted class beside it keeps its frames (control within the same recording).
    A.ok(calls.some((c) => c.address === hexOf(ADDRESS_A) && !RECORDER_FRAME.test(c.name)),
      `${label}: the admitted class lost its Noir frames`);
    // No text the recording writes carries this class's debug information or its origin.
    const { paths, names } = debugTextsOf(genuine(), pinned.artifact.files);
    const provenance = logs.get(recording.RECORDING_METADATA_KEYS.sourceProvenance) ?? '';
    const entryOfB = provenance.split(' || ').find((e) => e.startsWith(`${ADDRESS_B} `)) ?? '';
    A.equal(entryOfB, `${ADDRESS_B} rung=${recording.RUNG_BYTECODE_VALUE} artifact=BYTECODE-ONLY binding=pinned-package admitted=no classSource=node`,
      `${label}: the provenance entry is ${JSON.stringify(entryOfB)}`);
    const step = logs.get(recording.RECORDING_METADATA_KEYS.stepProducer) ?? '';
    A.ok(paths.length > 0 && names.length > 0, 'precondition: the artifact carries paths and names');
    // Every text but the admitted class's own provenance entry: the class's origin, any source path
    // or function name of its artifact, and (unless shared with the admitted class) its integrity.
    const entryOfA = provenance.split(' || ').find((e) => e.startsWith(`${ADDRESS_A} `)) ?? '';
    // The admitted class shares this artifact, so its own rung reason and provenance entry are left
    // out; everything else the recording wrote is searched.
    const reasonOfA = reasons.get(hexOf(ADDRESS_A));
    const others = texts.filter((t) => t !== reasonOfA).map((t) => t.replace(entryOfA, ''))
      .concat([entryOfB, reasons.get(hexOf(ADDRESS_B)) ?? '', step]);
    for (const text of others) {
      A.ok(!text.includes(r.artifact.origin), `${label}: the class's origin reached a record`);
      if (pin.integrity !== INSTALLED_PIN().integrity) {
        A.ok(!text.includes(pin.integrity), `${label}: the class's pin reached a record`);
      }
      A.deepEqual(paths.filter((p) => text.includes(p)), [], `${label}: a source path reached a record`);
      A.deepEqual(names.filter((n) => text.includes(n)), [], `${label}: a function name reached a record`);
    }
    A.deepEqual(list.map((x) => x.address), [ADDRESS_A], `${label}: contractSourcesFor kept a class that is not admitted`);
    A.equal(counter.calls, 1, `${label}: a source map (and so its paths) was built for the class that is not admitted`);
    A.equal(typeof recording.admittedForRecording, 'function', 'recording.ts exports no admittedForRecording');
    A.deepEqual(recording.admittedForRecording([pinned, r]).map((x) => x.address), [ADDRESS_A]);
  });
}

await arm('T16 buildSettledRecording refuses a hand-built source that is bound and not admitted, before any rung', async () => {
  A.equal(typeof recording.ContractSourceNotAdmitted, 'function', 'recording.ts exports no ContractSourceNotAdmitted');
  const pcs = mappedPcsOf(pinned.artifact.debugInfo).slice(0, 4);
  for (const [label, pinOf] of [...NOT_LISTED, ['it has no pin', () => null],
    ['it carries an extra field', () => ({ ...INSTALLED_PIN(), lockfile: 'x' })]]) {
    const declared = [];
    const writer = { declareRung: (a, rr) => declared.push(rr), call() {}, returnFrame() {}, push() {},
      logEvent() {}, internPath: () => 0, close() { throw new Error('closed'); } };
    const steps = pcs.map((pc) => ({ contextId: 0, pc, opcode: 1, gasUsed: { l2Gas: 1, daGas: 0 },
      contractAddress: new Uint8Array(Buffer.from(ADDRESS_A.slice(2).padStart(64, '0'), 'hex')) }));
    A.throws(() => recording.buildSettledRecording(writer, {
      txHash: `0x${'3'.repeat(64)}`, contracts: [{ address: ADDRESS_A }],
    }, { instructionsExecuted: steps.length }, steps, [handBuiltSource({ binding: 'pinned-package',
      bindingRefusal: null, pin: pinOf() })]), (err) => err.name === 'ContractSourceNotAdmitted',
    `${label}: not refused as ContractSourceNotAdmitted`);
    A.deepEqual(declared, [], `${label}: a rung was declared before the refusal`);
  }
});

await arm('T16 a class that is bound and not admitted publishes no source bundle and no report sources', async () => {
  const outputs = await mod('replay/tools/capture_outputs.mjs');
  const r = await resolve(ADDRESS_B, [providers.packageArtifactProvider([releaseWith({ ...INSTALLED_PIN(), version: '6.0.1' })])]);
  A.deepEqual([r.binding, sourceDisplay.isAdmittedPin(r.pin)], ['pinned-package', false], 'precondition: bound and not admitted');
  // The bundles: only the admitted address, through the function itself.
  A.deepEqual(resolution.sourceBundlesFor([pinned, r]).map((b) => b.address), [ADDRESS_A],
    'sourceBundlesFor kept a class that is not admitted');
  // The --sources file: for a transaction whose only bound class is not admitted it is written
  // with an EMPTY bundles array (the driver always writes the file when --sources is given).
  const doc = outputs.sourcesDocumentFor({ txHash: '0xtx', sourceLevel: false, resolutions: [r] });
  A.deepEqual(doc, { txHash: '0xtx', sourceLevel: false, bundles: [] }, `the --sources file is ${JSON.stringify(doc).slice(0, 200)}`);
  const { paths } = debugTextsOf(genuine(), pinned.artifact.files);
  const docText = JSON.stringify(outputs.sourcesDocumentFor({ txHash: '0xtx', sourceLevel: false, resolutions: [pinned, r] }));
  A.equal(JSON.parse(docText).bundles.length, 1);
  A.ok(!docText.includes(ADDRESS_B), 'the not-admitted class appears in the --sources file');
  // The report: binding and pin kept, source files not listed.
  const entry = outputs.artifactReportEntryFor(r);
  A.deepEqual([entry.binding, entry.bindingRefusal, entry.pin], ['pinned-package', null, r.pin],
    'the report lost the binding or the pin of the class that is not admitted');
  A.equal(entry.admitted, false, `the report states admitted=${entry.admitted} for a class that is not admitted`);
  A.equal(resolution.classBindingsFor([r])[0].admitted, false, 'classBindingsFor admits the class');
  A.ok(!('sources' in entry) && !('sourceFiles' in entry), 'the report lists the source files of a class that is not admitted');
  A.deepEqual(paths.filter((p) => JSON.stringify(entry).includes(p)), [], 'a source path reached the report');
  // Control: an admitted class's report entry lists its files.
  const admitted = outputs.artifactReportEntryFor(pinned);
  A.ok(Array.isArray(admitted.sources) && admitted.sources.length === pinned.artifact.files.size,
    'the admitted class lost its report sources (control)');
  A.equal(admitted.admitted, true, 'the report does not state admitted=true for the admitted class');
  A.equal(resolution.sourceBundlesFor([pinned])[0].admitted, true, 'the admitted bundle does not state admitted');
});

await arm('T16 isAdmittedPin admits exactly the listed releases, every field compared', async () => {
  for (const r of sourceDisplay.SOURCE_DISPLAY_RELEASES) {
    const exact = { name: r.name, version: r.version, integrity: r.integrity };
    A.equal(sourceDisplay.isAdmittedPin(exact), true, `${r.name}@${r.version} is not admitted`);
    for (const field of ['name', 'version', 'integrity']) {
      A.equal(sourceDisplay.isAdmittedPin({ ...exact, [field]: `${exact[field]}x` }), false,
        `${r.name}@${r.version} with another ${field} is admitted`);
      const without = { ...exact };
      delete without[field];
      A.equal(sourceDisplay.isAdmittedPin(without), false, `${r.name}@${r.version} without ${field} is admitted`);
    }
    A.equal(sourceDisplay.isAdmittedPin({ ...exact, extra: 1 }), false, 'a pin with an extra field is admitted');
    A.equal(sourceDisplay.isAdmittedForDisplay({ binding: 'unbound', bindingRefusal: null, pin: exact }), false);
    A.equal(sourceDisplay.isAdmittedForDisplay({ binding: 'rebuilt', bindingRefusal: null, pin: exact }), false);
    A.equal(sourceDisplay.isAdmittedForDisplay({ binding: 'pinned-package', bindingRefusal: 'debug-conflict', pin: exact }), false);
    A.equal(sourceDisplay.isAdmittedForDisplay({ binding: 'pinned-package', pin: exact }), false, 'a missing refusal field is admitted');
    A.equal(sourceDisplay.isAdmittedForDisplay({ binding: 'pinned-package', bindingRefusal: null, pin: exact }), true);
  }
  for (const v of [null, undefined, 'x', [], { name: 1, version: 2, integrity: 3 }]) {
    A.equal(sourceDisplay.isAdmittedPin(v), false, `${JSON.stringify(v)} is admitted`);
  }
  // The two pins this tree produces are on the list: the installed release and the fetched one.
  A.equal(sourceDisplay.isAdmittedPin(INSTALLED_PIN()), true, 'the installed release is not admitted');
  A.equal(sourceDisplay.isAdmittedPin(FETCHED_PIN), true, 'the fetched release is not admitted');
});

await arm('T16 the driver opens the session at rung 1 only for an admitted class', async () => {
  const driver = readFileSync(join(root, 'replay/tools/replay_settled_transaction.mjs'), 'utf8');
  A.match(driver, /const anythingResolved = admittedForRecording\(sourceLevelResolutions\(artifactResolutions\)\)\.length > 0;/,
    'the session rung is not decided over the admitted resolutions');
});

// ---------------------------------------------------------------------------------------------
// T18 — the recorded admission always agrees with the debug data recorded beside it
// ---------------------------------------------------------------------------------------------
// The runtime RECORDS its admission (the report's `admitted`, a class binding's `admitted`, the
// container's `admitted=yes|no`) so a consumer can intersect it with its own current list. Over a
// mixed set (admitted, bound and not admitted, unbound, unresolved) every record of admission must
// equal whether a bundle was published, whether the report lists sources and whether Noir names
// reached the recording, for every class.
await arm('T18 over a mixed set, recorded admission === bundle published === sources listed === names emitted', async () => {
  const outputs = await mod('replay/tools/capture_outputs.mjs');
  const ADDRESS_C = `0x${'0'.repeat(63)}7`;
  const ADDRESS_D = `0x${'0'.repeat(63)}8`;
  const notAdmitted = await resolve(ADDRESS_B,
    [providers.packageArtifactProvider([releaseWith({ ...INSTALLED_PIN(), integrity: OTHER_INTEGRITY })])]);
  const unbound = { ...explorerOnly, address: ADDRESS_C };
  const unresolved = await resolve(ADDRESS_D, []);
  A.equal(unresolved.resolved, false, 'precondition: the class with no candidate resolved');
  const set = [pinned, notAdmitted, unbound, unresolved];
  const expected = new Map([[ADDRESS_A, true], [ADDRESS_B, false], [ADDRESS_C, false], [ADDRESS_D, false]]);
  const bundled = new Set(resolution.sourceBundlesFor(set).map((b) => b.address));
  const reportOf = new Map(set.map((r) => [r.address, outputs.artifactReportEntryFor(r)]));
  const bindingOf = new Map(resolution.classBindingsFor(set).map((b) => [b.address, b]));
  const pcs = mappedPcsOf(pinned.artifact.debugInfo).slice(0, 24);
  const { calls, hexOf } = recordThrough(recording.contractSourcesFor(set, makeMap),
    set.map((r) => [r.address, pcs]), resolution.classBindingsFor(set));
  const provenance = logs.get(recording.RECORDING_METADATA_KEYS.sourceProvenance) ?? '';
  for (const r of set) {
    const want = expected.get(r.address);
    const report = reportOf.get(r.address);
    const named = calls.some((c) => c.address === hexOf(r.address) && !RECORDER_FRAME.test(c.name));
    const entry = provenance.split(' || ').find((e) => e.startsWith(`${r.address} `)) ?? '';
    const facts = {
      reportAdmitted: report.admitted,
      bindingAdmitted: r.resolved ? bindingOf.get(r.address).admitted : false,
      bundle: bundled.has(r.address),
      sourcesListed: 'sources' in report,
      namesEmitted: named,
      provenanceAdmitted: / admitted=yes( |$)/.test(entry) ? true : / admitted=no( |$)/.test(entry) ? false : 'absent',
    };
    for (const [k, v] of Object.entries(facts)) {
      A.equal(v, want, `${r.address}: ${k} is ${v}, expected ${want} (${JSON.stringify(facts)})`);
    }
    A.equal(typeof report.admitted, 'boolean', `${r.address}: the report entry states no admission`);
  }
  // Bound and not admitted keeps its binding and pin in the report.
  A.deepEqual([reportOf.get(ADDRESS_B).binding, reportOf.get(ADDRESS_B).pin], ['pinned-package', notAdmitted.pin]);
});

// ---------------------------------------------------------------------------------------------
// T19 — the loader for each release major: 5.x from orchestration/'s pinned stdlib, 6.x as before
// ---------------------------------------------------------------------------------------------
// The driver resolves with `artifactLoaders()` (artifact_sources.mjs): a closed map {5, 6}. These
// arms drive that exact object through the real resolver.
const ORCH_LOCK = JSON.parse(readFileSync(join(root, 'orchestration/package-lock.json'), 'utf8'));
const REPLAY_LOCK = JSON.parse(readFileSync(join(root, 'replay/package-lock.json'), 'utf8'));
const lockPinOf = (lock, name) => {
  const e = lock.packages[`node_modules/${name}`];
  return { name, version: e.version, integrity: e.integrity };
};
const V5_STDLIB = lockPinOf(ORCH_LOCK, '@aztec/stdlib');
const V6_STDLIB = lockPinOf(REPLAY_LOCK, '@aztec-labs/stdlib');
let loaders;

await arm('T19 the loader map is exactly {5, 6}, each verified against its own lockfile at load', async () => {
  loaders = await sources.artifactLoaders();
  A.deepEqual(loaders.absent, {}, `a loader is absent: ${JSON.stringify(loaders.absent)}`);
  A.deepEqual([...loaders.byMajor.keys()].sort(), [5, 6]);
  A.equal(loaders.unpinnedMajor, 6);
  A.deepEqual(V5_STDLIB.version, '5.0.0-nightly.20260626', 'orchestration/ pins another 5.x stdlib');
  A.deepEqual(loaders.byMajor.get(5).verifiedWith, V5_STDLIB, 'the 5.x loader records another stdlib');
  A.deepEqual(loaders.byMajor.get(6).verifiedWith, V6_STDLIB, 'the 6.x loader records another stdlib');
  // 6.x is the very crypto the resolver used before loaders existed.
  A.equal(loaders.byMajor.get(6).crypto, artifactCrypto, 'the 6.x loader is not the shipped artifactCrypto');
});

/**
 * A scratch copy of orchestration/'s manifest, lock, npm install record and the installed
 * package.json of @aztec/stdlib, @aztec/foundation and every @aztec/* package the recursive walk
 * reaches from that stdlib (taken from the walk over the real install): exactly the files the 5.x
 * loader's lock check reads, so each can be changed alone.
 */
const ORCH_CLOSURE = sources.lockedTransitiveOf(join(root, 'orchestration'), '@aztec/stdlib');
function scratchV5Install() {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'v5-loader-'));
  const deps = Object.keys(ORCH_LOCK.packages['node_modules/@aztec/stdlib'].dependencies)
    .filter((d) => d.startsWith('@aztec/'));
  const keys = [...new Set(['node_modules/@aztec/stdlib', 'node_modules/@aztec/foundation', ...(ORCH_CLOSURE.checked ?? [])])];
  for (const key of keys) {
    mkdirSync(join(dir, key), { recursive: true });
    writeFileSync(join(dir, key, 'package.json'), readFileSync(join(root, 'orchestration', key, 'package.json')));
  }
  for (const rel of ['package.json', 'package-lock.json', 'node_modules/.package-lock.json']) {
    writeFileSync(join(dir, rel), readFileSync(join(root, 'orchestration', rel)));
  }
  const edit = (rel, f) => {
    const json = JSON.parse(readFileSync(join(dir, rel), 'utf8'));
    f(json);
    writeFileSync(join(dir, rel), JSON.stringify(json));
  };
  return { dir, deps, edit };
}

await arm('T19 the 5.x lock check passes on an unchanged copy of orchestration/ (control)', async () => {
  const t = scratchV5Install();
  try {
    A.ok(t.deps.length > 0, 'precondition: the lock lists no @aztec dependency of @aztec/stdlib');
    A.equal(ORCH_CLOSURE.ok, true, `the real install fails the walk: ${ORCH_CLOSURE.reason}`);
    A.deepEqual(sources.lockedTransitiveOf(t.dir, '@aztec/stdlib'), ORCH_CLOSURE);
    // The walk is recursive: it reaches @aztec/noir-types, which the stdlib does not list directly.
    const noirTypes = ORCH_CLOSURE.checked.find((k) => k.endsWith('/@aztec/noir-types'));
    A.ok(noirTypes !== undefined, `the walk does not reach @aztec/noir-types: ${ORCH_CLOSURE.checked}`);
    A.ok(!t.deps.includes('@aztec/noir-types'), 'precondition: noir-types is a direct dependency, so this proves nothing');
    // …and it checks @aztec/viem, which the stdlib installs under the alias `viem`.
    A.ok(ORCH_CLOSURE.checked.includes('node_modules/viem'), 'the aliased @aztec/viem is not checked');
  } finally {
    rmSync(t.dir, { recursive: true, force: true });
  }
});

for (const [label, change, reason] of [
  ['the lock records another integrity for @aztec/stdlib',
    (t) => t.edit('package-lock.json', (l) => { l.packages['node_modules/@aztec/stdlib'].integrity = OTHER_INTEGRITY; }),
    /@aztec\/stdlib: .*integrity or the source does not match/],
  ['the lock records another integrity for @aztec/foundation',
    (t) => t.edit('package-lock.json', (l) => { l.packages['node_modules/@aztec/foundation'].integrity = OTHER_INTEGRITY; }),
    /@aztec\/foundation: .*integrity or the source does not match/],
  ['npm\'s install record of a transitive @aztec dependency differs from the lock',
    (t) => t.edit('node_modules/.package-lock.json', (r) => {
      r.packages[`node_modules/${t.deps.find((d) => d !== '@aztec/foundation')}`].integrity = OTHER_INTEGRITY;
    }), /install record of node_modules\/@aztec\/\S+ \(depth \d+\) differs from the lock/],
  ['npm\'s install record of @aztec/noir-types (reached only through @aztec/noir-noirc_abi) differs from the lock',
    (t) => t.edit('node_modules/.package-lock.json', (r) => {
      r.packages[ORCH_CLOSURE.checked.find((k) => k.endsWith('/@aztec/noir-types'))].integrity = OTHER_INTEGRITY;
    }), /install record of \S*@aztec\/noir-types \(depth \d+\) differs from the lock/],
]) {
  await arm(`T19 the 5.x loader is not loaded when ${label} (its candidates are then refused)`, async () => {
    const t = scratchV5Install();
    try {
      change(t);
      const v5 = await sources.v5Loader({ installRoot: t.dir });
      A.ok('absent' in v5, `${label}: the 5.x loader was loaded`);
      A.match(v5.absent, reason, `${label}: refused for another reason: ${v5.absent}`);
      const without = await sources.artifactLoaders({ v5InstallRoot: t.dir });
      A.deepEqual([...without.byMajor.keys()], [6]);
      const r = await resolveContractArtifact(CHAIN_FEE_JUICE.address, CHAIN_FEE_JUICE_CLASS,
        [providers.packageArtifactProvider(fetchedReleases())], without);
      A.equal(r.resolved, false);
      A.deepEqual(r.rejected.map((x) => x.fault), ['no-loader-for-release']);
    } finally {
      rmSync(t.dir, { recursive: true, force: true });
    }
  });
}

await arm('T19 the chain\'s FeeJuice 0x1f85d8b9… resolves pinned-package, admitted, through the driver\'s resolver path', async () => {
  const r = await resolveContractArtifact(CHAIN_FEE_JUICE.address, CHAIN_FEE_JUICE_CLASS, sources.liveChainProviders(), loaders);
  A.equal(r.resolved, true, `not resolved: ${r.reason}`);
  A.equal(r.contractClassId, FEE_JUICE_CLASS_ID);
  A.equal(r.artifact.artifactHash, CHAIN_FEE_JUICE_CLASS.artifactHash, 'artifact hash');
  A.equal(Buffer.from(r.artifact.bytecode).toString('base64'), CHAIN_FEE_JUICE_CLASS.packedBytecode, 'public bytecode');
  A.deepEqual([r.binding, r.bindingRefusal, r.pin], ['pinned-package', null, FETCHED_PIN]);
  A.deepEqual(r.verifiedWith, V5_STDLIB, 'the resolution does not record the 5.x stdlib that verified it');
  A.equal(r.admitted, true, 'the chain\'s FeeJuice is not admitted');
  const outputs = await mod('replay/tools/capture_outputs.mjs');
  const entry = outputs.artifactReportEntryFor(r);
  A.deepEqual([entry.admitted, entry.verifiedWith], [true, V5_STDLIB]);
  A.equal(resolution.sourceBundlesFor([r]).length, 1, 'no bundle for the admitted class');
  const list = recording.contractSourcesFor([r], makeMap);
  const { calls, hexOf } = recordThrough(list, [[r.address, mappedPcsOf(r.artifact.debugInfo).slice(0, 24)]],
    resolution.classBindingsFor([r]));
  A.ok(calls.some((c) => c.address === hexOf(r.address) && !RECORDER_FRAME.test(c.name)), 'no Noir names emitted');
  A.match(logs.get(recording.RECORDING_METADATA_KEYS.sourceProvenance) ?? '', /admitted=yes /);
});

await arm('T19 a 6.x class is unchanged: same answer as the bare shipped crypto, recorded as the 6.x stdlib', async () => {
  const before = await resolve(ADDRESS_A, [packageProvider()]);
  const now = await resolveContractArtifact(ADDRESS_A, contractClass, [packageProvider()], loaders);
  A.equal(outcomeOf(now), outcomeOf(before));
  A.deepEqual([now.contractClassId, now.artifact.debugDigest, now.pin, now.admitted],
    [before.contractClassId, before.artifact.debugDigest, before.pin, before.admitted]);
  A.equal(before.verifiedWith, null);
  A.deepEqual(now.verifiedWith, V6_STDLIB);
  // An explorer's candidate carries no pin and is read with the 6.x stdlib, as before.
  const viaExplorer = await resolveContractArtifact(ADDRESS_B, contractClass, [explorerProvider(genuine())], loaders);
  A.deepEqual([viaExplorer.resolved, viaExplorer.binding, viaExplorer.verifiedWith], [true, 'unbound', V6_STDLIB]);
});

await arm('T19 a 5.x release NOT on the list verifies and is not admitted: no bundle, no sources, no names', async () => {
  const pin = { ...FETCHED_PIN, integrity: OTHER_INTEGRITY };
  const r = await resolveContractArtifact(CHAIN_FEE_JUICE.address, CHAIN_FEE_JUICE_CLASS,
    [providers.packageArtifactProvider([{ ...fetched, pin: { ...pin, lockfile: 'test' } }])], loaders);
  A.deepEqual([r.resolved, r.binding, r.pin, r.verifiedWith], [true, 'pinned-package', pin, V5_STDLIB]);
  A.equal(r.admitted, false, 'a 5.x pin not on the list is admitted');
  const outputs = await mod('replay/tools/capture_outputs.mjs');
  const entry = outputs.artifactReportEntryFor(r);
  A.deepEqual([entry.admitted, 'sources' in entry, entry.binding, entry.pin], [false, false, 'pinned-package', pin]);
  A.deepEqual(resolution.sourceBundlesFor([r]), []);
  A.deepEqual(recording.contractSourcesFor([r], makeMap), []);
});

await arm('T19 an unknown or unparsable major is refused as no-loader-for-release, never defaulted', async () => {
  for (const version of ['7.0.0', '4.9.9', '0.1.0', 'latest']) {
    const pin = { name: FETCHED_PIN.name, version, integrity: FETCHED_PIN.integrity, lockfile: 'test' };
    const r = await resolveContractArtifact(CHAIN_FEE_JUICE.address, CHAIN_FEE_JUICE_CLASS,
      [providers.packageArtifactProvider([{ ...fetched, version, pin }])], loaders);
    A.equal(r.resolved, false, `major of ${version} was given a loader`);
    A.deepEqual(r.rejected.map((x) => x.fault), ['no-loader-for-release'], `${version}: ${JSON.stringify(r.rejected)}`);
  }
  A.equal(resolution.majorOf('5.3.0-nightly.20260819'), 5);
  A.equal(resolution.majorOf('6.0.0'), 6);
  A.equal(resolution.majorOf('latest'), null);
});

await arm('T19 isolation: each artifact refused through the other major\'s loader; both work in one process, either order', async () => {
  const { execFileSync } = await import('node:child_process');
  // The fetched FeeJuice, as `pinnedReleaseFetches` read it out of the verified tarball.
  const probeDir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'loader-probe-'));
  const artifact = join(probeDir, 'FeeJuice.json');
  writeFileSync(artifact, JSON.stringify(fetched.artifacts.FeeJuice));
  try {
    for (const order of ['v6-first', 'v5-first']) {
      const out = JSON.parse(execFileSync(process.execPath,
        [join(root, 'verification/_loader_isolation_probe.mjs'), order, artifact], { encoding: 'utf8' }).trim().split('\n').at(-1));
      A.deepEqual([out.majors, out.absent], [[5, 6], {}], `${order}: loaders ${JSON.stringify(out)}`);
      A.deepEqual(out.v6, { classId: '0x1fa4d16bbcc242b144b07ee9a424083ee404ed9ce11037b24c465057b6a92c59',
        verifiedWith: '6.0.0', digest: out.v6.digest }, `${order}: v6 ${JSON.stringify(out.v6)}`);
      A.deepEqual(out.v5, { classId: FEE_JUICE_CLASS_ID, verifiedWith: '5.0.0-nightly.20260626', digest: out.v5.digest },
        `${order}: v5 ${JSON.stringify(out.v5)}`);
      A.deepEqual(out.firstAgain, out[order.slice(0, 2)], `${order}: the first class answered differently after the second loaded`);
      A.ok(Array.isArray(out.v5ThroughV6.refused), `${order}: a v5 artifact verified through the v6 loader`);
      A.ok(Array.isArray(out.v6ThroughV5.refused), `${order}: a v6 artifact verified through the v5 loader`);
      A.equal(out.distinctCrypto, true);
      A.deepEqual(out.newGlobals.filter((g) => !['__zod_globalConfig', '__zod_globalRegistry'].includes(g)), [],
        `${order}: a global other than zod's registry appeared: ${out.newGlobals}`);
      A.equal(out.bbBinaryPath, null, `${order}: BB_BINARY_PATH is set`);
      console.log(`    ${order}: v6 ${out.v6.classId.slice(0, 12)}… v5 ${out.v5.classId.slice(0, 12)}… `
        + `v5-via-v6 ${out.v5ThroughV6.refused} v6-via-v5 ${out.v6ThroughV5.refused} globals ${out.newGlobals}`);
    }
  } finally {
    rmSync(probeDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// T21 — the 5.x lock walk over a SYNTHETIC tree: any depth, nested layout, cycle, optional, peers
// ---------------------------------------------------------------------------------------------
// On the real orchestration/ lock every @aztec package is within depth 2, so T19 cannot tell full
// recursion from a capped walk. This tree is built here (lock, install record, package.json files,
// no package code) so the deepest @aztec package sits at depth 4 behind non-@aztec packages:
//
//   @aztec/stdlib ─dep→ a ─dep→ a/node_modules/b ─dep→ c ─dep→ c/node_modules/@aztec/deep (depth 4)
//        │                        │      (b is NESTED; c is found by walking UP from b)   │
//        │                        ├─optional→ absent-opt (not installed: allowed)        └─dep→ c (CYCLE)
//        │                        └─optional→ @aztec/opt (installed: checked, depth 3)
//        │      a ─dep→ vm = "npm:@aztec/vm-real@1.0.0" (an ALIAS: checked as @aztec/vm-real, depth 2)
//        ├─peer→ @aztec/peer (installed: checked, depth 1)
//        └─peer→ missing-peer (peerDependenciesMeta optional, not installed: allowed)
const SYN_REG = 'https://registry.npmjs.org';
const synIntegrity = (n) => `sha512-${Buffer.alloc(64, n).toString('base64')}`;
const SYN_AZTEC = ['@aztec/stdlib', '@aztec/foundation', '@aztec/peer', '@aztec/opt', '@aztec/deep'];
function synLock() {
  const aztec = (name, n, extra = {}) => ({ version: name === '@aztec/stdlib' || name === '@aztec/foundation' ? '5.0.0' : '1.0.0',
    resolved: `${SYN_REG}/${name}/-/${name.split('/').at(-1)}-${name === '@aztec/stdlib' || name === '@aztec/foundation' ? '5.0.0' : '1.0.0'}.tgz`,
    integrity: synIntegrity(n), ...extra });
  return {
    name: 'synthetic', lockfileVersion: 3, packages: {
      '': { name: 'synthetic', dependencies: { '@aztec/stdlib': '5.0.0', '@aztec/foundation': '5.0.0' } },
      'node_modules/@aztec/stdlib': aztec('@aztec/stdlib', 1, {
        dependencies: { a: '1.0.0' },
        peerDependencies: { '@aztec/peer': '1.0.0', 'missing-peer': '*' },
        peerDependenciesMeta: { 'missing-peer': { optional: true } } }),
      'node_modules/@aztec/foundation': aztec('@aztec/foundation', 2),
      'node_modules/@aztec/peer': aztec('@aztec/peer', 3, { peer: true }),
      'node_modules/@aztec/opt': aztec('@aztec/opt', 4, { optional: true }),
      'node_modules/a': { version: '1.0.0', dependencies: { b: '1.0.0', vm: 'npm:@aztec/vm-real@1.0.0' } },
      'node_modules/vm': aztec('@aztec/vm-real', 6, { name: '@aztec/vm-real' }),
      'node_modules/a/node_modules/b': { version: '1.0.0', dependencies: { c: '1.0.0' },
        optionalDependencies: { 'absent-opt': '1.0.0', '@aztec/opt': '1.0.0' } },
      'node_modules/c': { version: '1.0.0', dependencies: { '@aztec/deep': '1.0.0' } },
      'node_modules/c/node_modules/@aztec/deep': aztec('@aztec/deep', 5, { dependencies: { c: '1.0.0' } }),
    },
  };
}
const SYN_DEEP = 'node_modules/c/node_modules/@aztec/deep';
/** Write the synthetic tree, after `edit(lock, record)` changes either. */
function synTree(edit = () => {}) {
  mkdirSync(join(root, '..', '.tmp'), { recursive: true });
  const dir = mkdtempSync(join(process.env.TMPDIR ?? join(root, '..', '.tmp'), 'lock-walk-'));
  const lock = synLock();
  const record = JSON.parse(JSON.stringify(lock));
  edit(lock, record);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'synthetic',
    dependencies: { '@aztec/stdlib': '5.0.0', '@aztec/foundation': '5.0.0' } }));
  writeFileSync(join(dir, 'package-lock.json'), JSON.stringify(lock));
  mkdirSync(join(dir, 'node_modules'), { recursive: true });
  writeFileSync(join(dir, 'node_modules', '.package-lock.json'), JSON.stringify({ ...record,
    packages: Object.fromEntries(Object.entries(record.packages).filter(([k]) => k !== '')) }));
  for (const [key, e] of Object.entries(synLock().packages)) {
    if (key === '') continue;
    mkdirSync(join(dir, key), { recursive: true });
    const name = e.name ?? key.split('node_modules/').at(-1);
    writeFileSync(join(dir, key, 'package.json'), JSON.stringify({ name, version: e.version }));
  }
  return dir;
}
const synWalk = (edit) => {
  const dir = synTree(edit);
  try {
    return sources.lockedTransitiveOf(dir, '@aztec/stdlib');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

await arm('T21 control: the deep synthetic tree agrees and passes, every reachable @aztec package checked', async () => {
  const r = synWalk();
  A.deepEqual(r, { ok: true, checked: ['node_modules/@aztec/opt', 'node_modules/@aztec/peer', 'node_modules/vm', SYN_DEEP].sort() },
    `the walk answered ${JSON.stringify(r)}`);
});

for (const [label, edit, reason] of [
  ['the install record of the depth-4 @aztec package differs', (l, r) => { r.packages[SYN_DEEP].integrity = OTHER_INTEGRITY; },
    /install record of node_modules\/c\/node_modules\/@aztec\/deep \(depth 4\) differs/],
  ['the deepest package is not installed where the nested layout puts it', (l, r) => {
    l.packages['node_modules/@aztec/deep'] = l.packages[SYN_DEEP]; delete l.packages[SYN_DEEP];
    r.packages['node_modules/@aztec/deep'] = r.packages[SYN_DEEP]; delete r.packages[SYN_DEEP];
  }, /node_modules\/@aztec\/deep is installed as c@1\.0\.0|node_modules\/@aztec\/deep is not installed/],
  ['the install record of an installed OPTIONAL @aztec dependency differs', (l, r) => {
    r.packages['node_modules/@aztec/opt'].integrity = OTHER_INTEGRITY; }, /install record of node_modules\/@aztec\/opt \(depth 3\)/],
  ['the install record of a PEER @aztec dependency differs', (l, r) => {
    r.packages['node_modules/@aztec/peer'].integrity = OTHER_INTEGRITY; }, /install record of node_modules\/@aztec\/peer \(depth 1\)/],
  ['an absent dependency is required rather than optional', (l) => {
    l.packages['node_modules/a/node_modules/b'].dependencies['absent-opt'] = '1.0.0';
    delete l.packages['node_modules/a/node_modules/b'].optionalDependencies['absent-opt'];
  }, /resolves no absent-opt for node_modules\/a\/node_modules\/b/],
  ['an absent peer is not marked optional', (l) => { delete l.packages['node_modules/@aztec/stdlib'].peerDependenciesMeta; },
    /resolves no missing-peer/],
  ['the install record of an @aztec package installed under a non-@aztec ALIAS differs', (l, r) => {
    r.packages['node_modules/vm'].integrity = OTHER_INTEGRITY; }, /install record of node_modules\/vm \(depth 2\) differs/],
  ['a lock entry installs another package under its name with no npm: specifier', (l) => {
    l.packages['node_modules/c'].dependencies = { evil: '1.0.0' };
    l.packages['node_modules/evil'] = { name: '@aztec/evil', version: '1.0.0' }; }, /installs @aztec\/evil under the name evil/],
  ['an npm: specifier names another package than the lock entry', (l) => {
    l.packages['node_modules/a'].dependencies.vm = 'npm:@aztec/other@1.0.0'; }, /asks for npm:@aztec\/other@1\.0\.0/],
  // An @aztec NAME aliased to a non-@aztec package: what `import '@aztec/foo'` loads. Refused
  // outright, however consistent the lock and package.json are about it being `evil`.
  ['an @aztec name is an alias of a non-@aztec package', (l) => {
    l.packages['node_modules/c'].dependencies['@aztec/foo'] = 'npm:evil@1.0.0';
    l.packages['node_modules/@aztec/foo'] = { name: 'evil', version: '1.0.0',
      resolved: 'https://evil.example/evil.tgz', integrity: 'sha1-AAAAAAAAAAAAAAAAAAAAAAAAAAA=' };
  }, /installs evil under the @aztec name @aztec\/foo/],
  // An @aztec name with no alias whose lock entry is not a registry release: checked by its key.
  ['an @aztec dependency is not a registry release (no alias)', (l) => {
    l.packages['node_modules/c'].dependencies['@aztec/foo'] = '1.0.0';
    l.packages['node_modules/@aztec/foo'] = { version: '1.0.0',
      resolved: 'https://evil.example/foo.tgz', integrity: 'sha1-AAAAAAAAAAAAAAAAAAAAAAAAAAA=' };
  }, /node_modules\/@aztec\/foo is not an exact registry release/],
  ...[
    ['a URL', 'npm:https://evil.example/@aztec/x.tgz'],
    ['a path-traversal name', 'npm:@aztec/x/../y@1.0.0'],
    ['a git target', 'npm:git+https://github.com/evil/x.git'],
    ['a file target', 'npm:file:../x'],
    ['a tarball version', 'npm:@aztec/x@https://evil.example/x.tgz'],
    ['a version range', 'npm:@aztec/x@^1.0.0'],
    ['an upper-case name', 'npm:@Aztec/X@1.0.0'],
  ].map(([what, spec]) => [`an npm: specifier is ${what} (${spec})`, (l) => {
    l.packages['node_modules/c'].dependencies.x = spec; }, /which is not npm:<package name>@<exact version>/]),
]) {
  await arm(`T21 the walk refuses when ${label}`, async () => {
    const r = synWalk(edit);
    A.equal(r.ok, false, `${label}: accepted (${JSON.stringify(r)})`);
    A.match(r.reason, reason, `${label}: refused for another reason: ${r.reason}`);
  });
}

await arm('T21 the 5.x loader is refused over the synthetic tree whose depth-4 record is tampered', async () => {
  const dir = synTree((l, r) => { r.packages[SYN_DEEP].integrity = OTHER_INTEGRITY; });
  try {
    const v5 = await sources.v5Loader({ installRoot: dir });
    A.ok('absent' in v5, 'the 5.x loader was loaded over a tampered tree');
    A.match(v5.absent, /@aztec\/deep \(depth 4\) differs from the lock/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// T20 — the runtime names its exact commit
// ---------------------------------------------------------------------------------------------
await arm('T20 runtimeIdentity names this checkout\'s commit, takes a packager\'s full commit, refuses anything else', async () => {
  const { runtimeIdentity } = await mod('replay/tools/runtime_identity.mjs');
  const { execFileSync } = await import('node:child_process');
  const head = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const here = runtimeIdentity({ env: {} });
  A.deepEqual([here.commit, here.source], [head, 'git']);
  A.equal(typeof here.dirty, 'boolean');
  // A packager's commit says nothing about the tree's state, so `dirty` is unknown (null), not false.
  A.deepEqual(runtimeIdentity({ env: { AZTEC_AVM_RUNTIME_COMMIT: 'a'.repeat(40) } }),
    { commit: 'a'.repeat(40), dirty: null, source: 'AZTEC_AVM_RUNTIME_COMMIT' });
  A.equal(runtimeIdentity({ env: { AZTEC_AVM_RUNTIME_COMMIT: 'abc123' } }).commit, null, 'a short commit was passed on');
  A.equal(runtimeIdentity({ env: {}, root: join(process.env.TMPDIR ?? tmpdir()) }).commit, null, 'a non-checkout named a commit');
  const driver = readFileSync(join(root, 'replay/tools/replay_settled_transaction.mjs'), 'utf8');
  A.match(driver, /runtime: runtimeIdentity\(\),/, 'the report does not carry the runtime identity');
  A.match(driver, /const loaders = await artifactLoaders\(\);/, 'the driver does not resolve with artifactLoaders');
});

// ---------------------------------------------------------------------------------------------
// T22 — review LOWs: no debug data on a non-admitted resolution, the fetched tarball verified at
// load, a symmetric admission check, and the 5.x loader's debug-symbol decoding measured
// ---------------------------------------------------------------------------------------------
/** Every debug field, and the debug TEXT, a resolution carries. */
function debugLeakOf(r, texts) {
  const fields = debugFieldsOf(r);
  const json = JSON.stringify(r, (k, v) => (v instanceof Map ? [...v.values()] : v));
  return { fields, texts: texts.filter((t) => json.includes(t)) };
}

await arm('T22 a bound but NOT admitted class carries no debug data on its resolution; binding, pin and admitted:false stay', async () => {
  const { paths, names } = debugTextsOf(genuine(), pinned.artifact.files);
  const sourceSnippet = [...pinned.artifact.files.values()].map((f) => f.source).find((t) => t.length > 200).slice(40, 120);
  const pin6 = { ...INSTALLED_PIN(), version: '6.0.1' };
  const pin5 = { ...FETCHED_PIN, integrity: OTHER_INTEGRITY };
  for (const [label, r] of [
    ['6.x release not on the list', await resolve(ADDRESS_B, [providers.packageArtifactProvider([releaseWith(pin6)])])],
    ['5.x release not on the list', await resolveContractArtifact(CHAIN_FEE_JUICE.address, CHAIN_FEE_JUICE_CLASS,
      [providers.packageArtifactProvider([{ ...fetched, pin: { ...pin5, lockfile: 'test' } }])], await sources.artifactLoaders())],
  ]) {
    A.deepEqual([r.resolved, r.binding, r.bindingRefusal, r.admitted], [true, 'pinned-package', null, false], `${label}: ${r.reason}`);
    A.ok(r.pin !== null && !sourceDisplay.isAdmittedPin(r.pin), `${label}: precondition (a pin, not admitted)`);
    const leak = debugLeakOf(r, [...paths, ...names.slice(0, 20), sourceSnippet]);
    A.deepEqual(leak.fields, [], `${label}: the resolution still carries debug fields`);
    A.deepEqual(leak.texts, [], `${label}: debug text is readable from the resolution`);
    // What was proved stays.
    A.ok(r.artifact.bytecode.length > 0 && r.artifact.artifactHash.length > 0 && r.artifact.debugDigest.length > 0,
      `${label}: the proved facts were removed too`);
    A.equal(resolution.isSourceLevel(r), false, `${label}: a non-admitted class is source level`);
    A.deepEqual(resolution.sourceLevelResolutions([r]), [], `${label}: sourceLevelResolutions keeps it`);
  }
  // Control: an admitted class keeps its debug data.
  A.ok('debugInfo' in pinned.artifact && 'files' in pinned.artifact && resolution.isSourceLevel(pinned));
});

await arm('T22 the fetched release is read out of the registry tarball after its sha512 is recomputed at load', async () => {
  const store = join(process.env.AZTEC_PINNED_RELEASE_FETCHES, sources.pinnedReleaseDirName(FETCHED_PIN));
  const { createHash } = await import('node:crypto');
  const tgz = readFileSync(join(store, 'release.tgz'));
  A.equal(`sha512-${createHash('sha512').update(tgz).digest('base64')}`, FETCHED_PIN.integrity,
    'precondition: the store\'s tarball is not the reviewed release');
  A.deepEqual(readdirSync(store).sort(), ['pin.json', 'release.tgz'], 'the store carries something besides the tarball and pin');
});

await arm('T22 a tarball with one artifact byte changed (still a valid .tgz) is refused at load', async () => {
  const { gunzipSync, gzipSync } = await import('node:zlib');
  const store = join(process.env.AZTEC_PINNED_RELEASE_FETCHES, sources.pinnedReleaseDirName(FETCHED_PIN));
  const tar = gunzipSync(readFileSync(join(store, 'release.tgz')));
  const at = tar.indexOf(Buffer.from('"FeeJuice"'));
  A.ok(at > 0, 'precondition: the tarball carries FeeJuice');
  const changed = Buffer.from(tar);
  changed[at + 8] = 'f'.charCodeAt(0); // "FeeJuice" -> "FeeJuife": same length, one byte
  // The control is T14's: the store's own tarball, copied byte for byte, is accepted. (Re-gzipping
  // would change the .tgz bytes, so a re-gzipped UNCHANGED tar is refused too; that is the point of
  // hashing what the registry published.)
  const scratch = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'pinned-tgz-'));
  const dir = join(scratch, sources.pinnedReleaseDirName(FETCHED_PIN));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'pin.json'), readFileSync(join(store, 'pin.json')));
  try {
    writeFileSync(join(dir, 'release.tgz'), gzipSync(changed));
    A.throws(() => sources.pinnedReleaseFetches({ root: scratch }), /hashes to sha512-\S+, not the reviewed/,
      'a tarball with a changed artifact byte was offered');
    // And the tar reader itself refuses nothing valid: the changed tar parses, so the refusal is
    // the hash's, not a parse error's.
    A.ok(sources.npmTarballMembers(gzipSync(changed)).has('artifacts/FeeJuice.json'));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

// The order: the tarball is HASHED before anything parses it. A release.tgz that is not a gzip at
// all, or a gzip of something that is not a tar, must be refused by the HASH, not by the reader.
await arm('T22 a release.tgz that is not a gzip, or not a tar, is refused by its hash before it is parsed', async () => {
  const { gzipSync } = await import('node:zlib');
  const store = join(process.env.AZTEC_PINNED_RELEASE_FETCHES, sources.pinnedReleaseDirName(FETCHED_PIN));
  const scratch = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'pinned-order-'));
  try {
    const dir = join(scratch, sources.pinnedReleaseDirName(FETCHED_PIN));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'pin.json'), readFileSync(join(store, 'pin.json')));
    for (const [what, bytes] of [['not a gzip', Buffer.from('this is not a gzip stream')],
      ['a gzip of something that is not a tar', gzipSync(Buffer.from('x'.repeat(700)))]]) {
      writeFileSync(join(dir, 'release.tgz'), bytes);
      let message = null;
      try { sources.pinnedReleaseFetches({ root: scratch }); } catch (err) { message = String(err?.message); }
      A.match(message ?? 'accepted', /hashes to sha512-\S+, not the reviewed/, `${what}: refused for another reason: ${message}`);
      A.doesNotMatch(message ?? '', /not a readable npm tarball/, `${what}: it was parsed before it was hashed`);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

// A minimal ustar writer for the reader's arms (POSIX pax ustar header layout, with its checksum).
function tarEntry(name, type, data = Buffer.alloc(0), { size } = {}) {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100, 'utf8');
  h.write('0000644\0', 100); h.write('0000000\0', 108); h.write('0000000\0', 116);
  h.write(`${(size ?? data.length).toString(8).padStart(11, '0')}\0`, 124);
  h.write('00000000000\0', 136);
  h.write(type, 156, 1, 'latin1');
  h.write('ustar\0', 257); h.write('00', 263);
  h.fill(32, 148, 156);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  return Buffer.concat([h, data, Buffer.alloc((512 - (data.length % 512)) % 512)]);
}
const tgzOf = async (...entries) => (await import('node:zlib')).gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)]));

await arm('T22 the tar reader reads the real tarball and a well-formed archive (control)', async () => {
  const store = join(process.env.AZTEC_PINNED_RELEASE_FETCHES, sources.pinnedReleaseDirName(FETCHED_PIN));
  const real = sources.npmTarballMembers(readFileSync(join(store, 'release.tgz')));
  A.ok(real.has('package.json') && real.has('artifacts/FeeJuice.json'), 'the real tarball does not read');
  const pax = Buffer.from('30 path=package/long/name.json\n');
  const m = sources.npmTarballMembers(await tgzOf(
    tarEntry('package/', '5'), tarEntry('PaxHeader', 'x', pax), tarEntry('package/short', '0', Buffer.from('{"a":1}')),
    tarEntry('package/b.json', '\0', Buffer.from('b')), tarEntry('GlobalHead', 'g', Buffer.from('9 c=d\n'))));
  A.deepEqual([...m.keys()], ['long/name.json', 'b.json']);
  A.equal(m.get('long/name.json').toString(), '{"a":1}');
});

for (const [what, entries, reason] of [
  ['a symbolic link', [tarEntry('package/evil', '2')], /is a symbolic link/],
  ['a hard link', [tarEntry('package/evil', '1')], /is a hard link/],
  ['a character device', [tarEntry('package/evil', '3')], /is a character device/],
  ['a block device', [tarEntry('package/evil', '4')], /is a block device/],
  ['a FIFO', [tarEntry('package/evil', '6')], /is a FIFO/],
  // The GNU long name would rename the NEXT member; it is refused before that member is read.
  ['a GNU long-name entry', [tarEntry('././@LongLink', 'L', Buffer.from('package/artifacts/FeeJuice.json\0')),
    tarEntry('package/other.json', '0', Buffer.from('{}'))], /is a GNU long-name entry/],
  ['a GNU long-link entry', [tarEntry('././@LongLink', 'K', Buffer.from('x\0'))], /is a GNU long-link entry/],
  ['an unknown entry type', [tarEntry('package/evil', 'Z')], /is an unknown entry type "Z"/],
  ['a member over the size limit', [tarEntry('package/big', '0',
    Buffer.alloc(sources.TARBALL_MAX_MEMBER_BYTES + 1))], /is \d+ bytes, over/],
  ['a corrupted header', [(() => { const e = tarEntry('package/a', '0', Buffer.from('a')); e[10] ^= 1; return e; })()], /bad checksum/],
]) {
  await arm(`T22 the tar reader refuses ${what}`, async () => {
    let message = null;
    try { sources.npmTarballMembers(await tgzOf(...entries)); } catch (err) { message = String(err?.message); }
    A.match(message ?? 'accepted', reason, `${what}: ${message ?? 'accepted'}`);
  });
}

await arm('T22 the tar reader refuses a gzip bomb (output over its limit)', async () => {
  const { gzipSync } = await import('node:zlib');
  const bomb = gzipSync(Buffer.alloc(sources.TARBALL_MAX_TAR_BYTES + 1024 * 1024));
  A.ok(bomb.length < 1024 * 1024, 'precondition: the bomb is small');
  A.throws(() => sources.npmTarballMembers(bomb), /gzip output exceeds/);
});

await arm('T22 a hand-built resolution that claims admission for a pin not on the list gets no bundle', async () => {
  const forged = { ...pinned, pin: { ...pinned.pin, integrity: OTHER_INTEGRITY }, admitted: true };
  A.equal(resolution.isSourceLevel(forged), true, 'precondition: the forged resolution reads as source level');
  A.deepEqual(resolution.sourceBundlesFor([forged]), [], 'a forged admission got a bundle');
  A.equal(resolution.sourceBundlesFor([pinned]).length, 1, 'the genuine admitted class lost its bundle (control)');
});

await arm('T22 admission records must agree in BOTH directions before anything is written', async () => {
  const pcs = mappedPcsOf(pinned.artifact.debugInfo).slice(0, 4);
  const run = (sourcesList, bindings) => {
    const declared = [];
    const writer = { declareRung: (a, rr) => declared.push(rr), call() {}, returnFrame() {}, push() {},
      logEvent() {}, internPath: () => 0, close() { throw new Error('closed'); } };
    const steps = pcs.map((pc) => ({ contextId: 0, pc, opcode: 1, gasUsed: { l2Gas: 1, daGas: 0 },
      contractAddress: new Uint8Array(Buffer.from(ADDRESS_A.slice(2).padStart(64, '0'), 'hex')) }));
    let err = null;
    try {
      recording.buildSettledRecording(writer, { txHash: `0x${'4'.repeat(64)}`, contracts: [{ address: ADDRESS_A }] },
        { instructionsExecuted: steps.length }, steps, sourcesList, bindings);
    } catch (e) { err = e; }
    return { err, declared };
  };
  const [admittedBinding] = resolution.classBindingsFor([pinned]);
  // Direction 1: recorded as admitted, no source handed in.
  const d1 = run([], [admittedBinding]);
  A.equal(d1.err?.name, 'AdmissionRecordsDisagree', `admitted without a source: ${d1.err?.name}`);
  A.deepEqual(d1.declared, []);
  // Direction 2: a source handed in for a class recorded as NOT admitted.
  const d2 = run([handBuiltSource({ binding: 'pinned-package', bindingRefusal: null })], [{ ...admittedBinding, admitted: false }]);
  A.equal(d2.err?.name, 'AdmissionRecordsDisagree', `a source for a class recorded as not admitted: ${d2.err?.name}`);
  A.deepEqual(d2.declared, []);
  // Control: the two records agree, so the agreement checks pass and the first rung is declared
  // (this minimal transaction then stops later, for reasons that are not this arm's).
  const ok = run([handBuiltSource({ binding: 'pinned-package', bindingRefusal: null })], [admittedBinding]);
  A.notEqual(ok.err?.name, 'AdmissionRecordsDisagree', 'agreeing records were refused');
  A.ok(ok.declared.length > 0, `no rung was declared for agreeing records (${ok.err?.name}: ${ok.err?.message})`);
});

// The 5.x loader DECODES the 5.3.0-nightly FeeJuice's debug symbols correctly. The reference is an
// independent decode of the artifact's own `public_dispatch.debug_symbols` by the format's
// definition (base64 of a raw-DEFLATE stream of the JSON `{ debug_infos: [...] }`, RFC 1951), with
// Node's zlib rather than the stdlib's pako, and its digest is PINNED here, so a different fixture
// or a different decode both go red.
const FEE_JUICE_53_DEBUG_INFO_SHA256 = '02a0ef916f8aca326fd3870c90e5e8c4a6427788b452a3d7d834e6fcd56565b9';
const canonicalDigest = async (v) => (await import('node:crypto')).createHash('sha256')
  .update(agreement.canonicalJson(v)).digest('hex');
await arm('T22 the 5.x loader\'s decode of the 5.3.0-nightly FeeJuice debug symbols equals an independent, pinned decode', async () => {
  const dispatch = fetched.artifacts.FeeJuice.functions.find((f) => f.name === 'public_dispatch');
  const independent = JSON.parse(inflateRawSync(Buffer.from(dispatch.debug_symbols, 'base64')).toString('utf8')).debug_infos[0];
  const independentDigest = await canonicalDigest(independent);
  console.log(`    independent decode digest ${independentDigest}`);
  A.equal(independentDigest, FEE_JUICE_53_DEBUG_INFO_SHA256, 'the fixture\'s debug symbols are not the pinned ones');
  const viaLoader = await resolveContractArtifact(CHAIN_FEE_JUICE.address, CHAIN_FEE_JUICE_CLASS,
    [providers.packageArtifactProvider(fetchedReleases())], await sources.artifactLoaders());
  A.deepEqual(viaLoader.verifiedWith, V5_STDLIB, 'precondition: not verified by the 5.x loader');
  A.equal(await canonicalDigest(viaLoader.artifact.debugInfo), FEE_JUICE_53_DEBUG_INFO_SHA256,
    'the 5.x loader decodes the debug symbols differently from the format');
});

// ---------------------------------------------------------------------------------------------
// T23 — an admitted class's bundle carries the digest's own inputs, so a consumer recomputes it
// ---------------------------------------------------------------------------------------------
// The recipe a consumer follows, from the bundle ALONE and without the Aztec stdlib (Node's zlib and
// crypto only). It is the definition `debugDigestOf` implements, written out a second time on
// purpose: if the two ever differ, these arms go red.
//   1. debugInfo = JSON.parse(rawInflate(base64decode(bundle.debugSymbols.public_dispatch)))
//      .debug_infos[0]   (RFC 1951 raw DEFLATE; key order kept as JSON.parse yields it)
//   2. files = entries of bundle.fileMap, sorted by Number(id), each
//      [Number(id), path, source, locs] with locs = (function_locations ?? functionLocations ?? [])
//      as [start, name] pairs,
//      sorted by start, then by name (UTF-16 code-unit order)
//   3. debugDigest = hex(sha256(utf8(JSON.stringify({ debugInfo, files }))))
async function recomputeDigestFromBundle(bundle) {
  const { createHash } = await import('node:crypto');
  const encoded = bundle.debugSymbols?.public_dispatch;
  if (typeof encoded !== 'string') throw new Error('the bundle carries no debugSymbols.public_dispatch');
  const debugInfo = JSON.parse(inflateRawSync(Buffer.from(encoded, 'base64')).toString('utf8')).debug_infos[0];
  const files = Object.entries(bundle.fileMap ?? {}).map(([id, e]) => [Number(id), e]).sort((a, b) => a[0] - b[0])
    .map(([id, e]) => [id, e.path, e.source, (e.function_locations ?? e.functionLocations ?? [])
      .map((l) => [l.start, l.name]).sort((a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))]);
  return createHash('sha256').update(JSON.stringify({ debugInfo, files }), 'utf8').digest('hex');
}

for (const [label, get, rawOf] of [
  ['the installed 6.0.0 release', () => pinned, () => genuine()],
  ['the fetched 5.3.0-nightly release (5.x loader)', async () => resolveContractArtifact(CHAIN_FEE_JUICE.address,
    CHAIN_FEE_JUICE_CLASS, [providers.packageArtifactProvider(fetchedReleases())], await sources.artifactLoaders()),
  () => fetched.artifacts.FeeJuice],
]) {
  await arm(`T23 an admitted class's bundle (${label}) carries the artifact's raw debug_symbols and file_map, and its digest recomputes from them`, async () => {
    const r = await get();
    A.equal(r.admitted, true, `${label}: precondition (admitted)`);
    const [bundle] = resolution.sourceBundlesFor([r]);
    A.ok(bundle !== undefined, `${label}: no bundle`);
    const raw = rawOf();
    A.deepEqual(Object.keys(bundle.debugSymbols ?? {}), ['public_dispatch'], `${label}: debugSymbols keys`);
    A.equal(bundle.debugSymbols.public_dispatch, raw.functions.find((f) => f.name === 'public_dispatch').debug_symbols,
      `${label}: debugSymbols.public_dispatch is not the artifact's stored string`);
    A.deepEqual(bundle.fileMap, raw.file_map, `${label}: fileMap is not the artifact's file_map`);
    A.equal(await recomputeDigestFromBundle(bundle), bundle.debugDigest,
      `${label}: the digest does not recompute from the bundle alone`);
    A.equal(bundle.debugDigest, r.artifact.debugDigest);
    // The bundle survives JSON (it is published as a file) and still recomputes.
    A.equal(await recomputeDigestFromBundle(JSON.parse(JSON.stringify(bundle))), bundle.debugDigest,
      `${label}: the published (JSON) bundle does not recompute`);
  });
}

await arm('T23 a changed debugSymbols or fileMap no longer recomputes to the bundle\'s digest', async () => {
  const [bundle] = resolution.sourceBundlesFor([pinned]);
  const altered = JSON.parse(JSON.stringify(bundle));
  const dispatch = JSON.parse(inflateRawSync(Buffer.from(altered.debugSymbols.public_dispatch, 'base64')).toString('utf8'));
  dispatch.debug_infos[0].location_tree.locations[1].value.span.start += 1;
  altered.debugSymbols.public_dispatch = deflateRawSync(Buffer.from(JSON.stringify(dispatch))).toString('base64');
  A.notEqual(await recomputeDigestFromBundle(altered), bundle.debugDigest, 'a changed debug span recomputes to the same digest');
  const renamed = JSON.parse(JSON.stringify(bundle));
  const someFile = Object.values(renamed.fileMap).find((e) => (e.function_locations ?? []).length > 0);
  someFile.function_locations[0].name = `x_${someFile.function_locations[0].name}`;
  A.notEqual(await recomputeDigestFromBundle(renamed), bundle.debugDigest, 'a renamed function recomputes to the same digest');
  const dropped = JSON.parse(JSON.stringify(bundle));
  delete dropped.debugSymbols;
  await A.rejects(() => recomputeDigestFromBundle(dropped), /no debugSymbols/);
});

await arm('T23 a non-admitted or unbound class carries none of the raw debug inputs, anywhere', async () => {
  const notAdmitted = await resolve(ADDRESS_B, [providers.packageArtifactProvider([releaseWith({ ...INSTALLED_PIN(), version: '6.0.1' })])]);
  for (const [label, r] of [['bound, not admitted', notAdmitted], ['unbound (explorer only)', explorerOnly]]) {
    A.deepEqual(resolution.sourceBundlesFor([r]), [], `${label}: a bundle`);
    for (const a of [r.artifact, ...r.agreeing]) {
      A.deepEqual(['rawDebugSymbols', 'rawFileMap', 'debugSymbols', 'fileMap'].filter((k) => k in a), [],
        `${label}: the resolution carries raw debug inputs`);
    }
  }
});

// ---------------------------------------------------------------------------------------------
// T24 — what verifyCandidate refuses about the stored debug inputs
// ---------------------------------------------------------------------------------------------
// MEASURED (2026-12-19): in the SNAKE_CASE shape both loaders' schemas refuse a non-string
// `debug_symbols` (6.x and 5.x alike throw, so the candidate is `unrecognised-key-shape`) and require
// `function_locations`. The camelCase shape is read as stored (`reviveBuffers`, no schema), so there
// a non-string `debugSymbols` such as `["<base64>"]` reaches the decoder, and `String([s]) === s`
// decodes. These arms therefore use a camelCase candidate: the installed FeeJuice as the 6.x loader
// itself produces it, round-tripped through JSON.
const camelFeeJuice = () => JSON.parse(JSON.stringify(loadContractArtifact(genuine())));
const camelDispatch = (raw) => raw.functions.find((f) => f.name === 'public_dispatch');
const verifyRaw = (raw, c = artifactCrypto) => resolution.verifyCandidate(
  { distributor: 'test', sourceType: 'other', origin: 'test', raw }, contractClass, c);

await arm('T24 a camelCase candidate as the loader produces it verifies (control)', async () => {
  const v = await verifyRaw(camelFeeJuice());
  A.equal(v.fault, undefined, `the camelCase control did not verify: ${v.fault} ${v.detail}`);
  A.equal(v.shape, 'camelCase');
  A.equal(v.debugDigest, pinned.artifact.debugDigest);
});

for (const [what, change] of [
  ['an ARRAY ["<base64>"]', (s) => [s]],
  ['a number', () => 123],
  ['an object', (s) => ({ s })],
]) {
  await arm(`T24 public_dispatch debug symbols stored as ${what} are refused as undecodable-debug-symbols`, async () => {
    const raw = camelFeeJuice();
    camelDispatch(raw).debugSymbols = change(camelDispatch(raw).debugSymbols);
    const v = await verifyRaw(raw);
    A.equal(v.fault, 'undecodable-debug-symbols', `${what}: ${v.fault ?? 'verified'} ${v.detail ?? ''}`);
  });
}

await arm('T24 a camelCase functionLocations entry: the digest and the bundle recipe both read it', async () => {
  const raw = camelFeeJuice();
  let moved = 0;
  for (const e of Object.values(raw.fileMap)) {
    if (e.function_locations !== undefined) { e.functionLocations = e.function_locations; delete e.function_locations; moved += 1; }
  }
  A.ok(moved > 0, 'precondition: no entry to move');
  const r = await resolve(ADDRESS_A, [async () => [{ distributor: 'npm', sourceType: 'pinned-package', pin: INSTALLED_PIN(),
    origin: 'test', raw }]]);
  A.deepEqual([r.resolved, r.binding, r.admitted], [true, 'pinned-package', true], r.reason);
  A.equal(r.artifact.debugDigest, pinned.artifact.debugDigest, 'functionLocations changed the digest');
  const [bundle] = resolution.sourceBundlesFor([r]);
  A.ok(Object.values(bundle.fileMap).some((e) => e.functionLocations !== undefined), 'precondition: the bundle keeps the camelCase key');
  A.equal(await recomputeDigestFromBundle(bundle), bundle.debugDigest, 'the recipe misses the camelCase key');
});

await arm('T24 a candidate whose stored inputs do not reproduce its digest is refused as debug-digest-unreproducible', async () => {
  // A loader that loses one function location: what it hands the digest differs from what the
  // artifact stores, so the published bundle could not reproduce the digest. Built over the
  // shipped crypto, changing only `loadContractArtifact`.
  const lossy = { ...artifactCrypto, loadContractArtifact: (raw) => {
    const a = artifactCrypto.loadContractArtifact(raw);
    const e = Object.values(a.fileMap).find((x) => (x.function_locations ?? []).length > 0);
    e.function_locations = e.function_locations.slice(1);
    return a;
  } };
  const v = await verifyRaw(genuine(), lossy);
  A.equal(v.fault, 'debug-digest-unreproducible', `${v.fault ?? 'verified'} ${v.detail ?? ''}`);
  A.equal((await verifyRaw(genuine())).fault, undefined, 'the shipped crypto no longer verifies (control)');
});

await arm('T24 a public_dispatch whose debug symbols carry other than exactly one debug_infos entry is refused', async () => {
  for (const [what, edit] of [['two entries', (j) => { j.debug_infos.push(j.debug_infos[0]); }],
    ['no entry', (j) => { j.debug_infos = []; }]]) {
    const raw = genuine();
    const d = fnOf(raw, 'public_dispatch');
    const j = JSON.parse(inflateRawSync(Buffer.from(d.debug_symbols, 'base64')).toString('utf8'));
    edit(j);
    d.debug_symbols = deflateRawSync(Buffer.from(JSON.stringify(j))).toString('base64');
    const v = await verifyRaw(raw);
    A.equal(v.fault, 'debug-infos-count', `${what}: ${v.fault ?? 'verified'} ${v.detail ?? ''}`);
  }
});

// ---------------------------------------------------------------------------------------------
// T25 — the shared digest vector (verification/fixtures/debug-digest-vector.json)
// ---------------------------------------------------------------------------------------------
const vectorFixture = () => JSON.parse(readFileSync(join(root, 'verification/fixtures/debug-digest-vector.json'), 'utf8'));
await arm('T25 every synthetic case of the shared vector recomputes to its preimage length, sha256 and digest', async () => {
  const { createHash } = await import('node:crypto');
  const VECTOR = vectorFixture();
  A.equal(VECTOR.format, 'aztec-avm-runtime/debug-digest-vector@1');
  A.ok(VECTOR.cases.length >= 5, 'precondition: the vector has its cases');
  for (const c of VECTOR.cases) {
    const bundle = { debugSymbols: c.debugSymbols, fileMap: c.fileMap };
    const digest = await recomputeDigestFromBundle(bundle);
    // The runtime's own definition over the same inputs: decode with Node (as a consumer does) and
    // hand the result to debugDigestPreimageOf.
    const debugInfo = JSON.parse(inflateRawSync(Buffer.from(c.debugSymbols.public_dispatch, 'base64')).toString('utf8')).debug_infos[0];
    const files = new Map(Object.entries(c.fileMap).map(([id, e]) => [Number(id),
      { path: e.path, source: e.source, functionLocations: e.function_locations ?? e.functionLocations ?? [] }]));
    const preimage = resolution.debugDigestPreimageOf(debugInfo, files);
    A.equal(Buffer.byteLength(preimage, 'utf8'), c.expected.preimageUtf8Length, `${c.name}: preimage length`);
    A.equal(createHash('sha256').update(preimage, 'utf8').digest('hex'), c.expected.preimageSha256, `${c.name}: preimage sha256`);
    A.equal(digest, c.expected.debugDigest, `${c.name}: the recipe's digest`);
    A.equal(resolution.debugDigestOf(debugInfo, files, artifactCrypto), c.expected.debugDigest, `${c.name}: debugDigestOf`);
    A.equal(c.expected.preimage, preimage, `${c.name}: the preimage text`);
  }
});

await arm('T25 the real releases\' preimage length, sha256 and digest, through the real resolver', async () => {
  const { createHash } = await import('node:crypto');
  const VECTOR = vectorFixture();
  const real = {
    '@aztec-labs/protocol-contracts@6.0.0': pinned,
    '@aztec/protocol-contracts@5.3.0-nightly.20260819': await resolveContractArtifact(CHAIN_FEE_JUICE.address,
      CHAIN_FEE_JUICE_CLASS, [providers.packageArtifactProvider(fetchedReleases())], await sources.artifactLoaders()),
  };
  A.deepEqual(Object.keys(VECTOR.realReleases).sort(), Object.keys(real).sort());
  for (const [release, r] of Object.entries(real)) {
    const preimage = resolution.debugDigestPreimageOf(r.artifact.debugInfo, r.artifact.files);
    const want = VECTOR.realReleases[release];
    A.deepEqual(Object.keys(want).sort(), ['debugDigest', 'preimageSha256', 'preimageUtf8Length'], `${release}: only the three numbers`);
    A.equal(Buffer.byteLength(preimage, 'utf8'), want.preimageUtf8Length, `${release}: preimage length`);
    A.equal(createHash('sha256').update(preimage, 'utf8').digest('hex'), want.preimageSha256, `${release}: preimage sha256`);
    A.equal(r.artifact.debugDigest, want.debugDigest, `${release}: debugDigest`);
  }
});

// ---------------------------------------------------------------------------------------------
// T17 — the vendored source-display list equals the explorer's, and the check fails closed
// ---------------------------------------------------------------------------------------------
// DESIGN. The list lives in two repositories: blocktracer's tools/chain/source-display.json (the
// source) and replay/src/source_display_releases.ts (the reviewed copy the recorder reads). The
// copy records the sha256 of the exact source bytes it was taken from. This file EMBEDS, in a
// file of its own, the canonical form of that source's {format, releases} and the same sha256.
// So the copy is checked against that PINNED digest and embedded form: an edit to the copy, to the
// embedded form or to either digest alone goes red, and only an edit to both, which a reviewer sees
// as a change to the list, goes through. This is NOT a comparison with blocktracer's current file:
// CI does not set BLOCKTRACER_SOURCE_DISPLAY. Blocktracer's current list is the authority, and
// blocktracer applies it to what it serves (its served-tree drop check). Only when the variable
// names the file (a developer's run) are its bytes hashed and its releases compared too; a path
// that is named and cannot be read fails, and never falls back to the pinned leg.
const EMBEDDED_SOURCE_DISPLAY = Object.freeze({
  fileSha256: 'cd6b9c41946a8a111af91f7c01e632acc20de7badc5be68371ba0e4b8ca0600e',
  canonical: '{"format":"blocktracer/source-display@2","releases":['
    + '{"integrity":"sha512-K7nhMmz4AmyXVFFV/9J6p0lhXbAX5WZR6N+9raCPYpx8CRdEFwFRxCBLfrcIkWvj0DeMRmVCG3MLsbHm5Ow0vg==",'
    + '"measuredFrom":"aztec-avm-runtime 238a3a5b9fe9346868cc7fab84a8aa54513287dd (flake input aztec-avm-runtime-historical), replay/package-lock.json node_modules/@aztec/protocol-contracts",'
    + '"name":"@aztec/protocol-contracts","version":"5.3.0-nightly.20260819"},'
    + '{"integrity":"sha512-8wcD7vDKr7XxQDGpa1YOJTFioHmcRqQ7C5SNjs+3DWOQ37yqBWakkTJEcUOfTEwHElt5bzRmqKlOXhZFw8GzVA==",'
    + '"measuredFrom":"aztec-avm-runtime c53f4ee4417c9eca3534b754cd821435a52a179f (flake input aztec-avm-runtime), replay/package-lock.json node_modules/@aztec-labs/protocol-contracts; f12b2495 records the same version and integrity",'
    + '"name":"@aztec-labs/protocol-contracts","version":"6.0.0"}]}',
});
const vendored = () => ({ format: sourceDisplay.SOURCE_DISPLAY_FORMAT,
  releases: sourceDisplay.SOURCE_DISPLAY_RELEASES.map((r) => ({ ...r })),
  derivedFrom: { ...sourceDisplay.SOURCE_DISPLAY_DERIVED_FROM } });

await arm('T17 the vendored list equals the explorer\'s list (embedded form, and the file when reachable)', async () => {
  const path = process.env.BLOCKTRACER_SOURCE_DISPLAY;
  const fileBytes = path ? readFileSync(path) : null;
  const verdict = agreement.sourceDisplayAgreement({ vendored: vendored(), embedded: EMBEDDED_SOURCE_DISPLAY, fileBytes });
  A.deepEqual(verdict.faults, [], 'the vendored list disagrees');
  A.equal(verdict.ok, true);
  console.log(fileBytes === null
    ? '    note: BLOCKTRACER_SOURCE_DISPLAY is not set, so the blocktracer file was NOT compared; '
      + 'the vendored list was compared with the embedded canonical form only'
    : `    blocktracer file compared: ${path} (sha256 ${agreement.sha256Hex(fileBytes)})`);
  A.equal(sourceDisplay.SOURCE_DISPLAY_FORMAT, 'blocktracer/source-display@2');
});

await arm('T17 the agreement check fails closed on a one-sided edit (each leg)', async () => {
  const check = (v, e, f = null) => agreement.sourceDisplayAgreement({ vendored: v, embedded: e, fileBytes: f });
  const extra = { name: '@example/protocol-contracts', version: '1.0.0', integrity: OTHER_INTEGRITY, measuredFrom: 'x' };
  // Offline leg.
  const added = vendored();
  added.releases.push(extra);
  A.equal(check(added, EMBEDDED_SOURCE_DISPLAY).ok, false, 'a release added to the vendored list alone passed');
  const changed = vendored();
  changed.releases[1] = { ...changed.releases[1], integrity: OTHER_INTEGRITY };
  A.equal(check(changed, EMBEDDED_SOURCE_DISPLAY).ok, false, 'a vendored integrity changed alone passed');
  const digest = vendored();
  digest.derivedFrom.sha256 = '0'.repeat(64);
  A.equal(check(digest, EMBEDDED_SOURCE_DISPLAY).ok, false, 'the recorded sha256 changed alone passed');
  A.equal(check(vendored(), { ...EMBEDDED_SOURCE_DISPLAY, canonical: EMBEDDED_SOURCE_DISPLAY.canonical.replace('6.0.0', '6.0.1') }).ok,
    false, 'the embedded form changed alone passed');
  A.equal(check(vendored(), { canonical: EMBEDDED_SOURCE_DISPLAY.canonical }).ok, false, 'a missing embedded digest passed');
  // File leg, over synthetic files whose digests the vendored copy is re-pointed at, so each arm
  // isolates one comparison.
  const asFile = (obj) => Buffer.from(JSON.stringify(obj, null, 2));
  const same = asFile({ format: sourceDisplay.SOURCE_DISPLAY_FORMAT, releases: vendored().releases });
  const pointAt = (bytes) => {
    const v = vendored();
    v.derivedFrom.sha256 = agreement.sha256Hex(bytes);
    return [v, { ...EMBEDDED_SOURCE_DISPLAY, fileSha256: v.derivedFrom.sha256 }];
  };
  A.deepEqual(check(...pointAt(same), same).faults, [], 'the file-leg control does not pass');
  const touched = Buffer.concat([same, Buffer.from(' ')]);
  A.equal(check(...pointAt(same), touched).ok, false, 'a file whose bytes changed (releases unchanged) passed');
  const more = asFile({ format: sourceDisplay.SOURCE_DISPLAY_FORMAT, releases: [...vendored().releases, extra] });
  A.equal(check(...pointAt(more), more).ok, false, 'a file with another release set passed');
  A.equal(check(...pointAt(Buffer.from('{')), Buffer.from('{')).ok, false, 'a file that is not JSON passed');
});

done();
