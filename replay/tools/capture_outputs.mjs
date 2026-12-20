// capture_outputs.mjs — THE TWO DOCUMENTS replay_settled_transaction.mjs WRITES ABOUT A CLASS'S
// SOURCE, AS PURE FUNCTIONS OF THE RESOLUTIONS.
//
// They are here, rather than inline in the driver, so the verification can run the exact code that
// writes them: the driver needs a node fixture, avm.wasm and the ct writer, none of which an
// offline check has. Both apply the same rule as the recording (SEC-962): a class's source text and
// paths leave the runtime only when its resolution is bound AND admitted by the source-display list.
//
//   * `sourcesDocumentFor` is the `--sources` file. It is always written when asked for; for a
//     transaction with no admitted class its `bundles` is an EMPTY array (never absent).
//   * `artifactReportEntryFor` is one `artifacts[]` entry of the `--json` report. It keeps the
//     resolver's `binding` and `pin` for every resolved class, admitted or not, because a consumer
//     needs them to decide display. Its `admitted` is the runtime's own admission decision, read
//     with `admittedOf` from the resolution, where the resolver recorded it once; the bundles and
//     the recording read the same value. The `sourceFiles` / `sources` it lists are only an
//     admitted class's.

import { admittedOf, sourceBundlesFor } from '../src/index.ts';

/** The `--sources` document: the admitted classes' bundles, keyed by class id. */
export function sourcesDocumentFor({ txHash, sourceLevel, resolutions }) {
  return { txHash, sourceLevel, bundles: sourceBundlesFor(resolutions) };
}


/** One `artifacts[]` entry of the report, including every rejection. */
export function artifactReportEntryFor(r) {
  const admitted = admittedOf(r);
  return r.resolved
    ? {
      address: r.address, contractClassId: r.contractClassId, resolved: true,
      origin: r.artifact.origin, shape: r.artifact.shape,
      artifactHash: r.artifact.artifactHash, debugDigest: r.artifact.debugDigest,
      // The binding and, for pinned-package, the lockfile pin: the resolver's one decision for
      // this class. `origin` above is descriptive and the same for a pinned and an unpinned release.
      binding: r.binding, bindingRefusal: r.bindingRefusal, pin: r.pin,
      // The stdlib release that verified the artifact: `{name, version, integrity}`.
      verifiedWith: r.verifiedWith ?? null,
      // This runtime's admission of the class's debug information: the value the resolver
      // recorded, which the bundles and the recording read too. A consumer shows source only when its own list admits the
      // class too.
      admitted,
      corroboration: r.corroboration,
      agreeingDistributors: r.agreeingDistributors, agreeingSourceTypes: r.agreeingSourceTypes,
      // The source files only for a bound AND admitted class; any other is recorded at the
      // bytecode level and its files are not listed.
      ...(!admitted ? {} : {
        sourceFiles: r.artifact.files.size,
        sources: [...r.artifact.files.values()].map(f => ({ path: f.path, bytes: f.source.length })),
      }),
      // Where the class proved against came from: `{kind: 'node'}`, or `{kind: 'recomputed', ...}`
      // with the class id, the artifact's release and its tarball's sha256 when the node no longer
      // served it (class_recomputation.ts). Every recomputed class is recorded here.
      classSource: r.classSource ?? null,
      reason: r.reason,
      rejected: r.rejected.map(x => ({ origin: x.origin, fault: x.fault })),
    }
    : {
      address: r.address, contractClassId: r.contractClassId, resolved: false, admitted,
      candidatesConsidered: r.candidatesConsidered, reason: r.reason,
      rejected: r.rejected.map(x => ({ origin: x.origin, fault: x.fault })),
      // An unresolved class has a source only when one supplied it; when neither the node nor a
      // recomputation did, it has none, and is never labelled as the node's.
      classSource: r.classSource ?? null,
      // When the node no longer served the class and no pinned artifact recomputed to it: why each
      // artifact did not bind.
      ...(r.classAttempts === undefined ? {} : { classAttempts: r.classAttempts }),
    };
}

/**
 * THE REFUSAL FACTS (Chain-Data-Ingestion §2): when a replay refuses AFTER it resolved the
 * transaction's contracts, the classes those contracts ran, each as of the block it was resolved
 * at (the settling block). Printed on stderr as ONE line starting {@link REFUSAL_FACTS_PREFIX}, so a
 * consumer that never looks for it is unaffected and a runtime that predates it prints nothing.
 * Not on stdout: a report there beside a non-zero exit is read as a replay, not a refusal.
 */
export const REFUSAL_FACTS_PREFIX = 'replay: refusal-facts ';
export const REFUSAL_FACTS_FORMAT = 'aztec-avm-runtime/refusal-facts@1';

export function refusalFactsOf(settled) {
  return {
    format: REFUSAL_FACTS_FORMAT,
    txHash: settled.txHash,
    l2BlockNumber: Number(settled.l2BlockNumber),
    contracts: (settled.contracts ?? [])
      .filter((c) => typeof c.contractClassId === 'string')
      .map((c) => ({ address: c.address, contractClassId: c.contractClassId,
        originalContractClassId: c.originalContractClassId ?? null, resolvedAsOf: c.resolvedAsOf })),
  };
}
