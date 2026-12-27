// runtime_libs.ts: which release of upstream's libraries this replay runs.
//
// A recording is replayed with the libraries' own schemas: a v6 install cannot decode what a
// node-5.2.0 chain served (v6's `BlockHeader` reads four bytes fewer than v5's; DRIFT.md D36). The
// replay tool compares a recording's `provenance.nodeVersion` with this before decoding anything
// (`loadSettledFixture`'s `runtimeLibsVersion`), so such a recording is refused by name instead of
// dying halfway through a header.

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const STDLIB_PACKAGE = '@aztec-labs/stdlib';

/** The installed `@aztec-labs/stdlib` version, e.g. `6.0.0`. */
export function installedAztecLibsVersion(): string {
  // The package exports neither a main entry nor `./package.json`: resolve one of its subpaths (an
  // ESM `import` condition) and walk up to the directory whose package.json names it.
  const entry = fileURLToPath(import.meta.resolve(`${STDLIB_PACKAGE}/hash`));
  let dir = dirname(entry);
  for (;;) {
    const candidate = join(dir, 'package.json');
    if (existsSync(candidate)) {
      const pkg = JSON.parse(readFileSync(candidate, 'utf8')) as { name?: string; version?: string };
      if (pkg.name === STDLIB_PACKAGE && typeof pkg.version === 'string') return pkg.version;
    }
    const up = dirname(dir);
    if (up === dir) throw new Error(`no package.json naming ${STDLIB_PACKAGE} above ${entry}`);
    dir = up;
  }
}
