#!/usr/bin/env node
// A body read from a local file (--body-file) is recorded by its sha256, never by its path.
//
// WHY: `createBodyFetcher`'s outcomes go into the replay report, and the report goes into captured
// fixtures, which are committed to a public repository. A path names the machine and the person a
// capture was taken on; three captured fixtures carried one in bodyStore.outcomes[0].source before
// the writer changed. lib_l1_settled_tx.sh's fixture scan holds the committed files; this holds the
// writer, so no new capture can carry a path.
//
// ARMS, with the real replay/tools/body_store.mjs and a real file under $TMPDIR:
//   1. the outcome says source 'local-file', with the file's sha256 and length;
//   2. nothing in the recorded calls contains the file's directory.
//
// MUTATION (--mutate): a copy of body_store.mjs (beside it, so its imports resolve) that records
// `source: bodyFile` again; arm 2 must go red.
//
// No mocks: the function, a file, and the bytes in it. No network: a body file never touches one.
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const mutate = process.argv.includes('--mutate');
const name = 'test_body_file_recorded_by_hash' + (mutate ? ' --mutate' : '');

const real = join(root, 'replay/tools/body_store.mjs');
const copy = join(root, 'replay/tools/.mutant-body_store.mjs');
const FROM = "source: 'local-file', sha256:";
let modPath = real;
if (mutate) {
  const text = readFileSync(real, 'utf8');
  if (text.split(FROM).length !== 2) throw new Error(`the recorded source is not exactly once in ${real}`);
  writeFileSync(copy, text.replace(FROM, 'source: bodyFile, sha256:'));
  modPath = copy;
}

const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'body-file-'));
let failed = 0;
let passed = 0;
const check = (ok, what, detail = '') => {
  if (ok) { passed += 1; console.log(`  ok   ${what}`); } else { failed += 1; console.log(`  FAIL ${what}${detail ? `  [${detail}]` : ''}`); }
};
try {
  const { createBodyFetcher } = await import(pathToFileURL(modPath).href);
  const bytes = Buffer.from('a body, any bytes: the fetcher records, the resolver verifies');
  const bodyFile = join(dir, 'body.bin');
  writeFileSync(bodyFile, bytes);
  const calls = { gets: 0, verified: 0, outcomes: [] };
  const fetchBody = createBodyFetcher({
    getNodeInfo: async () => { throw new Error('a body file must not ask the node'); },
    bodyFile, calls, log: () => {},
  });
  const got = await fetchBody('0x' + '11'.repeat(32));
  const o = calls.outcomes[0];
  const sha = createHash('sha256').update(bytes).digest('hex');
  if (!mutate) {
    check(got.status === 200 && Buffer.from(got.bytes).equals(bytes), '0. the file\'s bytes are served');
    check(o?.source === 'local-file' && o?.sha256 === sha && o?.bytes === bytes.length && o?.outcome === 'local-file',
      '1. the outcome names the body by sha256 and length, as a local file', JSON.stringify(o));
  }
  const recorded = JSON.stringify(calls);
  const leaks = recorded.includes(dir);
  check(mutate ? leaks : !leaks,
    mutate ? 'mutation (record the path) puts the directory back in the recorded calls'
      : '2. nothing recorded contains the file\'s directory', recorded.slice(0, 200));
} finally {
  rmSync(dir, { recursive: true, force: true });
  if (mutate) rmSync(copy, { force: true });
}

console.log(`${name}: ${passed + failed} assertion(s), ${failed} failure(s)`);
process.exit(failed === 0 ? 0 : 1);
