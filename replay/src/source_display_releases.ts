// source_display_releases.ts — WHICH PACKAGE RELEASES' DEBUG INFORMATION A RECORDING MAY CARRY.
//
// A resolved artifact is proved against what the chain commits to: its public bytecode, its
// artifact hash and its class id. Its `debug_symbols` and `file_map` (Noir function names, source
// paths and lines) are outside that commitment, so passing the three checks says nothing about
// them. A recording therefore writes a class's Noir names, paths and lines only when the class is
// BOUND and ADMITTED (SEC-962):
//
//   * bound:    its resolution states `binding: 'pinned-package'` with no binding refusal;
//   * admitted: its `pin` is `{name, version, integrity}` EXACTLY equal to one release below.
//
// Every other class, including one bound from a package release that is not listed, is recorded
// with the recorder's own frames only (`enqueued-call-N`, `contextN`) and no path or line. The
// container is a published static asset, so a class the explorer would withhold must not reach
// its function, path or event tables whether or not a view draws them.
//
// THIS LIST IS A REVIEWED COPY, AND IT HAS ONE SOURCE. It is the `releases` of blocktracer's
// `tools/chain/source-display.json`, the file the explorer's ingest, validator and client read. It is
// carried here as literals rather than read from a file because `replay/src` also runs in a
// browser, the same reason `pinned_protocol_version.ts` carries its values.
// `SOURCE_DISPLAY_DERIVED_FROM` names the exact bytes it was copied from, and
// `verification/verify_aztec_debug_info_binding.mjs` checks this copy against that PINNED sha256
// (see `replay/tools/source_display_agreement.mjs`). It does not, in CI, compare it with
// blocktracer's CURRENT file; blocktracer's current list is the authority, applied by blocktracer to
// what it serves, so this copy can only narrow what is shown, never widen it.
//
// A release is added here only when it is added there: copy the new file's `releases` verbatim,
// and record the new file's sha256 and commit below.

import type { ArtifactPin } from './artifact_resolution.ts';

/** One release on the list: the pin a resolution must state exactly, and where it was measured. */
export interface SourceDisplayRelease {
  readonly name: string;
  readonly version: string;
  readonly integrity: string;
  readonly measuredFrom: string;
}

/** The format of the file this list is copied from. A different format is a different contract. */
export const SOURCE_DISPLAY_FORMAT = 'blocktracer/source-display@2';

/** The releases whose debug information a recording may carry, verbatim from the source file. */
export const SOURCE_DISPLAY_RELEASES: readonly SourceDisplayRelease[] = Object.freeze([
  Object.freeze({
    name: '@aztec/protocol-contracts',
    version: '5.3.0-nightly.20260819',
    integrity: 'sha512-K7nhMmz4AmyXVFFV/9J6p0lhXbAX5WZR6N+9raCPYpx8CRdEFwFRxCBLfrcIkWvj0DeMRmVCG3MLsbHm5Ow0vg==',
    measuredFrom: 'aztec-avm-runtime 238a3a5b9fe9346868cc7fab84a8aa54513287dd (flake input aztec-avm-runtime-historical), replay/package-lock.json node_modules/@aztec/protocol-contracts',
  }),
  Object.freeze({
    name: '@aztec-labs/protocol-contracts',
    version: '6.0.0',
    integrity: 'sha512-8wcD7vDKr7XxQDGpa1YOJTFioHmcRqQ7C5SNjs+3DWOQ37yqBWakkTJEcUOfTEwHElt5bzRmqKlOXhZFw8GzVA==',
    measuredFrom: 'aztec-avm-runtime c53f4ee4417c9eca3534b754cd821435a52a179f (flake input aztec-avm-runtime), replay/package-lock.json node_modules/@aztec-labs/protocol-contracts; f12b2495 records the same version and integrity',
  }),
]);

/**
 * The exact file the list above was copied from: blocktracer's `tools/chain/source-display.json`
 * at `commit`, whose bytes hash to `sha256`. The agreement check compares a reachable copy of that
 * file with this digest, so a change on either side is seen.
 */
export const SOURCE_DISPLAY_DERIVED_FROM = Object.freeze({
  repository: 'metacraft-labs/blocktracer',
  path: 'tools/chain/source-display.json',
  commit: '6c009afaa53010661980b884b89e92b3ecc87373',
  sha256: '64029f2bfdca2091c545148983e3ceefce00f526ac8ef0a44da9c1b99d3e2fc7',
});

const PIN_KEYS = ['integrity', 'name', 'version'] as const;

/**
 * Whether `pin` is exactly one release on the list: an object whose own keys are exactly `name`,
 * `version` and `integrity`, each a string equal to that release's.
 *
 * FAIL CLOSED. A missing pin, a pin with a missing, extra or non-string field, and a pin that
 * matches a release in two fields of three are all not admitted. Matching by name, or by name and
 * version, would admit a different tarball published under a listed name.
 */
export function isAdmittedPin(
  pin: unknown,
  releases: readonly SourceDisplayRelease[] = SOURCE_DISPLAY_RELEASES,
): pin is ArtifactPin {
  if (pin === null || typeof pin !== 'object' || Array.isArray(pin)) return false;
  const keys = Object.keys(pin).sort();
  if (keys.length !== PIN_KEYS.length || keys.some((k, i) => k !== PIN_KEYS[i])) return false;
  const p = pin as Record<string, unknown>;
  if (PIN_KEYS.some(k => typeof p[k] !== 'string')) return false;
  return releases.some(r => r.name === p.name && r.version === p.version && r.integrity === p.integrity);
}

/**
 * Whether a class's Noir names, paths and lines may be written into a recording: its binding is
 * `pinned-package`, it carries no binding refusal, and its pin is admitted ({@link isAdmittedPin}).
 *
 * `rebuilt` is not admitted here: this rule is the Aztec runtime's only. No Aztec rebuild exists
 * yet, and the list names package releases only (other chains' rebuilds are judged where they are
 * published, not here).
 */
export function isAdmittedForDisplay(
  b: { readonly binding?: unknown; readonly bindingRefusal?: unknown; readonly pin?: unknown },
  releases: readonly SourceDisplayRelease[] = SOURCE_DISPLAY_RELEASES,
): boolean {
  return b.binding === 'pinned-package' && b.bindingRefusal === null && isAdmittedPin(b.pin, releases);
}
