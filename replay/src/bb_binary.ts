// bb_binary.ts — the replay refuses a native `bb` that is not its own bb.js's.
//
// WHY THIS EXISTS. `@aztec-foundation/bb.js` reads `$BB_BINARY_PATH` before it looks for the
// `bb` it ships (`findBbBinary()` in dest/node/bb_backends/node/platform.js), and from then on it
// hands every native operation to that executable — point decompression included, which
// `Tx.fromBuffer` runs on every transaction body. A `bb` built for ANOTHER bb.js version speaks
// another proof encoding, and the failure it produces does not look like a version problem:
//
//   proof_compression: BN254 point not on curve
//
// on every body, old and new, from every network. Measured 2026-12-19 on six testnet subject
// bodies (blocks 80,425-99,944), two testnet bodies at the tip and three mainnet bodies: with
// `BB_BINARY_PATH` naming a `bb` that reports 5.0.0-nightly.20260624, an npm-installed bb.js
// 6.0.0 or 6.2.0 failed all of them; with the variable unset the same trees decoded all of them
// exactly and hashed each to its own key. The dev shell exported exactly that `bb` (the diffsim's
// locked v5 oracle, nix/bb-native-runtime.nix) to every process in it, so a replay started from
// the shell refused every settled transaction it was asked for.
//
// WHAT COUNTS AS FOREIGN. A `bb` whose `--version` is not the version of the bb.js this replay
// imports. An unset or empty variable is not foreign: bb.js then uses the `bb` it ships, which is
// its own. A path that does not exist is not foreign either: bb.js finds no binary and falls back
// to its WASM backend, which is what verification/lib.sh's sentinel relies on. A `bb` that cannot
// report a version is refused, because nothing can show it is the right one.
//
// It is a REFUSAL BY NAME, not a correction: unsetting the variable here would silently replace
// an executable someone chose, and a check that passes because the replay quietly changed its
// backend is the failure lib.sh's receipt exists to prevent.

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

export const BB_JS_PACKAGE = '@aztec-foundation/bb.js';

export class ForeignBbBinary extends Error {
  readonly kind = 'replay-foreign-bb-binary' as const;
  readonly path: string;
  readonly bbJsVersion: string;
  readonly reported: string;

  constructor(path: string, bbJsVersion: string, reported: string) {
    super(
      `BB_BINARY_PATH=${path} names a bb that reports "${reported}", but this replay's `
        + `${BB_JS_PACKAGE} is ${bbJsVersion}. bb.js would hand its native operations to that `
        + `executable, and a bb built for another bb.js decodes no transaction body of this one `
        + `("proof_compression: BN254 point not on curve"). Unset BB_BINARY_PATH, so that bb.js `
        + `uses the bb it ships, or point it at a bb that reports ${bbJsVersion}. REFUSING rather `
        + `than replaying on a foreign backend.`,
    );
    this.name = 'ForeignBbBinary';
    this.path = path;
    this.bbJsVersion = bbJsVersion;
    this.reported = reported;
  }
}

/** The version of the bb.js this module resolves, read from that package's own package.json. */
export function installedBbJsVersion(): string {
  const require = createRequire(import.meta.url);
  // The package's `exports` do not list `./package.json`, so resolve its entry point and walk up
  // to the directory whose package.json names it.
  let dir = dirname(require.resolve(BB_JS_PACKAGE));
  for (;;) {
    const candidate = join(dir, 'package.json');
    if (existsSync(candidate)) {
      const pkg = JSON.parse(readFileSync(candidate, 'utf8')) as { name?: string; version?: string };
      if (pkg.name === BB_JS_PACKAGE && typeof pkg.version === 'string') return pkg.version;
    }
    const parent = dirname(dir);
    if (parent === dir) throw new Error(`cannot find ${BB_JS_PACKAGE}'s package.json above ${require.resolve(BB_JS_PACKAGE)}`);
    dir = parent;
  }
}

/** `<bb> --version`, trimmed. Throws when the executable does not run or exits non-zero. */
export function reportedBbVersion(path: string): string {
  return execFileSync(path, ['--version'], { timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] })
    .toString()
    .trim();
}

export type BbBinaryGuardOptions = {
  env?: NodeJS.ProcessEnv;
  bbJsVersion?: () => string;
  reportedVersion?: (path: string) => string;
};

/**
 * Throws `ForeignBbBinary` when `BB_BINARY_PATH` names an existing `bb` that is not this replay's
 * bb.js version. Call it before anything initialises bb.js.
 */
export function assertNoForeignBbBinary(options: BbBinaryGuardOptions = {}): void {
  const env = options.env ?? process.env;
  const path = env['BB_BINARY_PATH'];
  if (path === undefined || path === '' || !existsSync(path)) return;
  const want = (options.bbJsVersion ?? installedBbJsVersion)();
  let reported: string;
  try {
    reported = (options.reportedVersion ?? reportedBbVersion)(path);
  } catch (err) {
    reported = `(no version: ${err instanceof Error ? err.message.split('\n')[0] : String(err)})`;
  }
  if (reported !== want) throw new ForeignBbBinary(path, want, reported);
}
