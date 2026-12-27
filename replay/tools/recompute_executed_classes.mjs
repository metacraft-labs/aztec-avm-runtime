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
// cannot tell, so the caller owns that rule. Ids are compared and answered in lower case.
//
// THE INPUT IS BOUNDED AND VALIDATED WHOLE before anything is recomputed: at most MAX_INPUT_BYTES
// are read (one more and the read stops); every line counts, a blank one included, and is refused;
// an empty batch, an unknown key, a malformed id, an over-long line, too many requests or non-JSON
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
// EXIT CODES: 0 every request answered (one line each); 1 the tool itself failed (an exception,
// or it was started through a path that does not resolve to this file), with the reason on stderr
// and no answers; 2 the batch was refused; 3 no recomputer. A CALLER MUST TREAT ANY EXIT OTHER THAN
// 0, OR A NUMBER OF ANSWER LINES OTHER THAN THE NUMBER OF REQUESTS, AS A FAILURE.
//
// ONLY THE PRODUCTION ENTRY POINT. The recomputers come from `classRecomputers()`, which reads the
// pin embedded at build time and refuses a source checkout and any pin or install named by the
// environment. The node is never asked: this runs for a class the node no longer serves, so the
// lookup is the frozen-capture case, `null`. The pinned release fetches are read from this release
// output's own `pinned-release-fetches`, located from this file, never from the environment.
import { readSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const RECOMPUTED_CLASS_FORMAT = 'aztec-avm-runtime/recomputed-class@1';
/** Bounds on one batch, so a malformed caller cannot make the unit read without limit. */
export const MAX_REQUESTS = 256;
export const MAX_LINE_BYTES = 512;
/** The most a batch can be: every line at its limit, with its newline. Reading stops one past it. */
export const MAX_INPUT_BYTES = MAX_REQUESTS * (MAX_LINE_BYTES + 1);
const FIELD = /^0x[0-9a-fA-F]{64}$/;
const KEYS = new Set(['executedClassId', 'expectedArtifactHash']);

/**
 * The requests in `text`, or the reason the batch is refused (`{requests}` / `{problem}`). Blank
 * lines are skipped; everything else must be one request object with only the known keys.
 */
export function parseRequests(text) {
  const raw = String(text);
  // Zero bytes is the empty batch. Otherwise one trailing newline ends the last line and is not an
  // extra line, so a lone "\n" is ONE line, and it is blank.
  if (raw === '') return { problem: 'the batch is empty' };
  const lines = (raw.endsWith('\n') ? raw.slice(0, -1) : raw).split('\n');
  if (lines.length > MAX_REQUESTS) return { problem: `${lines.length} lines, more than ${MAX_REQUESTS}` };
  const requests = [];
  for (const [i, line] of lines.entries()) {
    const at = `line ${i + 1}`;
    if (line.trim() === '') return { problem: `${at} is blank` };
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
    requests.push({ executedClassId: r.executedClassId.toLowerCase(),
      expectedArtifactHash: r.expectedArtifactHash?.toLowerCase() });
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

/**
 * At most `limit` bytes of file descriptor `fd`, read in chunks: `{text}`, or `{problem}` as soon as
 * one byte more arrives, so an unbounded caller cannot make the unit read without limit.
 */
export function readBounded(fd, limit = MAX_INPUT_BYTES) {
  const chunks = [];
  let total = 0;
  const buf = Buffer.alloc(65536);
  for (;;) {
    let n;
    try { n = readSync(fd, buf, 0, buf.length, null); } catch (err) {
      if (err?.code === 'EAGAIN') continue;
      if (err?.code === 'EOF') break;
      throw err;
    }
    if (n === 0) break;
    total += n;
    if (total > limit) return { problem: `the input is longer than ${limit} bytes` };
    chunks.push(Buffer.from(buf.subarray(0, n)));
  }
  return { text: Buffer.concat(chunks).toString('utf8') };
}

async function main() {
  const here = dirname(fileURLToPath(import.meta.url));
  const read = readBounded(0);
  const parsed = read.problem ? read : parseRequests(read.text);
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

// RUN AS THE ENTRY POINT, compared by REAL path: the unit may reach the release through a symlink.
// Started under this file's name through a path that does not resolve to it, the tool refuses with
// exit 1 rather than exiting 0 having answered nothing.
const self = realpathSync(fileURLToPath(import.meta.url));
let entry = null;
try { entry = process.argv[1] ? realpathSync(process.argv[1]) : null; } catch { entry = null; }
if (entry === self) {
  main().then((code) => { process.exitCode = code; }, (err) => {
    process.stderr.write(`recompute_executed_classes: ${err?.stack ?? err}\n`);
    process.exitCode = 1;
  });
} else if (process.argv[1] && basename(process.argv[1]) === basename(self)) {
  process.stderr.write(`recompute_executed_classes: started as ${process.argv[1]}, which does not resolve `
    + `to this file (${self}); nothing is answered\n`);
  process.exitCode = 1;
}
