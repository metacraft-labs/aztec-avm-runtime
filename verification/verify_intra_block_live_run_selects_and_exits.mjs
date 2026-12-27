#!/usr/bin/env node
// verify_intra_block_live_run_selects_and_exits — L6 v3's heavy-run script
// (`run_intra_block_live.sh`) chooses its blocks the way its header says and exits the way it says:
// an explicit `INTRA_BLOCK_BLOCKS_<CHAIN>` list is used before and instead of any selection and is
// frozen into the report directory; the default selection is the history mode; every block is
// replayed with `--body-store auto`; and a run in which NO chain that ran selected a block is a
// prerequisite failure (exit 2), never an incomplete verdict (3).
//
// Spec: codetracer-pm milestones/Aztec-Live-Chain-Replay.milestones.org, L6 ▸ "The heavy real-chain
// run"; v3 plan items 1 and 4. Why item 4: the 2026-12-19 measuring run selected nothing, measured
// nothing, and exited 3, which reads as "everything measured held".
//
// MOCKS, JUSTIFIED: the script's drivers need a live node, avm.wasm and hours, which an offline
// check cannot have, and what is under test here is the SCRIPT's control flow, not the drivers
// (they have their own checks: verify_history_selector_reaches_below_the_window,
// verify_block_body_store_verifies_each_body). So `node` on the script's PATH is a wrapper that
// LOGS and answers for exactly three files — the selector (prints a canned list per chain, or
// exits 1 as the real one does when it finds none), the block driver (writes a minimal complete
// report) and the assert (exits 3) — and runs the real `node` for everything else (the version
// check, the report-complete parse). `runquota` is a stub that logs and runs its command, as
// `runquota run` does without a daemon. Every invocation is in the log the arms read.
//
// ARMS
//   1. An explicit list (comments, blank lines, trailing comments) is honoured: no selection, every
//      block in every mode with `--body-store auto`, the list frozen with its source.
//   2. A malformed, missing or empty explicit list is a named prerequisite (exit 2), before anything
//      runs.
//   3. An explicit list that differs from the list frozen in the report directory is refused (2).
//   4. CONTROL for 5: one chain selects blocks, the other none: the run goes on (the assert's 3).
//   5. No chain that ran selected a block: exit 2, naming it, and no block is replayed.
//   6. The default selection is the history mode (`--spread`, `--max-scan`, defaults and
//      overrides); INTRA_BLOCK_SELECT=window keeps the window mode.
//   7. A resumed run reuses the frozen list and does not select again.
//
// OFFLINE. Writes only under ~/.cache/aztec-l6-live-run-check (the script refuses a TMPDIR under
// /tmp, and a gate may run with one). Every arm has a timeout; the summary counts every assertion.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { harness, root } from './_intra_block_fixtures.mjs';

const { A, arm, done } = harness('verify_intra_block_live_run_selects_and_exits', { timeoutMs: 60000 });
const SCRIPT = join(root, 'verification/run_intra_block_live.sh');
const base = join(homedir(), '.cache', 'aztec-l6-live-run-check');
mkdirSync(base, { recursive: true });
const scratch = mkdtempSync(join(base, 'run.'));
process.on('exit', () => rmSync(scratch, { recursive: true, force: true }));

const bin = join(scratch, 'bin');
mkdirSync(bin);
writeFileSync(join(bin, 'node'), `#!/usr/bin/env bash
script=""
for a in "$@"; do case "$a" in *.mjs) script="$a"; break;; esac; done
case "$script" in
  */replay/tools/select_multi_tx_blocks.mjs)
    printf 'select %s\\n' "$*" >> "$FAKE_LOG"
    url=""; prev=""
    for a in "$@"; do [ "$prev" = --url ] && url="$a"; prev="$a"; done
    case "$url" in *testnet*) list="$FAKE_SELECT_TESTNET";; *) list="$FAKE_SELECT_MAINNET";; esac
    if [ -n "$list" ] && [ -s "$list" ]; then cat "$list"; exit 0; fi
    echo "select-multi-tx-blocks: NO block (fake)" >&2; exit 1;;
  */replay/tools/replay_block.mjs)
    printf 'replay %s\\n' "$*" >> "$FAKE_LOG"
    echo '{"blocks":[]}'; exit 0;;
  */verification/_intra_block_live_assert.mjs)
    printf 'assert %s\\n' "$*" >> "$FAKE_LOG"; exit 3;;
esac
exec "$REAL_NODE" "$@"
`);
writeFileSync(join(bin, 'runquota'), `#!/usr/bin/env bash
[ "$1" = run ] || exit 64
shift
while [ "$#" -gt 0 ] && [ "$1" != -- ]; do shift; done
shift
exec "$@"
`);
chmodSync(join(bin, 'node'), 0o755);
chmodSync(join(bin, 'runquota'), 0o755);
const wasm = join(scratch, 'avm.wasm');
writeFileSync(wasm, 'not a module: the fake driver never loads it');
const tmp = join(scratch, 'tmp');
mkdirSync(tmp);

let runNo = 0;
/** Run the script. `env` overrides; `out` reuses a report directory. */
function run(env = {}, { out } = {}) {
  runNo += 1;
  const dir = out ?? join(scratch, `out-${runNo}`);
  const log = join(scratch, `log-${runNo}`);
  writeFileSync(log, '');
  const r = spawnSync('bash', [SCRIPT], {
    encoding: 'utf8', timeout: 45000,
    env: {
      PATH: `${bin}:${process.env.PATH}`, HOME: process.env.HOME, REAL_NODE: process.execPath,
      TMPDIR: tmp, AVM_WASM_PATH: wasm, INTRA_BLOCK_OUT: dir, FAKE_LOG: log,
      FAKE_SELECT_TESTNET: '', FAKE_SELECT_MAINNET: '', ...env,
    },
  });
  const lines = readFileSync(log, 'utf8').split('\n').filter(Boolean);
  return { ...r, out: dir, lines, selects: lines.filter((l) => l.startsWith('select ')),
    replays: lines.filter((l) => l.startsWith('replay ')), asserts: lines.filter((l) => l.startsWith('assert ')) };
}
const file = (name, text) => { const p = join(scratch, name); writeFileSync(p, text); return p; };
const blocksOf = (replays) => replays.map((l) => /--block (\d+)/.exec(l)?.[1]);
const MODES = 6; // baseline + five controls
const TESTNET = 'http://testnet.invalid';
const MAINNET = 'http://mainnet.invalid';

await arm('1. an explicit list is honoured: no selection, every block and mode with --body-store auto, frozen', async () => {
  const list = file('t1.blocks', '# heavy-run sample, chosen by hand\n 120\n\n95   # trailing comment\n');
  const r = run({ AZTEC_TESTNET_URL: TESTNET, INTRA_BLOCK_BLOCKS_AZTEC_TESTNET: list });
  A.equal(r.status, 3, `the assert's status passes through\n${r.stderr}`);
  A.deepEqual(r.selects, [], 'an explicit list must not be selected over');
  A.equal(r.replays.length, 2 * MODES);
  A.deepEqual([...new Set(blocksOf(r.replays))], ['120', '95'], 'the list, in its order');
  A.ok(r.replays.every((l) => / --body-store auto /.test(l) && l.includes(`--url ${TESTNET}`)), r.replays[0]);
  A.equal(readFileSync(join(r.out, 'aztec-testnet.blocks'), 'utf8'), '120\n95\n');
  A.match(readFileSync(join(r.out, 'aztec-testnet.blocks.source'), 'utf8'), /^explicit INTRA_BLOCK_BLOCKS_AZTEC_TESTNET=/);
  A.equal(r.asserts.length, 1);
});

await arm('2. a malformed, missing or empty explicit list is a named prerequisite, before anything runs', async () => {
  const bad = run({ AZTEC_TESTNET_URL: TESTNET, INTRA_BLOCK_BLOCKS_AZTEC_TESTNET: file('t2.blocks', '120\n9x5\n') });
  A.equal(bad.status, 2, bad.stderr);
  A.match(bad.stderr, /INTRA_BLOCK_BLOCKS_AZTEC_TESTNET=.*line 2 is not a positive block number: 9x5/);
  const missing = run({ AZTEC_MAINNET_URL: MAINNET, INTRA_BLOCK_BLOCKS_AZTEC: join(scratch, 'nope') });
  A.equal(missing.status, 2);
  A.match(missing.stderr, /INTRA_BLOCK_BLOCKS_AZTEC=.*does not exist/);
  const empty = run({ AZTEC_MAINNET_URL: MAINNET, INTRA_BLOCK_BLOCKS_AZTEC: file('t2e.blocks', '# nothing\n\n') });
  A.equal(empty.status, 2);
  A.match(empty.stderr, /names no block/);
  for (const r of [bad, missing, empty]) A.deepEqual([...r.selects, ...r.replays, ...r.asserts], []);
});

await arm('3. an explicit list that differs from the frozen one is refused', async () => {
  const out = join(scratch, 'out-frozen');
  const first = run({ AZTEC_TESTNET_URL: TESTNET, INTRA_BLOCK_BLOCKS_AZTEC_TESTNET: file('t3a.blocks', '7\n') }, { out });
  A.equal(first.status, 3);
  const second = run({ AZTEC_TESTNET_URL: TESTNET, INTRA_BLOCK_BLOCKS_AZTEC_TESTNET: file('t3b.blocks', '8\n') }, { out });
  A.equal(second.status, 2, second.stderr);
  A.match(second.stderr, /differs from the list frozen in .*aztec-testnet\.blocks/);
  A.deepEqual(second.replays, []);
});

await arm('4. CONTROL: one chain selects blocks and the other none, and the run goes on', async () => {
  const r = run({ AZTEC_TESTNET_URL: TESTNET, AZTEC_MAINNET_URL: MAINNET, FAKE_SELECT_TESTNET: file('t4.sel', '310\n') });
  A.equal(r.status, 3, r.stderr);
  A.equal(r.selects.length, 2, 'both chains were selected for');
  A.deepEqual([...new Set(blocksOf(r.replays))], ['310']);
  A.equal(readFileSync(join(r.out, 'aztec.blocks'), 'utf8'), '', 'the empty selection is recorded as such');
  A.equal(r.asserts.length, 1);
});

await arm('5. no chain that ran selected a block: exit 2, named, and nothing replayed', async () => {
  const r = run({ AZTEC_TESTNET_URL: TESTNET, AZTEC_MAINNET_URL: MAINNET });
  A.equal(r.status, 2, `must be a prerequisite failure, never 3\n${r.stdout}\n${r.stderr}`);
  A.match(r.stderr, /no block selected for any chain that ran \(aztec-testnet aztec\)/);
  A.equal(r.selects.length, 2);
  A.deepEqual(r.replays, []);
  A.deepEqual(r.asserts, []);
});

await arm('6. the default selection is the history mode; INTRA_BLOCK_SELECT=window keeps the window', async () => {
  const sel = file('t6.sel', '11\n');
  const def = run({ AZTEC_TESTNET_URL: TESTNET, FAKE_SELECT_TESTNET: sel });
  A.match(def.selects[0], /--min-txs 2 --limit 200 --spread 200 --max-scan 100$/);
  A.equal(readFileSync(join(def.out, 'aztec-testnet.blocks.source'), 'utf8'),
    'history --min-txs 2 --limit 200 --spread 200 --max-scan 100\n');
  const tuned = run({ AZTEC_TESTNET_URL: TESTNET, FAKE_SELECT_TESTNET: sel, INTRA_BLOCK_LIMIT: '5',
    INTRA_BLOCK_SPREAD: '40', INTRA_BLOCK_MAX_SCAN: '25', INTRA_BLOCK_MIN_TXS: '3' });
  A.match(tuned.selects[0], /--min-txs 3 --limit 5 --spread 40 --max-scan 25$/);
  const win = run({ AZTEC_TESTNET_URL: TESTNET, FAKE_SELECT_TESTNET: sel, INTRA_BLOCK_SELECT: 'window' });
  A.doesNotMatch(win.selects[0], /--spread|--max-scan/);
  const nonsense = run({ AZTEC_TESTNET_URL: TESTNET, INTRA_BLOCK_SELECT: 'everything', INTRA_BLOCK_MAX_SCAN: '0' });
  A.equal(nonsense.status, 2);
  A.match(nonsense.stderr, /INTRA_BLOCK_SELECT=everything is neither history nor window/);
  A.match(nonsense.stderr, /INTRA_BLOCK_MAX_SCAN=0 is not a positive whole number/);
});

await arm('7. a resumed run reuses the frozen list and does not select again', async () => {
  const out = join(scratch, 'out-resume');
  const first = run({ AZTEC_TESTNET_URL: TESTNET, FAKE_SELECT_TESTNET: file('t7.sel', '42\n') }, { out });
  A.equal(first.selects.length, 1);
  A.ok(existsSync(join(out, 'aztec-testnet.blocks')));
  const again = run({ AZTEC_TESTNET_URL: TESTNET, FAKE_SELECT_TESTNET: file('t7b.sel', '43\n') }, { out });
  A.deepEqual(again.selects, [], 'the frozen list is the sample');
  A.deepEqual(again.replays, [], 'every report is complete, so nothing runs again');
  A.equal(again.status, 3);
});

done();
