// ============================================================
// UpperLayer — HTTP transport to Qdrant (C13)
// ============================================================
//
// Qdrant closes an idle keep-alive connection after about 5 s and sends no
// Keep-Alive header, so undici falls back to its own 4 s timer. Embedding
// runs on the event loop and stalls it for 0.6-0.9 s per batch; when
// ingests overlap, the stalls add up, the timer fires late, and undici hands
// out a socket Qdrant has already closed ("fetch failed <- UND_ERR_SOCKET:
// other side closed").
//
// Two fixes here: keep idle sockets for 1 s only, well inside Qdrant's
// window, and retry once when the failure is at the connection level.
// The requests the gateway sends to Qdrant are idempotent (reads, upserts
// with explicit ids, payload sets, deletes by id, index creation), so a
// retry is safe. The one exception is creating a collection: a retry after
// a lost response gets 409, which ensureCollection treats as success.

import { Agent, fetch as undiciFetch } from "undici";

const IDLE_SOCKET_MS = 1_000;

const qdrantAgent = new Agent({
  keepAliveTimeout: IDLE_SOCKET_MS,
  keepAliveMaxTimeout: IDLE_SOCKET_MS,
});

const RETRYABLE_CODES = new Set([
  "UND_ERR_SOCKET",
  "ECONNRESET",
  "EPIPE",
]);

/** True when err, or any cause beneath it, is a connection-level failure. */
export function isRetryableTransportError(err: unknown): boolean {
  let cur: unknown = err;
  for (let depth = 0; cur instanceof Error && depth < 5; depth++) {
    const code = (cur as { code?: unknown }).code;
    if (typeof code === "string" && RETRYABLE_CODES.has(code)) return true;
    cur = (cur as { cause?: unknown }).cause;
  }
  return false;
}

/** Run fn; if it throws a connection-level error, run it once more. */
export async function withTransportRetry<T>(label: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (!isRetryableTransportError(err)) throw err;
    console.warn(`[qdrant] ${label}: connection dropped, retrying once`);
    return fn();
  }
}

type FetchInit = Parameters<typeof undiciFetch>[1];

/** fetch for Qdrant: short-lived idle sockets and one retry on a dropped connection. */
export function qdrantFetch(url: string, init?: FetchInit) {
  const label = `${init?.method ?? "GET"} ${new URL(url).pathname}`;
  return withTransportRetry(label, () => undiciFetch(url, { ...init, dispatcher: qdrantAgent }));
}
