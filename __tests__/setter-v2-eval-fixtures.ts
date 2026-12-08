/** Builders shared by the setter v2 eval tests (not a test file itself). */
import type { NextAction, OrchestratorDecision, PhaseId, ValidationResult } from "@/lib/setter/core/types";
import { ScenarioSchema, type Scenario, type ScenarioInput } from "@/lib/setter/eval/scenario";
import type { RunTurnOutput, TurnEval } from "@/lib/setter/eval/types";

export function decisionOf(nextAction: NextAction, phase: PhaseId, sensitiveFlags: string[] = []): OrchestratorDecision {
  return {
    phase,
    phaseReason: "test",
    scoreBreakdown: [],
    facts: { pains: [], desires: [], objections: [] },
    offerFit: { offerId: null, status: "undecided", reason: "" },
    commitment: "not_asked",
    name: { candidate: null, status: "unknown" },
    sensitiveFlags,
    nextAction,
    specialist: null,
    brief: null,
    booking: null,
    followUp: null,
    ownerNotice: null,
    reason: "test",
    rollingSummary: "",
  };
}

export const OK_VALIDATION: ValidationResult = { ok: true, violations: [] };

export function turnOf(index: number, over: Partial<TurnEval> = {}): TurnEval {
  const action = over.action ?? "REPLY";
  const phase = over.phase ?? "CONEXION_INICIAL";
  return {
    index,
    leadMessage: `mensaje ${index}`,
    decision: over.decision === undefined ? decisionOf(action ?? "REPLY", phase) : over.decision,
    action,
    overrides: [],
    bubbles: ["Genial !!!", "Y desde cuándo te pasa?"],
    validation: OK_VALIDATION,
    phase,
    score: 3,
    usage: [],
    costMicroUsd: 0,
    latencyMs: 10,
    error: null,
    ...over,
  };
}

export function scenarioOf(over: Partial<ScenarioInput> = {}): Scenario {
  return ScenarioSchema.parse({
    id: "s1",
    description: "escenario de prueba",
    client: "testclient",
    origin: null,
    participantUsername: "marta.runs",
    turns: ["hola", "me duele la tripa", "desde hace un año"],
    ...over,
  });
}

export function outputOf(action: NextAction, phase: PhaseId, over: Partial<RunTurnOutput> = {}): RunTurnOutput {
  return {
    decision: decisionOf(action, phase),
    overrides: [],
    bubbles: ["Entiendo !!!", "Y desde cuándo?"],
    validation: OK_VALIDATION,
    phase,
    score: 3,
    usage: [
      {
        agent: "orchestrator",
        model: "claude-sonnet-5-5",
        inputTokens: 1000,
        outputTokens: 200,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        latencyMs: 900,
        costMicroUsd: 4000,
      },
    ],
    ...over,
  };
}
