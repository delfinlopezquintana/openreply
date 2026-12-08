import { describe, expect, it } from "vitest";
import { createSendPacer, effectiveLimits, pacingConfig, replyJitterMs, waitMsForSlots, getSendPacer, NOOP_PACER, type PacingRedis } from "@/lib/setter/pacing";

const ON = { SETTER_PACING_ENABLED: "true" };
const DAY = 86_400_000;

describe("pacing config", () => {
  it("defaults: 4/1min, 10/5min, 16/10min, warm-up 35 % over 14 days, jitter 0-120 s", () => {
    const c = pacingConfig("nahummelgar", ON);
    expect(c.windows.map((w) => w.max)).toEqual([4, 10, 16]);
    expect(c.warmUp).toEqual({ startFactor: 0.35, days: 14 });
    expect(c.replyJitter).toEqual({ minMs: 0, maxMs: 120_000 });
  });
  it("per-account values win over general ones", () => {
    const c = pacingConfig("nahum.melgar", { ...ON, SETTER_PACING_PER_MINUTE: "3", SETTER_PACING_PER_MINUTE__NAHUM_MELGAR: "2" });
    expect(c.windows[0].max).toBe(2);
  });
  it("is off under the test runner unless switched on", () => {
    expect(pacingConfig(null, { VITEST: "true" }).enabled).toBe(false);
    expect(pacingConfig(null, { VITEST: "true", ...ON }).enabled).toBe(true);
  });
});

describe("warm-up", () => {
  const c = pacingConfig(null, ON);
  it("starts low and reaches the full limits after the warm-up days", () => {
    const now = 100 * DAY;
    expect(effectiveLimits(c, now, now).map((w) => w.max)).toEqual([1, 3, 5]);
    expect(effectiveLimits(c, now - 7 * DAY, now).map((w) => w.max)).toEqual([2, 6, 10]);
    expect(effectiveLimits(c, now - 30 * DAY, now).map((w) => w.max)).toEqual([4, 10, 16]);
  });
  it("never goes below one message per window", () => {
    const tiny = { ...c, windows: [{ ms: 60_000, max: 1 }], warmUp: { startFactor: 0.1, days: 14 } };
    expect(effectiveLimits(tiny, 0, 0)[0].max).toBe(1);
  });
});

describe("waitMsForSlots", () => {
  const limits = [
    { ms: 60_000, max: 2 },
    { ms: 600_000, max: 3 },
  ];
  it("goes now when every window has room", () => {
    expect(waitMsForSlots([], limits, 1, 1_000_000)).toBe(0);
  });
  it("waits until the oldest message of a full minute window leaves it", () => {
    const now = 1_000_000;
    expect(waitMsForSlots([now - 50_000, now - 10_000], limits, 1, now)).toBe(10_001);
  });
  it("the longest full window decides (the next batch waits)", () => {
    const now = 1_000_000;
    const times = [now - 500_000, now - 300_000, now - 200_000];
    expect(waitMsForSlots(times, limits, 1, now)).toBe(100_001);
  });
});

describe("reply jitter", () => {
  it("is random between min and max, and 0 when pacing is off", () => {
    const c = pacingConfig(null, { ...ON, SETTER_REPLY_JITTER_MIN_MS: "10000", SETTER_REPLY_JITTER_MAX_MS: "20000" });
    expect(replyJitterMs(c, () => 0)).toBe(10_000);
    expect(replyJitterMs(c, () => 1)).toBe(20_000);
    expect(replyJitterMs(pacingConfig(null, { VITEST: "1" }), () => 1)).toBe(0);
  });
});

function fakeRedis(): PacingRedis & { z: Map<string, Array<{ s: number; m: string }>>; kv: Map<string, string> } {
  const z = new Map<string, Array<{ s: number; m: string }>>();
  const kv = new Map<string, string>();
  const num = (v: number | string) => (v === "-inf" ? -Infinity : v === "+inf" ? Infinity : Number(v));
  return {
    z, kv,
    async set(key, value, ...args) {
      if (args.includes("NX") && kv.has(key)) return null;
      kv.set(key, value);
      return "OK";
    },
    async get(key) { return kv.get(key) ?? null; },
    async del(key) { kv.delete(key); return 1; },
    async zadd(key, s, m) { z.set(key, [...(z.get(key) ?? []), { s, m }]); return 1; },
    async zrangebyscore(key, min, max) { return (z.get(key) ?? []).filter((e) => e.s >= num(min) && e.s <= num(max)).sort((a, b) => a.s - b.s).map((e) => e.m); },
    async zremrangebyscore(key, min, max) { z.set(key, (z.get(key) ?? []).filter((e) => !(e.s >= num(min) && e.s <= num(max)))); return 1; },
    async pexpire() { return 1; },
  };
}

describe("Redis pacer", () => {
  it("records sends and makes the next message wait for a free slot on day one", async () => {
    let t = 10 * DAY;
    const slept: number[] = [];
    const redis = fakeRedis();
    const pacer = createSendPacer({ redis, env: ON, now: () => t, sleep: async (ms) => { slept.push(ms); t += ms; } });
    await pacer.acquire("acc1", "nahummelgar");
    expect(await pacer.waitBeforeReply("acc1", "nahummelgar", 1)).toBeGreaterThan(0);
    await pacer.acquire("acc1", "nahummelgar");
    expect(slept.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(60_000);
    expect(redis.z.get("setter:pacing:sends:acc1")?.length).toBe(2);
  });

  it("is a no-op process-wide when pacing is off", async () => {
    expect(await getSendPacer({ VITEST: "1" })).toBe(NOOP_PACER);
  });
});
