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

import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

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
 *    lockfile pins it ({@link installedProtocolContracts}). `extraReleases` carry no pin unless the
 *    caller supplies one, so their candidates are `other`. Offline, and the only source that serves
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
export function liveChainProviders({ chain, fetchImpl, extraReleases = [] } = {}) {
  const providers = [
    packageArtifactProvider([installedProtocolContracts(), ...extraReleases]),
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
