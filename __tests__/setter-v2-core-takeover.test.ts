import { describe, expect, it } from "vitest";
import { applyPolicy } from "@/lib/setter/core/policy";
import { initialConversationState, type OrchestratorDecision } from "@/lib/setter/core/types";
import { isTakeover } from "@/lib/setter/engine/context";
import { makeTestHarness } from "./fixtures/setter-v2-harness";

const H = makeTestHarness({
  scoring: { ...makeTestHarness().scoring, minPainsBeforeBooking: 0, minDesiresBeforeBooking: 0, bookingThreshold: 4 },
});

function decision(over: Partial<OrchestratorDecision> = {}): OrchestratorDecision {
  return {
    phase: "AGENDAR", phaseReason: "Ya aceptó la sesión que se le ofreció a mano",
    scoreBreakdown: [{ criterionId: "openness", value: 8, evidence: "Sii me encantaría" }],
    facts: { pains: [], desires: [], objections: [] },
    offerFit: { offerId: "integra", status: "fit", reason: "encaja" },
    commitment: "yes", name: { candidate: null, status: "unknown" }, sensitiveFlags: [],
    nextAction: "SEND_BOOKING_LINK", specialist: null,
    brief: { intent: "send_link", goal: "Que reserve", acknowledge: "", keyPoints: [], question: null, facts: [], links: ["ENLACE_INTEGRA"], slots: [], nameAction: "none", addressAs: null, greeting: "none", tone: "", maxBubbles: 2, mustAvoid: [] },
    booking: null, followUp: null, ownerNotice: null, reason: "", rollingSummary: "",
    ...over,
  };
}

describe("takeover of a conversation the owner started by hand", () => {
  it("first v2 turn starts at the orchestrator's phase and can send the link", () => {
    const state = initialConversationState("c1", "V2");
    const out = applyPolicy({ decision: decision(), state, harness: H, leadAskedForCall: false, takeover: true });
    expect(out.decision.phase).toBe("AGENDAR");
    expect(out.decision.nextAction).toBe("SEND_BOOKING_LINK");
    expect(out.overrides.map((o) => o.code)).toContain("takeover_bootstrap");
  });

  it("without takeover the same decision is clamped and blocked", () => {
    const state = initialConversationState("c1", "V2");
    const out = applyPolicy({ decision: decision(), state, harness: H, leadAskedForCall: false });
    expect(out.decision.nextAction).toBe("REPLY");
  });

  it("takeover still needs the other gates (commitment)", () => {
    const state = initialConversationState("c1", "V2");
    const out = applyPolicy({ decision: decision({ commitment: "unclear" }), state, harness: H, leadAskedForCall: false, takeover: true });
    expect(out.decision.nextAction).toBe("REPLY");
  });

  it("only applies on the first v2 turn", () => {
    const state = { ...initialConversationState("c1", "V2"), turns: 2 };
    const out = applyPolicy({ decision: decision(), state, harness: H, leadAskedForCall: false, takeover: true });
    expect(out.decision.nextAction).toBe("REPLY");
  });

  it("isTakeover needs an earlier real exchange", () => {
    const m = (id: string, direction: "incoming" | "outgoing", min: number) => ({ id, direction, text: id, createdAt: new Date(Date.UTC(2026, 11, 9, 10, min)) });
    const state = initialConversationState("c1", "V2");
    const handled = [m("o1", "outgoing", 0), m("i1", "incoming", 1), m("o2", "outgoing", 2), m("i2", "incoming", 3)];
    const fresh = [m("o1", "outgoing", 0), m("i1", "incoming", 1)];
    expect(isTakeover(state, handled as never)).toBe(true);
    expect(isTakeover(state, fresh as never)).toBe(false);
  });
});
