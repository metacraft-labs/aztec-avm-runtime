// The node client's HTTP transport, and the bounded retry of TRANSIENT transport failures.
//
// WHY THIS EXISTS. A replay's hydration loop makes hundreds of node calls over several minutes, and
// a single transport failure among them used to end the replay as NodeUnreachable, discarding every
// round already done. MEASURED (blocktracer, aztec mainnet re-decide on aztec-avm-runtime 7022c3d4,
// gpu-server-002, 2026-12-19): 20 of 157 rows (13%) were lost this way, every one a connection reset
// ("read ECONNRESET", 19, or "other side closed", 1) 84–223 s into a long row, with no 429 or 5xx
// from the node. A JSON-RPC read is idempotent, so asking again is safe.
//
// WHAT IS RETRIED, AND WHAT IS NOT. Only a `TransportFailure` this module marked `transient`:
//   - no response at all: connection reset, socket closed, refused, DNS, the per-attempt timeout;
//   - the response body breaking off mid-read;
//   - HTTP 429 (rate limited) and 5xx (the server's own failure).
// Never retried, and so refused on the first occurrence exactly as before:
//   - any other HTTP status (a 4xx is a statement about the request, not a passing condition);
//   - a body that is not JSON on a 2xx;
//   - any error this module did not raise (a fixture's playback miss, an injected test failure), so
//     recorded-fixture behaviour does not change;
//   - every JSON-RPC ANSWER, error objects included: those come back in a 2xx body and are returned
//     to upstream's client untouched, so "not found" and "wrong protocol version" stay what they are.
// When the retries are spent, the last failure is thrown and the client reports NodeUnreachable,
// by name, as before.
//
// THE REQUEST IS UPSTREAM'S. `httpFetch` sends what `defaultFetch` sends (POST, `jsonStringify`,
// content-type, extra headers, credentials) and returns what it returns ({ response, headers }), so
// header capture and version checks downstream are unchanged. It differs only in that its failures
// are typed (`TransportFailure`, with the HTTP status when there was one) instead of message-only,
// because whether to retry is decided by type and status, never by matching a sentence.
import { jsonStringify } from '@aztec-labs/foundation/json-rpc';
import type { defaultFetch } from '@aztec-labs/foundation/json-rpc/client';

export type JsonRpcFetch = typeof defaultFetch;

export class TransportFailure extends Error {
  readonly kind = 'node-transport-failure' as const;
  readonly host: string;
  /** True when asking again can succeed: no response, a broken body, 429, or 5xx. */
  readonly transient: boolean;
  /** The HTTP status, when a response arrived. */
  readonly status: number | undefined;

  constructor(host: string, transient: boolean, status: number | undefined, message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'TransportFailure';
    this.host = host;
    this.transient = transient;
    this.status = status;
  }
}

/** 429 and every 5xx. */
export const isTransientStatus = (status: number): boolean => status === 429 || (status >= 500 && status <= 599);

function describe(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const cause = (err as { cause?: unknown }).cause;
  const code = cause && typeof cause === 'object' ? (cause as { code?: unknown }).code : undefined;
  return `${err.name}: ${err.message}${cause instanceof Error ? ` [cause: ${cause.message}${code ? ` ${String(code)}` : ''}]` : ''}`;
}

/** Upstream's request, with typed failures. `timeoutMs` bounds one attempt. */
export function httpFetch({ timeoutMs = 60_000 }: { timeoutMs?: number } = {}): JsonRpcFetch {
  return async (host, body, extraHeaders = {}, _noRetry = false, config = {}) => {
    let resp: Response;
    try {
      resp = await fetch(host, {
        method: 'POST',
        body: jsonStringify(body),
        headers: { 'content-type': 'application/json', ...extraHeaders },
        ...((config as { credentials?: RequestCredentials }).credentials === undefined
          ? {} : { credentials: (config as { credentials: RequestCredentials }).credentials }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new TransportFailure(host, true, undefined, `no response from ${host}: ${describe(err)}`, err);
    }
    let text: string;
    try {
      text = await resp.text();
    } catch (err) {
      throw new TransportFailure(host, true, resp.status, `the response from ${host} broke off: ${describe(err)}`, err);
    }
    let json: { error?: { message?: string } } | undefined;
    try {
      json = JSON.parse(text);
    } catch {
      if (!resp.ok) {
        throw new TransportFailure(host, isTransientStatus(resp.status), resp.status,
          `HTTP ${resp.status} ${resp.statusText} from ${host}`);
      }
      throw new TransportFailure(host, false, resp.status, `a ${resp.status} from ${host} whose body is not JSON`);
    }
    if (!resp.ok) {
      throw new TransportFailure(host, isTransientStatus(resp.status), resp.status,
        `HTTP ${resp.status} from ${host}: ${json?.error?.message ?? JSON.stringify(json)}`);
    }
    return { response: json, headers: resp.headers };
  };
}

export type TransientRetryPolicy = {
  /** Total tries, the first included. 1 means no retry. */
  readonly attempts: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  /** Injected by tests; defaults to a real timer. */
  readonly sleep?: (ms: number) => Promise<void>;
  /** One line per retry. Defaults to stderr: a retry is never silent. */
  readonly log?: (line: string) => void;
};

/** 6 tries, waiting 1, 2, 4, 8, 16 s between them: about half a minute before giving up. */
export const DEFAULT_TRANSIENT_RETRY: TransientRetryPolicy = { attempts: 6, baseDelayMs: 1_000, maxDelayMs: 16_000 };

/** `inner`, asked again after each transient `TransportFailure`, up to `policy.attempts` tries. */
export function withTransientRetry(inner: JsonRpcFetch, policy: TransientRetryPolicy = DEFAULT_TRANSIENT_RETRY): JsonRpcFetch {
  const sleep = policy.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const log = policy.log ?? ((line: string) => console.error(line));
  return async (host, body, extraHeaders, noRetry, config) => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await inner(host, body, extraHeaders, noRetry, config);
      } catch (err) {
        if (!(err instanceof TransportFailure) || !err.transient || attempt >= policy.attempts) throw err;
        const delay = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** (attempt - 1));
        log(`node transport: ${err.message} — transient, attempt ${attempt}/${policy.attempts}, retrying in ${delay} ms`);
        await sleep(delay);
      }
    }
  };
}
