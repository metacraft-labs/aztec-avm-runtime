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
//
// Offline: no network, no avm.wasm, no ct writer. Writes only scratch copies of a lockfile and its
// neighbours under $TMPDIR (or the OS temp directory) for T6 and T12.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  let pathIds = 0;
  const writer = {
    declareRung: (address, rung, reason) => {
      rungs.set(Buffer.from(address).toString('hex'), rung);
      reasons.set(Buffer.from(address).toString('hex'), reason);
    },
    call: () => {},
    returnFrame: () => {},
    push: (event, position) => pushes.push({ address: Buffer.from(event.contractAddress).toString('hex'), position }),
    logEvent: (key, text) => logs.set(key, text),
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
  return { rungs, pushes, hexOf: (address) => address.slice(2).padStart(64, '0') };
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
  A.match(driver, /sourceBundlesFor\(artifactResolutions\)/, 'the source bundles are not built by sourceBundlesFor');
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
    proof: pinned.reason, corroboration: pinned.corroboration, origin: a.origin, ...fields };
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
    corroboration: 'single-distributor', binding: 'pinned-package', bindingRefusal: null, origin: 'test' };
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
  A.match(driver, /binding: r\.binding, bindingRefusal: r\.bindingRefusal, pin: r\.pin,/,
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

done();
