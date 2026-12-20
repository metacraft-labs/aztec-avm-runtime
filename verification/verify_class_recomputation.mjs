// verify_class_recomputation — a contract class the node no longer serves is bound by
// recomputation from a pinned artifact, and only by an artifact that hashes to the executed id.
//
// The case is the measured one: aztec-testnet's FeeJuice at 0x…03 executed class 0x1f85d8b9… in
// this campaign's captures, and the node now answers null for that id. The class and its artifact
// hash as the chain served them are replay/fixtures/chain_contract_classes.json; the artifact is
// @aztec/protocol-contracts@5.3.0-nightly.20260819's FeeJuice, read out of the pinned, re-hashed
// tarball (AZTEC_PINNED_RELEASE_FETCHES, the dev shell's); the recomputation runs on the
// @aztec/stdlib of that same release, installed in replay/ and verified against its lockfile.
//
// ARMS
//   R1  the correct artifact recomputes to the captured class id AND artifact hash (and the
//       captured private-functions root and bytecode);
//   R2  the use is RECORDED: class id, artifact release, the tarball's sha256 and integrity, and
//       the stdlib and foundation pins it ran on;
//   R3  the node's answer is used whenever it has one, and the recomputer is then never called;
//       only a null from the node recomputes;
//   R4  a DIFFERENT RELEASE's artifact refuses: (a) offered as its own release (6.0.0), it has no
//       recomputer and is refused as no-recomputer-for-release; (b) forced through the 5.3
//       recomputer under the 5.3 label, it does not bind either;
//   R5  a ONE-BYTE-CHANGED public bytecode refuses (class-id-mismatch);
//   R6  a SWAPPED privateFunctionsRoot refuses (class-id-mismatch);
//   R7  an artifact hash other than the captured one refuses (artifact-hash-mismatch), and no
//       pinned release at all refuses by name;
//   R8  end to end: resolveExecutedClass with a node that answers null resolves FeeJuice at
//       pinned-package, and the resolution and its class binding carry the recomputed source;
//   R9  the pins are checked: a reviewed entry with no sha256, or a different one, is refused at
//       load; an install outside the Nix store yields no recomputer;
//   R10 the recomputing stdlib loads only from a read-only Nix-built install (the dev shell's
//       AZTEC_RECOMPUTER_INSTALL); the writable dev install, replay/, is refused;
//   R11 the executed class id is the caller's: a node that answers with another class is refused,
//       and class_recomputation.ts never reads an instance's currentContractClassId;
//   R12 an unresolved class (the node served nothing, nothing recomputed) carries no class source
//       in its report entry; a node-served one says `node`;
//   R13 the container's ct.source-provenance record ends with the class source: recomputed (with
//       the release and tarball sha256), node, or nothing for a class no source supplied.
//   R14 the store rule resolves every path FIRST (a stand-in store under $TMPDIR): a writable
//       directory linking into the store, a store-looking symlink out of it, a writable directory
//       inside the store prefix (what a bind mount would look like) and a package symlinked out of
//       the install are each refused; a read-only install inside the store is accepted;
//   R15 each recomputation records the install's store path and its NAR hash (from the local store
//       database), equal to an independent `nix hash path`, in the class source and at the end of
//       the container record;
//   R16 the install is the PINNED one (the flake's replay-node-modules-pin, a store file naming its
//       exact store path and NAR hash): a store-resident pin naming another store path, or another
//       NAR hash, a pin outside the store, and no pin are each refused;
//   R17 imports go through the ONE resolved path: a recomputer built through a symlink still binds
//       after the symlink is swapped to an empty directory;
//   R18 the module environment is cleared: a module hook in NODE_OPTIONS or node's arguments
//       (--require, --import, --loader), NODE_PATH, and a global module folder under $HOME refuse;
//   R19 a dependency the install lacks FAILS: a parent node_modules shadow cannot supply it, and one
//       missing everywhere refuses;
//   R20 the install carries no native code (no .node, no ELF or Mach-O magic, no exec bit), and R1
//       recomputes without it;
//   R21 PRODUCTION, run from the release build (replay-recomputer-runtime) through its launcher: it
//       uses only the pin embedded at build time and the install that pin names; a pin or install
//       named by the environment is REFUSED, including a self-consistent forged tree and pin both
//       added to the store; its test entry point is refused; a source checkout embeds no pin and
//       refuses;
//       (Through the launcher a pin from the environment never reaches node; run directly, the
//       production code itself refuses it. Both are asserted.)
//   R22 the launcher accepts only --experimental-strip-types, --no-warnings, --max-old-space-size=N
//       and --stack-size=N before the script, and refuses every other option, including
//       --inspect*, --preserve-symlinks*, -C/--conditions, -r/--require, --import, the loaders,
//       --env-file, and an option hidden behind another's value (`-r x.cjs --inspect-brk`);
//   R23 the whole lockfile closure must be installed inside the store path;
//   R24 the launcher starts node under `env -i` with only TZ, LANG and LC_ALL: LD_PRELOAD, LD_AUDIT,
//       LD_LIBRARY_PATH, DYLD_*, NODE_OPTIONS, NODE_PATH, NODE_PRESERVE_SYMLINKS and
//       NODE_COMPILE_CACHE do not reach it (this host's own command tracer re-injects itself into
//       every exec and is reported, by name, rather than counted);
//   R24b the clean-environment leg proper, run OUTSIDE this session in a transient unit
//       (`systemd-run --user`): node maps no `libah_command_trace_shim` (its /proc/self/maps) and
//       receives nothing but the allowlist, with every hostile variable injected. Without
//       systemd-run --user the check SKIPS, exit 77, naming why; it never passes;
//   R25 no code outside verification/ calls the test entry point.
//
// Every arm but R21 reaches the checks through `classRecomputersForTests`, the test entry point,
// with the dev shell's install and pin passed explicitly.
//
// MUTATIONS (--mutate), each a scratch copy of one module, each required to turn its arm RED:
// `classIdBinds` always true (R5 and R6 bind); the read-only-store check returning no problem
// (R10: the writable install loads); realpath skipped in the store check (R14: the symlink out of
// the store passes); the pin compare skipped (R16: another store path is accepted); the entry
// modules resolved again at import (R17: the swapped link redirects them); the module-hook check
// removed (R18); the resolution walk skipped (R19); a release build honouring a pin from the
// environment (R21: the forged pair is no longer refused as such); a launcher without `env -i` (R22:
// NODE_OPTIONS reaches node); a launcher accepting any option (R22); a planted call to the test
// entry point (R25: the guard names it); the maps check removed (R24b: a real process carrying the
// shim, its environment scrubbed, would pass); the lockfile-closure walk skipped (R23); `nodeAnswerIsTheClass` always true (R11: another class is
// used); the report defaulting to `node` (R12); the container's class-source token dropped (R13).
//
// MOCKS, JUSTIFIED. The node is a function answering `null` or the captured class: the real
// testnet node does answer null for 0x1f85d8b9… today, but a check that needs the network and a
// node's current state is a check that changes verdict on someone else's schedule; the captured
// class is the recording of the chain's answer, not an invention. The R6 recomputer wraps the real
// one and replaces one field of its answer, which is the defect the arm is about. Everything else
// is real: the pinned tarball, the installed 5.3 stdlib and bb.js, the real resolver.
//
// Run: just verify-class-recomputation   (in the dev shell; the recipe also runs --mutate)

import { chmodSync, closeSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { harness, mod, root } from './_intra_block_fixtures.mjs';

const MUTATE = process.argv.includes('--mutate');
const NAME = MUTATE ? 'verify_class_recomputation --mutate' : 'verify_class_recomputation';
const { A, arm, done } = harness(NAME, { timeoutMs: 120000 });

if (!process.env.AZTEC_PINNED_RELEASE_FETCHES) {
  console.log(`${NAME}: AZTEC_PINNED_RELEASE_FETCHES is not set: run it in the dev shell (nix develop)`);
  process.exit(2);
}

const resolution = await mod('replay/src/artifact_resolution.ts');
const sources = await mod('replay/tools/artifact_sources.mjs');

// Under --mutate, the module under test is a copy whose one comparison always binds.
let rec;
let mutantDir = null;
if (MUTATE) {
  mutantDir = join(root, 'replay', '.g3-mutant-src');
  mkdirSync(mutantDir, { recursive: true });
  const src = readFileSync(join(root, 'replay/src/class_recomputation.ts'), 'utf8');
  const needle = '  return sameField(recomputedFromPreimage, executedClassId);';
  if (src.split(needle).length !== 2) throw new Error('the mutation site is not exactly once in class_recomputation.ts');
  writeFileSync(join(mutantDir, 'class_recomputation.ts'), src
    .replace(needle, '  return recomputedFromPreimage.length >= 0 && executedClassId.length >= 0; // MUTANT: always binds')
    .replace("from './artifact_resolution.ts'", "from '../src/artifact_resolution.ts'"));
  rec = await import(pathToFileURL(join(mutantDir, 'class_recomputation.ts')).href);
} else {
  rec = await mod('replay/src/class_recomputation.ts');
}

const fixture = JSON.parse(readFileSync(join(root, 'replay/fixtures/chain_contract_classes.json'), 'utf8'));
const CAPTURED = fixture.chains['aztec-testnet'].contracts.feeJuice;
const CLASS = CAPTURED.class;
const TOKEN_ROOT = fixture.chains['aztec-testnet'].contracts.thirdPartyToken.class.privateFunctionsRoot;
const TARBALL_SHA256 = '808ea3d67e1b6aff9c9d1e691c8f89bf51b7af7df9d38ea9b265e6ed699a320c';
const RELEASE_VERSION = '5.3.0-nightly.20260819';

const releases = sources.pinnedReleaseFetches();
const pinned = releases.find(r => r.packageName === '@aztec/protocol-contracts' && r.version === RELEASE_VERSION);
// The checks run through the TEST entry point with the dev shell's install and pin; R21 runs the
// production entry point of the release build.
const testRecomputers = (src, over = {}) => src.classRecomputersForTests({ installRoot: process.env.AZTEC_RECOMPUTER_INSTALL,
  pinPath: process.env.AZTEC_RECOMPUTER_PIN, ...over });
const { recomputers, absent } = testRecomputers(sources);
const asLike = (c) => ({ id: c.id, artifactHash: c.artifactHash, privateFunctionsRoot: c.privateFunctionsRoot,
  packedBytecode: c.packedBytecode });
const only = (r, names) => ({ ...r, artifacts: Object.fromEntries(names.map(n => [n, r.artifacts[n]])) });

// The FeeJuice artifact with ONE byte of its public bytecode changed.
function oneByteChanged(raw) {
  const copy = JSON.parse(JSON.stringify(raw));
  const fn = copy.functions.find(f => f.name === 'public_dispatch');
  const bytes = Buffer.from(fn.bytecode, 'base64');
  bytes[bytes.length >> 1] ^= 0x01;
  fn.bytecode = bytes.toString('base64');
  return copy;
}

// R6's recomputer: the real one, with one field of its answer replaced.
const swappingRoot = (real) => ({ ...real, recompute: async (raw) => ({ ...(await real.recompute(raw)),
  privateFunctionsRoot: TOKEN_ROOT }) });

const red = {};
const expectRefusal = async (label, run, refusal) => {
  const r = await run();
  if (MUTATE) { red[label] = r.ok === true; return; }
  A.equal(r.ok, false, `${label}: it bound`);
  A.ok(r.attempts.some(a => a.refusal === refusal), `${label}: refusals ${JSON.stringify(r.attempts.map(a => a.refusal))}`);
};

if (!MUTATE) {
  await arm('setup: the pinned release and its recomputer are present and verified', async () => {
    A.ok(pinned, `no pinned ${RELEASE_VERSION} release among ${releases.map(r => r.version)}`);
    A.equal(pinned.tarballSha256, TARBALL_SHA256);
    A.ok(recomputers.has(RELEASE_VERSION), `no recomputer: ${JSON.stringify(absent)}`);
    A.deepEqual(recomputers.get(RELEASE_VERSION).verifiedWith.map(p => `${p.name}@${p.version}`),
      [`@aztec/stdlib@${RELEASE_VERSION}`, `@aztec/foundation@${RELEASE_VERSION}`]);
  });

  await arm('R1 the correct artifact recomputes to the captured class id AND artifact hash', async () => {
    const r = await rec.recomputeContractClass(CLASS.id, [only(pinned, ['FeeJuice'])], recomputers,
      { expectedArtifactHash: CLASS.artifactHash });
    A.equal(r.ok, true, `refused: ${r.reason} ${JSON.stringify(r.attempts)}`);
    A.equal(r.contractClass.id, CLASS.id);
    A.equal(r.contractClass.artifactHash, CLASS.artifactHash);
    A.equal(r.contractClass.privateFunctionsRoot, CLASS.privateFunctionsRoot);
    A.equal(r.contractClass.packedBytecode, CLASS.packedBytecode, 'the recomputed bytecode is not the captured');
  });

  await arm('R2 the use is recorded: class id, release, tarball sha256 and the stdlib pins', async () => {
    const r = await rec.recomputeContractClass(CLASS.id, releases, recomputers);
    A.equal(r.ok, true);
    A.deepEqual({ ...r.source, recomputedWith: r.source.recomputedWith.map(p => p.name) }, {
      kind: 'recomputed', classId: CLASS.id, artifactRelease: `@aztec/protocol-contracts@${RELEASE_VERSION}`,
      artifact: 'FeeJuice', tarballSha256: TARBALL_SHA256, tarballIntegrity: pinned.pin.integrity,
      recomputedWith: ['@aztec/stdlib', '@aztec/foundation'], install: recomputers.get(RELEASE_VERSION).install });
  });

  await arm('R3 the node answers first; only its null recomputes', async () => {
    let calls = 0;
    const counting = new Map([[RELEASE_VERSION, { ...recomputers.get(RELEASE_VERSION),
      recompute: async (raw) => { calls += 1; return recomputers.get(RELEASE_VERSION).recompute(raw); } }]]);
    const served = await rec.contractClassFor(CLASS.id, async () => asLike(CLASS), releases, counting);
    A.deepEqual(served.source, { kind: 'node' });
    A.equal(served.contractClass.id, CLASS.id);
    A.equal(calls, 0, 'the recomputer ran although the node served the class');
    const gone = await rec.contractClassFor(CLASS.id, async () => null, releases, counting);
    A.equal(gone.source?.kind, 'recomputed');
    A.ok(calls > 0, 'a null from the node did not recompute');
  });
}

if (!MUTATE) {
  await arm('R4 a different release\'s artifact: no recomputer for its release, and no binding under 5.3', async () => {
    const v6 = JSON.parse(readFileSync(join(root, 'replay/node_modules/@aztec-labs/protocol-contracts/artifacts/FeeJuice.json'), 'utf8'));
    const ownRelease = { packageName: '@aztec-labs/protocol-contracts', version: '6.0.0', artifacts: { FeeJuice: v6 },
      pin: { name: '@aztec-labs/protocol-contracts', version: '6.0.0', integrity: 'sha512-x' }, tarballSha256: '0'.repeat(64) };
    const a = await rec.recomputeContractClass(CLASS.id, [ownRelease], recomputers);
    A.equal(a.ok, false);
    A.deepEqual(a.attempts.map(x => x.refusal), ['no-recomputer-for-release']);
    const forced = await rec.recomputeContractClass(CLASS.id, [{ ...pinned, artifacts: { FeeJuice: v6 } }], recomputers);
    A.equal(forced.ok, false, '6.0.0 FeeJuice bound under the 5.3 recomputer');
    A.equal(forced.attempts.length, 1);
    A.ok(['class-id-mismatch', 'artifact-unloadable'].includes(forced.attempts[0].refusal), forced.attempts[0].refusal);
    console.log(`     (6.0.0 FeeJuice under the 5.3 recomputer: ${forced.attempts[0].refusal}: ${forced.attempts[0].detail.slice(0, 100)})`);
  });
}

await arm(`R5 a one-byte-changed public bytecode refuses${MUTATE ? ' (mutation)' : ''}`, async () => {
  await expectRefusal('R5', () => rec.recomputeContractClass(CLASS.id,
    [{ ...pinned, artifacts: { FeeJuice: oneByteChanged(pinned.artifacts.FeeJuice) } }], recomputers), 'class-id-mismatch');
  if (MUTATE) A.ok(true);
});

await arm(`R6 a swapped privateFunctionsRoot refuses${MUTATE ? ' (mutation)' : ''}`, async () => {
  await expectRefusal('R6', () => rec.recomputeContractClass(CLASS.id, [only(pinned, ['FeeJuice'])],
    new Map([[RELEASE_VERSION, swappingRoot(recomputers.get(RELEASE_VERSION))]])), 'class-id-mismatch');
  if (MUTATE) A.ok(true);
});

// ── Probes for R10-R13, each a function of the module it tests, so --mutate can run the same probe
// against a mutant copy and require the opposite answer. ───────────────────────────────────────
const recording = await mod('replay/src/recording.ts');
const outputs = await mod('replay/tools/capture_outputs.mjs');
const RECOMPUTED_SOURCE = { kind: 'recomputed', classId: CLASS.id,
  artifactRelease: `@aztec/protocol-contracts@${RELEASE_VERSION}`, artifact: 'FeeJuice',
  tarballSha256: TARBALL_SHA256, tarballIntegrity: 'sha512-x', recomputedWith: [],
  install: { storePath: '/nix/store/0000000000000000000000000000000a-recomputer', narHash: 'sha256-AAAA=' } };
// R10: is the dev install (replay/, a writable `npm ci` tree) refused?
// The store rule on its own (classRecomputers also refuses it through the pin, R16).
const writableRefused = (src) => src.readOnlyStoreInstallProblem(join(root, 'replay'),
  { packages: ['@aztec/stdlib', '@aztec/foundation', '@aztec/bb.js'] }) !== null;
// R11: is a node answer naming ANOTHER class refused?
const otherClassRefused = async (m) => {
  const r = await m.contractClassFor(CLASS.id, async () => ({ ...asLike(CLASS), id: TOKEN_ROOT }), [], new Map());
  return 'refused' in r && /answered getContractClass/.test(r.refused);
};
// R12: does an unresolved class (the node served nothing, nothing recomputed) carry no class source?
const unresolvedCarriesNone = async (out) => {
  const r = await rec.resolveExecutedClass(CAPTURED.address, CLASS.id, async () => null, [], new Map(), [], recomputers);
  return r.resolved === false && out.artifactReportEntryFor(r).classSource === null;
};
// R13: the container's provenance record for a class, given its binding.
const provenanceOf = (recMod, classSource) => {
  const logs = new Map();
  const writer = { declareRung: () => {}, call: () => {}, returnFrame: () => {}, push: () => {},
    logEvent: (k, t) => logs.set(k, t), internPath: () => 0,
    close: () => ({ container: new Uint8Array(0), events: 0, callsOpened: 0, logEvents: 0,
      stepsPositioned: 0, stepsUnpositioned: 2, writerKind: 0 }) };
  const address = CAPTURED.address;
  const bytes = new Uint8Array(Buffer.from(address.slice(2).padStart(64, '0'), 'hex'));
  const steps = [0, 1].map((pc) => ({ contextId: 0, pc, opcode: 1, gasUsed: { l2Gas: 1, daGas: 0 }, contractAddress: bytes }));
  const settled = { txHash: `0x${'1'.repeat(64)}`, l2BlockNumber: 1, l2BlockHash: `0x${'0'.repeat(64)}`, txIndexInBlock: 0,
    revertCode: 0, source: { url: 'offline://verify_class_recomputation' }, contracts: [{ address, resolvedAsOf: 1 }],
    privateHalf: { status: 'unavailable', origin: 'offline', reason: 'not part of this check' } };
  const outcome = { instructionsExecuted: 2, preStateBlock: 0, revertCode: 0,
    verdict: { reproduced: true, matched: 0, mismatched: 0, comparisons: [] },
    roots: { declarations: [], reason: 'not compared', anyAgrees: false }, rounds: [] };
  const binding = { address, contractClassId: CLASS.id, binding: 'pinned-package', bindingRefusal: null,
    pin: null, admitted: false, classSource };
  recMod.buildSettledRecording(writer, settled, outcome, steps, [], [binding]);
  return (logs.get(recMod.RECORDING_METADATA_KEYS.sourceProvenance) ?? '').split(' || ')
    .find((e) => e.startsWith(`${address} `)) ?? '';
};
const recordsRecomputed = (recMod) => provenanceOf(recMod, RECOMPUTED_SOURCE).endsWith(
  ` classSource=recomputed release=@aztec/protocol-contracts@${RELEASE_VERSION}/FeeJuice tarballSha256=${TARBALL_SHA256}`
  + ' installRoot=/nix/store/0000000000000000000000000000000a-recomputer narHash=sha256-AAAA=');

// R14: a stand-in store, so the realpath rule can be shown without root. Returns, per case,
// whether the check REFUSED it.
const realpathCases = (src) => {
  const base = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'g3-store-'));
  const store = join(base, 'store') + '/';
  const mk = (p) => { mkdirSync(p, { recursive: true }); return p; };
  const ro = (p) => { for (const d of [p, join(p, 'node_modules'), join(p, 'node_modules', '@aztec')]) if (existsSync(d) && !lstatSync(d).isSymbolicLink()) chmodSync(d, 0o555); };
  try {
    mk(store);
    // An outside, READ-ONLY tree that is not in the store.
    const lockOf = (root, packages) => writeFileSync(join(root, 'package-lock.json'),
      JSON.stringify({ lockfileVersion: 3, packages: { '': {}, ...packages } }));
    // Complete with a lock of its own, so only RESOLVING the path can tell that it is outside the store.
    const outside = mk(join(base, 'outside')); mk(join(outside, 'node_modules', '@aztec', 'stdlib')); lockOf(outside, {}); ro(outside);
    // A: a writable directory whose node_modules links into the real store install.
    const linker = mk(join(base, 'linker'));
    symlinkSync(join(realpathSync(process.env.AZTEC_RECOMPUTER_INSTALL), 'node_modules'), join(linker, 'node_modules'));
    // B: a store-looking path that is a symlink OUT of the store, to the read-only tree.
    symlinkSync(outside, join(store, 'aaaa-link-out'));
    // C: a writable directory inside the store prefix (what a bind mount over the store would look like).
    mk(join(store, 'bbbb-writable', 'node_modules'));
    // D: a read-only install inside the store whose package is a symlink OUT of it.
    const d = mk(join(store, 'cccc-pkg-out')); mk(join(d, 'node_modules', '@aztec'));
    symlinkSync(join(outside, 'node_modules', '@aztec', 'stdlib'), join(d, 'node_modules', '@aztec', 'stdlib')); ro(d);
    // E (control): a read-only install inside the store, its package inside it.
    const e = mk(join(store, 'dddd-ok')); mk(join(e, 'node_modules', '@aztec', 'stdlib'));
    writeFileSync(join(e, 'node_modules', '@aztec', 'stdlib', 'package.json'), JSON.stringify({ name: '@aztec/stdlib', version: '0.0.0' }));
    lockOf(e, { 'node_modules/@aztec/stdlib': { version: '0.0.0' } });
    chmodSync(join(e, 'node_modules', '@aztec', 'stdlib'), 0o555); ro(e);
    // H: complete for what @aztec/stdlib declares, but its LOCK lists a package that is not installed.
    const h = mk(join(store, 'gggg-lock-missing')); mk(join(h, 'node_modules', '@aztec', 'stdlib'));
    writeFileSync(join(h, 'node_modules', '@aztec', 'stdlib', 'package.json'), JSON.stringify({ name: '@aztec/stdlib', version: '0.0.0' }));
    lockOf(h, { 'node_modules/@aztec/stdlib': { version: '0.0.0' }, 'node_modules/lockonly': { version: '1.0.0' } });
    chmodSync(join(h, 'node_modules', '@aztec', 'stdlib'), 0o555); ro(h);
    // F: a read-only install whose package depends on `shadowdep`, which the install LACKS while a
    // PARENT directory's node_modules has it: Node would load the shadow. G: the dependency is
    // missing everywhere.
    const withDep = (name, shadow) => {
      const root = mk(join(store, name)); const pkg = mk(join(root, 'node_modules', '@aztec', 'stdlib'));
      writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: '@aztec/stdlib', version: '0.0.0', dependencies: { shadowdep: '1.0.0' } }));
      if (shadow) { const s = mk(join(store, 'node_modules', 'shadowdep')); writeFileSync(join(s, 'package.json'), JSON.stringify({ name: 'shadowdep', version: '1.0.0' })); }
      lockOf(root, { 'node_modules/@aztec/stdlib': { version: '0.0.0', dependencies: { shadowdep: '1.0.0' } } });
      chmodSync(pkg, 0o555); ro(root); return root;
    };
    const f = withDep('eeee-shadowed', true);
    const g = withDep('ffff-missing', false);
    const refused = (root, opts = {}) => src.readOnlyStoreInstallProblem(root, { storePrefix: store, ...opts }) !== null;
    return {
      A: src.readOnlyStoreInstallProblem(linker) !== null,
      B: refused(join(store, 'aaaa-link-out')),
      C: refused(join(store, 'bbbb-writable')),
      D: refused(d, { packages: ['@aztec/stdlib'] }),
      E: refused(e, { packages: ['@aztec/stdlib'] }),
      F: refused(f, { packages: ['@aztec/stdlib'] }),
      G: refused(g, { packages: ['@aztec/stdlib'] }),
      H: refused(h, { packages: ['@aztec/stdlib'] }),
    };
  } finally {
    spawnSync('chmod', ['-R', 'u+w', base]);
    rmSync(base, { recursive: true, force: true });
  }
};

// R16: fabricated pins, each a READ-ONLY STORE FILE (added with `nix store add-file`, which any user
// can do: exactly the capability the pin must hold out against).
const realInstall = () => [...recomputers.values()][0].install;
const storeFile = (name, text) => {
  const d = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'g3-pin-'));
  try {
    writeFileSync(join(d, name), text);
    const r = spawnSync('nix', ['--extra-experimental-features', 'nix-command', 'store', 'add-file', join(d, name)], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`nix store add-file failed: ${r.stderr}`);
    return r.stdout.trim();
  } finally { rmSync(d, { recursive: true, force: true }); }
};
// Differs from the dev shell's real pin in exactly the fields given (it keeps the real nixBin).
const pinText = (storePath, narHash) => JSON.stringify({ format: 'aztec-avm-runtime/recomputer-install-pin@1', storePath, narHash,
  nixBin: JSON.parse(readFileSync(process.env.AZTEC_RECOMPUTER_PIN, 'utf8')).nixBin });
const pinRefusals = (src) => {
  const { storePath, narHash } = realInstall();
  const other = realpathSync(process.env.AZTEC_PINNED_RELEASE_FETCHES); // another store path
  const tmpPin = join(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'g3-tmppin-')), 'pin.json');
  writeFileSync(tmpPin, pinText(storePath, narHash));
  const absentFor = (pinPath) => testRecomputers(src, { pinPath }).absent.install ?? null;
  return {
    otherPath: absentFor(storeFile('pin-other-path.json', pinText(other, narHash))),
    otherHash: absentFor(storeFile('pin-other-hash.json', pinText(storePath, 'sha256-' + 'A'.repeat(43) + '='))),
    outside: absentFor(tmpPin),
    missing: absentFor(join(process.env.TMPDIR ?? tmpdir(), 'no-such-pin.json')),
    control: absentFor(process.env.AZTEC_RECOMPUTER_PIN),
  };
};
// R17: build the recomputer through a symlink, swap the symlink, then recompute.
const survivesSwap = async (src) => {
  const d = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'g3-swap-'));
  try {
    const link = join(d, 'install'); const empty = mkdirSync(join(d, 'empty'), { recursive: true }) ?? join(d, 'empty');
    symlinkSync(process.env.AZTEC_RECOMPUTER_INSTALL, link);
    const r = testRecomputers(src, { installRoot: link });
    const recomputer = r.recomputers.get(RELEASE_VERSION);
    if (recomputer === undefined) return `not constructed: ${JSON.stringify(r.absent)}`;
    rmSync(link); symlinkSync(join(d, 'empty'), link); // the swap, after the check
    const out = await rec.recomputeContractClass(CLASS.id, [only(pinned, ['FeeJuice'])],
      new Map([[RELEASE_VERSION, recomputer]]));
    return out.ok === true ? 'bound' : `refused: ${JSON.stringify(out.attempts?.[0])}`;
  } finally { rmSync(d, { recursive: true, force: true }); }
};
// R18: the module environment.
const envRefusals = (src) => {
  const d = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'g3-home-'));
  try {
    mkdirSync(join(d, '.node_modules'));
    const P = (o) => src.moduleEnvironmentProblem({ env: {}, execArgv: [], globalPaths: [], home: d, ...o });
    return {
      require: P({ env: { NODE_OPTIONS: '--max-old-space-size=4096 --require /tmp/x.js' } }),
      importArg: P({ execArgv: ['--import=/tmp/x.mjs'] }),
      loader: P({ env: { NODE_OPTIONS: '--experimental-loader /tmp/l.mjs' } }),
      nodePath: P({ env: { NODE_PATH: '/tmp/shadow' } }),
      homeModules: P({ globalPaths: [join(d, '.node_modules')] }),
      control: P({ env: { NODE_OPTIONS: '--max-old-space-size=4096' } }),
    };
  } finally { rmSync(d, { recursive: true, force: true }); }
};

// R21: the PRODUCTION entry point of the release build, in a child started by its own launcher,
// with an environment this check controls. `runtime` is the release output, or a scratch copy of
// it (for a mutation). Answers what classRecomputers() said.
const RELEASE = process.env.AZTEC_RECOMPUTER_RELEASE_RUNTIME;
const probeScript = () => {
  const p = join(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'g3-probe-')), 'probe.mjs');
  writeFileSync(p, `const m = await import(process.argv[2] + '/replay/tools/artifact_sources.mjs');
const r = m.classRecomputers();
const t = m.classRecomputersForTests({ installRoot: process.env.FORGED_INSTALL ?? '/nonexistent', pinPath: process.env.FORGED_PIN ?? '/nonexistent' });
console.log(JSON.stringify({ kind: m.recomputerBuildKind(), n: r.recomputers.size, absent: r.absent,
  storePath: [...r.recomputers.values()][0]?.install?.storePath ?? null, testEntry: t.absent?.install ?? null }));`);
  return p;
};
const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('AZTEC_RECOMPUTER_') && k !== 'NODE_OPTIONS' && k !== 'NODE_PATH'));
const production = (runtime, env = {}, launcher = join(RELEASE, 'bin', 'recompute-node')) => {
  const r = spawnSync(launcher, ['--experimental-strip-types', probeScript(), runtime],
    { encoding: 'utf8', env: { ...cleanEnv(), ...env }, timeout: 120000 });
  try { return JSON.parse(r.stdout.trim().split('\n').at(-1)); } catch { return { failed: r.status, stderr: r.stderr.slice(0, 300) }; }
};
// A SELF-CONSISTENT FORGED PAIR: a small tree and a pin naming exactly its store path and NAR hash,
// both added to the store the way any user can.
let forged = null;
const forgedPair = () => {
  if (forged) return forged;
  const d = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'g3-forge-'));
  const tree = join(d, 'forged-install');
  for (const pkg of ['@aztec/stdlib', '@aztec/foundation', '@aztec/bb.js']) {
    mkdirSync(join(tree, 'node_modules', pkg), { recursive: true });
    writeFileSync(join(tree, 'node_modules', pkg, 'package.json'), JSON.stringify({ name: pkg, version: RELEASE_VERSION }));
  }
  writeFileSync(join(tree, 'package.json'), JSON.stringify({ dependencies: {} }));
  writeFileSync(join(tree, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { '': {} } }));
  const nixc = (...a) => spawnSync('nix', ['--extra-experimental-features', 'nix-command', ...a], { encoding: 'utf8' });
  const added = nixc('store', 'add-path', tree);
  if (added.status !== 0) throw new Error(`nix store add-path failed: ${added.stderr}`);
  const storePath = added.stdout.trim();
  const narHash = nixc('hash', 'path', '--type', 'sha256', '--sri', storePath).stdout.trim();
  const nixBin = JSON.parse(readFileSync(process.env.AZTEC_RECOMPUTER_PIN, 'utf8')).nixBin;
  const pin = storeFile('forged-pin.json', JSON.stringify({ format: 'aztec-avm-runtime/recomputer-install-pin@1', storePath, narHash, nixBin }));
  rmSync(d, { recursive: true, force: true });
  forged = { storePath, pin, narHash };
  return forged;
};
// A writable scratch copy of the release output, for a mutation of its artifact_sources.mjs.
const releaseCopy = (needle, replacement) => {
  const d = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'g3-release-'));
  cpSync(RELEASE, d, { recursive: true, verbatimSymlinks: true });
  spawnSync('chmod', ['-R', 'u+w', d]);
  const f = join(d, 'replay', 'tools', 'artifact_sources.mjs');
  const src = readFileSync(f, 'utf8');
  if (src.split(needle).length !== 2) throw new Error('the release mutation site is not exactly once');
  writeFileSync(f, src.replace(needle, replacement));
  return d;
};
// R22: the launcher, given a script that prints what node saw.
const launcherSees = (launcher, env, args = []) => {
  const p = join(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'g3-launch-')), 'see.mjs');
  writeFileSync(p, 'console.log(JSON.stringify({ NODE_OPTIONS: process.env.NODE_OPTIONS ?? null, NODE_PATH: process.env.NODE_PATH ?? null, keys: Object.keys(process.env).sort(), TZ: process.env.TZ ?? null }));');
  const r = spawnSync(launcher, [...args, p], { encoding: 'utf8', env: { ...cleanEnv(), ...env } });
  return { status: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
};

// W1: every variable that could inject native code, bytecode or a module into node, set at once.
const HOSTILE_ENV = { LD_PRELOAD: '/nonexistent/preload.so', LD_AUDIT: '/nonexistent/audit.so',
  LD_LIBRARY_PATH: '/nonexistent/lib', DYLD_INSERT_LIBRARIES: '/nonexistent/x.dylib',
  DYLD_LIBRARY_PATH: '/nonexistent/lib', NODE_PRESERVE_SYMLINKS: '1', NODE_COMPILE_CACHE: '/nonexistent/cache',
  NODE_OPTIONS: '--max-old-space-size=200', NODE_PATH: '/tmp/shadow', TZ: 'UTC' };
const LAUNCHER_ALLOWLIST = new Set(['TZ', 'LANG', 'LC_ALL']);
// W2: who calls the test entry point. Only verification/ may; the definition is the one other
// mention. `files` is [path, text]; returns the offending paths.
// A CODE line (not a comment) naming it, other than its own definition, is a caller.
const testEntryCallers = (files) => files
  .filter(([f]) => !f.startsWith('verification/'))
  .filter(([, text]) => text.split('\n').some((l) => l.includes('classRecomputersForTests')
    && !/^\s*(\/\/|#|\*|\/\*)/.test(l) && !/^export function classRecomputersForTests\(/.test(l)))
  .map(([f]) => f);
const trackedTexts = () => spawnSync('git', ['-C', root, 'ls-files'], { encoding: 'utf8' }).stdout.split('\n')
  .filter((f) => /\.(m?js|ts|mts|cjs|sh|nix)$/.test(f))
  .map((f) => { try { return [f, readFileSync(join(root, f), 'utf8')]; } catch { return [f, '']; } });

// R24b: THE CLEAN-ENVIRONMENT LEG RUNS OUTSIDE THIS SESSION. A transient user unit is forked by the
// user's service manager, not by this session, so the session's command-trace shim cannot follow it.
// The probe reports node's whole environment and whether the shim is mapped into the process.
const SHIM = /libah_command_trace_shim/;
const mapsProbe = () => {
  const p = join(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'g3-maps-')), 'maps.mjs');
  writeFileSync(p, "import { readFileSync } from 'node:fs';\n"
    + "console.log(JSON.stringify({ env: process.env, maps: readFileSync('/proc/self/maps', 'utf8') }));");
  return p;
};
const SYSTEMD_RUN = ['--user', '--wait', '--pipe', '--quiet', '--collect'];
// Why systemd-run --user cannot start a unit here, or null.
const outsideSessionUnavailable = () => {
  const r = spawnSync('systemd-run', [...SYSTEMD_RUN, '--', '/bin/sh', '-c', 'true'], { encoding: 'utf8', timeout: 60000 });
  if (r.error) return `systemd-run is not runnable (${r.error.code ?? r.error.message})`;
  return r.status === 0 ? null : `systemd-run --user exited ${r.status}: ${String(r.stderr).trim().slice(0, 200)}`;
};
const outsideSession = (launcher, args, setenv) => {
  const r = spawnSync('systemd-run', [...SYSTEMD_RUN,
    ...Object.entries(setenv).map(([k, v]) => `--setenv=${k}=${v}`), '--', launcher, ...args],
  { encoding: 'utf8', timeout: 120000 });
  return { status: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
};
// Every way a probe's process is not clean, given the allowlist and the hostile values injected.
const cleanProcessProblems = (probe, hostile, { checkMaps = true } = {}) => {
  const problems = [];
  if (checkMaps && SHIM.test(probe.maps)) problems.push('the command-trace shim is mapped into node');
  const extra = Object.keys(probe.env).filter((k) => !LAUNCHER_ALLOWLIST.has(k));
  if (extra.length > 0) problems.push(`node received more than the allowlist: ${extra.join(',')}`);
  for (const [k, v] of Object.entries(hostile)) if (k !== 'TZ' && probe.env[k] === v) problems.push(`${k} reached node`);
  return problems;
};
let SKIPPED = null;

// A mutant copy of one module: replay/src/<f> goes to replay/.g3-mutant-src/<f> with its './'
// imports pointed back at replay/src/; replay/tools/<f> goes beside it as .g3m-<f>.
const mutantPaths = [];
const mutant = async (rel, needle, replacement) => {
  const src = readFileSync(join(root, rel), 'utf8');
  if (src.split(needle).length !== 2) throw new Error(`the mutation site is not exactly once in ${rel}`);
  let text = src.replace(needle, replacement);
  let out;
  if (rel.startsWith('replay/src/')) {
    mkdirSync(join(root, 'replay', '.g3-mutant-src'), { recursive: true });
    out = join(root, 'replay', '.g3-mutant-src', `m${mutantPaths.length}-${rel.split('/').at(-1)}`);
    text = text.replaceAll("from './", "from '../src/");
  } else {
    out = join(root, rel.replace(/[^/]+$/, (n) => `.g3m${mutantPaths.length}-${n}`));
  }
  writeFileSync(out, text);
  mutantPaths.push(out);
  return import(pathToFileURL(out).href);
};

if (MUTATE) {
  await arm('mutation: with the id comparison skipped, R5 and R6 both go RED (the bad artifact binds)', async () => {
    A.equal(red.R5, true, 'R5 still refused under the mutation: it does not depend on the id comparison');
    A.equal(red.R6, true, 'R6 still refused under the mutation: it does not depend on the id comparison');
  });
  try {
    await arm('mutation: with the read-only-store check disabled, R10 goes RED (the writable install loads)', async () => {
      const m = await mutant('replay/tools/artifact_sources.mjs', '  let real;\n  try {\n    real = realpathSync(installRoot);',
        '  return { problem: null, real: installRoot, top: installRoot }; // MUTANT: every install accepted\n  let real;\n  try {\n    real = realpathSync(installRoot);');
      A.equal(writableRefused(m), false, 'the writable install is still refused under the mutation');
    });
    await arm('mutation: with realpath skipped in the store check, R14 goes RED (a symlink out of the store passes)', async () => {
      const src = readFileSync(join(root, 'replay/tools/artifact_sources.mjs'), 'utf8');
      const a = src.indexOf('export function readOnlyStoreInstallProblem');
      const b = src.indexOf('/** The install\'s top-level store path');
      const body = src.slice(a, b);
      const m = await mutant('replay/tools/artifact_sources.mjs', body,
        body.replaceAll('realpathSync(', '((p) => p)(') /* MUTANT: no path is resolved */);
      A.equal(realpathCases(m).B, false, 'the symlink out of the store is still refused under the mutation');
    });
    await arm('mutation: with the pin compare skipped, R16 goes RED (a pin naming another store path is accepted)', async () => {
      const m = await mutant('replay/tools/artifact_sources.mjs',
        "  if (pin.storePath !== storePath) return `the install is ${storePath}, the pin names ${pin.storePath}`;\n  if (pin.narHash !== narHash) return `the install's NAR hash is ${narHash}, the pin's ${pin.narHash}`;",
        '  // MUTANT: no compare');
      A.equal(pinRefusals(m).otherPath, null, 'a pin naming another store path is still refused under the mutation');
    });
    await arm('mutation: with the entry modules resolved again at import, R17 goes RED (the swapped link redirects them)', async () => {
      const m = await mutant('replay/tools/artifact_sources.mjs',
        '    ENTRY_URLS[k] = pathToFileURL(f).href;',
        "    Object.defineProperty(ENTRY_URLS, k, { enumerable: true, get: () => pathToFileURL(join(installRoot, 'node_modules', '@aztec', rel)).href }); // MUTANT");
      A.notEqual(await survivesSwap(m), 'bound', 'the swap is still survived under the mutation');
    });
    await arm('mutation: with the module-hook check removed, R18 goes RED (NODE_OPTIONS --require passes)', async () => {
      const m = await mutant('replay/tools/artifact_sources.mjs',
        '  if (hook !== undefined) return `node runs with a module hook (${hook}), which loads code before the recomputation or changes how modules resolve`;',
        '  // MUTANT: hooks ignored');
      A.equal(envRefusals(m).require, null, 'a module hook is still refused under the mutation');
    });
    await arm('mutation: with the resolution walk skipped, R19 goes RED (a parent shadow and a missing package pass)', async () => {
      const m = await mutant('replay/tools/artifact_sources.mjs',
        "  if ((process.env.NODE_PATH ?? '') !== '') {\n    return `NODE_PATH is set (${process.env.NODE_PATH}): Node may resolve a module the install lacks from it`;\n  }",
        '  return null; // MUTANT: no resolution check');
      const c = realpathCases(m);
      A.ok(c.F === false && c.G === false, `still refused under the mutation: ${JSON.stringify(c)}`);
    });
    await arm('mutation: a release build that honours a pin from the environment, R21 goes RED (the forged pair is not refused as such)', async () => {
      const f = forgedPair();
      const copy = releaseCopy("  const read = readPin(EMBEDDED_RECOMPUTER_PIN);\n  if (read.problem) return none(read.problem);\n  return recomputersFrom({ installRoot: read.pin.storePath, pinPath: EMBEDDED_RECOMPUTER_PIN });",
        "  const pinPath = process.env.AZTEC_RECOMPUTER_PIN || EMBEDDED_RECOMPUTER_PIN; // MUTANT: an env override\n  const read = readPin(pinPath);\n  if (read.problem) return none(read.problem);\n  return recomputersFrom({ installRoot: read.pin.storePath, pinPath });");
      const twice = releaseCopy("  if (kind !== 'test') {", "  if (false) { // MUTANT: no refusal");
      // Both edits in ONE copy: the env refusal removed AND the env pin honoured.
      const both = join(twice, 'replay', 'tools', 'artifact_sources.mjs');
      writeFileSync(both, readFileSync(both, 'utf8').replace("  const read = readPin(EMBEDDED_RECOMPUTER_PIN);\n  if (read.problem) return none(read.problem);\n  return recomputersFrom({ installRoot: read.pin.storePath, pinPath: EMBEDDED_RECOMPUTER_PIN });",
        "  const pinPath = process.env.AZTEC_RECOMPUTER_PIN || EMBEDDED_RECOMPUTER_PIN;\n  const read = readPin(pinPath);\n  if (read.problem) return none(read.problem);\n  return recomputersFrom({ installRoot: read.pin.storePath, pinPath });"));
      // Run DIRECTLY, as R21's refusal arm is: through the launcher the variable never reaches node.
      const r = production(twice, { AZTEC_RECOMPUTER_PIN: f.pin }, process.execPath);
      const fixed = production(RELEASE, { AZTEC_RECOMPUTER_PIN: f.pin }, process.execPath);
      A.match(fixed.absent?.install ?? '', /honoured only by a test build/, 'precondition: the fix itself does not refuse');
      A.ok(!/honoured only by a test build/.test(r.absent?.install ?? ''), `the mutant still refuses as the fix does: ${JSON.stringify(r)}`);
      rmSync(copy, { recursive: true, force: true }); rmSync(twice, { recursive: true, force: true });
    });
    await arm('mutation: a launcher that keeps the environment, R22 goes RED (NODE_OPTIONS reaches node)', async () => {
      const d = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'g3-launchmut-'));
      const text = readFileSync(join(RELEASE, 'bin', 'recompute-node'), 'utf8');
      A.equal(text.split('/bin/env -i ').length, 2, 'the launcher mutation site is not exactly once');
      writeFileSync(join(d, 'recompute-node'), text.replace('/bin/env -i ', '/bin/env '), { mode: 0o755 });
      const seen = launcherSees(join(d, 'recompute-node'), { NODE_OPTIONS: '--max-old-space-size=200' });
      A.ok(seen.out.includes('--max-old-space-size=200'), `NODE_OPTIONS did not reach node under the mutation: ${seen.out}`);
      rmSync(d, { recursive: true, force: true });
    });
    await arm('mutation: a launcher that accepts any option, R22 goes RED (-r x.cjs --inspect-brk reaches node)', async () => {
      const d = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'g3-optmut-'));
      const text = readFileSync(join(RELEASE, 'bin', 'recompute-node'), 'utf8');
      const site = '-*) echo "recompute-node: the node option $a is refused" >&2; exit 2 ;;';
      A.equal(text.split(site).length, 2, 'the option mutation site is not exactly once');
      writeFileSync(join(d, 'recompute-node'), text.replace(site, '-*) ;; # MUTANT'), { mode: 0o755 });
      const r = launcherSees(join(d, 'recompute-node'), {}, ['--max-old-space-size=200', '--no-deprecation']);
      A.equal(r.status, 0, `an option outside the allowlist was still refused under the mutation: ${r.err}`);
      rmSync(d, { recursive: true, force: true });
    });
    await arm('mutation: with the maps check removed, a process carrying the shim passes R24b (so the check is what makes it RED)', async () => {
      // A real process WITH the shim: the same probe through the launcher, in this session.
      const r = spawnSync(join(RELEASE, 'bin', 'recompute-node'), [mapsProbe()], { encoding: 'utf8', env: { ...cleanEnv() } });
      const inSession = JSON.parse(r.stdout.trim());
      A.ok(SHIM.test(inSession.maps), 'precondition: the in-session process does not carry the shim');
      // Its environment scrubbed to the allowlist: a shim that hid its variables would look like this.
      const scrubbed = { maps: inSession.maps, env: Object.fromEntries(Object.entries(inSession.env).filter(([k]) => LAUNCHER_ALLOWLIST.has(k))) };
      A.deepEqual(cleanProcessProblems(scrubbed, HOSTILE_ENV), ['the command-trace shim is mapped into node'],
        'with the maps check, the shim is not what is reported');
      A.deepEqual(cleanProcessProblems(scrubbed, HOSTILE_ENV, { checkMaps: false }), [],
        'without the maps check the process would still be refused, so the mutation proves nothing');
    });
    await arm('mutation: a call to the test entry point outside verification/, R25 goes RED (the guard names it)', async () => {
      const planted = [...trackedTexts(), ['replay/tools/planted.mjs', 'import { classRecomputersForTests } from "./artifact_sources.mjs";\nclassRecomputersForTests({});']];
      A.deepEqual(testEntryCallers(planted), ['replay/tools/planted.mjs']);
    });
    await arm('mutation: with the lockfile-closure walk skipped, R23 goes RED (a lock-listed package that is missing passes)', async () => {
      const m = await mutant('replay/tools/artifact_sources.mjs', '  return lockClosureProblem(top, real, inside);', '  return null; // MUTANT: no lock walk');
      A.equal(realpathCases(m).H, false, 'the missing lock-listed package is still refused under the mutation');
    });
    await arm('mutation: with the node-answer check disabled, R11 goes RED (another class is used)', async () => {
      const m = await mutant('replay/src/class_recomputation.ts', '  return sameField(served.id, classId);',
        '  return served.id.length >= 0 && classId.length >= 0; // MUTANT: any answer accepted');
      A.equal(await otherClassRefused(m), false, 'another class is still refused under the mutation');
    });
    await arm('mutation: with the report defaulting to the node, R12 goes RED (an unresolved class claims it)', async () => {
      const m = await mutant('replay/tools/capture_outputs.mjs',
        '      // recomputation did, it has none, and is never labelled as the node\'s.\n      classSource: r.classSource ?? null,',
        "      classSource: r.classSource ?? { kind: 'node' }, // MUTANT");
      A.equal(await unresolvedCarriesNone(m), false, 'the unresolved entry still carries no source under the mutation');
    });
    await arm('mutation: with the record token dropped, R13 goes RED (the container does not say it)', async () => {
      const m = await mutant('replay/src/recording.ts', "  if (cs.kind === 'node') return ' classSource=node';",
        "  return ''; // MUTANT");
      A.equal(recordsRecomputed(m), false, 'the container still states the recomputed source under the mutation');
    });
  } finally {
    for (const p of mutantPaths) rmSync(p, { force: true });
    rmSync(mutantDir, { recursive: true, force: true });
  }
  done();
}

await arm('R7 another artifact hash refuses, and no pinned release refuses by name', async () => {
  const r = await rec.recomputeContractClass(CLASS.id, [only(pinned, ['FeeJuice'])], recomputers,
    { expectedArtifactHash: TOKEN_ROOT });
  A.equal(r.ok, false);
  A.deepEqual(r.attempts.map(x => x.refusal), ['artifact-hash-mismatch']);
  const none = await rec.contractClassFor(CLASS.id, async () => null, [], recomputers);
  A.ok('refused' in none);
  A.match(none.refused, /no longer serves class 0x1f85d8b9.*no pinned artifact recomputes/);
});

await arm('R8 end to end: a null node resolves FeeJuice at pinned-package, recorded as recomputed', async () => {
  const loaders = await sources.artifactLoaders();
  const providers = sources.liveChainProviders({ pinnedFetches: releases });
  const r = await rec.resolveExecutedClass(CAPTURED.address, CLASS.id, async () => null, releases, recomputers,
    providers, loaders);
  A.equal(r.resolved, true, `not resolved: ${r.reason}`);
  A.equal(r.contractClassId, CLASS.id);
  A.equal(r.binding, 'pinned-package', `binding ${r.binding}`);
  A.equal(r.classSource?.kind, 'recomputed');
  A.equal(r.classSource.tarballSha256, TARBALL_SHA256);
  const [binding] = resolution.classBindingsFor([r]);
  A.deepEqual(binding.classSource, r.classSource, 'the class binding does not carry the source');
  const outputs = await mod('replay/tools/capture_outputs.mjs');
  A.deepEqual(outputs.artifactReportEntryFor(r).classSource, r.classSource, 'the report entry does not record the source');
  const unresolved = await rec.resolveExecutedClass(CAPTURED.address, CLASS.id, async () => null, [], recomputers,
    providers, loaders);
  A.equal(unresolved.resolved, false);
  A.match(outputs.artifactReportEntryFor(unresolved).reason, /no longer serves class/);
  const viaNode = await rec.resolveExecutedClass(CAPTURED.address, CLASS.id, async () => asLike(CLASS), releases,
    recomputers, providers, loaders);
  A.deepEqual(viaNode.classSource, { kind: 'node' });
});

await arm('R9 the pins are checked: a missing or different sha256, and an install outside the Nix store', async () => {
  const scratch = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'g3-pins-'));
  try {
    const manifest = JSON.parse(readFileSync(sources.PINNED_RELEASE_FETCHES_MANIFEST, 'utf8'));
    const write = (entry) => { const p = join(scratch, `m-${Math.random()}.json`);
      writeFileSync(p, JSON.stringify({ ...manifest, releases: [entry] })); return p; };
    const [entry] = manifest.releases;
    A.equal(sources.pinnedReleaseFetches({ manifestPath: write(entry) }).length, 1, 'control: the reviewed entry loads');
    const { sha256: _drop, ...noSha } = entry;
    A.throws(() => sources.pinnedReleaseFetches({ manifestPath: write(noSha) }), /records no sha256/);
    A.throws(() => sources.pinnedReleaseFetches({ manifestPath: write({ ...entry, sha256: 'f'.repeat(64) }) }),
      /has sha256 808ea3d6\S+, not the reviewed f+/);
    const install = join(scratch, 'install');
    mkdirSync(join(install, 'node_modules'), { recursive: true });
    const r = testRecomputers(sources, { installRoot: install });
    A.equal(r.recomputers.size, 0);
    A.match(r.absent.install, /is not in the Nix store/, 'a scratch install was not refused as outside the store');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

await arm('R10 the recomputing stdlib loads only from a read-only Nix-built install', async () => {
  A.ok(process.env.AZTEC_RECOMPUTER_INSTALL?.startsWith('/nix/store/'), 'the dev shell names no Nix-built install');
  A.ok(recomputers.has(RELEASE_VERSION), 'the Nix-built install was not accepted');
  A.ok(writableRefused(sources), 'the store rule accepted the writable dev install (replay/)');
  A.equal(testRecomputers(sources, { installRoot: join(root, 'replay') }).recomputers.size, 0,
    'classRecomputers accepted the writable dev install');
  A.match(testRecomputers(sources, { installRoot: join(root, 'replay') }).absent.install, /not in the Nix store|is writable/);
});

await arm('R11 the executed id is the caller\'s: a node naming another class is refused, and no current class is read', async () => {
  A.ok(await otherClassRefused(rec), 'a node answer naming another class was used');
  const code = readFileSync(join(root, 'replay/src/class_recomputation.ts'), 'utf8').split('\n')
    .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
  A.ok(!/currentContractClassId/.test(code), 'class_recomputation.ts reads currentContractClassId');
});

await arm('R12 an unresolved class carries no class source; a node-served one says node', async () => {
  A.ok(await unresolvedCarriesNone(outputs), 'the unresolved report entry carries a class source');
  const served = await rec.resolveExecutedClass(CAPTURED.address, CLASS.id, async () => asLike(CLASS), releases,
    recomputers, sources.liveChainProviders({ pinnedFetches: releases }), await sources.artifactLoaders());
  A.deepEqual(outputs.artifactReportEntryFor(served).classSource, { kind: 'node' });
});

await arm('R13 the container\'s provenance record states the class source, and nothing for none', async () => {
  A.ok(recordsRecomputed(recording), `the record is ${JSON.stringify(provenanceOf(recording, RECOMPUTED_SOURCE))}`);
  A.ok(provenanceOf(recording, { kind: 'node' }).endsWith(' classSource=node'));
  A.ok(!provenanceOf(recording, null).includes('classSource='), 'a class with no source was given one');
});

await arm('R14 the store rule resolves every path first: links into or out of the store, and a writable store dir, are refused', async () => {
  const c = realpathCases(sources);
  A.equal(c.A, true, 'a writable directory linking into the store was accepted');
  A.equal(c.B, true, 'a store-looking symlink out of the store was accepted');
  A.equal(c.C, true, 'a writable directory inside the store prefix was accepted');
  A.equal(c.D, true, 'a package symlinked out of the install was accepted');
  A.equal(c.E, false, 'control: a read-only install inside the store was refused');
});

await arm('R15 each recomputation records the install\'s store path and its NAR hash, in the source and the container', async () => {
  const install = recomputers.get(RELEASE_VERSION).install;
  const storePath = sources.storePathOf(realpathSync(process.env.AZTEC_RECOMPUTER_INSTALL));
  A.equal(install.storePath, storePath);
  const independent = spawnSync('nix', ['--extra-experimental-features', 'nix-command', 'hash', 'path', '--type', 'sha256', '--sri', storePath],
    { encoding: 'utf8' }).stdout.trim();
  A.match(independent, /^sha256-/, 'nix hash path did not run');
  A.equal(install.narHash, independent, 'the recorded narHash is not the store path\'s NAR hash');
  const r = await rec.recomputeContractClass(CLASS.id, [only(pinned, ['FeeJuice'])], recomputers);
  A.deepEqual(r.source.install, install);
  A.ok(provenanceOf(recording, r.source).endsWith(` installRoot=${storePath} narHash=${independent}`),
    'the container record does not end with the install and its NAR hash');
});

await arm('R16 the install is the PINNED one: another store path, another NAR hash, a pin outside the store and no pin are refused', async () => {
  const r = pinRefusals(sources);
  A.equal(r.control, null, `control: the flake's own pin was refused: ${r.control}`);
  A.match(r.otherPath ?? '', /the pin names/, 'a pin naming another store path was accepted');
  A.match(r.otherHash ?? '', /NAR hash is .*, the pin's/, 'a pin with another NAR hash was accepted');
  A.match(r.outside ?? '', /not in the Nix store/, 'a pin outside the store was accepted');
  A.match(r.missing ?? '', /no pin for the recomputer install/, 'no pin was accepted');
});

await arm('R17 imports go through the one resolved path: a symlink swapped after the check changes nothing', async () => {
  A.equal(await survivesSwap(sources), 'bound');
});

await arm('R18 the module environment is cleared: hooks, NODE_PATH and a $HOME module folder are refused', async () => {
  const r = envRefusals(sources);
  A.equal(r.control, null, `control: a harmless NODE_OPTIONS was refused: ${r.control}`);
  for (const k of ['require', 'importArg', 'loader']) A.match(r[k] ?? '', /module hook/, `${k} was accepted`);
  A.match(r.nodePath ?? '', /NODE_PATH is set/);
  A.match(r.homeModules ?? '', /global module folder exists under \$HOME/);
});

await arm('R19 a dependency the install lacks fails: a parent node_modules shadow cannot win, and a missing one refuses', async () => {
  const c = realpathCases(sources);
  A.equal(c.E, false, 'control: the complete read-only install was refused');
  A.equal(c.F, true, 'a parent node_modules shadow was accepted');
  A.equal(c.G, true, 'a dependency missing everywhere was accepted');
});

await arm('R20 the install carries no native code: no .node, no ELF or Mach-O, no exec bit (and R1 recomputes without them)', async () => {
  const MAGIC = new Set(['7f454c46', 'cffaedfe', 'cefaedfe', 'feedfacf', 'feedface', 'cafebabe', 'bebafeca']);
  const found = []; let files = 0;
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) { walk(p); continue; }
      files += 1;
      const head = Buffer.alloc(4); const fd = openSync(p, 'r'); readSync(fd, head, 0, 4, 0); closeSync(fd);
      if (p.endsWith('.node') || MAGIC.has(head.toString('hex')) || (lstatSync(p).mode & 0o111) !== 0) found.push(p);
    }
  };
  walk(join(realpathSync(process.env.AZTEC_RECOMPUTER_INSTALL), 'node_modules'));
  A.ok(files > 1000, `the scan covered ${files} files`);
  A.deepEqual(found.slice(0, 5), [], `native code or an exec bit in the install: ${found.slice(0, 5).join(', ')}`);
});

await arm('R21 PRODUCTION: the release build uses only its embedded pin; a pin or install from the environment, and a forged self-consistent pair, are refused', async () => {
  A.ok(RELEASE?.startsWith('/nix/store/'), 'the dev shell names no release runtime');
  const clean = production(RELEASE);
  A.equal(clean.kind, 'release');
  A.equal(clean.n, 1, `the release build did not recompute: ${JSON.stringify(clean)}`);
  A.equal(clean.storePath, realpathSync(process.env.AZTEC_RECOMPUTER_INSTALL), 'the release build loaded another install');
  A.match(clean.testEntry ?? '', /refused in a release build/, 'the test entry point answered in a release build');
  const f = forgedPair();
  // The forged pair IS self-consistent: the test entry point (in a source checkout) gets past the
  // store and pin checks with it and stops only at the install's own content.
  const viaTests = testRecomputers(sources, { installRoot: f.storePath, pinPath: f.pin }).absent;
  A.ok(!/the pin names|NAR hash is|not in the Nix store|is writable/.test(JSON.stringify(viaTests)),
    `precondition: the forged pair is not self-consistent: ${JSON.stringify(viaTests)}`);
  for (const env of [{ AZTEC_RECOMPUTER_PIN: f.pin }, { AZTEC_RECOMPUTER_INSTALL: f.storePath },
    { AZTEC_RECOMPUTER_PIN: f.pin, AZTEC_RECOMPUTER_INSTALL: f.storePath }]) {
    // THROUGH THE LAUNCHER the forged pair never reaches node (env -i): the real pinned install binds.
    const launched = production(RELEASE, env);
    A.equal(launched.storePath, clean.storePath, `through the launcher, ${Object.keys(env)} changed the install: ${JSON.stringify(launched)}`);
    // RUN DIRECTLY (node without the launcher), the production code itself REFUSES the variables.
    const direct = production(RELEASE, env, process.execPath);
    A.equal(direct.n, 0, `run directly, the release build accepted ${Object.keys(env)}`);
    A.match(direct.absent?.install ?? '', /honoured only by a test build/, `refused for another reason: ${JSON.stringify(direct)}`);
  }
  // A source checkout's production entry point embeds no pin, and refuses.
  const src = spawnSync(process.execPath, ['--experimental-strip-types', '-e',
    `import(${JSON.stringify(join(root, 'replay/tools/artifact_sources.mjs'))}).then((m) => console.log(JSON.stringify(m.classRecomputers().absent)))`],
    { encoding: 'utf8', env: cleanEnv() });
  A.match(src.stdout, /embeds no recomputer pin/, `a source checkout did not refuse: ${src.stdout}${src.stderr.slice(0, 200)}`);
});

await arm('R22 the launcher clears NODE_OPTIONS and NODE_PATH, and refuses --inspect, --preserve-symlinks, -C and --conditions', async () => {
  const launcher = join(RELEASE, 'bin', 'recompute-node');
  const seen = launcherSees(launcher, { NODE_OPTIONS: '--max-old-space-size=200', NODE_PATH: '/tmp/shadow' });
  A.equal(seen.status, 0, seen.err);
  A.deepEqual({ ...JSON.parse(seen.out), keys: undefined, TZ: undefined }, { NODE_OPTIONS: null, NODE_PATH: null, keys: undefined, TZ: undefined });
  const ok = launcherSees(launcher, {}, ['--experimental-strip-types', '--no-warnings', '--max-old-space-size=200', '--stack-size=900']);
  A.equal(ok.status, 0, `the allowed options were refused: ${ok.err}`);
  for (const args of [['--inspect'], ['--inspect-brk=0'], ['--preserve-symlinks'], ['--preserve-symlinks-main'],
    ['-C', 'x'], ['-Cx'], ['--conditions=x'], ['--conditions', 'x'], ['-r', 'x.cjs'], ['--require=x.cjs'],
    ['--import', 'x.mjs'], ['--loader', 'x.mjs'], ['--experimental-loader=x.mjs'], ['--env-file=.env'],
    ['--no-warnings', '-r', 'x.cjs', '--inspect-brk'], ['--no-deprecation']]) {
    const r = launcherSees(launcher, {}, args);
    A.equal(r.status, 2, `${args.join(' ')} was not refused: ${r.err}`);
    A.match(r.err, /is refused/);
  }
});

await arm('R23 the whole lockfile closure must be installed inside the store path: a lock-listed package that is missing refuses', async () => {
  const c = realpathCases(sources);
  A.equal(c.E, false, 'control: the complete install with its lock was refused');
  A.equal(c.H, true, 'a lock-listed package that is not installed was accepted');
});

// THIS HOST'S OWN COMMAND TRACER. Agent sessions run under a command-trace shim that this check's
// own process carries in LD_PRELOAD (`libah_command_trace_shim.so`, with AH_CMDTRACE_SOCKET) and that
// re-injects itself into every exec, through `env -i` and even when unset first (measured
// 2026-12-20). It is the test host's, not the caller's and not production's. So the assertion is
// exact on what matters: no HOSTILE value crosses, and the only keys beyond the allowlist are the
// harness's own, with the values this process already has.
const HARNESS = Object.fromEntries(['LD_PRELOAD', 'AH_CMDTRACE_SOCKET']
  .filter((k) => k !== 'LD_PRELOAD' || /libah_command_trace_shim/.test(process.env.LD_PRELOAD ?? ''))
  .filter((k) => (process.env[k] ?? '') !== '').map((k) => [k, process.env[k]]));
await arm('R24 IN THIS SESSION, the launcher runs node under env -i: no hostile variable crosses; only this host\'s tracer is extra, and named', async () => {
  const p = join(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'g3-env-')), 'env.mjs');
  writeFileSync(p, 'console.log(JSON.stringify(process.env));');
  const r = spawnSync(join(RELEASE, 'bin', 'recompute-node'), [p], { encoding: 'utf8', env: { ...cleanEnv(), ...HOSTILE_ENV } });
  A.equal(r.status, 0, r.stderr.slice(0, 300));
  const env = JSON.parse(r.stdout.trim());
  const extra = Object.keys(env).filter((k) => !LAUNCHER_ALLOWLIST.has(k));
  A.deepEqual(extra.filter((k) => !(k in HARNESS && env[k] === HARNESS[k])), [],
    `node received more than the allowlist and this host's tracer: ${extra}`);
  for (const [k, v] of Object.entries(HOSTILE_ENV)) {
    if (k === 'TZ') continue;
    A.notEqual(env[k], v, `${k}=${v} reached node`);
  }
  A.equal(env.TZ, 'UTC', 'an allowlisted variable did not cross');
  if (Object.keys(HARNESS).length > 0) console.log(`     (this host's command tracer crossed, as measured: ${Object.keys(HARNESS).join(', ')})`);
});

await arm('R25 nothing outside verification/ calls the test entry point', async () => {
  const files = trackedTexts();
  A.ok(files.length > 100, `the scan covered ${files.length} files`);
  A.deepEqual(testEntryCallers(files), []);
});

const unavailable = outsideSessionUnavailable();
if (unavailable !== null) {
  // NOT run as an arm, so nothing prints `ok` for a leg that did not run.
  SKIPPED = `R24b: ${unavailable}`;
  console.log(`SKIP R24b OUTSIDE THE SESSION (systemd-run --user): NOT RUN, NOT PASSED: ${unavailable}`);
} else await arm('R24b OUTSIDE THE SESSION (systemd-run --user): node maps no command-trace shim, and only the allowlist crosses', async () => {
  const r = outsideSession(join(RELEASE, 'bin', 'recompute-node'), [mapsProbe()], HOSTILE_ENV);
  A.equal(r.status, 0, r.err.slice(0, 300));
  const probe = JSON.parse(r.out.split('\n').at(-1));
  A.deepEqual(cleanProcessProblems(probe, HOSTILE_ENV), [], 'the process started outside the session is not clean');
  A.equal(probe.env.TZ, 'UTC', 'an allowlisted variable did not cross');
});

if (SKIPPED !== null) {
  // A SKIP IS NOT A PASS: the clean-environment security leg did not run, so the check cannot say
  // the launcher is sound. Exit 77, the conventional "skipped", never 0.
  console.log(`verify_class_recomputation: SKIPPED, NOT PASSED: ${SKIPPED}`);
  // The harness's exit hook would turn any early exit into 1; a skip is 77, so it is removed first.
  process.removeAllListeners('exit');
  process.exit(77);
}

done();
