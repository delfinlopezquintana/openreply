/**
 * Setter v2 — lead score (pure).
 *
 * The orchestrator rates each criterion of the harness rubric from 0 to 10; the
 * score is their weighted mean. Criteria it did not rate are left out of the
 * mean (never counted as 0), and criteria the harness does not define are
 * ignored. The booking threshold is strict: a score equal to it does not pass.
 */

import type { ScoreEntry } from "./types";
import type { EffectiveHarness } from "../harness/schema";

function clamp010(value: number): number {
  return Math.min(10, Math.max(0, value));
}

/** Weighted mean (0-10, one decimal) of the rated criteria, or null when none can be scored. */
export function computeScore(breakdown: ScoreEntry[], h: EffectiveHarness): number | null {
  const weights = new Map<string, number>();
  for (const c of h.scoring.criteria) if (Number.isFinite(c.weight) && c.weight > 0) weights.set(c.id, c.weight);

  // Later entries for the same criterion win.
  const latest = new Map<string, number>();
  for (const entry of breakdown) {
    if (!weights.has(entry.criterionId) || !Number.isFinite(entry.value)) continue;
    latest.set(entry.criterionId, clamp010(entry.value));
  }

  let weighted = 0;
  let total = 0;
  for (const [id, value] of latest) {
    const w = weights.get(id) ?? 0;
    weighted += value * w;
    total += w;
  }
  if (total <= 0) return null;
  return Math.round((weighted / total) * 10) / 10;
}

/** Strictly greater than the harness threshold. A null score never qualifies. */
export function meetsBookingThreshold(score: number | null, h: EffectiveHarness): boolean {
  return score !== null && score > h.scoring.bookingThreshold;
}
