/**
 * The node client's JSON-RPC transport, BOUNDED in time and size.
 *
 * Upstream's `defaultFetch` (`@aztec-labs/foundation/json-rpc/client`, `fetch.js`) posts with a
 * bare `fetch(host, { method, body, headers })`: no AbortSignal and no limit on the answer. So a
 * node that accepts the connection and never answers holds a replay for as long as the socket
 * lives, and its wall-clock budget is only checked between steps, after the call returns. This is
 * the same exchange with two bounds, the pattern `replay/tools/body_store.mjs` `boundedGet` uses
 * for the transaction file store:
 *
 *   * TIME: the whole exchange, headers and body, within `timeoutMs` (default 60 s, the runtime's
 *     artifact-fetch bound) through `AbortSignal.timeout`, which aborts the request itself;
 *   * SIZE: at most `maxBytes` of answer (default 64 MiB, far above any node answer the replay
 *     asks for, a block with its bodies included), checked against Content-Length and against the
 *     bytes as they stream.
 *
 * EVERYTHING ELSE IS UPSTREAM'S, so callers cannot tell the difference: the body is serialised with
 * upstream's `jsonStringify`; a non-JSON answer throws `statusText` or "Failed to parse body as
 * JSON"; a non-2xx answer throws `NoRetryError` when `noRetry` is set or the status is 4xx, and a
 * plain Error otherwise; and the result is `{ response, headers }`. A timeout or an oversize
 * answer throws an Error that says which, and `createReplayNodeClient`'s wrapper turns any
 * transport failure into `NodeUnreachable`, exactly as it does for upstream's errors.
 *
 * Browser-safe: `fetch`, `AbortSignal.timeout` and `ReadableStream` are standard.
 */
import { jsonStringify } from '@aztec-labs/foundation/json-rpc';
import type { defaultFetch } from '@aztec-labs/foundation/json-rpc/client';
import { NoRetryError } from '@aztec-labs/foundation/retry';

/** How long one JSON-RPC exchange with the node may take. */
export const NODE_RPC_TIMEOUT_MS = 60_000;
/** The largest JSON-RPC answer this client reads. */
export const NODE_RPC_MAX_BYTES = 64 * 1024 * 1024;

type JsonRpcFetch = typeof defaultFetch;

/** Make a bounded `JsonRpcFetch`. `fetchImpl` is the HTTP `fetch`, injectable for a check. */
export function boundedJsonRpcFetch({
  timeoutMs = NODE_RPC_TIMEOUT_MS,
  maxBytes = NODE_RPC_MAX_BYTES,
  fetchImpl = (input: string, init: RequestInit) => globalThis.fetch(input, init),
}: {
  timeoutMs?: number;
  maxBytes?: number;
  fetchImpl?: (input: string, init: RequestInit) => Promise<Response>;
} = {}): JsonRpcFetch {
  return async (host, body, extraHeaders = {}, noRetry = false, config = {}) => {
    const signal = AbortSignal.timeout(timeoutMs);
    let resp: Response;
    const credentials = (config as { credentials?: RequestCredentials }).credentials;
    try {
      resp = await fetchImpl(host, {
        method: 'POST',
        body: jsonStringify(body),
        headers: { 'content-type': 'application/json', ...extraHeaders },
        ...(credentials === undefined ? {} : { credentials }),
        signal,
      });
    } catch (err) {
      throw new Error(signal.aborted
        ? `the node at ${host} did not answer within ${timeoutMs} ms`
        : `Error fetching from host ${host}: ${err instanceof Error ? err.message : String(err)}`);
    }
    let text: string;
    try {
      text = await readBounded(resp, maxBytes, host);
    } catch (err) {
      throw new Error(signal.aborted
        ? `the node at ${host} did not finish answering within ${timeoutMs} ms`
        : err instanceof Error ? err.message : String(err));
    }
    let responseJson: { error?: { message?: string } } | undefined;
    try {
      responseJson = JSON.parse(text);
    } catch {
      if (!resp.ok) throw new Error(resp.statusText);
      throw new Error(`Failed to parse body as JSON: ${text}`);
    }
    if (!resp.ok) {
      const message = `Error ${resp.status} from server ${host}: `
        + `${responseJson?.error?.message ?? JSON.stringify(responseJson)}`;
      if (noRetry || (resp.status >= 400 && resp.status < 500)) throw new NoRetryError(message);
      throw new Error(message);
    }
    return { response: responseJson, headers: resp.headers } as Awaited<ReturnType<JsonRpcFetch>>;
  };
}

/** The answer's text, refusing past `maxBytes` (declared or read) without reading it whole. */
async function readBounded(resp: Response, maxBytes: number, host: string): Promise<string> {
  const declared = Number(resp.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    try { await resp.body?.cancel(); } catch { /* refused on the header alone */ }
    throw new Error(`the node at ${host} answered ${declared} bytes, over this client's limit of ${maxBytes}`);
  }
  if (resp.body === null) return '';
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      try { await reader.cancel(); } catch { /* already refusing */ }
      throw new Error(`the node at ${host} answered more than this client's limit of ${maxBytes} bytes`);
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) { all.set(c, at); at += c.length; }
  return new TextDecoder().decode(all);
}
