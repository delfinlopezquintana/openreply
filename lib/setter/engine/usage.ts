/**
 * Setter v2 — cost estimation.
 *
 * Prices live in the harness (`models.pricing`, USD per million tokens). One
 * token at P USD/MTok costs exactly P micro-USD, so the cost in micro-USD is
 * simply tokens x price. Unknown model => 0 (never throws: cost is telemetry).
 */

import type { LlmUsage } from "../core/types";
import type { EffectiveHarness } from "../harness/schema";

const CACHE_READ_FACTOR = 0.1;
const CACHE_WRITE_FACTOR_5M = 1.25;
const CACHE_WRITE_FACTOR_1H = 2;

export function estimateCostMicroUsd(u: LlmUsage, h: EffectiveHarness): number {
  const price = Object.hasOwn(h.models.pricing, u.model) ? h.models.pricing[u.model] : undefined;
  if (!price) return 0;
  const cacheRead = price.cacheReadPerMTok ?? price.inputPerMTok * CACHE_READ_FACTOR;
  const cacheWrite =
    price.cacheWritePerMTok ?? price.inputPerMTok * (h.cache.ttl === "1h" ? CACHE_WRITE_FACTOR_1H : CACHE_WRITE_FACTOR_5M);
  const micro =
    u.inputTokens * price.inputPerMTok +
    u.outputTokens * price.outputPerMTok +
    u.cacheReadTokens * cacheRead +
    u.cacheWriteTokens * cacheWrite;
  return Math.round(micro);
}
