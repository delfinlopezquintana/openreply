/**
 * Setter v2 — retry helpers.
 *
 * `isTransientError` decides whether a failure is worth retrying (overload,
 * rate limit, 5xx, network); `withRetry` repeats a call with injected sleeps so
 * tests never wait. Detection is duck-typed on purpose: it works with our own
 * `LlmTransientError`, with the Anthropic SDK's `APIError` family and with raw
 * Node network errors, without importing any of them.
 */

import { LlmTransientError } from "../ports/llm";

/** HTTP statuses that mean "try again later". */
export const TRANSIENT_STATUSES: ReadonlySet<number> = new Set([429, 500, 502, 503, 504, 529]);

const NETWORK_CODES: ReadonlySet<string> = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "ETIMEDOUT",
  "EPIPE",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "EAI_AGAIN",
  "ENOTFOUND",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
]);

const TRANSIENT_NAMES: ReadonlySet<string> = new Set(["APIConnectionError", "APIConnectionTimeoutError", "TimeoutError"]);

function asRecord(e: unknown): Record<string, unknown> | null {
  return typeof e === "object" && e !== null ? (e as Record<string, unknown>) : null;
}

/** HTTP status carried by an error (SDK APIError, our LlmTransientError…), if any. */
export function statusOf(e: unknown): number | undefined {
  const status = asRecord(e)?.status;
  return typeof status === "number" ? status : undefined;
}

function nameOf(e: unknown): string {
  const rec = asRecord(e);
  if (!rec) return "";
  const ctor = (e as object).constructor?.name;
  return `${typeof rec.name === "string" ? rec.name : ""}|${ctor ?? ""}`;
}

function hasNetworkCode(e: unknown, depth = 0): boolean {
  const rec = asRecord(e);
  if (!rec || depth > 3) return false;
  if (typeof rec.code === "string" && NETWORK_CODES.has(rec.code)) return true;
  return hasNetworkCode(rec.cause, depth + 1);
}

/** Overload, rate limit, 5xx, dropped connection or timeout: safe to try again. */
export function isTransientError(e: unknown): boolean {
  if (e instanceof LlmTransientError) return true;
  const status = statusOf(e);
  if (status !== undefined && TRANSIENT_STATUSES.has(status)) return true;
  if (nameOf(e).split("|").some((n) => TRANSIENT_NAMES.has(n))) return true;
  return hasNetworkCode(e);
}

/** Reads a header from a Web `Headers` or from a plain object (case-insensitive). */
export function readHeader(headers: unknown, name: string): string | null {
  if (!headers || typeof headers !== "object") return null;
  const maybeGet = (headers as { get?: unknown }).get;
  if (typeof maybeGet === "function") {
    const v: unknown = (maybeGet as (n: string) => unknown).call(headers, name);
    return typeof v === "string" ? v : null;
  }
  const wanted = name.toLowerCase();
  for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
    if (k.toLowerCase() === wanted && (typeof v === "string" || typeof v === "number")) return String(v);
  }
  return null;
}

/** Milliseconds the server asked us to wait (`retry-after-ms`, then `retry-after` in seconds or as a date). */
export function retryAfterMsFromHeaders(headers: unknown, nowMs: number = Date.now()): number | undefined {
  const ms = Number(readHeader(headers, "retry-after-ms"));
  if (Number.isFinite(ms) && ms > 0) return Math.round(ms);
  const raw = readHeader(headers, "retry-after");
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const date = Date.parse(raw);
  return Number.isNaN(date) ? undefined : Math.max(0, date - nowMs);
}

export interface RetryOptions {
  /** Wait before retry 1, 2, …; its length is the number of retries (attempts = length + 1). */
  delaysMs: number[];
  sleep: (ms: number) => Promise<void>;
  /** Injected randomness (0..1) for jitter; without it delays are exact. */
  random?: () => number;
  /** Fraction of random variation applied to each delay when `random` is given. Default 0.2. */
  jitter?: number;
  /** Upper bound for any single wait, `retryAfterMs` included. Default 60 000. */
  maxDelayMs?: number;
  /** Override of the retry decision; defaults to `isTransientError`. */
  shouldRetry?: (e: unknown) => boolean;
}

function nextDelay(base: number, e: unknown, opts: RetryOptions): number {
  const hinted = e instanceof LlmTransientError ? e.retryAfterMs : undefined;
  let delay = Math.max(base, hinted ?? 0);
  if (opts.random) {
    const jitter = opts.jitter ?? 0.2;
    delay *= 1 + (opts.random() * 2 - 1) * jitter;
  }
  return Math.max(0, Math.min(Math.round(delay), opts.maxDelayMs ?? 60_000));
}

/** Runs `fn`, retrying transient failures after each configured delay; any other error is thrown at once. */
export async function withRetry<T>(fn: () => Promise<T>, opts: RetryOptions): Promise<T> {
  const retryable = opts.shouldRetry ?? isTransientError;
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (attempt >= opts.delaysMs.length || !retryable(e)) throw e;
      await opts.sleep(nextDelay(opts.delaysMs[attempt], e, opts));
    }
  }
}
