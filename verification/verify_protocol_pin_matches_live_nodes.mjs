#!/usr/bin/env node
// THE PIN AGAINST THE LIVE NETWORKS (network; part of the v6 floor, not of the offline one).
//
// One `aztec_getNodeInfo` per network, as a single-object POST (`probeProtocolVersion`: the dRPC
// proxies drop the x-aztec-* headers on upstream's batch POSTs), compared with
// replay/src/pinned_protocol_version.ts. RED when a network's protocol headers differ from the pin
// or cannot be read: the networks upgrade without notice, and this is where it must show. A
// replay itself refuses nothing on a difference (node_client.ts); this check is the alarm.
//
// NEGATIVE CONTROL, per network: the same probe against a pin with one value changed must report
// `differs` and name that field, so a probe that answers `match` to anything cannot pass.
// URLs: AZTEC_TESTNET_URL / AZTEC_MAINNET_URL, default the dRPC endpoints.
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const nc = await import(pathToFileURL(join(root, 'replay/src/node_client.ts')).href);
const { PINNED_PROTOCOL_VERSION } = await import(pathToFileURL(join(root, 'replay/src/pinned_protocol_version.ts')).href);
const NETWORKS = {
  'aztec-testnet': process.env.AZTEC_TESTNET_URL ?? 'https://aztec-testnet.drpc.org',
  'aztec-mainnet': process.env.AZTEC_MAINNET_URL ?? 'https://aztec-mainnet.drpc.org',
};

let failed = 0;
const line = (ok, label, detail) => { if (!ok) failed += 1; console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${label}  [${detail}]`); };

for (const [network, url] of Object.entries(NETWORKS)) {
  const r = await nc.probeProtocolVersion(url);
  console.log(`  -- ${nc.protocolVersionLine(r)}`);
  line(r.status === 'match', `${network}: the node's protocol headers equal the pin`, `${r.status}${r.differing.length ? `: ${r.differing.join(',')}` : ''}`);
  const wrong = { ...PINNED_PROTOCOL_VERSION, l2CircuitsVkTreeRoot: '0x' + '22'.repeat(32) };
  const control = await nc.probeProtocolVersion(url, fetch, wrong);
  line(control.status === 'differs' && control.differing.join() === 'l2CircuitsVkTreeRoot',
    `${network} (control): against a changed pin the same probe reports the difference`, control.status);
}
console.log(`verify_protocol_pin_matches_live_nodes: ${failed === 0 ? 'PASS' : `FAIL (${failed})`}`);
process.exit(failed === 0 ? 0 : 1);
