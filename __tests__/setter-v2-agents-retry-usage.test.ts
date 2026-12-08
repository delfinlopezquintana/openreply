import { describe, expect, it } from "vitest";
import type { LlmUsage } from "@/lib/setter/core/types";
import { isTransientError, retryAfterMsFromHeaders, withRetry } from "@/lib/setter/engine/retry";
import { estimateCostMicroUsd } from "@/lib/setter/engine/usage";
import { LlmRefusalError, LlmSchemaError, LlmTransientError } from "@/lib/setter/ports/llm";
import { makeTestHarness } from "./fixtures/setter-v2-harness";

describe("isTransientError", () => {
  it("accepts LlmTransientError, SDK-like statuses, connection errors and network codes", () => {
    expect(isTransientError(new LlmTransientError("x"))).toBe(true);
    for (const status of [429, 500, 502, 503, 504, 529]) {
      expect(isTransientError(Object.assign(new Error("x"), { status }))).toBe(true);
    }
    class APIConnectionTimeoutError extends Error {}
    expect(isTransientError(new APIConnectionTimeoutError("t"))).toBe(true);
    expect(isTransientError(Object.assign(new Error("x"), { code: "ETIMEDOUT" }))).toBe(true);
    expect(isTransientError(new Error("fetch failed", { cause: { code: "UND_ERR_CONNECT_TIMEOUT" } }))).toBe(true);
    expect(isTransientError(Object.assign(new Error("x"), { name: "TimeoutError" }))).toBe(true);
  });

  it("rejects client errors, refusals, schema errors and junk", () => {
    expect(isTransientError(Object.assign(new Error("x"), { status: 400 }))).toBe(false);
    expect(isTransientError(Object.assign(new Error("x"), { status: 401 }))).toBe(false);
    expect(isTransientError(new LlmRefusalError("no"))).toBe(false);
    expect(isTransientError(new LlmSchemaError("bad"))).toBe(false);
    expect(isTransientError(new TypeError("boom"))).toBe(false);
    expect(isTransientError(null)).toBe(false);
    expect(isTransientError("500")).toBe(false);
  });
});

describe("retryAfterMsFromHeaders", () => {
  it("handles seconds, milliseconds, HTTP dates and plain objects", () => {
    expect(retryAfterMsFromHeaders(new Headers({ "retry-after": "3" }))).toBe(3000);
    expect(retryAfterMsFromHeaders(new Headers({ "retry-after-ms": "250" }))).toBe(250);
    expect(retryAfterMsFromHeaders({ "Retry-After": "2" })).toBe(2000);
    const now = Date.parse("2026-12-08T10:00:00Z");
    expect(retryAfterMsFromHeaders(new Headers({ "retry-after": "Tue, 08 Dec 2026 10:00:05 GMT" }), now)).toBe(5000);
    expect(retryAfterMsFromHeaders(new Headers())).toBeUndefined();
    expect(retryAfterMsFromHeaders(undefined)).toBeUndefined();
  });
});

describe("withRetry", () => {
  function flaky(failures: number, error: () => unknown) {
    let calls = 0;
    const fn = async () => {
      calls++;
      if (calls <= failures) throw error();
      return "ok";
    };
    return { fn, calls: () => calls };
  }

  it("retries transient errors with the configured delays", async () => {
    const slept: number[] = [];
    const f = flaky(2, () => new LlmTransientError("busy"));
    const out = await withRetry(f.fn, { delaysMs: [100, 400, 900], sleep: async (ms) => void slept.push(ms) });
    expect(out).toBe("ok");
    expect(f.calls()).toBe(3);
    expect(slept).toEqual([100, 400]);
  });

  it("throws the last error once the delays are used up", async () => {
    const slept: number[] = [];
    const f = flaky(10, () => new LlmTransientError("busy"));
    await expect(withRetry(f.fn, { delaysMs: [1, 2], sleep: async (ms) => void slept.push(ms) })).rejects.toBeInstanceOf(LlmTransientError);
    expect(f.calls()).toBe(3);
    expect(slept).toEqual([1, 2]);
  });

  it("does not retry non-transient errors", async () => {
    const slept: number[] = [];
    const f = flaky(10, () => new LlmSchemaError("bad"));
    await expect(withRetry(f.fn, { delaysMs: [1, 2], sleep: async (ms) => void slept.push(ms) })).rejects.toBeInstanceOf(LlmSchemaError);
    expect(f.calls()).toBe(1);
    expect(slept).toEqual([]);
  });

  it("waits at least the server's retryAfterMs, capped by maxDelayMs", async () => {
    const slept: number[] = [];
    const f = flaky(2, () => new LlmTransientError("busy", { retryAfterMs: 5000 }));
    await withRetry(f.fn, { delaysMs: [100, 100], sleep: async (ms) => void slept.push(ms), maxDelayMs: 3000 });
    expect(slept).toEqual([3000, 3000]);
    const slept2: number[] = [];
    const g = flaky(1, () => new LlmTransientError("busy", { retryAfterMs: 5000 }));
    await withRetry(g.fn, { delaysMs: [100], sleep: async (ms) => void slept2.push(ms) });
    expect(slept2).toEqual([5000]);
  });

  it("applies jitter only when a random source is injected", async () => {
    const withJitter: number[] = [];
    const a = flaky(1, () => new LlmTransientError("busy"));
    await withRetry(a.fn, { delaysMs: [1000], sleep: async (ms) => void withJitter.push(ms), random: () => 1, jitter: 0.5 });
    expect(withJitter).toEqual([1500]);
    const low: number[] = [];
    const b = flaky(1, () => new LlmTransientError("busy"));
    await withRetry(b.fn, { delaysMs: [1000], sleep: async (ms) => void low.push(ms), random: () => 0, jitter: 0.5 });
    expect(low).toEqual([500]);
  });
});

describe("estimateCostMicroUsd", () => {
  const usage = (over: Partial<LlmUsage> = {}): LlmUsage => ({
    agent: "orchestrator",
    model: "claude-sonnet-5-5",
    inputTokens: 1000,
    outputTokens: 500,
    cacheReadTokens: 2000,
    cacheWriteTokens: 3000,
    latencyMs: 10,
    ...over,
  });

  it("uses 0.1x input for cache reads and 2x input for 1h cache writes by default", () => {
    // sonnet: in 3, out 15 -> 1000*3 + 500*15 + 2000*0.3 + 3000*6
    expect(estimateCostMicroUsd(usage(), makeTestHarness())).toBe(3000 + 7500 + 600 + 18000);
  });

  it("uses 1.25x input for cache writes when the cache TTL is 5m", () => {
    expect(estimateCostMicroUsd(usage(), makeTestHarness({ cache: { ttl: "5m" } }))).toBe(3000 + 7500 + 600 + 11250);
  });

  it("honours explicit cache prices", () => {
    const h = makeTestHarness();
    h.models.pricing["claude-sonnet-5-5"] = { inputPerMTok: 3, outputPerMTok: 15, cacheReadPerMTok: 1, cacheWritePerMTok: 4 };
    expect(estimateCostMicroUsd(usage(), h)).toBe(3000 + 7500 + 2000 + 12000);
  });

  it("prices the writer model separately", () => {
    const h = makeTestHarness();
    const u = usage({ model: "claude-opus-5-5", cacheReadTokens: 0, cacheWriteTokens: 0 });
    expect(estimateCostMicroUsd(u, h)).toBe(1000 * 5 + 500 * 25);
  });

  it("returns 0 for an unknown model and never throws", () => {
    const h = makeTestHarness();
    expect(estimateCostMicroUsd(usage({ model: "modelo-que-no-existe" }), h)).toBe(0);
    expect(estimateCostMicroUsd(usage({ model: "constructor" }), h)).toBe(0);
    expect(estimateCostMicroUsd(usage({ model: "__proto__" }), h)).toBe(0);
  });
});
