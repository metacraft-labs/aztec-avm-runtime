// body_store.mjs — the keyless TxFileStore join, shared by the two drivers that read below the
// finalized tip: `replay_settled_transaction.mjs --body-store` (one transaction) and
// `replay_block.mjs --body-store` (every transaction of a block). ONE code path, so a body the
// block driver accepts is a body the single-transaction driver would have accepted, and a body one
// of them refuses the other refuses under the same name.
//
// ---- HOW A TRANSACTION BELOW THE FINALIZED TIP IS STILL REPLAYABLE ------------------------------
//
// `getTxByHash` SERVES FROM THE MEMPOOL AND THE MEMPOOL DELETES AT THE FINALIZED TIP. That is
// `settled_transaction.ts`'s measured horizon, and it is the ONLY thing that stops a driver from
// being pointed at a historical transaction: every other call a replay makes — `getTxEffect`,
// `getBlockData`, `getContract`, `getContractClass`, `getPublicDataWitness`,
// `getNullifierMembershipWitness` — reads the ARCHIVE and prunes never.
//
// Aztec publishes the bodies its node-internal `TxFileStore` holds, keyless over HTTPS, one
// content-addressed `.bin` per transaction hash. So the horizon is closed by a JOIN and not by an
// archive node: the node supplies everything about the block, the store supplies the body.
//
// NOTHING HERE IS PASTED. The base URL is read from `txCollectionFileStoreUrls` in
// `AztecProtocol/networks`' `network_config.json`; the path segment beneath it is
// `aztec-<l1ChainId>-<rollupVersion>-<rollupAddress>`, DERIVED FROM THE NODE'S OWN `getNodeInfo`.
// A location computed from the deployment the hash came from cannot silently drift onto a
// different deployment, which a pasted constant can and would not announce.
//
// AND EVERY PAYLOAD IS VERIFIED BEFORE IT IS USED. `Tx.toBuffer()` serialises `txHash` first, so:
//
//   1. the leading 32 bytes must BE the key that was requested;
//   2. the payload must decode EXACTLY as one `Tx`, with no bytes left over after it;
//   3. `Tx.computeTxHash(tx)`, recomputed from the deserialised data by upstream's own function
//      (the hash upstream's `Tx.validateTxHash` checks a received transaction against), must be
//      that key as well; and
//   4. every calldata entry must hash to its declared hash, and every public call must resolve to
//      one (`verifyCalldataBinding`).
//
// A response that fails any of them is REFUSED BY NAME (`BodyStoreRefused`, kind
// `body-store-refused`, with the outcome `truncated` / `mismatched` / `trailing-bytes` /
// `hash-recomputation-failed` / `calldata-unbound` / `unavailable`) rather than replayed: a body
// that is not this transaction's would produce a confident wrong trace.
// `verify_body_store_payload_binding` holds the single-transaction driver to each of these
// outcomes, with bodies built by upstream's own `mockTx`.
//
// THE SHIM SITS UNDER `recordingFetch`, NOT OVER IT, in the single-transaction driver. The
// synthesised answer is therefore recorded into `--capture`'s fixture like any other, so a fixture
// captured this way plays back offline with no store and no network — and upstream's own zod
// validates the synthesised `Tx` on every playback, which is why it is serialised through
// `jsonStringify` rather than hand-built.

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

import { Barretenberg, BarretenbergSync } from '@aztec-foundation/bb.js';
import { assertNoForeignBbBinary } from '../src/bb_binary.ts';
import { jsonStringify } from '@aztec-labs/foundation/json-rpc';
import { BufferReader } from '@aztec-labs/foundation/serialize';
import { computeCalldataHash } from '@aztec-labs/stdlib/hash';
import { Tx } from '@aztec-labs/stdlib/tx';

export const NETWORK_CONFIG_URL =
  'https://raw.githubusercontent.com/AztecProtocol/networks/main/network_config.json';

export class BodyStoreRefused extends Error {
  constructor(outcome, reason) {
    super(`body store: ${outcome} — ${reason}`);
    this.name = 'BodyStoreRefused';
    this.kind = 'body-store-refused';
    this.outcome = outcome;
  }
}

/**
 * Which published network a node belongs to, FROM THE NODE'S OWN ANSWER.
 *
 * This used to be `url.includes('testnet') ? 'testnet' : 'mainnet'` — the store
 * base guessed from the spelling of the RPC URL while the store PATH beside it
 * was already derived from `getNodeInfo`. Two answers to one question, and only
 * one of them asked the node.
 *
 * It is wrong for every URL that does not happen to contain the word. Measured
 * against a node serving the RETIRED testnet rollup from a published snapshot
 * at `http://127.0.0.1:8099`:
 *
 *   replay: body store https://aztec-labs-snapshots.com/MAINNET/txs/
 *                      aztec-11155111-1821665230-0xd73a91…/txs/
 *
 * — the mainnet base joined to a Sepolia path, which 404s on every body, and
 * then reports `SettledTransactionNotFound`, which reads as "the chain does not
 * have this transaction" rather than "this tool looked in the wrong place".
 *
 * `l1ChainId` is the fact. 1 is Ethereum and 11155111 is Sepolia, and the
 * published config is keyed by the names below. AN UNKNOWN CHAIN ID IS REFUSED
 * rather than defaulted: defaulting is what produced the wrong answer above,
 * and a third network would inherit it silently.
 */
export const NETWORK_BY_L1_CHAIN_ID = { 1: 'mainnet', 11155111: 'testnet' };

export function networkFor(nodeInfo) {
  const id = Number(nodeInfo?.l1ChainId);
  const network = NETWORK_BY_L1_CHAIN_ID[id];
  if (!network) {
    throw new BodyStoreRefused('unavailable',
      `the node reports l1ChainId ${nodeInfo?.l1ChainId}, which this tool has no published `
      + `network name for (it knows ${Object.entries(NETWORK_BY_L1_CHAIN_ID)
          .map(([k, v]) => `${k}=${v}`).join(', ')}). Pass --body-store <base> explicitly. `
      + 'Guessing would send every body request to another network\'s store, which answers 404 '
      + 'and reads as a missing transaction.');
  }
  return network;
}

/**
 * `aztec-mainnet` / `aztec-testnet`, from the node rather than from the URL.
 *
 * The two call sites this replaces both sat beside the fact they were guessing:
 * the capture provenance wrote `chain: url.includes('testnet') ? …` on the line
 * ABOVE `l1ChainId: nodeInfo.l1ChainId`. A local node, a proxy, or any host
 * without the word "testnet" in it was labelled `aztec-mainnet`, and that label
 * is what the artifact resolver uses to pick an explorer.
 */
export function chainNameFor(nodeInfo) {
  return `aztec-${networkFor(nodeInfo)}`;
}

/** `aztec-<l1ChainId>-<rollupVersion>-<rollupAddress>`, from the node's own answer. */
export function storePathFor(nodeInfo) {
  return `aztec-${nodeInfo.l1ChainId}-${nodeInfo.rollupVersion}-`
    + `${nodeInfo.l1ContractAddresses.rollupAddress.toString()}`;
}

// `globalThis.fetch` is read AT CALL TIME, not captured at import: an offline check installs a
// network-denying `fetch` before the driver runs, and a captured reference would bypass it.
const liveFetch = (...args) => globalThis.fetch(...args);

/** How long one store GET (or the network-config GET) may take, headers and body together. The
 *  same bound the runtime puts on an artifact fetch (`artifact_providers.ts`). A store that stops
 *  answering is a fact about the run (`unavailable`), not a reason to hold the replay. */
export const BODY_FETCH_TIMEOUT_MS = 60_000;
/** The largest body this tool reads. A transaction body is its proof plus its public data, so it
 *  is kilobytes to low megabytes; 32 MiB is far above any real one and far below what would hurt
 *  the host. A larger answer is refused as `oversize` and is never buffered whole. */
export const MAX_BODY_BYTES = 32 * 1024 * 1024;
/** The largest network-config document this tool reads; the published one is a few kilobytes. */
export const MAX_CONFIG_BYTES = 1024 * 1024;

/**
 * One bounded GET: `{ status, bytes }`. The whole exchange is bounded in time (`timeoutMs`, via
 * an AbortSignal handed to `fetchImpl`) and the body in size (`maxBytes`, checked against
 * Content-Length when the server sends one and against the bytes actually read either way), so a
 * slow or hostile server can neither hold the run nor fill its memory. A non-2xx answer's body is
 * not read. Throws `BodyStoreRefused` ('unavailable' for a timeout or transport failure,
 * 'oversize' for too large an answer).
 */
export async function boundedGet(url, { fetchImpl = liveFetch, timeoutMs = BODY_FETCH_TIMEOUT_MS,
  maxBytes = MAX_BODY_BYTES, what = 'body' } = {}) {
  const signal = AbortSignal.timeout(timeoutMs);
  let res;
  try {
    res = await fetchImpl(url, { signal });
  } catch (err) {
    throw new BodyStoreRefused('unavailable', signal.aborted
      ? `the ${what} GET for ${url} did not answer within ${timeoutMs} ms`
      : `the ${what} GET for ${url} failed before any answer: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!res.ok) {
    try { await res.body?.cancel(); } catch { /* the status is the answer */ }
    return { status: res.status, bytes: Buffer.alloc(0) };
  }
  const declared = Number(res.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    try { await res.body?.cancel(); } catch { /* refused on the header alone */ }
    throw new BodyStoreRefused('oversize',
      `the ${what} at ${url} declares ${declared} bytes, over this tool's limit of ${maxBytes}`);
  }
  const chunks = [];
  let total = 0;
  try {
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch { /* already refusing */ }
          throw new BodyStoreRefused('oversize',
            `the ${what} at ${url} ran past this tool's limit of ${maxBytes} bytes`);
        }
        chunks.push(Buffer.from(value));
      }
    } else {
      const whole = Buffer.from(await res.arrayBuffer());
      if (whole.length > maxBytes) {
        throw new BodyStoreRefused('oversize',
          `the ${what} at ${url} is ${whole.length} bytes, over this tool's limit of ${maxBytes}`);
      }
      chunks.push(whole);
      total = whole.length;
    }
  } catch (err) {
    if (err instanceof BodyStoreRefused) throw err;
    throw new BodyStoreRefused('unavailable', signal.aborted
      ? `the ${what} at ${url} did not finish arriving within ${timeoutMs} ms`
      : `reading the ${what} at ${url} failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  return { status: res.status, bytes: Buffer.concat(chunks, total) };
}

/** The store base for a network, out of the published config. Never a constant. */
export async function storeBaseFor(network, { fetchImpl = liveFetch } = {}) {
  const res = await boundedGet(NETWORK_CONFIG_URL, { fetchImpl, maxBytes: MAX_CONFIG_BYTES,
    what: 'network config' });
  if (res.status !== 200) {
    throw new BodyStoreRefused('unavailable',
      `${NETWORK_CONFIG_URL} answered HTTP ${res.status}, so the store location is not known. `
      + 'This tool will not invent one.');
  }
  let config;
  try {
    config = JSON.parse(res.bytes.toString('utf8'));
  } catch (err) {
    throw new BodyStoreRefused('unavailable',
      `${NETWORK_CONFIG_URL} is not JSON (${err instanceof Error ? err.message : String(err)}), so `
      + 'the store location is not known.');
  }
  const bases = config?.[network]?.txCollectionFileStoreUrls;
  if (!Array.isArray(bases) || bases.length === 0) {
    throw new BodyStoreRefused('unavailable',
      `the published network config declares no txCollectionFileStoreUrls for "${network}".`);
  }
  // The two-independent-sources rule is UNMET here and is recorded as unmet rather than relaxed.
  return { base: bases[0], sources: bases.length };
}

export async function initializeReplayCrypto() {
  // A foreign native `bb` decodes no body of this bb.js (../src/bb_binary.ts). Refused by name
  // here, before either singleton is created, rather than as a "point not on curve" per body.
  assertNoForeignBbBinary();
  // Tx parsing decompresses points synchronously; transaction hashing uses the
  // async singleton. Neither operation proves or verifies a proof, so the
  // upstream hash-only option avoids fetching an unused proving CRS when the
  // native backend is unavailable and Barretenberg falls back to WASM.
  await BarretenbergSync.initSingleton();
  await Barretenberg.initSingleton({ skipSrsInit: true });
}

/**
 * Turn a body's bytes into the `getTxByHash` RESULT the client expects, verified first.
 *
 * Returns the JSON upstream's `Tx.schema` parses — produced by `jsonStringify(tx)` so that the
 * synthesised answer is byte-for-byte the shape the node would have sent.
 */
export async function txResultFromBody(txHash, bytes) {
  const want = txHash.toLowerCase();
  if (bytes.length < 32) {
    throw new BodyStoreRefused('truncated',
      `${bytes.length} bytes cannot carry the 32-byte key a body serialises first.`);
  }
  const saw = `0x${Buffer.from(bytes.subarray(0, 32)).toString('hex')}`;
  if (saw !== want) {
    throw new BodyStoreRefused('mismatched',
      `the leading 32 bytes are ${saw}, not the requested ${want}. This is some other `
      + "transaction's body and replaying it would produce a confident wrong trace.");
  }
  await initializeReplayCrypto();
  let tx;
  let left;
  let recomputed;
  try {
    // Decoded through a reader held here, so what `Tx.fromBuffer` did not consume can be counted.
    const reader = BufferReader.asReader(Buffer.from(bytes));
    tx = Tx.fromBuffer(reader);
    left = reader.remainingBytes();
    recomputed = (await Tx.computeTxHash(tx)).toString().toLowerCase();
  } catch (err) {
    // Bytes that do not even deserialise cannot be hashed, which is the same verdict as bytes
    // that hash to something else: they are not this transaction's body.
    throw new BodyStoreRefused('hash-recomputation-failed',
      `the payload is LABELLED ${want} but does not deserialise as a transaction `
      + `(${err instanceof Error ? err.message : String(err)}), so its hash cannot be recomputed.`);
  }
  if (left !== 0) {
    throw new BodyStoreRefused('trailing-bytes',
      `the payload decodes as a transaction with ${left} byte(s) left over after it; a body must `
      + 'decode exactly, with nothing after the transaction.');
  }
  if (recomputed !== want) {
    throw new BodyStoreRefused('hash-recomputation-failed',
      `the payload is LABELLED ${want} but its data hashes to ${recomputed}. The label is not `
      + 'the bytes, and only the recomputation can tell.');
  }
  await verifyCalldataBinding(tx, want);
  return JSON.parse(jsonStringify(tx));
}

/**
 * THE CALLDATA IS BOUND TO ITS DECLARED HASHES, AS A SEPARATE CHECK.
 *
 * `Tx.computeTxHash` hashes the kernel's public inputs (`tx.data`). The public calldata the AVM
 * executes travels beside them, in `publicFunctionCalldata`, as `HashedValues` entries that each
 * carry their own `hash`, and each public call request in `tx.data` names the calldata it runs by
 * `calldataHash` (upstream `Tx.getPublicCallRequestsWithCalldata` joins them by that hash).
 *
 * So, as upstream's node does before it accepts a transaction (the `Incorrect calldata for public
 * call` rule, `stdlib/src/tx/validator/error_texts.ts`): every entry's `hash` must be
 * `computeCalldataHash(values)` recomputed, and every call request must resolve to an entry, or
 * name the hash of empty calldata. Either failure refuses as `calldata-unbound`.
 */
async function verifyCalldataBinding(tx, want) {
  const known = new Set();
  for (const [i, entry] of tx.publicFunctionCalldata.entries()) {
    const recomputed = (await computeCalldataHash(entry.values)).toString().toLowerCase();
    const declared = entry.hash.toString().toLowerCase();
    if (recomputed !== declared) {
      throw new BodyStoreRefused('calldata-unbound',
        `calldata entry ${i} of ${want} declares hash ${declared} but its ${entry.values.length} `
        + `value(s) hash to ${recomputed}.`);
    }
    known.add(declared);
  }
  const empty = (await computeCalldataHash([])).toString().toLowerCase();
  for (const [i, call] of tx.getPublicCallRequestsWithCalldata().entries()) {
    const named = call.request.calldataHash.toString().toLowerCase();
    if (!known.has(named) && named !== empty) {
      throw new BodyStoreRefused('calldata-unbound',
        `public call ${i} of ${want} runs calldata ${named}, which no calldata entry of the body `
        + 'carries.');
    }
  }
}

/**
 * The store GET: `fetchBody(hash)` -> `{status, bytes}`.
 *
 * THE STORE LOCATION IS RESOLVED LAZILY, AND THAT IS THE POINT: it is derived from `getNodeInfo`,
 * which needs the client the caller is building with this very function. Resolving it on first
 * use is what makes the derivation possible at all without a second, unguarded wire path — the
 * `getNodeInfo` call goes through the caller's client and lands in a capture like any other.
 *
 * `bodyStore` is `auto` (base from the published network config) or an explicit base; `bodyFile`
 * serves every request from one file on disk. `calls` (`{gets, verified, outcomes}`) records every
 * GET; `calls.verified` is counted by `resolveBody`, AFTER a body passes verification, never on
 * the HTTP status (a 200 is an answer, not a verified body). `fetchImpl` is the HTTP GET, injectable so an offline check can stand a stub store in for
 * the published one.
 */
export function createBodyFetcher({
  getNodeInfo, bodyStore, bodyFile, calls, fetchImpl = liveFetch, log = console.error, prefix = 'replay',
}) {
  let storeLocation = null;
  return async (hash) => {
    if (bodyFile) {
      const bytes = await readFile(bodyFile);
      // THE FILE IS NAMED BY ITS CONTENT, NEVER BY ITS PATH. These outcomes go into the replay
      // report and from there into captured fixtures, which are committed to a public repository,
      // and a local path names the machine and the person it came from. The sha256 identifies the
      // body exactly; where it was read from is the operator's business.
      calls.outcomes.push({ hash, source: 'local-file', sha256: createHash('sha256').update(bytes).digest('hex'),
        outcome: 'local-file', bytes: bytes.length });
      return { status: 200, bytes };
    }
    if (storeLocation === null) {
      // ONE `getNodeInfo`, and BOTH halves of the location come out of it — the
      // base (via its l1ChainId) and the path. They used to come from different
      // sources, which is how a mainnet base was joined to a Sepolia path.
      const nodeInfo = await getNodeInfo();
      const resolved = bodyStore === 'auto'
        ? await storeBaseFor(networkFor(nodeInfo), { fetchImpl })
        : { base: bodyStore, sources: 1 };
      storeLocation = { ...resolved, path: storePathFor(nodeInfo) };
      log(`${prefix}: body store ${storeLocation.base}/${storeLocation.path}/txs/ `
        + `(${storeLocation.sources} published source(s)`
        + `${storeLocation.sources < 2 ? ', so the two-source rule is UNMET and recorded as unmet' : ''})`);
    }
    const target = `${storeLocation.base}/${storeLocation.path}/txs/${hash}.bin`;
    calls.gets += 1;
    let res;
    try {
      res = await boundedGet(target, { fetchImpl });
    } catch (err) {
      calls.outcomes.push({ hash, url: target, status: null,
        refused: err instanceof BodyStoreRefused ? err.outcome : 'unavailable' });
      throw err;
    }
    calls.outcomes.push({ hash, url: target, status: res.status, bytes: res.bytes.length });
    if (res.status === 200) log(`${prefix}: body store GET ${target} -> 200, ${res.bytes.length} bytes`);
    // `calls` rides along so `resolveBody` can count the body as verified once it IS.
    return { status: res.status, bytes: res.bytes, calls };
  };
}

/**
 * One body, fetched and verified: the `getTxByHash` result, or `undefined` when the store has no
 * object (404), which the caller passes through to the node so that the engine's own
 * `SettledTransactionNotFound` still names `getTxByHash` — "the store has a hole" and "this tool
 * broke" are different sentences. Any other status, and any body that fails verification, throws
 * `BodyStoreRefused`.
 */
export async function resolveBody(key, fetchBody, { log = console.error, prefix = 'replay' } = {}) {
  const { status, bytes, calls } = await fetchBody(key);
  if (status === 200) {
    const result = await txResultFromBody(key, bytes);
    // COUNTED HERE, AFTER `txResultFromBody` has bound the bytes to the hash: a body that fails
    // verification throws above and is never counted as verified.
    if (calls) calls.verified += 1;
    return result;
  }
  if (status === 404) {
    log(`${prefix}: body store has NO object for ${key} (404) — asking the node, `
      + 'which is expected to answer null below the finalized tip');
    return undefined;
  }
  throw new BodyStoreRefused('unavailable',
    `the store answered HTTP ${status} for ${key}. Nothing is known about whether it `
    + 'holds this body; this is a fact about the run, not about the corpus.');
}

/**
 * A `JsonRpcFetch` that answers `getTxByHash` from `answer(key)` and forwards everything else.
 *
 * `answer(key)` returns the `getTxByHash` result, or `undefined` to forward the request to the
 * node (`resolveBody` over a `createBodyFetcher` is the usual one).
 */
export function bodyStoreFetch(inner, answer) {
  return async (host, body, extraHeaders, noRetry, config) => {
    const isBatch = Array.isArray(body);
    const requests = isBatch ? body : body === undefined ? [] : [body];
    const served = new Map();
    const forward = [];
    for (const req of requests) {
      const method = typeof req?.method === 'string' ? req.method : '';
      // THE PARAM IS NOT A STRING YET. `fetchImpl` is handed the request as JS OBJECTS — upstream's
      // client serialises with `jsonStringify` inside `defaultFetch`, AFTER this seam — so
      // `params[0]` here is a live `TxHash`, not the `0x…` the wire carries. Reading it as a string
      // silently matches nothing, which is a shim that looks installed and intercepts nothing.
      const raw = Array.isArray(req?.params) ? req.params[0] : undefined;
      const asText = typeof raw === 'string' ? raw : raw == null ? '' : String(raw);
      const key = /^0x[0-9a-f]{64}$/i.test(asText) ? asText.toLowerCase() : undefined;
      if (/getTxByHash$/i.test(method) && key !== undefined) {
        const result = await answer(key);
        if (result !== undefined) {
          served.set(req.id, result);
          continue;
        }
      }
      forward.push(req);
    }
    if (served.size === 0) {
      return inner(host, body, extraHeaders, noRetry, config);
    }
    const collected = [];
    let headers = new Headers();
    if (forward.length > 0) {
      const answerFromNode = await inner(host, isBatch ? forward : forward[0], extraHeaders, noRetry,
        config);
      headers = answerFromNode.headers ?? headers;
      const rs = Array.isArray(answerFromNode.response)
        ? answerFromNode.response
        : answerFromNode.response === undefined ? [] : [answerFromNode.response];
      collected.push(...rs);
    }
    for (const [id, result] of served) {
      collected.push({ jsonrpc: '2.0', id, result });
    }
    const byId = new Map(collected.map(r => [r?.id, r]));
    const ordered = requests.map(r => byId.get(r?.id)).filter(r => r !== undefined);
    return { response: isBatch ? ordered : ordered[0], headers };
  };
}

/**
 * The block driver's prefetch: every body of a block, fetched and verified BEFORE the block pass,
 * so that a body the store refuses is a per-transaction refusal (`BodyStoreRefused`) the block pass
 * can record against its transaction. (A refusal thrown inside a `JsonRpcFetch` now keeps its own
 * name as well — node_client.ts no longer wraps it in `NodeUnreachable` — but it would still end
 * the whole block pass rather than one transaction.)
 *
 * Returns `served` (hash -> `getTxByHash` result, for `bodyStoreFetch`'s `answer`), `refused`
 * (hash -> the `BodyStoreRefused`), and `absent` (hashes the store answered 404 for; the node is
 * asked, and its null is the engine's own `SettledTransactionNotFound`).
 */
export async function prefetchBlockBodies(txHashes, fetchBody, options = {}) {
  const served = new Map();
  const refused = new Map();
  const absent = [];
  // A GET that throws (DNS, TLS, a reset) is a fact about the run for THIS body, named as
  // `unavailable`, not a reason to lose the whole block.
  const guarded = async (key) => {
    try { return await fetchBody(key); } catch (err) {
      if (err instanceof BodyStoreRefused) throw err;
      throw new BodyStoreRefused('unavailable',
        `the store GET for ${key} failed before any answer: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  for (const hash of txHashes) {
    const key = hash.toLowerCase();
    try {
      const result = await resolveBody(key, guarded, options);
      if (result === undefined) absent.push(key); else served.set(key, result);
    } catch (err) {
      // ONE BAD BODY IS ONE REFUSED TRANSACTION, NOT A LOST BLOCK. A body whose decode throws
      // something other than `BodyStoreRefused` (a field out of range, a malformed length) used to
      // propagate and end the prefetch, so every other transaction of the block went unreplayed
      // for one body's fault. It is refused for that transaction as `malformed`, with the error's
      // own name and message as the reason, and the block goes on. Nothing unverified is served:
      // the body is not in `served`.
      refused.set(key, err instanceof BodyStoreRefused ? err : new BodyStoreRefused('malformed',
        `the body for ${key} could not be decoded: `
        + `${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`));
    }
  }
  return { served, refused, absent };
}

/**
 * The block driver's store join: a client whose `getTxByHash` is answered from bodies PREFETCHED
 * and verified by `prefetch(hashes)`, and from the node for everything else.
 *
 * `makeClient(fetchImpl)` builds the client over the shim (`createReplayNodeClient({ url,
 * fetchImpl })` in the driver); `inner` is the node transport the shim forwards to. A body the
 * store answered 404 for is forwarded without a second GET. A hash nobody prefetched is resolved
 * live through the same `resolveBody`, so nothing reaches the AVM unverified even off the
 * prefetch path.
 */
export function createBlockBodyCache({ inner, makeClient, fetchBody, log = console.error, prefix = 'replay' }) {
  const served = new Map();
  const absent = new Set();
  const answer = async (key) => {
    if (served.has(key)) return served.get(key);
    if (absent.has(key)) return undefined;
    return resolveBody(key, fetchBody, { log, prefix });
  };
  const client = makeClient(bodyStoreFetch(inner, answer));
  return {
    client,
    async prefetch(hashes) {
      const result = await prefetchBlockBodies(hashes, fetchBody, { log, prefix });
      for (const [k, v] of result.served) served.set(k, v);
      for (const k of result.absent) absent.add(k);
      return result;
    },
  };
}
