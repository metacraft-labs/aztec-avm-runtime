// artifact_sources.mjs — THE FILESYSTEM HALF OF L5's ARTIFACT RESOLUTION, AND IT IS IN A TOOL
// BECAUSE `replay/src` MAY NOT READ A FILE.
//
// `verify_browser_replay_dd9_clean` walks the import graph of the bundle L4 builds out of
// `replay/src`, and a `node:fs` import in that directory is a build failure four layers from the
// line that caused it. `artifact_providers.ts` therefore takes a package's artifacts as
// already-parsed JSON; this is what parses them, plus the binding of `ArtifactCrypto` to the
// `@aztec/stdlib` THIS TREE INSTALLS.
//
// ────────────────────────────────────────────────────────────────────────────────────────────────
// THE INSTALLED PACKAGE IS A SOURCE AND IT IS THE DEFAULT, WHICH MAKES THE COMMON CASE OFFLINE.
//
// `replay/package.json` already depends on `@aztec-labs/protocol-contracts` — declared for
// `protocolContractsHash` re-derivation, and its note says "L1 will need it for real". L5 is where
// that comes true. Reading the installed release means the recording path reaches no network for a
// protocol contract, which matters twice: `just verify-l3` is an OFFLINE floor, and a check that
// needs somebody else's registry is a check that goes red on somebody else's schedule.
//
// **AND THE INSTALLED RELEASE IS NOT TRUSTED FOR BEING INSTALLED.** It is offered as a candidate
// and it either reproduces the class's `artifactHash`, its `packedBytecode` and its class id, or it
// is rejected by name. Measured on 2026-09-01: the installed `5.3.0-nightly.20260819` reproduces
// the deployed FeeJuice exactly; `5.2.0` does too; `5.0.0-rc.2` does NOT, while shipping
// byte-identical bytecode. The install is a convenience about WHERE to look and never about
// whether the answer is right.

import { readFileSync, readdirSync, existsSync, realpathSync, accessSync, constants as fsConstants } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import Module, { createRequire, isBuiltin } from 'node:module';
import { homedir } from 'node:os';
import { gunzipSync } from 'node:zlib';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { loadContractArtifact, parseDebugSymbols } from '@aztec-labs/stdlib/abi';
import {
  computeArtifactHash,
  computeContractClassId,
  computePublicBytecodeCommitment,
} from '@aztec-labs/stdlib/contract';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { sha256 } from '@aztec-labs/foundation/crypto/sha256';

import {
  AZTECSCAN_BASE_URLS,
  aztecscanArtifactProvider,
  packageArtifactProvider,
  stdlibArtifactCrypto,
} from '../src/artifact_providers.ts';

const HERE = dirname(fileURLToPath(import.meta.url));

/**
 * `ArtifactCrypto`, bound to the functions this tree's `@aztec/stdlib` exports.
 *
 * One binding, exported once, so nothing in this repository can end up with two — which is the
 * failure `replay/package.json`'s note describes for `Fr` and which cost a milestone once already.
 */
export const artifactCrypto = stdlibArtifactCrypto({
  loadContractArtifact,
  computeArtifactHash,
  computePublicBytecodeCommitment,
  computeContractClassId,
  Fr,
  parseDebugSymbols,
  sha256,
});

/**
 * Read one npm package release's `artifacts/*.json` off disk.
 *
 * `.d.json.ts` siblings are excluded by extension rather than by a name filter: they are TypeScript
 * declaration files whose name ends in `.json.ts`, and a `endsWith('.json')` test lets them through
 * as artifacts that then fail to parse. That is a one-line trap and it is written down because the
 * failure it produces — "the package has 6 artifacts and 3 of them are broken" — reads like a
 * finding about npm.
 */
export function readPackageArtifacts(packageRoot, packageName, { pin } = {}) {
  const dir = join(packageRoot, 'artifacts');
  if (!existsSync(dir)) {
    throw new Error(`${packageName}: no artifacts/ under ${packageRoot}. This package release does `
      + 'not ship compiled contracts, so it cannot be an artifact source.');
  }
  const version = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')).version;
  const artifacts = {};
  for (const file of readdirSync(dir).sort()) {
    if (!file.endsWith('.json') || file.endsWith('.d.json.ts')) continue;
    artifacts[file.replace(/\.json$/, '')] = JSON.parse(readFileSync(join(dir, file), 'utf8'));
  }
  const count = Object.keys(artifacts).length;
  if (count === 0) {
    throw new Error(`${packageName}@${version}: artifacts/ holds no .json artifact. An artifact `
      + 'source that offers nothing is indistinguishable from one that was never asked, and a '
      + 'resolver over zero candidates reports "unresolved" for a reason that is about this tool.');
  }
  return pin === undefined ? { packageName, version, artifacts } : { packageName, version, artifacts, pin };
}

const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const SHA512_INTEGRITY = /^sha512-[A-Za-z0-9+/]+={0,2}$/;
/**
 * An npm alias specifier this repository accepts: `npm:` + a valid npm package name + `@` + an
 * exact version. The name is `[@scope/]name`, each part lower-case `[a-z0-9-~][a-z0-9-._~]*`
 * (npm's validate-npm-package-name rules for new packages: no leading `.` or `_`, no `/` beyond the
 * scope's, so no URL and no `..`), and the version is an exact `x.y.z[-pre]`. Captures the name.
 * https://docs.npmjs.com/cli/v10/configuring-npm/package-json#name
 */
const NPM_ALIAS = /^npm:((?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*)@\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const NPM_REGISTRY = 'https://registry.npmjs.org';

/**
 * Whether the package installed at `packageRoot` is the release this repository's lockfile pins by
 * integrity hash. Returns `{ pinned: true, name, version, integrity, lockfile }` or
 * `{ pinned: false, reason }`; it never throws for a missing or mismatched entry, because the answer
 * "not pinned" is what makes the package's candidates `other` rather than `pinned-package`.
 *
 * All four must hold:
 *   1. `replay/package.json` declares the package at an EXACT version (no range);
 *   2. `replay/package-lock.json` has an entry `node_modules/<name>` at that version, with a sha512
 *      `integrity`, resolved from the npm registry's tarball for that release (not a `file:`, git or
 *      linked source, which an exact version in the manifest does not rule out on its own);
 *   3. the installed `package.json` has that name and version;
 *   4. npm's record of the installed tree, `node_modules/.package-lock.json`, has the same entry
 *      with the same `resolved` and `integrity`. npm writes it when it extracts the tree, and it verifies each
 *      downloaded tarball against the lockfile's `integrity` before extracting it
 *      (https://docs.npmjs.com/cli/v10/configuring-npm/package-lock-json#packages).
 *
 * What this does NOT do: re-hash the extracted files. A tarball's integrity covers the tarball, not
 * the files unpacked from it, and npm keeps no per-file digest to compare them with. So a file edited
 * in `node_modules/` after `npm ci` is not detected here; `npm ci` again restores it.
 */
export function lockfilePinOf(packageRoot, packageName, {
  lockfilePath = join(HERE, '..', 'package-lock.json'),
  manifestPath = join(HERE, '..', 'package.json'),
} = {}) {
  const refuse = (reason) => ({ pinned: false, reason: `${packageName}: ${reason}` });
  const readJson = (path) => {
    try {
      return JSON.parse(readFileSync(path, 'utf8'));
    } catch (err) {
      return { __unreadable: `${path}: ${err?.message ?? err}` };
    }
  };
  const manifest = readJson(manifestPath);
  if (manifest.__unreadable) return refuse(`the manifest is unreadable (${manifest.__unreadable})`);
  const declared = manifest.dependencies?.[packageName] ?? manifest.devDependencies?.[packageName]
    ?? manifest.optionalDependencies?.[packageName];
  if (typeof declared !== 'string' || !EXACT_VERSION.test(declared)) {
    return refuse(`${manifestPath} does not declare an exact version (found ${JSON.stringify(declared)})`);
  }
  const lock = readJson(lockfilePath);
  if (lock.__unreadable) return refuse(`the lockfile is unreadable (${lock.__unreadable})`);
  const key = `node_modules/${packageName}`;
  const locked = lock.packages?.[key];
  if (locked === undefined) return refuse(`${lockfilePath} has no entry ${key}`);
  if (locked.version !== declared) {
    return refuse(`${lockfilePath} locks ${locked.version} and the manifest declares ${declared}`);
  }
  if (typeof locked.integrity !== 'string' || !SHA512_INTEGRITY.test(locked.integrity)) {
    return refuse(`${lockfilePath} records no sha512 integrity for ${key}`);
  }
  // The registry's tarball URL for exactly this release: `<registry>/<name>/-/<basename>-<version>.tgz`.
  const tarball = `${NPM_REGISTRY}/${packageName}/-/${packageName.split('/').at(-1)}-${declared}.tgz`;
  if (locked.link === true || locked.resolved !== tarball) {
    return refuse(`${lockfilePath} resolves ${key} from ${JSON.stringify(locked.resolved)}, not ${tarball}`);
  }
  const installed = readJson(join(packageRoot, 'package.json'));
  if (installed.__unreadable) return refuse(`the installed package is unreadable (${installed.__unreadable})`);
  if (installed.name !== packageName || installed.version !== declared) {
    return refuse(`the installed package is ${installed.name}@${installed.version}, not ${packageName}@${declared}`);
  }
  // `packageRoot` is `<node_modules>/<name>`, and a scoped name has two segments.
  const nodeModules = join(packageRoot, ...packageName.split('/').map(() => '..'));
  const record = readJson(join(nodeModules, '.package-lock.json'));
  if (record.__unreadable) return refuse(`npm's record of the install is unreadable (${record.__unreadable})`);
  const extracted = record.packages?.[key];
  if (extracted?.integrity !== locked.integrity || extracted?.version !== declared
    || extracted?.resolved !== locked.resolved || extracted?.link === true) {
    return refuse(`the installed tree was extracted from ${extracted?.version}/${extracted?.integrity} `
      + `(${extracted?.resolved}), not the locked ${declared}/${locked.integrity} (${locked.resolved}): `
      + 'the integrity or the source does not match');
  }
  return { pinned: true, name: packageName, version: declared, integrity: locked.integrity, lockfile: lockfilePath };
}

/**
 * The package the protocol-contract artifacts come from, as ONE string.
 *
 * THE NAME AND THE PATH ARE THE SAME DATUM AND THEY DESYNCHRONISED ONCE. The v6 rename moved this
 * package from `@aztec/protocol-contracts` to `@aztec-labs/protocol-contracts`, the name argument
 * below was updated and the `join(…, '@aztec', 'protocol-contracts')` beside it was not — so the
 * resolver looked in a directory that no longer exists and reported it as a fact about npm:
 * "this package release does not ship compiled contracts". It ships six. Splitting one constant
 * is what stops the two halves being renamed independently a second time.
 */
export const PROTOCOL_CONTRACTS_PACKAGE = '@aztec-labs/protocol-contracts';

/**
 * The installed `@aztec-labs/protocol-contracts`, resolved from this file rather than from `cwd`.
 *
 * Carries a `pin` only when {@link lockfilePinOf} establishes that the install is the release the
 * lockfile pins; otherwise its candidates are of source type `other` and resolve `unbound`.
 */
export function installedProtocolContracts() {
  const packageRoot = join(HERE, '..', 'node_modules', ...PROTOCOL_CONTRACTS_PACKAGE.split('/'));
  const evidence = lockfilePinOf(packageRoot, PROTOCOL_CONTRACTS_PACKAGE);
  return readPackageArtifacts(packageRoot, PROTOCOL_CONTRACTS_PACKAGE, evidence.pinned
    ? { pin: { name: evidence.name, version: evidence.version, integrity: evidence.integrity,
      lockfile: evidence.lockfile } }
    : {});
}

// ────────────────────────────────────────────────────────────────────────────────────────────────
// THE LOADER FOR EACH ARTIFACT RELEASE (SEC-962).
//
// A protocol-contracts release is verified with the stdlib of its own MAJOR version
// (`artifact_resolution.ts` `ArtifactLoaders`): 6.x with this tree's own @aztec-labs/stdlib, exactly
// as before; 5.x with the 5.x @aztec/stdlib that ORCHESTRATION/ ALREADY INSTALLS from its own
// lockfile. Any other major has no loader and is refused.
//
// WHY orchestration/'s 5.0.0-nightly.20260626 AND NOT THE RELEASE-MATCHED 5.3.0-nightly. The
// 5.3.0-nightly stdlib exists only in the pinned historical runtime's install, which
// `tools/historical_replay.py` materialises under ~/.cache: a per-host directory that is neither
// reproducible nor reviewable. orchestration/'s install is this repository's own, pinned by
// `orchestration/package-lock.json` at an exact version and sha512 integrity, and installed by the
// same `npm ci` every CI job already runs there; nothing new is installed or fetched. Measured
// 2026-12-19, and asserted by verify_aztec_debug_info_binding T14: it loads the 5.3.0-nightly
// FeeJuice and reproduces all three of the chain's values (artifact hash 0x1a57ff2a…, public
// bytecode byte-equal, class id 0x1f85d8b9…), as the 5.3.0-nightly stdlib does.
//
// WHAT IS VERIFIED AT LOAD, AND WHAT IS NOT. npm keeps no tarball in node_modules, so the installed
// bytes cannot be hashed against the lock's `integrity`. What is checked, for @aztec/stdlib and
// @aztec/foundation (`lockfilePinOf`) and for every other @aztec/* package reachable from that
// stdlib in the lock's dependency graph, recursively (`lockedTransitiveOf`): the lock entry is the registry tarball of an
// exact version with a sha512 integrity; npm's own record of the install
// (`node_modules/.package-lock.json`, written after npm verified each tarball against that
// integrity) names the same version, URL and integrity; and the installed package.json names that
// package and version. A file edited inside node_modules after `npm ci` is NOT detected; `npm ci`
// again restores it. If any check fails the 5.x loader is absent and every 5.x candidate is refused.
//
// ISOLATION. The 5.x modules are imported by absolute path from orchestration/node_modules, so they
// are separate module instances from the 6.x ones (separate `Fr` classes, separate foundation
// packages: @aztec/foundation vs @aztec-labs/foundation). Neither path reads BB_BINARY_PATH or
// starts bb.js. The only global either adds is zod's `__zod_globalConfig` / `__zod_globalRegistry`,
// which the two zod copies share by design; a schema's registry entry is keyed by the schema object,
// which differs between the copies, and parsing does not consult it. T19 asserts that nothing else
// global appears and that both paths give identical answers in either order.
// ────────────────────────────────────────────────────────────────────────────────────────────────

/** The install the 5.x loader comes from: this repository's orchestration/. */
export const V5_LOADER_INSTALL = join(HERE, '..', '..', 'orchestration');

/**
 * The lock key npm resolves `dep` to when required from the package at lock key `fromKey`: the
 * nearest `node_modules/<dep>` from `fromKey` up to the root, as Node's resolution walks it
 * (https://docs.npmjs.com/cli/v10/configuring-npm/package-lock-json#packages). `null` if none.
 */
function lockKeyOf(packages, fromKey, dep) {
  let base = fromKey;
  for (;;) {
    const key = base === '' ? `node_modules/${dep}` : `${base}/node_modules/${dep}`;
    if (packages[key] !== undefined) return key;
    if (base === '') return null;
    const cut = base.lastIndexOf('/node_modules/');
    base = cut < 0 ? '' : base.slice(0, cut);
  }
}

/**
 * EVERY @aztec/* package reachable from `parent` in the lock's dependency graph, each checked like
 * `lockfilePinOf` does minus the manifest step (they are transitive): an exact registry tarball
 * with a sha512 integrity in the lock, the same entry in npm's install record, and the installed
 * package.json at that lock path.
 *
 * The walk is RECURSIVE, to any depth, over `dependencies`, `optionalDependencies` and
 * `peerDependencies` (npm 7+ installs peers, so a peer is code the stdlib runs with), through
 * packages of any scope (an @aztec package reached through a non-@aztec one is still checked),
 * resolving each edge as npm lays the tree out ({@link lockKeyOf}), with a visited set so a cycle
 * ends it. It covers, for example, @aztec/noir-types, which the stdlib reaches only through
 * @aztec/noir-noirc_abi. An edge the lock cannot resolve is a failure, not a skip, unless it is an
 * optional dependency or a peer `peerDependenciesMeta` marks optional, which npm may leave out.
 *
 * NPM ALIASES ARE FOLLOWED AND CHECKED UNDER THEIR REAL NAME. An alias (`"x": "npm:@aztec/y@1.0.0"`)
 * installs @aztec/y under the key `node_modules/x`, so a check keyed on the dependency name would
 * miss it. The pinned 5.x stdlib has one: `"viem": "npm:@aztec/viem@2.38.2"`. So an `npm:`
 * specifier's target name is what decides whether a package is @aztec and what its registry
 * tarball must be, and the lock entry must name that same package (`name`), as must the installed
 * package.json. A lock entry that names another package without an `npm:` specifier saying so, or
 * an `npm:` specifier the entry disagrees with, fails the walk.
 *
 * A package is checked when EITHER the name it is installed under OR its alias target is @aztec,
 * and an @aztec name aliased to a non-@aztec package is refused. An `npm:` specifier must be
 * exactly `npm:<valid package name>@<exact version>` (`NPM_ALIAS`); a URL, a path, a git or file
 * target or a range after `npm:` is refused.
 *
 * The walk also carries a step budget equal to the lock's total edge count (dependencies,
 * optional and peer, over every entry): a valid lock never exceeds it, and if the visited set ever
 * fails to end a cycle the walk stops with a named failure instead of running forever.
 *
 * Returns `{ ok: true, checked }` (the lock keys checked) or `{ ok: false, reason }`.
 */
export function lockedTransitiveOf(installRoot, parent) {
  const nm = join(installRoot, 'node_modules');
  let lock;
  let record;
  try {
    lock = JSON.parse(readFileSync(join(installRoot, 'package-lock.json'), 'utf8'));
    record = JSON.parse(readFileSync(join(nm, '.package-lock.json'), 'utf8'));
  } catch (err) {
    return { ok: false, reason: `the lock or npm's install record is unreadable: ${err?.message ?? err}` };
  }
  const packages = lock.packages ?? {};
  const rootKey = `node_modules/${parent}`;
  if (packages[rootKey] === undefined) return { ok: false, reason: `the lock has no entry ${rootKey}` };
  const seen = new Set([rootKey]);
  const queue = [{ key: rootKey, depth: 0 }];
  const checked = [];
  // Exactly the lock's edge count: with the visited set each entry is expanded once, so a valid
  // lock never takes more steps than it has edges, and a walk that does has lost its cycle guard.
  let budget = Object.values(packages).reduce((n, e) => n + Object.keys({ ...e?.peerDependencies,
    ...e?.optionalDependencies, ...e?.dependencies }).length, 0);
  while (queue.length > 0) {
    const { key: from, depth } = queue.shift();
    const entry = packages[from];
    const edges = { ...entry.peerDependencies, ...entry.optionalDependencies, ...entry.dependencies };
    for (const [dep, spec] of Object.entries(edges)) {
      if ((budget -= 1) < 0) {
        return { ok: false, reason: `the walk from ${rootKey} did not end within its step budget (a cycle not caught)` };
      }
      // `npm:<name>@<exact version>`: the package installed under `dep` is <name>. Anything else
      // after `npm:` (a URL, a path, a git or file target, a range) is refused: see NPM_ALIAS.
      const alias = typeof spec === 'string' && spec.startsWith('npm:') ? NPM_ALIAS.exec(spec)?.[1] ?? null : undefined;
      if (alias === null) {
        return { ok: false, reason: `${from} depends on ${dep} through ${spec}, which is not npm:<package name>@<exact version>` };
      }
      const real = alias ?? dep;
      // An @aztec name aliased to a non-@aztec package is what `import '<the @aztec name>'` would
      // load, and nothing about it is an @aztec release: refused outright.
      if (dep.startsWith('@aztec/') && !real.startsWith('@aztec/')) {
        return { ok: false, reason: `${from} installs ${real} under the @aztec name ${dep}` };
      }
      const key = lockKeyOf(packages, from, dep);
      if (key === null) {
        const optional = entry.optionalDependencies?.[dep] !== undefined
          || (entry.peerDependencies?.[dep] !== undefined && entry.peerDependenciesMeta?.[dep]?.optional === true);
        if (optional) continue; // an optional dependency npm did not install
        return { ok: false, reason: `the lock resolves no ${dep} for ${from}` };
      }
      if ((packages[key].name ?? dep) !== real) {
        return { ok: false, reason: `${key} installs ${packages[key].name ?? dep} under the name ${dep}, `
          + `but ${from} asks for ${spec} (an npm alias the lock does not agree with)` };
      }
      if (seen.has(key)) continue;
      seen.add(key);
      queue.push({ key, depth: depth + 1 });
      // Checked when EITHER the name it is installed under OR the package it is is @aztec.
      if (!(dep.startsWith('@aztec/') || real.startsWith('@aztec/')) || key === rootKey) continue;
      const locked = packages[key];
      const tarball = `${NPM_REGISTRY}/${real}/-/${real.split('/').at(-1)}-${locked.version}.tgz`;
      if (!EXACT_VERSION.test(locked.version ?? '') || !SHA512_INTEGRITY.test(locked.integrity ?? '')
        || locked.resolved !== tarball) {
        return { ok: false, reason: `${key} is not an exact registry release with a sha512 integrity in the lock` };
      }
      const r = record.packages?.[key];
      if (r?.version !== locked.version || r?.integrity !== locked.integrity || r?.resolved !== locked.resolved) {
        return { ok: false, reason: `npm's install record of ${key} (depth ${depth + 1}) differs from the lock` };
      }
      let installed;
      try {
        installed = JSON.parse(readFileSync(join(installRoot, key, 'package.json'), 'utf8'));
      } catch (err) {
        return { ok: false, reason: `${key} is not installed: ${err?.message ?? err}` };
      }
      if (installed.name !== real || installed.version !== locked.version) {
        return { ok: false, reason: `${key} is installed as ${installed.name}@${installed.version}` };
      }
      checked.push(key);
    }
  }
  return { ok: true, checked: checked.sort() };
}

/** The pin `{name, version, integrity}` a loader records as `verifiedWith`. */
const pinOfEvidence = (e) => ({ name: e.name, version: e.version, integrity: e.integrity });

/**
 * The 5.x loader from `installRoot` (default orchestration/), or `{ absent: reason }`. Verified as
 * the header says before anything is imported from it.
 */
export async function v5Loader({ installRoot = V5_LOADER_INSTALL } = {}) {
  const nm = join(installRoot, 'node_modules');
  const lockOpts = { lockfilePath: join(installRoot, 'package-lock.json'), manifestPath: join(installRoot, 'package.json') };
  const stdlib = lockfilePinOf(join(nm, '@aztec', 'stdlib'), '@aztec/stdlib', lockOpts);
  if (!stdlib.pinned) return { absent: stdlib.reason };
  const foundation = lockfilePinOf(join(nm, '@aztec', 'foundation'), '@aztec/foundation', lockOpts);
  if (!foundation.pinned) return { absent: foundation.reason };
  if (majorOfVersion(stdlib.version) !== 5) return { absent: `@aztec/stdlib at ${installRoot} is ${stdlib.version}, not 5.x` };
  const transitive = lockedTransitiveOf(installRoot, '@aztec/stdlib');
  if (!transitive.ok) return { absent: transitive.reason };
  const at = (rel) => pathToFileURL(join(nm, '@aztec', rel)).href;
  const abi = await import(at('stdlib/dest/abi/index.js'));
  const contract = await import(at('stdlib/dest/contract/index.js'));
  const { Fr: Fr5 } = await import(at('foundation/dest/curves/bn254/index.js'));
  const { sha256: sha256v5 } = await import(at('foundation/dest/crypto/sha256/index.js'));
  return {
    crypto: stdlibArtifactCrypto({
      loadContractArtifact: abi.loadContractArtifact,
      parseDebugSymbols: abi.parseDebugSymbols,
      computeArtifactHash: contract.computeArtifactHash,
      computePublicBytecodeCommitment: contract.computePublicBytecodeCommitment,
      computeContractClassId: contract.computeContractClassId,
      Fr: Fr5,
      sha256: sha256v5,
    }),
    verifiedWith: pinOfEvidence(stdlib),
  };
}

const majorOfVersion = (v) => Number(/^(\d+)\./.exec(v ?? '')?.[1] ?? NaN);

/** The 6.x loader: this tree's own `artifactCrypto`, recorded with the lockfile pin of its stdlib. */
export function v6Loader() {
  const stdlib = lockfilePinOf(join(HERE, '..', 'node_modules', '@aztec-labs', 'stdlib'), '@aztec-labs/stdlib');
  if (!stdlib.pinned) return { absent: stdlib.reason };
  return { crypto: artifactCrypto, verifiedWith: pinOfEvidence(stdlib) };
}

/**
 * The `ArtifactLoaders` the driver resolves with: a closed map {5, 6} -> loader, unpinned
 * candidates read with 6. A loader whose install does not verify is left OUT of the map (its
 * releases are then refused as `no-loader-for-release`), and why is in `absent`.
 */
export async function artifactLoaders({ v5InstallRoot = V5_LOADER_INSTALL } = {}) {
  const byMajor = new Map();
  const absent = {};
  for (const [major, loader] of [[6, v6Loader()], [5, await v5Loader({ installRoot: v5InstallRoot })]]) {
    if ('absent' in loader) absent[major] = loader.absent;
    else byMajor.set(major, loader);
  }
  return { byMajor, unpinnedMajor: 6, absent };
}

// ────────────────────────────────────────────────────────────────────────────────────────────────
// THE CLASS RECOMPUTERS (replay/src/class_recomputation.ts).
//
// A class the node no longer serves is recomputed from a pinned artifact with the stdlib OF THE
// ARTIFACT'S OWN RELEASE. That release's stdlib is installed in THIS package (replay/), under the
// @aztec/* names, which replay/ does not otherwise use (its own stdlib is @aztec-labs/*), at the
// exact versions replay/package.json declares and replay/package-lock.json pins by sha512
// integrity. It is verified exactly as the 5.x loader is, before anything is imported from it:
// `lockfilePinOf` for @aztec/stdlib and @aztec/foundation, and `lockedTransitiveOf` for every
// @aztec/* package the stdlib reaches, @aztec/bb.js included (it decodes the verification keys).
// If any check fails there is no recomputer, and recomputation refuses every release.
//
// WHY NOT orchestration/'s 5.0 stdlib, which the 5.x LOADER uses: verifying an artifact against a
// node's class takes the class's privateFunctionsRoot as given, and the 5.0 stdlib does that for
// the 5.3-nightly FeeJuice. Recomputing the class has to compute that root, which means decoding
// each private function's verification key, and the 5.0 bb.js refuses the 5.3-nightly keys
// ("verification key has wrong size: expected 4576, got 5216").
//
// THIS STARTS bb.js (its synchronous wasm build, BarretenbergSync), which neither loader does. It
// runs only when a recomputation is asked for: the imports are inside `recompute`, not at module
// load.
// ────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * THE PIN OF THE RECOMPUTER INSTALL, EMBEDDED AT BUILD TIME. The runtime flake's
 * `replay-recomputer-runtime` substitutes the store path of `replay-node-modules-pin` (a store file
 * naming the install's exact store path, NAR hash and the absolute `nix` to check it with) for the
 * placeholder below, so the pin is an input of the runtime's own derivation and nothing at run time
 * can name another. There is NO fallback: in a source checkout the placeholder is unsubstituted and
 * the production entry point refuses. There is no environment override either: AZTEC_RECOMPUTER_PIN
 * and AZTEC_RECOMPUTER_INSTALL are honoured only by the test entry point, and their presence makes a
 * non-test build REFUSE rather than ignore them.
 */
const EMBEDDED_RECOMPUTER_PIN = '@embeddedRecomputerPin@';
/** `release` in the runtime derivation; the placeholder in a source checkout; `test` in a test build. */
const RECOMPUTER_BUILD_KIND = '@recomputerBuildKind@';
const substituted = (v) => !v.startsWith('@');
/** What this copy of the code is: `release`, `test`, or `source` (an unsubstituted checkout). */
export const recomputerBuildKind = () => (substituted(RECOMPUTER_BUILD_KIND) ? RECOMPUTER_BUILD_KIND : 'source');

/** The Nix store a read-only install must be in. */
const NIX_STORE_PREFIX = '/nix/store/';

/**
 * Why `installRoot` is not a read-only Nix-built install, or `null` when it is.
 *
 * REALPATH FIRST, AND EVERYTHING IS TESTED ON THE RESOLVED PATH. The root is resolved with every
 * symlink followed, and the resolved path must be inside the Nix store and not writable, as must
 * its node_modules. So a writable directory that merely links into the store resolves to itself
 * and is refused, and a store-looking path that is a symlink out of the store resolves to where it
 * points and is refused. `packages` (paths relative to node_modules) are resolved and held to the
 * same rule, so a symlink INSIDE the install that leaves the store is refused too.
 * `storePrefix` exists so a check can build a stand-in store; nothing else passes it.
 */
export function readOnlyStoreInstallProblem(installRoot, options = {}) {
  return resolveReadOnlyInstall(installRoot, options).problem;
}

/**
 * {@link readOnlyStoreInstallProblem}, returning ALSO the one resolved path: `{ problem: null, real,
 * top }` (the resolved root and its top-level store path) or `{ problem }`. The caller imports
 * through `real` and never resolves `installRoot` again, so a symlink swapped after this check
 * cannot redirect an import.
 */
export function resolveReadOnlyInstall(installRoot, { storePrefix = NIX_STORE_PREFIX, packages = [] } = {}) {
  const fail = (problem) => ({ problem });
  let real;
  try {
    real = realpathSync(installRoot);
  } catch (err) {
    return fail(`${installRoot} does not resolve (${err?.message ?? err})`);
  }
  if (!real.startsWith(storePrefix)) {
    return fail(`${installRoot} resolves to ${real}, which is not in the Nix store: the recomputing stdlib `
      + 'is loaded only from a read-only Nix-built install (the runtime flake\'s replay-node-modules)');
  }
  // The install's own store path: `<store>/<hash>-<name>`, the first component under the store.
  const top = storePrefix + real.slice(storePrefix.length).split('/')[0];
  for (const rel of ['', 'node_modules', ...packages.map((p) => join('node_modules', p))]) {
    const p = rel === '' ? real : join(real, rel);
    let rp;
    try {
      rp = realpathSync(p);
    } catch (err) {
      return fail(`${p} does not resolve (${err?.message ?? err})`);
    }
    if (rp !== top && !rp.startsWith(`${top}/`)) {
      return fail(`${p} resolves to ${rp}, outside the install's store path ${top}`);
    }
    try {
      accessSync(rp, fsConstants.W_OK);
      return fail(`${rp} is writable: a Nix store path that can be written to is not a read-only install`);
    } catch { /* not writable: what is required */ }
  }
  const resolution = moduleResolutionProblem(top, real, packages);
  return resolution === null ? { problem: null, real, top } : fail(resolution);
}

/**
 * Why Node's module resolution could load something from OUTSIDE the checked install, or `null`.
 *
 * The recomputation imports its entry modules by absolute path, but every module they import is
 * found by Node's own lookup: the importing file's node_modules, then each PARENT directory's, then
 * the global folders and NODE_PATH. A dependency missing from the install would therefore be taken
 * from a shadow outside it. So: NODE_PATH must not be set; and from each package the recomputation
 * imports, every dependency it reaches (breadth-first, optional ones may be absent) must be found,
 * in the order Node searches (`require.resolve.paths`), at a directory whose real path is inside
 * the install's store path `top`.
 */
export function moduleResolutionProblem(top, real, packages) {
  if ((process.env.NODE_PATH ?? '') !== '') {
    return `NODE_PATH is set (${process.env.NODE_PATH}): Node may resolve a module the install lacks from it`;
  }
  const inside = (p) => p === top || p.startsWith(`${top}/`);
  const queue = packages.map((p) => join(real, 'node_modules', p));
  const seen = new Set();
  while (queue.length > 0) {
    const dir = queue.shift();
    let pkgDir;
    try {
      pkgDir = realpathSync(dir);
    } catch (err) {
      return `${dir} does not resolve (${err?.message ?? err})`;
    }
    if (seen.has(pkgDir)) continue;
    seen.add(pkgDir);
    if (!inside(pkgDir)) return `${dir} resolves to ${pkgDir}, outside the install's store path ${top}`;
    let manifest;
    try {
      manifest = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));
    } catch (err) {
      return `${pkgDir} has no readable package.json (${err?.message ?? err})`;
    }
    const lookup = createRequire(join(pkgDir, 'package.json')).resolve.paths;
    const optional = new Set(Object.keys(manifest.optionalDependencies ?? {}));
    for (const dep of Object.keys({ ...manifest.dependencies, ...manifest.optionalDependencies })) {
      // A dependency named after a Node built-in (`buffer`, which `sha3` declares) is the core
      // module whatever node_modules holds: `require('buffer')` never searches for it.
      if (isBuiltin(dep)) continue;
      const found = (lookup(dep) ?? []).map((p) => join(p, dep)).find((d) => existsSync(join(d, 'package.json')));
      if (found === undefined) {
        if (optional.has(dep)) continue;
        return `${pkgDir} depends on ${dep}, which Node cannot find`;
      }
      let rp;
      try {
        rp = realpathSync(found);
      } catch (err) {
        return `${found} does not resolve (${err?.message ?? err})`;
      }
      if (!inside(rp)) {
        return `${pkgDir} depends on ${dep}, which Node would load from ${rp}, outside the install's store path ${top}`;
      }
      queue.push(found);
    }
  }
  return lockClosureProblem(top, real, inside);
}

/**
 * THE WHOLE LOCKFILE CLOSURE, not only what the imported packages declare: every package the
 * install's lock lists (a dev-only one is not installed; an optional one may be absent) must be
 * installed inside the store path, and each of its dependencies, optional dependencies and
 * non-optional peers must be found, in Node's search order, inside it too.
 */
function lockClosureProblem(top, real, inside) {
  let lock;
  try {
    lock = JSON.parse(readFileSync(join(real, 'package-lock.json'), 'utf8'));
  } catch (err) {
    return `the install has no readable package-lock.json (${err?.message ?? err})`;
  }
  for (const [key, entry] of Object.entries(lock.packages ?? {})) {
    if (!key.startsWith('node_modules/') || entry?.dev === true) continue;
    const dir = join(real, key);
    if (!existsSync(join(dir, 'package.json'))) {
      if (entry?.optional === true || entry?.devOptional === true) continue;
      return `the lock lists ${key}, which is not installed`;
    }
    let pkgDir;
    try {
      pkgDir = realpathSync(dir);
    } catch (err) {
      return `${dir} does not resolve (${err?.message ?? err})`;
    }
    if (!inside(pkgDir)) return `${key} resolves to ${pkgDir}, outside the install's store path ${top}`;
    const lookup = createRequire(join(pkgDir, 'package.json')).resolve.paths;
    const optionalPeer = (d) => entry?.peerDependenciesMeta?.[d]?.optional === true;
    const deps = { ...entry?.peerDependencies, ...entry?.optionalDependencies, ...entry?.dependencies };
    for (const dep of Object.keys(deps)) {
      if (isBuiltin(dep)) continue;
      const found = (lookup(dep) ?? []).map((p) => join(p, dep)).find((d) => existsSync(join(d, 'package.json')));
      if (found === undefined) {
        if (entry?.optionalDependencies?.[dep] !== undefined || optionalPeer(dep)) continue;
        return `${key} depends on ${dep}, which Node cannot find`;
      }
      let rp;
      try {
        rp = realpathSync(found);
      } catch (err) {
        return `${found} does not resolve (${err?.message ?? err})`;
      }
      if (!inside(rp)) return `${key} depends on ${dep}, which Node would load from ${rp}, outside the install's store path ${top}`;
    }
  }
  return null;
}

/** The install's top-level store path: `<store>/<hash>-<name>` of a resolved path in the store. */
export const storePathOf = (real, storePrefix = NIX_STORE_PREFIX) => storePrefix + real.slice(storePrefix.length).split('/')[0];

/**
 * The NAR hash Nix records for a store path, read from the local store database (`nix path-info
 * --json`, no network), or `unavailable: <why>` when it cannot be read. Recorded with every
 * recomputation, beside the store path, so a reader can check the install the stdlib came from.
 */
export function narHashOf(storePath, nixBin) {
  if (typeof nixBin !== 'string' || !nixBin.startsWith(NIX_STORE_PREFIX)) {
    return `unavailable: no absolute nix in the store to ask (${nixBin})`;
  }
  const r = spawnSync(nixBin, ['--extra-experimental-features', 'nix-command', 'path-info', '--json', storePath],
    { encoding: 'utf8', timeout: 30000 });
  if (r.status !== 0) return `unavailable: nix path-info exited ${r.status ?? r.signal} ${String(r.stderr ?? r.error ?? '').trim().slice(0, 120)}`;
  try {
    const j = JSON.parse(r.stdout);
    const info = Array.isArray(j) ? j.find((x) => x?.path === storePath) ?? j[0] : j[storePath] ?? Object.values(j)[0];
    return typeof info?.narHash === 'string' ? info.narHash : 'unavailable: nix path-info named no narHash';
  } catch (err) {
    return `unavailable: nix path-info answered unparsable JSON (${err?.message ?? err})`;
  }
}

/** Options that make Node load a module before (or instead of) the code it was asked to run. */
const MODULE_HOOK = /^(--require|-r|--import|--loader|--experimental-loader|--inspect[a-z-]*|--preserve-symlinks[a-z-]*|-C|--conditions|--env-file[a-z-]*)(=|$)|^-C./;

/**
 * Why Node's module loading is not the plain, cleared one the recomputation needs, or `null`: no
 * module hook in NODE_OPTIONS or on node's own command line (it would run code of its choosing
 * before any import), no NODE_PATH, and no global module folder under $HOME (`~/.node_modules`,
 * `~/.node_libraries`), which Node searches after node_modules.
 */
export function moduleEnvironmentProblem({ env = process.env, execArgv = process.execArgv,
  globalPaths = Module.globalPaths ?? [], home = homedir() } = {}) {
  const opts = (env.NODE_OPTIONS ?? '').split(/\s+/).filter(Boolean);
  const hook = opts.find((o) => MODULE_HOOK.test(o)) ?? execArgv.find((a) => MODULE_HOOK.test(a));
  if (hook !== undefined) return `node runs with a module hook (${hook}), which loads code before the recomputation or changes how modules resolve`;
  if ((env.NODE_PATH ?? '') !== '') return `NODE_PATH is set (${env.NODE_PATH}): Node may resolve a module from it`;
  const homePath = globalPaths.find((p) => home && (p === home || p.startsWith(`${home}/`)) && existsSync(p));
  if (homePath !== undefined) return `a global module folder exists under $HOME (${homePath}); Node searches it`;
  return null;
}

const PIN_FORMAT = 'aztec-avm-runtime/recomputer-install-pin@1';

/** The pin at `pinPath`, read only after it is shown to be a read-only store file, or `{ problem }`. */
export function readPin(pinPath, { storePrefix = NIX_STORE_PREFIX } = {}) {
  let real;
  try {
    real = realpathSync(pinPath);
  } catch (err) {
    return { problem: `no pin for the recomputer install (${pinPath}: ${err?.message ?? err}); an unpinned install is refused` };
  }
  if (!real.startsWith(storePrefix)) return { problem: `the pin ${pinPath} resolves to ${real}, which is not in the Nix store` };
  try {
    accessSync(real, fsConstants.W_OK);
    return { problem: `the pin ${real} is writable` };
  } catch { /* read-only: required */ }
  try {
    const pin = JSON.parse(readFileSync(real, 'utf8'));
    if (pin?.format !== PIN_FORMAT) return { problem: `the pin ${real} has format ${pin?.format}, not ${PIN_FORMAT}` };
    return { pin, real };
  } catch (err) {
    return { problem: `the pin ${real} is unreadable (${err?.message ?? err})` };
  }
}

/**
 * Why the install at `storePath` (NAR hash `narHash`) is not the PINNED one, or `null`. The pin is
 * itself a read-only store file, so it cannot be edited after the build; the install must be at
 * exactly its store path AND have exactly its NAR hash. Any other store path is refused, however
 * it got there: a tree added to the store by hand lands at a different, content-addressed path.
 */
export function installPinProblem(storePath, narHash, pinPath, { storePrefix = NIX_STORE_PREFIX } = {}) {
  let real;
  try {
    real = realpathSync(pinPath);
  } catch (err) {
    return `no pin for the recomputer install (${pinPath}: ${err?.message ?? err}); an unpinned install is refused`;
  }
  if (!real.startsWith(storePrefix)) return `the pin ${pinPath} resolves to ${real}, which is not in the Nix store`;
  try {
    accessSync(real, fsConstants.W_OK);
    return `the pin ${real} is writable`;
  } catch { /* read-only: required */ }
  let pin;
  try {
    pin = JSON.parse(readFileSync(real, 'utf8'));
  } catch (err) {
    return `the pin ${real} is unreadable (${err?.message ?? err})`;
  }
  if (pin?.format !== PIN_FORMAT) return `the pin ${real} has format ${pin?.format}, not ${PIN_FORMAT}`;
  if (typeof pin.nixBin !== 'string' || !pin.nixBin.startsWith(storePrefix)) return `the pin ${real} names no absolute nix in the store`;
  if (pin.storePath !== storePath) return `the install is ${storePath}, the pin names ${pin.storePath}`;
  if (pin.narHash !== narHash) return `the install's NAR hash is ${narHash}, the pin's ${pin.narHash}`;
  return null;
}

/**
 * The class recomputers, keyed by the exact stdlib release each recomputes with, or the reason
 * there are none (`{ recomputers: Map, absent: { [name]: reason } }`). Verified as the header above
 * says before anything is imported.
 */
export function classRecomputers() {
  const none = (why) => ({ recomputers: new Map(), absent: { install: why } });
  const kind = recomputerBuildKind();
  if (kind !== 'test') {
    const named = ['AZTEC_RECOMPUTER_PIN', 'AZTEC_RECOMPUTER_INSTALL'].filter((k) => (process.env[k] ?? '') !== '');
    if (named.length > 0) {
      return none(`${named.join(' and ')} ${named.length > 1 ? 'are' : 'is'} set, and this is a ${kind} build: `
        + 'a pin or install named by the environment is honoured only by a test build');
    }
  }
  if (!substituted(EMBEDDED_RECOMPUTER_PIN)) {
    return none('this copy of the code embeds no recomputer pin (a source checkout): only the runtime '
      + 'derivation (replay-recomputer-runtime) can recompute a class');
  }
  const read = readPin(EMBEDDED_RECOMPUTER_PIN);
  if (read.problem) return none(read.problem);
  return recomputersFrom({ installRoot: read.pin.storePath, pinPath: EMBEDDED_RECOMPUTER_PIN });
}

/**
 * TEST ENTRY POINT. The recomputers for an explicitly named install and pin, so the checks can be
 * exercised from a source checkout. Refused in a release build: production reaches recomputation
 * only through {@link classRecomputers} and its embedded pin.
 */
export function classRecomputersForTests({ installRoot, pinPath }) {
  if (recomputerBuildKind() === 'release') {
    return { recomputers: new Map(), absent: { install: 'the test entry point is refused in a release build' } };
  }
  return recomputersFrom({ installRoot, pinPath });
}

function recomputersFrom({ installRoot, pinPath }) {
  const none = (why) => ({ recomputers: new Map(), absent: { install: why } });
  const environment = moduleEnvironmentProblem();
  if (environment !== null) return none(environment);
  // The packages the recomputation imports are held to the store rule too, by their resolved path.
  const checked = resolveReadOnlyInstall(installRoot,
    { packages: ['@aztec/stdlib', '@aztec/foundation', '@aztec/bb.js'] });
  if (checked.problem !== null) return none(checked.problem);
  // THE ONE RESOLVED PATH. Everything below reads and imports through it; `installRoot` is not
  // resolved again, so a symlink swapped after the check cannot redirect anything.
  const importRoot = checked.real;
  const storePath = checked.top;
  const read = readPin(pinPath);
  if (read.problem) return none(read.problem);
  // nix BY ABSOLUTE PATH, the one the pin names (a store path), never a PATH lookup.
  const install = { storePath, narHash: narHashOf(storePath, read.pin.nixBin) };
  const pinned = installPinProblem(storePath, install.narHash, pinPath);
  if (pinned !== null) return none(pinned);
  const nm = join(importRoot, 'node_modules');
  const lockOpts = { lockfilePath: join(importRoot, 'package-lock.json'), manifestPath: join(importRoot, 'package.json') };
  const recomputers = new Map();
  const stdlib = lockfilePinOf(join(nm, '@aztec', 'stdlib'), '@aztec/stdlib', lockOpts);
  if (!stdlib.pinned) return { recomputers, absent: { '@aztec/stdlib': stdlib.reason } };
  const foundation = lockfilePinOf(join(nm, '@aztec', 'foundation'), '@aztec/foundation', lockOpts);
  if (!foundation.pinned) return { recomputers, absent: { '@aztec/foundation': foundation.reason } };
  if (foundation.version !== stdlib.version) {
    return { recomputers, absent: { '@aztec/foundation': `is ${foundation.version}, the stdlib ${stdlib.version}` } };
  }
  const transitive = lockedTransitiveOf(importRoot, '@aztec/stdlib');
  if (!transitive.ok) return { recomputers, absent: { '@aztec/stdlib': transitive.reason } };
  // The entry modules, resolved NOW to absolute files inside the checked store path; the imports
  // below use these URLs and nothing else.
  const ENTRY_FILES = { abi: 'stdlib/dest/abi/index.js', contract: 'stdlib/dest/contract/index.js',
    curves: 'foundation/dest/curves/bn254/index.js' };
  const ENTRY_URLS = {};
  for (const [k, rel] of Object.entries(ENTRY_FILES)) {
    let f;
    try {
      f = realpathSync(join(nm, '@aztec', rel));
    } catch (err) {
      return none(`the entry module ${rel} does not resolve (${err?.message ?? err})`);
    }
    if (!f.startsWith(`${storePath}/`)) return none(`the entry module ${rel} resolves outside ${storePath}: ${f}`);
    ENTRY_URLS[k] = pathToFileURL(f).href;
  }
  let modules = null;
  const load = async () => {
    modules ??= {
      abi: await import(ENTRY_URLS.abi),
      contract: await import(ENTRY_URLS.contract),
      Fr: (await import(ENTRY_URLS.curves)).Fr,
    };
    return modules;
  };
  const revive = (v) => (v && typeof v === 'object'
    ? (v.type === 'Buffer' && Array.isArray(v.data) ? Buffer.from(v.data)
      : Array.isArray(v) ? v.map(revive) : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, revive(x)])))
    : v);
  recomputers.set(stdlib.version, {
    release: stdlib.version,
    verifiedWith: [pinOfEvidence(stdlib), pinOfEvidence(foundation)],
    // The read-only store path the stdlib is loaded from, and its NAR hash.
    install,
    async recompute(raw) {
      const { abi, contract } = await load();
      // The two key shapes `artifact_resolution.ts` names: snake_case is the compiled contract
      // (`loadContractArtifact` converts it), camelCase arrived over JSON (Buffers revived).
      const artifact = raw && typeof raw === 'object' && 'file_map' in raw ? abi.loadContractArtifact(raw) : revive(raw);
      const cls = await contract.getContractClassFromArtifact(artifact);
      const commitment = await contract.computePublicBytecodeCommitment(cls.packedBytecode);
      return {
        id: cls.id.toString(),
        artifactHash: cls.artifactHash.toString(),
        privateFunctionsRoot: cls.privateFunctionsRoot.toString(),
        publicBytecodeCommitment: commitment.toString(),
        packedBytecode: Buffer.from(cls.packedBytecode).toString('base64'),
      };
    },
    async classIdOf({ artifactHash, privateFunctionsRoot, publicBytecodeCommitment }) {
      const { contract, Fr } = await load();
      return (await contract.computeContractClassId({
        artifactHash: Fr.fromHexString(artifactHash),
        privateFunctionsRoot: Fr.fromHexString(privateFunctionsRoot),
        publicBytecodeCommitment: Fr.fromHexString(publicBytecodeCommitment),
      })).toString();
    },
  });
  return { recomputers, absent: {} };
}

/** The reviewed list of releases pinned as fixed-output fetches of their registry tarballs. */
export const PINNED_RELEASE_FETCHES_MANIFEST = join(HERE, '..', 'pinned-release-fetches.json');
const PINNED_RELEASE_FETCHES_FORMAT = 'aztec-avm-runtime/pinned-release-fetches@1';

/** The most `npmTarballMembers` inflates: the pinned release is a 2.5 MB tar. */
export const TARBALL_MAX_TAR_BYTES = 64 * 1024 * 1024;
/** The largest member `npmTarballMembers` accepts: the pinned release's largest is 1.1 MB. */
export const TARBALL_MAX_MEMBER_BYTES = 16 * 1024 * 1024;

/**
 * The regular-file members of an npm package tarball (`.tgz`: gzip of a POSIX ustar archive whose
 * paths start `package/`), as `path without "package/" -> bytes`. Read in memory; nothing is
 * written or executed.
 *
 * STRICT AND BOUNDED, because it reads a file before anything else has vouched for its parse (the
 * caller hashes the tarball first, and this is the second line):
 *   * gunzip output is capped at {@link TARBALL_MAX_TAR_BYTES} and each member at
 *     {@link TARBALL_MAX_MEMBER_BYTES}; beyond either is refused;
 *   * every header's checksum is verified (ustar: the byte sum with the checksum field as spaces);
 *   * entry types accepted: `0` / NUL (regular file), `7` (contiguous file, read as regular), `5`
 *     (directory, ignored), `x` (pax extended header: only its `path` record is used, for the next
 *     member) and `g` (pax global header, ignored). EVERY OTHER TYPE IS REFUSED by name: `1` hard
 *     link, `2` symlink, `3`/`4` devices, `6` FIFO, GNU `L`/`K` long names, and anything unknown;
 *   * a member outside `package/`, a `..` segment, a duplicate path or a truncated archive is refused.
 * https://pubs.opengroup.org/onlinepubs/9699919799/utilities/pax.html#tag_20_92_13
 */
export function npmTarballMembers(tgz) {
  let tar;
  try {
    tar = gunzipSync(tgz, { maxOutputLength: TARBALL_MAX_TAR_BYTES });
  } catch (err) {
    if (err?.code === 'ERR_BUFFER_TOO_LARGE' || err instanceof RangeError) {
      throw new Error(`the gzip output exceeds ${TARBALL_MAX_TAR_BYTES} bytes`);
    }
    throw new Error(`not a gzip stream: ${err?.message ?? err}`);
  }
  const out = new Map();
  const field = (b, off, len) => b.subarray(off, off + len).toString('utf8').replace(/\0.*$/s, '');
  const octal = (b, off, len) => {
    const t = field(b, off, len).trim();
    return /^[0-7]+$/.test(t) ? Number.parseInt(t, 8) : NaN;
  };
  let paxPath = null;
  for (let at = 0; ;) {
    if (at + 512 > tar.length) throw new Error(`the archive ends without its end-of-archive block, at ${at}`);
    const h = tar.subarray(at, at + 512);
    if (h.every((x) => x === 0)) break; // the end-of-archive blocks
    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += i >= 148 && i < 156 ? 32 : h[i];
    if (octal(h, 148, 8) !== sum) throw new Error(`the header at ${at} has a bad checksum`);
    const size = octal(h, 124, 12);
    const type = h[156] === 0 ? '0' : String.fromCharCode(h[156]);
    const body = at + 512;
    if (!Number.isFinite(size)) throw new Error(`the header at ${at} has an unreadable size`);
    if (size > TARBALL_MAX_MEMBER_BYTES) throw new Error(`the member at ${at} is ${size} bytes, over ${TARBALL_MAX_MEMBER_BYTES}`);
    if (body + size > tar.length) throw new Error(`truncated member at ${at}`);
    const data = tar.subarray(body, body + size);
    at = body + Math.ceil(size / 512) * 512;
    if (type === 'x') {
      const rec = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(data.toString('utf8'));
      paxPath = rec === null ? null : rec[1];
      continue;
    }
    if (type === 'g') continue;
    const prefix = field(h, 345, 155);
    const name = paxPath ?? (prefix === '' ? field(h, 0, 100) : `${prefix}/${field(h, 0, 100)}`);
    paxPath = null;
    if (type === '5') continue; // a directory
    if (type !== '0' && type !== '7') {
      const what = { 1: 'a hard link', 2: 'a symbolic link', 3: 'a character device', 4: 'a block device',
        6: 'a FIFO', L: 'a GNU long-name entry', K: 'a GNU long-link entry' }[type] ?? `an unknown entry type ${JSON.stringify(type)}`;
      throw new Error(`member ${name} is ${what}, which an npm package tarball must not carry`);
    }
    if (!name.startsWith('package/') || name.split('/').includes('..')) throw new Error(`member ${name} is outside package/`);
    const rel = name.slice('package/'.length);
    if (out.has(rel)) throw new Error(`member ${rel} appears twice`);
    out.set(rel, Buffer.from(data));
  }
  return out;
}

/** The directory nix/pinned-release-fetches.nix gives one release: `<name, "/" as "+">@<version>`. */
export const pinnedReleaseDirName = (r) => `${r.name.replaceAll('/', '+')}@${r.version}`;

/**
 * The releases of `replay/pinned-release-fetches.json`, read from the tree the dev shell names in
 * `AZTEC_PINNED_RELEASE_FETCHES` (built by nix/pinned-release-fetches.nix), each carrying the pin
 * `{name, version, integrity}` of its reviewed entry. Returns `[]` when no tree is named.
 *
 * WHY THE PIN IS TRUSTED: IT IS RECOMPUTED HERE, AT LOAD. Each release directory holds the registry
 * tarball as fetched (`release.tgz`) and `pin.json`. This function reads the tarball, computes its
 * sha512 and compares it with the REVIEWED entry's integrity (the registry's own `dist.integrity`)
 * before reading anything out of it; the artifacts are then taken from the tarball's own members,
 * in memory ({@link npmTarballMembers}), never from files beside it. So a directory named by
 * AZTEC_PINNED_RELEASE_FETCHES that is not the reviewed release is refused whatever it contains,
 * and Nix's fixed-output check at fetch time is not the only check.
 *
 * It also checks that the directory was built from THIS list: `pin.json` repeats the entry exactly
 * (name, version, resolved URL, integrity), and the tarball's `package.json` names that package and
 * version. Any mismatch THROWS rather than dropping the release.
 *
 * A 5.x release is verified with the 5.x loader (`artifactLoaders`): this runtime's own 6.x stdlib
 * cannot load it.
 */
export function pinnedReleaseFetches({
  root = process.env.AZTEC_PINNED_RELEASE_FETCHES,
  manifestPath = PINNED_RELEASE_FETCHES_MANIFEST,
} = {}) {
  if (root === undefined || root === '') return [];
  const fail = (why) => {
    throw new Error(`pinned release fetches at ${root}: ${why}. Remedy: enter this repository's dev `
      + 'shell again (nix develop) so AZTEC_PINNED_RELEASE_FETCHES is the tree built from '
      + `${manifestPath}.`);
  };
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (manifest.format !== PINNED_RELEASE_FETCHES_FORMAT) fail(`${manifestPath} has format ${manifest.format}`);
  return manifest.releases.map((entry) => {
    if (typeof entry.name !== 'string' || !EXACT_VERSION.test(entry.version ?? '')
      || !SHA512_INTEGRITY.test(entry.integrity ?? '')
      || entry.resolved !== `${NPM_REGISTRY}/${entry.name}/-/${entry.name.split('/').at(-1)}-${entry.version}.tgz`) {
      fail(`the reviewed entry ${JSON.stringify(entry)} is not an exact registry release with a sha512 integrity`);
    }
    if (!/^[0-9a-f]{64}$/.test(entry.sha256 ?? '')) {
      fail(`the reviewed entry for ${entry.name}@${entry.version} records no sha256 of its tarball`);
    }
    const dir = join(root, pinnedReleaseDirName(entry));
    let recorded;
    try {
      recorded = JSON.parse(readFileSync(join(dir, 'pin.json'), 'utf8'));
    } catch (err) {
      fail(`no readable pin.json for ${entry.name}@${entry.version} (${err?.message ?? err})`);
    }
    for (const k of ['name', 'version', 'resolved', 'integrity']) {
      if (recorded[k] !== entry[k]) {
        fail(`${dir}/pin.json records ${k}=${JSON.stringify(recorded[k])}, the list ${JSON.stringify(entry[k])}`);
      }
    }
    let tgz;
    try {
      tgz = readFileSync(join(dir, 'release.tgz'));
    } catch (err) {
      fail(`no readable release.tgz for ${entry.name}@${entry.version} (${err?.message ?? err})`);
    }
    const actual = `sha512-${createHash('sha512').update(tgz).digest('base64')}`;
    if (actual !== entry.integrity) {
      fail(`${dir}/release.tgz hashes to ${actual}, not the reviewed ${entry.integrity}`);
    }
    const sha256 = createHash('sha256').update(tgz).digest('hex');
    if (sha256 !== entry.sha256) {
      fail(`${dir}/release.tgz has sha256 ${sha256}, not the reviewed ${entry.sha256}`);
    }
    let members;
    try {
      members = npmTarballMembers(tgz);
    } catch (err) {
      fail(`${dir}/release.tgz is not a readable npm tarball (${err?.message ?? err})`);
    }
    const manifestJson = JSON.parse(members.get('package.json')?.toString('utf8') ?? 'null');
    if (manifestJson?.name !== entry.name || manifestJson?.version !== entry.version) {
      fail(`the tarball's package.json is ${manifestJson?.name}@${manifestJson?.version}, not ${entry.name}@${entry.version}`);
    }
    const artifacts = {};
    for (const [path, bytes] of [...members].sort(([a], [b]) => a.localeCompare(b))) {
      const m = /^artifacts\/([^/]+)\.json$/.exec(path);
      if (m !== null) artifacts[m[1]] = JSON.parse(bytes.toString('utf8'));
    }
    if (Object.keys(artifacts).length === 0) fail(`the tarball carries no artifacts/*.json`);
    return { packageName: entry.name, version: entry.version, artifacts, tarballSha256: sha256,
      pin: { name: entry.name, version: entry.version, integrity: entry.integrity } };
  });
}

/**
 * Upstream's `ContractClassPublic` as `ContractClassPublicLike` — four strings, one of them base64.
 *
 * THE CONVERSION IS HERE AND NOT IN `replay/src` because it is the one place that touches
 * upstream's `Fr` and `Buffer` classes, and L0's invariant is that nothing in `replay/src` declares
 * a wire type. `artifact_resolution.ts` reads strings, so it can be driven from a fixture with no
 * `@aztec` install at all — which is what makes the arms run offline.
 */
export function contractClassPublicLike(contractClass) {
  return {
    id: contractClass.id.toString(),
    artifactHash: contractClass.artifactHash.toString(),
    privateFunctionsRoot: contractClass.privateFunctionsRoot.toString(),
    packedBytecode: Buffer.from(contractClass.packedBytecode).toString('base64'),
  };
}

/**
 * The provider list a live-chain recording uses, and why it is exactly these two.
 *
 * 1. **The installed `@aztec-labs/protocol-contracts`**, of source type `pinned-package` when the
 *    lockfile pins it ({@link installedProtocolContracts}), together with the releases pinned as
 *    fixed-output fetches ({@link pinnedReleaseFetches}; none outside the dev shell), which are
 *    `pinned-package` too. `extraReleases` carry no pin unless the caller supplies one, so their
 *    candidates are `other`. Offline, and the only source that serves
 *    the FeeJuice class deployed at `0x…03` — Aztecscan's `/l2/artifacts/0x1a57ff2a…` answered 404
 *    on both of its deployments on 2026-09-01, because a protocol contract is deployed at genesis
 *    and never registered through `ContractClassRegistry`, so the explorer has no class row for it.
 * 2. **Aztecscan, when a chain is named**, of source type `explorer`: a class it alone serves is
 *    proved at the bytecode level and recorded without source positions. The only source for a
 *    THIRD-PARTY class, and the one whose `snake_case` artifacts verified exactly when driven over
 *    its three testnet `Train` classes. It is a candidate generator and not an authority — see the provider's own doc.
 *
 * `chain` may be omitted, and then the resolver is offline and says so by having asked one source.
 */
export function liveChainProviders({
  chain, fetchImpl, extraReleases = [], pinnedFetches = pinnedReleaseFetches(),
} = {}) {
  const providers = [
    packageArtifactProvider([installedProtocolContracts(), ...pinnedFetches, ...extraReleases]),
  ];
  const base = chain === undefined ? undefined : AZTECSCAN_BASE_URLS[chain];
  if (chain !== undefined && base === undefined) {
    throw new Error(`no Aztecscan deployment is known for chain '${chain}'. Known: `
      + `${Object.keys(AZTECSCAN_BASE_URLS).join(', ')}. Refusing to guess a base URL: a wrong one `
      + 'answers 404 for every class, which is indistinguishable from an explorer that verifies '
      + 'nothing.');
  }
  if (base !== undefined) providers.push(aztecscanArtifactProvider({ baseUrl: base, fetchImpl }));
  return providers;
}
