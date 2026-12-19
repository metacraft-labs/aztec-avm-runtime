// runtime_identity.mjs — WHICH REVISION OF THIS RUNTIME PRODUCED A RESOLUTION.
//
// A binding, a pin and an admission are this runtime's decisions, and a consumer that keeps them
// (a capture's report, a resolution sidecar) has to name the runtime that made them by its exact
// commit (SEC-962). `runtimeIdentity()` answers that, from the first source that has it:
//
//   1. `AZTEC_AVM_RUNTIME_COMMIT`, a full 40-hex commit set by whoever packaged this tree. A Nix
//      package of the runtime is a store path with no `.git`, so the packager, which knows the
//      flake input's `rev`, is the only one that can say it. A value that is not a full commit is
//      refused (`commit: null`) rather than passed on. `dirty` is then `null`, UNKNOWN: a stated
//      commit says nothing about whether the tree it names was edited, and nothing here measures it.
//   2. `git rev-parse HEAD` in this checkout (only when git's top level IS this runtime's root), with `dirty: true` when `git status --porcelain`
//      reports any change: a dirty tree is that commit PLUS edits, and says so.
//   3. Neither: `commit: null`, `source: 'unknown'`. Never a guess.

import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const FULL_COMMIT = /^[0-9a-f]{40}$/;

/** `{ commit, dirty, source }` for this runtime; see the header. */
export function runtimeIdentity({ env = process.env, root = ROOT } = {}) {
  const stated = env.AZTEC_AVM_RUNTIME_COMMIT;
  if (stated !== undefined && stated !== '') {
    return FULL_COMMIT.test(stated)
      ? { commit: stated, dirty: null, source: 'AZTEC_AVM_RUNTIME_COMMIT' }
      : { commit: null, dirty: null, source: 'AZTEC_AVM_RUNTIME_COMMIT (refused: not a full commit)' };
  }
  try {
    const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    // The checkout must BE this runtime's root: a tree with no `.git` of its own that sits inside
    // some other repository would otherwise answer with that repository's commit.
    if (realpathSync(git('rev-parse', '--show-toplevel')) !== realpathSync(root)) {
      return { commit: null, dirty: null, source: 'unknown' };
    }
    const commit = git('rev-parse', 'HEAD');
    if (!FULL_COMMIT.test(commit)) return { commit: null, dirty: null, source: 'unknown' };
    return { commit, dirty: git('status', '--porcelain') !== '', source: 'git' };
  } catch {
    return { commit: null, dirty: null, source: 'unknown' };
  }
}
