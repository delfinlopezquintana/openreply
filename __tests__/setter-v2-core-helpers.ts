/**
 * Builders shared by the setter v2 core tests (not a test file itself).
 */
import {
  initialConversationState,
  type ConversationState,
  type Fact,
  type OrchestratorDecision,
  type WriterBrief,
} from "@/lib/setter/core/types";
import type { ValidatorCtx } from "@/lib/setter/core/validators";
import type { EffectiveHarness } from "@/lib/setter/harness/schema";
import { makeTestHarness } from "./fixtures/setter-v2-harness";

export const NOW = new Date("2026-12-08T10:00:00.000Z");

export function makeBrief(overrides: Partial<WriterBrief> = {}): WriterBrief {
  return {
    intent: "reply",
    goal: "Que cuente más",
    acknowledge: "",
    keyPoints: ["Reflejar lo que dice"],
    question: null,
    facts: [],
    links: [],
    slots: [],
    nameAction: "none",
    addressAs: null,
    greeting: "none",
    tone: "cercano",
    maxBubbles: 2,
    mustAvoid: [],
    ...overrides,
  };
}

export function fact(id: string, overrides: Partial<Fact> = {}): Fact {
  return { id, text: `hecho ${id}`, intensity: 3, evidence: `dice ${id}`, status: "new", ...overrides };
}

export function makeDecision(overrides: Partial<OrchestratorDecision> = {}): OrchestratorDecision {
  return {
    phase: "DESCUBRIMIENTO",
    phaseReason: "test",
    scoreBreakdown: [],
    facts: { pains: [], desires: [], objections: [] },
    offerFit: { offerId: null, status: "undecided", reason: "" },
    commitment: "not_asked",
    name: { candidate: null, status: "unknown" },
    sensitiveFlags: [],
    nextAction: "REPLY",
    specialist: null,
    brief: makeBrief(),
    booking: null,
    followUp: null,
    ownerNotice: null,
    reason: "test",
    rollingSummary: "Resumen.",
    ...overrides,
  };
}

export function makeState(overrides: Partial<ConversationState> = {}): ConversationState {
  return { ...initialConversationState("conv-1", "V2"), ...overrides };
}

/** A conversation that passes every booking gate (score 8, 1 pain, 1 desire, commitment yes) in COMPROMISO. */
export function readyState(overrides: Partial<ConversationState> = {}): ConversationState {
  const at = NOW.toISOString();
  return makeState({
    phase: "COMPROMISO",
    phaseHistory: [
      { phase: "DESCUBRIMIENTO", at },
      { phase: "CUALIFICACION", at },
      { phase: "COMPROMISO", at },
    ],
    pains: [fact("dolor")],
    desires: [fact("deseo")],
    commitment: "yes",
    offerFit: { offerId: "integra", status: "fit", reason: "encaja" },
    scoreBreakdown: {
      pain_intensity: { value: 8, evidence: "x", at },
      desire_clarity: { value: 8, evidence: "x", at },
    },
    ...overrides,
  });
}

export function makeCtx(overrides: Partial<ValidatorCtx> = {}, harness: EffectiveHarness = makeTestHarness()): ValidatorCtx {
  return {
    harness,
    brief: makeBrief(),
    confirmedName: null,
    lastOutgoingAt: null,
    now: NOW,
    ownerName: "Nahum",
    ...overrides,
  };
}

export function withWriter(patch: Partial<EffectiveHarness["writer"]>): EffectiveHarness {
  const base = makeTestHarness();
  return makeTestHarness({ writer: { ...base.writer, ...patch } });
}
