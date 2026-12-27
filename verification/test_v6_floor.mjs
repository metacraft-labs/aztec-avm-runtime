#!/usr/bin/env node
// THE v6 FLOOR, offline: the working tree's replay (@aztec-labs/* 6.x) over recordings of the
// CURRENT chains, which the v5 floors (pinned v5 runtime, lib_historical_replay.sh) cannot cover.
//
//   V1. a testnet recording (testnet_l1_to_l2_claim_tx, node 6.2.0) replays in a fresh CLI process,
//       every published effect matching, every state answer proven (witness_proof.ts);
//   V2. a mainnet recording (mainnet_l1_to_l2_message_root_tx, node 6.2.0) the same;
//   V3. every v5 recording in replay/fixtures (node 5.x) is REFUSED BY NAME when loaded
//       (FixtureFromAnotherProtocol), before any answer is decoded; the floor is red if one is
//       accepted or dies decoding instead;
//   V4. the pin agrees three ways: the module's literals, pins.json live_chain.protocol_version_v6,
//       and this install's own producers (protocolContractsHash, getVKTreeRoot());
//   V5. a node whose headers differ from the pin REFUSES NO CALL (the follower goes on), its
//       difference is reported (probeProtocolVersion: status differs, the field named, one log
//       line), and the floor's strict check (assertProtocolVersion) refuses it by name;
//       CONTROL: the same node with the pinned headers reports `match`;
//   V6. the CLI LIVE against such a node (a local server answering the mainnet recording's calls
//       with another protocol contracts hash) goes on to its verdict, every effect matching, and
//       states the difference three ways: the alert line on stderr, the --json report, and a
//       capture's provenance (keyed by header name, as the player reads them).
// `--mutate`: with the load-time protocol check removed, V3 must fail.
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { cpSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const mutate = process.argv.includes('--mutate');
const name = 'test_v6_floor' + (mutate ? ' --mutate' : '');
const modulePath = process.env.AVM_WASM_PATH;
if (!modulePath) { console.error(`${name}: cannot run: AVM_WASM_PATH is unset`); process.exit(2); }

const V6 = { V1: 'replay/fixtures/testnet_l1_to_l2_claim_tx.json', V2: 'replay/fixtures/mainnet_l1_to_l2_message_root_tx.json' };
const fixtures = readdirSync(join(root, 'replay/fixtures')).filter((f) => f.endsWith('.json'));
const recordingOf = (f) => { try { const o = JSON.parse(readFileSync(join(root, 'replay/fixtures', f), 'utf8')); return o?.provenance?.nodeVersion ? o : undefined; } catch { return undefined; } };
const V5 = fixtures.filter((f) => /^5\./.test(recordingOf(f)?.provenance.nodeVersion ?? ''));

let failed = 0;
const line = (ok, label, detail) => { if (!ok) failed += 1; console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${label}  [${detail}]`); };

function cli(tool, fixture) {
  const r = spawnSync(process.execPath, ['--experimental-wasm-exnref', tool, '--fixture', join(root, fixture), '--module', modulePath, '--json'],
    { cwd: root, encoding: 'utf8', maxBuffer: 256 << 20, timeout: 900_000 });
  let report = null;
  try { report = JSON.parse(r.stdout); } catch { /* reported by the caller */ }
  return { status: r.status, report, stderr: r.stderr };
}

function copyWithoutProtocolCheck() {
  const tools = join(root, 'replay/.mutant-v6floor-tools');
  rmSync(tools, { recursive: true, force: true });
  cpSync(join(root, 'replay/tools'), tools, { recursive: true });
  const p = join(tools, 'settled_fixture.ts');
  const from = '  if (runtime !== undefined) {\n    const nodeVersion';
  const text = readFileSync(p, 'utf8');
  if (text.split(from).length !== 2) throw new Error('mutation: its text is not exactly once');
  writeFileSync(p, text.replace(from, '  if (false) {\n    const nodeVersion'));
  return { tool: join(tools, 'replay_settled_transaction.mjs'), cleanup: () => rmSync(tools, { recursive: true, force: true }) };
}

function v3(tool) {
  if (V5.length === 0) { line(false, 'V3: the v5 recordings exist to be refused', 'none found: the census is wrong'); return; }
  for (const f of V5) {
    const r = cli(tool, `replay/fixtures/${f}`);
    const named = /kind: 'replay-fixture-another-protocol'/.test(r.stderr) && /node 5\.\d+\.\d+/.test(r.stderr);
    const decoded = /BlockHeader\.fromBuffer|field modulus|tree leaf index/.test(r.stderr);
    line(r.status !== 0 && named && !decoded, `V3: v5 recording ${f} is refused by name, nothing decoded`,
      `exit ${r.status}${named ? ', FixtureFromAnotherProtocol' : ''}${decoded ? ', DIED DECODING' : ''}`);
  }
}

if (mutate) {
  const copy = copyWithoutProtocolCheck();
  try {
    // Each v5 arm must FAIL under the mutant: count them, and pass only if all failed.
    let killed = 0;
    for (const f of V5) {
      const r = cli(copy.tool, `replay/fixtures/${f}`);
      if (!/kind: 'replay-fixture-another-protocol'/.test(r.stderr)) killed += 1;
    }
    line(V5.length > 0 && killed === V5.length, 'no-protocol-check: every V3 arm fails', `${killed}/${V5.length} killed`);
  } finally { copy.cleanup(); }
} else {
  const tool = join(root, 'replay/tools/replay_settled_transaction.mjs');
  for (const [arm, f] of Object.entries(V6)) {
    const r = cli(tool, f);
    const v = r.report?.verdict;
    const nodeVersion = JSON.parse(readFileSync(join(root, f), 'utf8')).provenance.nodeVersion;
    line(r.status === 0 && v?.reproduced === true && v?.mismatched === 0 && v?.matched > 0 && /^6\./.test(nodeVersion),
      `${arm}: ${f.split('/').pop()} (node ${nodeVersion}) replays, every effect matching`,
      `exit ${r.status}, matched ${v?.matched}, mismatched ${v?.mismatched}`);
  }
  v3(tool);

  // ---- V4: the pin, three ways ----
  const req = createRequire(join(root, 'replay/package.json'));
  const imp = (m) => import(pathToFileURL(req.resolve(m)).href);
  const pin = (await import(pathToFileURL(join(root, 'replay/src/pinned_protocol_version.ts')).href)).PINNED_PROTOCOL_VERSION;
  const pins = JSON.parse(readFileSync(join(root, 'pins.json'), 'utf8')).live_chain.protocol_version_v6;
  const { protocolContractsHash } = await imp('@aztec-labs/protocol-contracts');
  const { getVKTreeRoot } = await imp('@aztec-labs/noir-protocol-circuits-types/vk-tree');
  const derived = { l2ProtocolContractsHash: protocolContractsHash.toString(), l2CircuitsVkTreeRoot: (await getVKTreeRoot()).toString() };
  for (const field of ['l2ProtocolContractsHash', 'l2CircuitsVkTreeRoot']) {
    line(pin[field] === pins[field] && pins[field] === derived[field],
      `V4: ${field}: module = pins.json protocol_version_v6 = this install's producer`,
      `${pin[field]} / ${pins[field]} / ${derived[field]}`);
  }

  // ---- V5: a differing node refuses nothing, is reported, and the strict check refuses it ----
  const nc = await import(pathToFileURL(join(root, 'replay/src/node_client.ts')).href);
  const other = '0x' + '11'.repeat(32);
  // A real node's answer (the mainnet recording's), so the client's schema reads it as it reads any.
  const NODE_INFO = JSON.parse(readFileSync(join(root, V6.V2), 'utf8')).calls.find((c) => c.method.endsWith('getNodeInfo')).result;
  const fakeNode = (headers) => async (_url, init) => {
    const body = JSON.parse(init?.body ?? (typeof _url === 'object' ? '{}' : '{}'));
    const one = (req1) => ({ jsonrpc: '2.0', id: req1.id, result: String(req1.method).endsWith('getNodeInfo') ? NODE_INFO : 7 });
    const out = Array.isArray(body) ? body.map(one) : one(body);
    return new Response(JSON.stringify(out), { status: 200, headers: { 'content-type': 'application/json', ...headers } });
  };
  const differing = { 'x-aztec-l2protocolcontractshash': other, 'x-aztec-l2circuitsvktreeroot': pin.l2CircuitsVkTreeRoot };
  const report = await nc.probeProtocolVersion('fake://differs', fakeNode(differing));
  line(report.status === 'differs' && report.differing.join() === 'l2ProtocolContractsHash'
    && /^replay-protocol-version status=differs /.test(nc.protocolVersionLine(report)),
    'V5: a node with another protocol contracts hash is reported, the field named, one log line', nc.protocolVersionLine(report).slice(0, 120));
  const matching = { 'x-aztec-l2protocolcontractshash': pin.l2ProtocolContractsHash, 'x-aztec-l2circuitsvktreeroot': pin.l2CircuitsVkTreeRoot };
  const control = await nc.probeProtocolVersion('fake://matches', fakeNode(matching));
  line(control.status === 'match' && control.differing.length === 0, 'V5 (control): the pinned headers report match', control.status);
  // The client over upstream's own transport: the call is answered, not refused.
  const upstreamFetch = (headers) => async (host, body) => {
    const res = await fakeNode(headers)(host, { body: JSON.stringify(body) });
    return { response: await res.json(), headers: res.headers };
  };
  const client = nc.createReplayNodeClient({ url: 'http://fake.invalid', fetchImpl: upstreamFetch(differing) });
  let answered; let refusedPerCall;
  try { answered = await client.getBlockNumber(); } catch (e) { refusedPerCall = e; }
  line(answered === 7 && refusedPerCall === undefined, 'V5: the follower\'s calls to that node are answered, not refused',
    refusedPerCall === undefined ? `answered ${answered}` : `refused: ${refusedPerCall.name}`);
  let strict;
  try { await client.assertProtocolVersion(); } catch (e) { strict = e; }
  line(strict?.kind === 'replay-protocol-version-mismatch' && strict.field === 'l2ProtocolContractsHash',
    'V5: the floor\'s strict check refuses it by name, naming the field', strict === undefined ? 'not refused' : `${strict.name} ${strict.field} ${String(strict.message).slice(0, 300)}`);
}
if (!mutate) {
  // ---- V6: the CLI live against a node of another protocol contracts hash ----
  const { fixtureCallKey } = await import(pathToFileURL(join(root, 'replay/tools/settled_fixture.ts')).href);
  const pin = (await import(pathToFileURL(join(root, 'replay/src/pinned_protocol_version.ts')).href)).PINNED_PROTOCOL_VERSION;
  const rec = JSON.parse(readFileSync(join(root, V6.V2), 'utf8'));
  const answers = new Map(rec.calls.map((c) => [fixtureCallKey(c.method, c.params), c.result]));
  const otherHash = '0x' + '33'.repeat(32);
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      const body = JSON.parse(raw);
      const one = (q) => (answers.has(fixtureCallKey(q.method, q.params))
        ? { jsonrpc: '2.0', id: q.id, result: answers.get(fixtureCallKey(q.method, q.params)) }
        : { jsonrpc: '2.0', id: q.id, error: { code: -32601, message: `not in the recording: ${q.method}` } });
      res.writeHead(200, { 'content-type': 'application/json',
        'x-aztec-l2protocolcontractshash': otherHash, 'x-aztec-l2circuitsvktreeroot': pin.l2CircuitsVkTreeRoot });
      res.end(JSON.stringify(Array.isArray(body) ? body.map(one) : one(body)));
    });
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const url = `http://127.0.0.1:${server.address().port}`;
  const dir = mkdtempSync(join(tmpdir(), 'v6-floor-'));
  const capture = join(dir, 'capture.json');
  const run = await new Promise((ok) => {
    const child = spawn(process.execPath, ['--experimental-wasm-exnref', join(root, 'replay/tools/replay_settled_transaction.mjs'),
      '--url', url, '--tx', rec.provenance.txHash, '--module', modulePath, '--json', '--capture', capture], { cwd: root });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (status) => ok({ status, stdout, stderr }));
  });
  server.close();
  let report = null; try { report = JSON.parse(run.stdout); } catch { /* below */ }
  let prov = null; try { prov = JSON.parse(readFileSync(capture, 'utf8')).provenance.versionHeaders; } catch { /* below */ }
  rmSync(dir, { recursive: true, force: true });
  const alert = /^replay-protocol-version status=differs .*l2ProtocolContractsHash=0x3{64}\(pinned 0x0f54/m.test(run.stderr);
  line(run.status === 0 && report?.verdict?.reproduced === true && report?.verdict?.mismatched === 0,
    'V6: the CLI live against a node of another protocol goes on, every effect matching',
    `exit ${run.status}, matched ${report?.verdict?.matched}${run.status !== 0 ? `, said: ${run.stderr.slice(-200).replace(/\s+/g, ' ')}` : ''}`);
  line(alert, 'V6: …and states it in one alert line on stderr', alert ? 'status=differs' : 'no line');
  line(report?.protocolVersion?.status === 'differs' && report.protocolVersion.differing.join() === 'l2ProtocolContractsHash',
    'V6: …in the --json report', String(report?.protocolVersion?.status));
  line(prov?.protocolVersion?.status === 'differs' && prov?.onSingleObjectPost?.['x-aztec-l2protocolcontractshash'] === otherHash,
    'V6: …and in the capture\'s provenance, keyed by header name', JSON.stringify(prov?.onSingleObjectPost ?? null).slice(0, 80));
}
console.log(`${name}: ${failed === 0 ? 'PASS' : `FAIL (${failed})`}`);
process.exit(failed === 0 ? 0 : 1);
