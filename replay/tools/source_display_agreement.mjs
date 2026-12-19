// source_display_agreement.mjs — THE RECORDER'S COPY OF THE SOURCE-DISPLAY LIST IS THE ONE IT WAS
// REVIEWED AS, AGAINST A PINNED DIGEST OF THE EXPLORER'S FILE.
//
// `replay/src/source_display_releases.ts` holds a reviewed copy of the `releases` in blocktracer's
// `tools/chain/source-display.json` (SEC-962). WHAT THIS CHECKS, AND WHAT IT DOES NOT: it checks
// the vendored copy against a PINNED sha256 of the blocktracer file it was taken from (and an
// embedded canonical form of that file's list). It does NOT, as run in CI, read blocktracer's
// CURRENT file: CI does not set BLOCKTRACER_SOURCE_DISPLAY, so a later change on the blocktracer
// side is not seen here. That is acceptable because this copy is not the authority: blocktracer's
// current list is, and blocktracer applies it to what it serves (the served-tree drop check), so a
// class this runtime admits and blocktracer's current list does not is still withheld there. The
// two legs:
//
//   1. ALWAYS: the vendored list, in canonical form, equals an EMBEDDED canonical form of the
//      explorer file's `{format, releases}` that the caller keeps in a different file (the
//      verification check), and the sha256 the vendored module records for the explorer file
//      equals the one embedded beside it. An edit to one side alone (a release added to the
//      runtime, a digest bumped without the list, or the embedded copy changed) goes red.
//   2. ONLY WHEN BLOCKTRACER_SOURCE_DISPLAY NAMES THE FILE (a developer's check; CI never sets it):
//      the sha256 of its exact bytes equals the recorded one,
//      and its `{format, releases}` equal the vendored list. A change in blocktracer that this
//      repository has not reviewed goes red, even one that leaves `releases` alone, because the
//      file's other fields (`scope`, `recorderFrameNames`) say what the list means.
//
// Leg 2 is reported as not reached when no path is given; it is never reported as passed. A path
// that is given and cannot be read is a failure, not a fallback to leg 1.
//
// Canonical form: JSON with object keys sorted at every level and no whitespace, over
// `{format, releases}` and nothing else. Sorting is what makes the embedded form independent of
// how either side happens to order a release's fields.

import { createHash } from 'node:crypto';

/** `value` as JSON with every object's keys sorted, at every depth. */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** The canonical form of a source-display list: `{format, releases}` only. */
export function canonicalReleaseSet({ format, releases }) {
  return canonicalJson({ format, releases });
}

export const sha256Hex = (bytes) => createHash('sha256').update(bytes).digest('hex');

/**
 * Compare the vendored list with the embedded canonical form and, when given, the explorer file.
 *
 * @param vendored   `{ format, releases, derivedFrom: { sha256 } }` from source_display_releases.ts
 * @param embedded   `{ canonical, fileSha256 }`, kept by the caller in a file of its own
 * @param fileBytes  the explorer file's exact bytes, or `null` when it is not reachable
 * @returns `{ ok, faults, reached: { embedded: true, file: boolean } }`; `ok` only with no fault
 */
export function sourceDisplayAgreement({ vendored, embedded, fileBytes = null }) {
  const faults = [];
  let vendoredCanonical;
  try {
    vendoredCanonical = canonicalReleaseSet(vendored);
  } catch (err) {
    faults.push(`the vendored list cannot be put in canonical form: ${err?.message ?? err}`);
  }
  if (typeof embedded?.canonical !== 'string' || typeof embedded?.fileSha256 !== 'string') {
    faults.push('the embedded canonical form or its file digest is missing');
  } else {
    if (vendoredCanonical !== embedded.canonical) {
      faults.push('the vendored release list differs from the embedded canonical form of the '
        + `explorer's list:\n  vendored ${vendoredCanonical}\n  embedded ${embedded.canonical}`);
    }
    if (vendored?.derivedFrom?.sha256 !== embedded.fileSha256) {
      faults.push(`the vendored module records the explorer file as sha256 ${vendored?.derivedFrom?.sha256} `
        + `and the embedded copy as ${embedded.fileSha256}`);
    }
  }
  if (fileBytes !== null) {
    const actual = sha256Hex(fileBytes);
    if (actual !== vendored?.derivedFrom?.sha256) {
      faults.push(`the explorer file hashes to sha256 ${actual}, not the recorded `
        + `${vendored?.derivedFrom?.sha256}: it changed, so review it and copy its releases again`);
    }
    let parsed = null;
    try {
      parsed = JSON.parse(Buffer.from(fileBytes).toString('utf8'));
    } catch (err) {
      faults.push(`the explorer file is not JSON: ${err?.message ?? err}`);
    }
    if (parsed !== null) {
      const fileCanonical = canonicalReleaseSet(parsed);
      if (fileCanonical !== vendoredCanonical) {
        faults.push('the explorer file\'s {format, releases} differ from the vendored list:\n'
          + `  file     ${fileCanonical}\n  vendored ${vendoredCanonical}`);
      }
    }
  }
  return { ok: faults.length === 0, faults, reached: { embedded: true, file: fileBytes !== null } };
}
