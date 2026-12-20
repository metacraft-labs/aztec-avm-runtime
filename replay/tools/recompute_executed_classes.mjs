// THE CLASS RECOMPUTATION AS A SERVICE UNIT RUNS IT (Source-Resolution §4.4, "Run with fixed
// arguments, from a unit of its own").
//
// Run ONLY from the release runtime (packages.replay-recomputer-runtime), through its launcher, with
// FIXED arguments and this script inside the same read-only output:
//
//   <release>/bin/recompute-node --experimental-strip-types \
//     <release>/replay/tools/recompute_executed_classes.mjs
//
// THE REQUESTS ARE DATA, ON STDIN, never arguments or environment: one JSON object per line,
//   {"executedClassId": "0x<64 hex>", "expectedArtifactHash": "0x<64 hex>"}   (the hash optional)
// The executed class id is the CHAIN'S RECORD of the execution (the row's pinned artifacts, a
// capture-time transcript, or a block-pinned query), never an instance's current class; this tool
// cannot tell, so the caller owns that rule. The whole input is validated before anything is
// recomputed: an unknown key, a malformed id, an over-long line, too many requests or non-JSON
// refuse the batch (exit 2, nothing on stdout).
//
// THE ANSWERS ARE ON STDOUT, one JSON line per request, in order (format
// `aztec-avm-runtime/recomputed-class@1`):
//   {ok: true,  executedClassId, contractClass: {id, artifactHash, privateFunctionsRoot,
//                packedBytecode}, classSource: {kind: 'recomputed', ..., install: {storePath, narHash}}}
//   {ok: false, executedClassId, reason, attempts: [{artifactRelease, artifact, refusal, detail}]}
// A refused class is an answer (exit 0). When there is no recomputer at all, nothing is answered:
// one line `{ok: false, unavailable: <why>}` and exit 3, so a caller never reads "no recomputer" as
// "no artifact matches".
//
// ONLY THE PRODUCTION ENTRY POINT. The recomputers come from `classRecomputers()`, which reads the
// pin embedded at build time and refuses a source checkout and any pin or install named by the
// environment. The node is never asked: this runs for a class the node no longer serves, so the
// lookup is the frozen-capture case, `null`. The pinned release fetches are read from this release
// output's own `pinned-release-fetches`, located from this file, never from the environment.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const RECOMPUTED_CLASS_FORMAT = 'aztec-avm-runtime/recomputed-class@1';
/** Bounds on one batch, so a malformed caller cannot make the unit read without limit. */
export const MAX_REQUESTS = 256;
export const MAX_LINE_BYTES = 512;
const FIELD = /^0x[0-9a-fA-F]{64}$/;
const KEYS = new Set(['executedClassId', 'expectedArtifactHash']);

/**
 * The requests in `text`, or the reason the batch is refused (`{requests}` / `{problem}`). Blank
 * lines are skipped; everything else must be one request object with only the known keys.
 */
export function parseRequests(text) {
  const lines = String(text).split('\n').filter((l) => l.trim() !== '');
  if (lines.length > MAX_REQUESTS) return { problem: `${lines.length} requests, more than ${MAX_REQUESTS}` };
  const requests = [];
  for (const [i, line] of lines.entries()) {
    const at = `request ${i + 1}`;
    if (Buffer.byteLength(line) > MAX_LINE_BYTES) return { problem: `${at} is longer than ${MAX_LINE_BYTES} bytes` };
    let r;
    try { r = JSON.parse(line); } catch { return { problem: `${at} is not JSON` }; }
    if (r === null || typeof r !== 'object' || Array.isArray(r)) return { problem: `${at} is not an object` };
    const unknown = Object.keys(r).filter((k) => !KEYS.has(k));
    if (unknown.length > 0) return { problem: `${at} names ${unknown.join(', ')}; only ${[...KEYS].join(', ')} are accepted` };
    if (!FIELD.test(r.executedClassId ?? '')) return { problem: `${at}: executedClassId is not a 0x-prefixed field` };
    if (r.expectedArtifactHash !== undefined && !FIELD.test(r.expectedArtifactHash)) {
      return { problem: `${at}: expectedArtifactHash is not a 0x-prefixed field` };
    }
    requests.push({ executedClassId: r.executedClassId, expectedArtifactHash: r.expectedArtifactHash });
  }
  return { requests };
}

/** Whether a recomputation's source names the read-only store install it ran on, with its NAR hash. */
const namesReadOnlyInstall = (source) => source?.kind === 'recomputed'
  && typeof source.install?.storePath === 'string' && source.install.storePath.startsWith('/nix/store/')
  && /^sha256-/.test(source.install.narHash ?? '');

/**
 * The answer lines for `requests`, recomputed with `recomputers` over `releases` through
 * `rec.contractClassFor` with no node (`rec` is class_recomputation.ts). A success must carry the
 * read-only install it ran on; one that does not is turned into a refusal rather than answered.
 */
export async function answerRequests(requests, { rec, releases, recomputers }) {
  const answers = [];
  for (const { executedClassId, expectedArtifactHash } of requests) {
    const found = await rec.contractClassFor(executedClassId, async () => null, releases, recomputers,
      expectedArtifactHash === undefined ? {} : { expectedArtifactHash });
    const base = { format: RECOMPUTED_CLASS_FORMAT, executedClassId };
    if ('refused' in found) {
      answers.push({ ...base, ok: false, reason: found.refused, attempts: found.attempts });
      continue;
    }
    if (!namesReadOnlyInstall(found.source)) {
      answers.push({ ...base, ok: false, attempts: [],
        reason: 'the recomputation names no read-only install with a NAR hash, so it is not answered' });
      continue;
    }
    answers.push({ ...base, ok: true, contractClass: found.contractClass, classSource: found.source });
  }
  return answers;
}

async function main() {
  const here = dirname(fileURLToPath(import.meta.url));
  const parsed = parseRequests(readFileSync(0, 'utf8'));
  if (parsed.problem) {
    process.stderr.write(`recompute_executed_classes: the batch is refused: ${parsed.problem}\n`);
    return 2;
  }
  const sources = await import('./artifact_sources.mjs');
  const { recomputers, absent } = sources.classRecomputers();
  if (recomputers.size === 0) {
    const why = Object.entries(absent ?? {}).map(([k, v]) => `${k}: ${v}`).join('; ') || 'no recomputer';
    process.stdout.write(`${JSON.stringify({ format: RECOMPUTED_CLASS_FORMAT, ok: false, unavailable: why })}\n`);
    return 3;
  }
  const rec = await import('../src/class_recomputation.ts');
  const releases = sources.pinnedReleaseFetches({ root: join(here, '..', '..', 'pinned-release-fetches') });
  for (const a of await answerRequests(parsed.requests, { rec, releases, recomputers })) {
    process.stdout.write(`${JSON.stringify(a)}\n`);
  }
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().then((code) => { process.exitCode = code; }, (err) => {
    process.stderr.write(`recompute_executed_classes: ${err?.stack ?? err}\n`);
    process.exitCode = 1;
  });
}
