// _foreign_bb_probe.mjs <mode> <replay-root> — one probe for test_replay_refuses_a_foreign_bb.sh.
//
// It imports the replay's REAL modules from <replay-root> (the tree under test, or a mutated copy
// of it) and prints ONE line, `outcome=<what happened>`, so the shell test compares outcomes and
// never parses a stack. The environment, BB_BINARY_PATH above all, is the caller's: the shell
// starts each probe with exactly the variable the arm is about.
//
//   client    createReplayNodeClient({ url }). The guard runs at construction, before any request,
//             so a URL nothing listens on is enough: no network is involved in any mode.
//   crypto    initializeReplayCrypto(), the body decoder's bb.js start-up.
//   mislabel  fetchSettledTx through the body-store seam with a body labelled for ANOTHER
//             transaction, which the real verifier (txResultFromBody) refuses as `mismatched`.
//   transport the control for `mislabel`: the same client, but the transport itself rejects the
//             way `fetch` does when nothing answers. That must stay NodeUnreachable.
//
// THE ONE STAND-IN, JUSTIFIED. `mislabel` and `transport` hand the client an `inner` fetch, i.e.
// the transport below the body-store seam. In `mislabel` the seam answers getTxByHash itself, so
// `inner` must never be reached and throws if it is; in `transport` it rejects as a dead socket
// does. A real node cannot be made to do either on demand, and neither arm is about the node: they
// are about how this client NAMES a failure raised below it.

import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [mode, root] = process.argv.slice(2);
if (!mode || !root) {
  console.log('outcome=usage');
  process.exit(2);
}
const fromRoot = (rel) => import(pathToFileURL(join(root, rel)).href);
const pkg = (spec) => import(pathToFileURL(createRequire(join(root, 'package.json')).resolve(spec)).href);

const URL_NOBODY_ANSWERS = 'http://127.0.0.1:9';
const H = '0x24e7877eab4f059aa4afde68a09f954fb0da62e4190b493382f4c9f624ae4555';
const OTHER = '0x' + '11'.repeat(32);

const report = (err) => {
  const kind = err && typeof err === 'object' && typeof err.kind === 'string' ? err.kind : '-';
  console.log(`outcome=threw name=${err?.name ?? typeof err} kind=${kind}`);
};

try {
  if (mode === 'client') {
    const { createReplayNodeClient } = await fromRoot('src/node_client.ts');
    createReplayNodeClient({ url: URL_NOBODY_ANSWERS });
    console.log('outcome=constructed');
  } else if (mode === 'crypto') {
    const { initializeReplayCrypto } = await fromRoot('tools/body_store.mjs');
    await initializeReplayCrypto();
    console.log('outcome=initialized');
  } else if (mode === 'mislabel' || mode === 'transport') {
    const { createReplayNodeClient } = await fromRoot('src/node_client.ts');
    const { bodyStoreFetch, resolveBody } = await fromRoot('tools/body_store.mjs');
    const { TxHash } = await pkg('@aztec-labs/stdlib/tx');
    const inner = mode === 'mislabel'
      ? async () => { throw new Error('the transport was reached; the body-store seam should have answered'); }
      : async () => { throw new TypeError('fetch failed'); };
    // Another transaction's key in front: the verifier's first check refuses it, before any decode.
    const wrongBody = Buffer.concat([Buffer.from(OTHER.slice(2), 'hex'), Buffer.alloc(64)]);
    const fetchImpl = mode === 'mislabel'
      ? bodyStoreFetch(inner, (key) => resolveBody(key, async () => ({ status: 200, bytes: wrongBody }), { log: () => {} }))
      : inner;
    // `{}` opts out of the protocol-version check: no node is asked anything in either arm.
    const client = createReplayNodeClient({ url: URL_NOBODY_ANSWERS, expectedProtocolVersion: {}, fetchImpl });
    await client.fetchSettledTx(TxHash.fromString(H));
    console.log('outcome=fetched');
  } else {
    console.log('outcome=usage');
    process.exit(2);
  }
} catch (err) {
  report(err);
}
process.exit(0);
