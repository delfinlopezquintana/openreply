/**
 * Setter v2 — orchestrator specialist: one structured call that reads the
 * conversation and returns the decision plus the exact brief for the writer.
 */

import { OrchestratorDecisionSchema, type OrchestratorDecision } from "../../core/types";
import type { Specialist } from "../types";
import { buildOrchestratorSystem, buildOrchestratorUserTurn, type OrchestratorInput } from "./prompt";

export const orchestratorSpecialist: Specialist<OrchestratorInput, OrchestratorDecision> = {
  id: "orchestrator",
  agent: "orchestrator",
  async run(input, ctx) {
    const m = ctx.harness.models.orchestrator;
    const result = await ctx.llm.parse({
      agent: "orchestrator",
      model: m.model,
      effort: m.effort,
      maxTokens: m.maxTokens,
      system: buildOrchestratorSystem(ctx.harness, ctx.lessons),
      messages: [{ role: "user", content: buildOrchestratorUserTurn(input, ctx.harness) }],
      schema: OrchestratorDecisionSchema,
      schemaName: "orchestrator_decision",
    });
    return { output: result.parsed, usage: [result.usage] };
  },
};
