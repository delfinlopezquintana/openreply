/**
 * Setter v2 — fake LLM for tests and evals.
 *
 * `createFakeLlm(responder)` records every request and answers with whatever the
 * responder returns, validated through the request's schema (so a bad fixture
 * fails like a bad model output would). The responder may throw (or reject) to
 * simulate LlmTransientError / LlmRefusalError / LlmSchemaError.
 */

import type { LlmUsage } from "../../core/types";
import type { LlmParseRequest, LlmParseResult, LlmPort } from "../../ports/llm";

export type FakeLlmResponder = (req: LlmParseRequest<unknown>) => unknown;

export interface FakeLlm extends LlmPort {
  calls: LlmParseRequest<unknown>[];
}

export const FAKE_USAGE = {
  inputTokens: 120,
  outputTokens: 60,
  cacheReadTokens: 800,
  cacheWriteTokens: 0,
  latencyMs: 5,
} as const;

export function createFakeLlm(responder: FakeLlmResponder): FakeLlm {
  const calls: LlmParseRequest<unknown>[] = [];
  return {
    calls,
    async parse<T>(req: LlmParseRequest<T>): Promise<LlmParseResult<T>> {
      calls.push(req as LlmParseRequest<unknown>);
      const raw: unknown = await responder(req as LlmParseRequest<unknown>);
      const parsed = req.schema.parse(raw);
      const usage: LlmUsage = { agent: req.agent, model: req.model, ...FAKE_USAGE, stopReason: "end_turn" };
      return { parsed, usage, stopReason: "end_turn" };
    },
  };
}
