import { describe, expect, it } from "vitest";
import { computeScore, meetsBookingThreshold } from "@/lib/setter/core/scoring";
import type { ScoreEntry } from "@/lib/setter/core/types";
import { makeTestHarness } from "./fixtures/setter-v2-harness";

const H = makeTestHarness();
const e = (criterionId: string, value: number): ScoreEntry => ({ criterionId, value, evidence: "x" });

function weighted(weights: Record<string, number>) {
  const base = makeTestHarness();
  return makeTestHarness({
    scoring: { ...base.scoring, criteria: base.scoring.criteria.map((c) => ({ ...c, weight: weights[c.id] ?? c.weight })) },
  });
}

describe("computeScore", () => {
  it("is null when nothing is scorable", () => {
    expect(computeScore([], H)).toBeNull();
    expect(computeScore([e("inventado", 9)], H)).toBeNull();
  });

  it("averages equal weights", () => {
    expect(computeScore([e("pain_intensity", 6), e("urgency", 4)], H)).toBe(5);
  });

  it("applies the harness weights", () => {
    const h = weighted({ pain_intensity: 3, urgency: 1 });
    // (8*3 + 4*1) / 4 = 7
    expect(computeScore([e("pain_intensity", 8), e("urgency", 4)], h)).toBe(7);
  });

  it("leaves unrated criteria out of the mean instead of counting them as 0", () => {
    expect(computeScore([e("pain_intensity", 8)], H)).toBe(8);
  });

  it("ignores criteria the harness does not define", () => {
    expect(computeScore([e("pain_intensity", 6), e("inventado", 0)], H)).toBe(6);
  });

  it("clamps values to 0-10", () => {
    expect(computeScore([e("pain_intensity", 15)], H)).toBe(10);
    expect(computeScore([e("pain_intensity", -3)], H)).toBe(0);
  });

  it("ignores non-finite values", () => {
    expect(computeScore([e("pain_intensity", Number.NaN), e("urgency", 4)], H)).toBe(4);
  });

  it("rounds to one decimal", () => {
    // (7 + 6 + 6) / 3 = 6.333...
    expect(computeScore([e("pain_intensity", 7), e("urgency", 6), e("openness", 6)], H)).toBe(6.3);
    // (7 + 7 + 6) / 3 = 6.666...
    expect(computeScore([e("pain_intensity", 7), e("urgency", 7), e("openness", 6)], H)).toBe(6.7);
  });

  it("the last entry of a criterion wins", () => {
    expect(computeScore([e("pain_intensity", 2), e("pain_intensity", 9)], H)).toBe(9);
  });

  it("ignores criteria with a zero weight and is null if all are zero", () => {
    const h = weighted({ pain_intensity: 0, desire_clarity: 0, urgency: 0, offer_fit: 0, openness: 0, engagement: 0 });
    expect(computeScore([e("pain_intensity", 9)], h)).toBeNull();
  });

  it("a 0 rating does count (it is a rating, not a missing one)", () => {
    expect(computeScore([e("pain_intensity", 0), e("urgency", 10)], H)).toBe(5);
  });
});

describe("meetsBookingThreshold", () => {
  it("is strictly greater than the threshold", () => {
    expect(H.scoring.bookingThreshold).toBe(5);
    expect(meetsBookingThreshold(5.0, H)).toBe(false);
    expect(meetsBookingThreshold(5.1, H)).toBe(true);
    expect(meetsBookingThreshold(4.9, H)).toBe(false);
  });

  it("is false for a null score", () => {
    expect(meetsBookingThreshold(null, H)).toBe(false);
  });

  it("follows a custom threshold", () => {
    const h = makeTestHarness({ scoring: { ...H.scoring, bookingThreshold: 7 } });
    expect(meetsBookingThreshold(7, h)).toBe(false);
    expect(meetsBookingThreshold(7.1, h)).toBe(true);
  });
});
