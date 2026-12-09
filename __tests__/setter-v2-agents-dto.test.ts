import { describe, expect, it } from "vitest";
import { z } from "zod";
import { OrchestratorDecisionDtoSchema, decisionFromDto, decisionToDto } from "@/lib/setter/agents/orchestrator/decision-dto";
import { OrchestratorDecisionSchema, type OrchestratorDecision } from "@/lib/setter/core/types";

const full: OrchestratorDecision = {
  phase: "AGENDAR",
  phaseReason: "Ha dicho que sí",
  scoreBreakdown: [{ criterionId: "pain_intensity", value: 8, evidence: "«llevo años hinchada»" }],
  facts: {
    pains: [{ id: "hinchazon", text: "Lleva años hinchada", intensity: 4, evidence: "llevo años", status: "new" }],
    desires: [{ id: "energia", text: "Quiere energía", intensity: null, evidence: "quiero energía", status: "new" }],
    objections: [{ id: "tiempo", text: "No tiene tiempo", intensity: 2, evidence: "no tengo tiempo", status: "updated", handled: true }],
  },
  offerFit: { offerId: "integra", status: "fit", reason: "digestivo" },
  commitment: "yes",
  name: { candidate: "Elena", status: "confirmed" },
  sensitiveFlags: [],
  nextAction: "REQUEST_SLOT",
  specialist: null,
  brief: {
    intent: "send_link", goal: "Que reserve", acknowledge: "Que le va el martes", keyPoints: ["enlace"], question: null, facts: [], links: ["ENLACE_INTEGRA"],
    slots: [], nameAction: "none", addressAs: "Elena", greeting: "none", tone: "cercano", maxBubbles: 2, mustAvoid: [],
  },
  booking: { offerId: "integra", availabilityText: "martes por la tarde", timeZone: "Europe/Madrid", email: "" },
  followUp: null,
  ownerNotice: null,
  reason: "Ha aceptado",
  rollingSummary: "Elena, hinchazón, quiere energía, acepta llamada.",
};

describe("orchestrator decision DTO", () => {
  it("round-trips the domain decision", () => {
    const back = decisionFromDto(OrchestratorDecisionDtoSchema.parse(decisionToDto(full)));
    expect(OrchestratorDecisionSchema.parse(back)).toEqual({ ...full, handoffRuleId: null });
  });

  it("maps empty strings / 0 / hasBrief=false to nulls", () => {
    const dto = decisionToDto({ ...full, nextAction: "NO_REPLY", brief: null, booking: null, offerFit: { offerId: null, status: "undecided", reason: "" }, name: { candidate: null, status: "unknown" } });
    const d = decisionFromDto(dto);
    expect(d.brief).toBeNull();
    expect(d.booking).toBeNull();
    expect(d.offerFit.offerId).toBeNull();
    expect(d.name.candidate).toBeNull();
  });

  it("builds a follow-up brief from hours + goal and strips brackets from links", () => {
    const dto = { ...decisionToDto(full), nextAction: "SCHEDULE_FOLLOWUP" as const, bookingAvailability: "", followUpHours: 21, followUpGoal: "Retomar con cariño" };
    dto.brief.links = ["[ENLACE_INTEGRA]"];
    const d = decisionFromDto(dto);
    expect(d.followUp?.afterHours).toBe(21);
    expect(d.followUp?.brief.intent).toBe("follow_up");
    expect(d.brief?.links).toEqual(["ENLACE_INTEGRA"]);
  });

  it("is much smaller than the domain schema as a grammar (no nullables, few objects)", () => {
    const j = JSON.stringify(z.toJSONSchema(OrchestratorDecisionDtoSchema));
    expect((j.match(/anyOf/g) ?? []).length).toBe(0);
    expect((j.match(/"type":"object"/g) ?? []).length).toBeLessThanOrEqual(4);
  });
});

import { fixedHandoffMessage } from "@/lib/setter/engine/context";
import { makeTestHarness } from "./fixtures/setter-v2-harness";

describe("hand-off under a harness rule", () => {
  const h = makeTestHarness();
  it("carries the rule id through the DTO only for HANDOFF", () => {
    const dto = { ...decisionToDto(full), nextAction: "HANDOFF" as const, handoffRule: "asks_if_ai" };
    expect(decisionFromDto(dto).handoffRuleId).toBe("asks_if_ai");
    expect(decisionFromDto({ ...dto, nextAction: "REPLY" as const }).handoffRuleId).toBeNull();
  });
  it("sends the rule's fixed text, hands off silently when it has none, falls back to the writer otherwise", () => {
    const d = { ...full, nextAction: "HANDOFF" as const };
    expect(fixedHandoffMessage({ ...d, handoffRuleId: "asks_if_ai" }, h)).toBe("Me ayudo de un asistente con IA, pero leo todas las conversaciones");
    expect(fixedHandoffMessage({ ...d, handoffRuleId: "minor" }, h)).toBeNull();
    expect(fixedHandoffMessage({ ...d, handoffRuleId: "no_existe" }, h)).toBeUndefined();
    expect(fixedHandoffMessage({ ...d, nextAction: "REPLY", handoffRuleId: "asks_if_ai" }, h)).toBeUndefined();
  });
});
