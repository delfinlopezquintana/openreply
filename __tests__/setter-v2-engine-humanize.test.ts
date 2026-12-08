import { describe, expect, it } from "vitest";
import { humanizeDelayMs, insideBusinessHours, nextOpening } from "@/lib/setter/engine/humanize";

const hours = { tz: "Europe/Madrid", days: [1, 2, 3, 4, 5], from: "09:00", to: "20:00", outside: "delay" as const };
const noJitter = { min: 0, max: 0 };
const H = 3_600_000;

describe("business hours", () => {
  // 2026-12-09 is a Wednesday. Madrid is UTC+1 in December.
  it("knows when it is open", () => {
    expect(insideBusinessHours(new Date("2026-12-09T10:00:00Z"), hours)).toBe(true); // 11:00 local
    expect(insideBusinessHours(new Date("2026-12-09T19:30:00Z"), hours)).toBe(false); // 20:30 local
    expect(insideBusinessHours(new Date("2026-12-12T10:00:00Z"), hours)).toBe(false); // Saturday
  });
  it("finds the next opening, skipping the weekend", () => {
    expect(nextOpening(new Date("2026-12-09T19:30:00Z"), hours)?.toISOString()).toBe("2026-12-10T08:00:00.000Z");
    expect(nextOpening(new Date("2026-12-11T19:30:00Z"), hours)?.toISOString()).toBe("2026-12-14T08:00:00.000Z");
    expect(nextOpening(new Date("2026-12-09T05:00:00Z"), hours)?.toISOString()).toBe("2026-12-09T08:00:00.000Z");
  });
  it("handles the summer offset (UTC+2)", () => {
    expect(nextOpening(new Date("2026-07-08T19:30:00Z"), hours)?.toISOString()).toBe("2026-07-09T07:00:00.000Z");
  });
});

describe("humanizeDelayMs", () => {
  const input = { runtime: { businessHours: null, firstReplyJitterMs: noJitter }, lastInboundAt: null, isFirstReply: false };

  it("is 0 with no business hours and no jitter", () => {
    expect(humanizeDelayMs({ ...input, now: new Date("2026-12-09T10:00:00Z") })).toBe(0);
  });

  it("applies the first-reply jitter only on the first reply", () => {
    const runtime = { businessHours: null, firstReplyJitterMs: { min: 10_000, max: 30_000 } };
    const now = new Date("2026-12-09T10:00:00Z");
    expect(humanizeDelayMs({ ...input, runtime, now, isFirstReply: true, random: () => 0.5 })).toBe(20_000);
    expect(humanizeDelayMs({ ...input, runtime, now, isFirstReply: false, random: () => 0.5 })).toBe(0);
  });

  it("holds the reply until opening outside business hours", () => {
    const runtime = { businessHours: hours, firstReplyJitterMs: noJitter };
    const now = new Date("2026-12-09T19:30:00Z"); // 20:30 local
    expect(humanizeDelayMs({ ...input, runtime, now })).toBe(12.5 * H);
  });

  it("answers at once when the hours say reply", () => {
    const runtime = { businessHours: { ...hours, outside: "reply" as const }, firstReplyJitterMs: noJitter };
    expect(humanizeDelayMs({ ...input, runtime, now: new Date("2026-12-09T19:30:00Z") })).toBe(0);
  });

  it("Meta's 24 h window wins: the reply goes now when waiting would pass lastInbound + 24 h - 30 min", () => {
    const runtime = { businessHours: hours, firstReplyJitterMs: noJitter };
    const now = new Date("2026-12-09T19:30:00Z");
    // She wrote 20 h ago: 12.5 h of waiting would leave the window.
    expect(humanizeDelayMs({ ...input, runtime, now, lastInboundAt: new Date(now.getTime() - 20 * H) })).toBe(0);
    // She wrote 1 h ago: waiting 12.5 h is fine.
    expect(humanizeDelayMs({ ...input, runtime, now, lastInboundAt: new Date(now.getTime() - 1 * H) })).toBe(12.5 * H);
  });

  it("jitter is also cut by the window", () => {
    const runtime = { businessHours: null, firstReplyJitterMs: { min: 60_000, max: 60_000 } };
    const now = new Date("2026-12-09T10:00:00Z");
    const lastInboundAt = new Date(now.getTime() - 24 * H + 30 * 60_000 + 10_000);
    expect(humanizeDelayMs({ ...input, runtime, now, lastInboundAt, isFirstReply: true })).toBe(0);
  });
});
