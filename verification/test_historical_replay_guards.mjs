#!/usr/bin/env node
// test_historical_replay_guards — the node entry point of `test_historical_replay_guards.py`.
//
// The historical runtime's tool (`tools/historical_replay.py`) is Python, so its guards are tested
// in Python. This file runs that test and passes on its output and exit status unchanged, so the
// check is a node script like the others `verify-replay-working-tree` owns, and
// `verify_node_script_checks_are_gated` can hold the recipe to running it. The arms, and why there
// are no mocks, are in the .py file's header.
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const r = spawnSync('python3', [join(here, 'test_historical_replay_guards.py')], { stdio: 'inherit' });
if (r.error) {
  console.error(`test_historical_replay_guards: could not run python3: ${r.error.message}`);
  process.exit(2);
}
process.exit(r.status ?? 1);
