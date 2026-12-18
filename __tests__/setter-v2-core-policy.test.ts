import { describe, expect, it } from "vitest";
import { applyPolicy } from "@/lib/setter/core/policy";
import type { OrchestratorDecision, ScoreEntry } from "@/lib/setter/core/types";
import { makeTestHarness } from "./fixtures/setter-v2-harness";
import { fact, makeBrief, makeDecision, makeState, readyState } from "./setter-v2-core-helpers";

const H = makeTestHarness();
const ratings = (v: number): ScoreEntry[] =>
  ["pain_intensity", "desire_clarity"].map((criterionId) => ({ criterionId, value: v, evidence: "x" }));

/** A decision that asks to offer the call from a state that passes every gate. */
function bookingDecision(over: Partial<OrchestratorDecision> = {}): OrchestratorDecision {
  return makeDecision({
    phase: "COMPROMISO",
    nextAction: "OFFER_BOOKING",
    commitment: "yes",
    scoreBreakdown: ratings(8),
    offerFit: { offerId: "integra", status: "fit", reason: "encaja" },
    brief: makeBrief({ intent: "offer_booking", links: [], slots: [] }),
    ...over,
  });
}

const run = (decision: OrchestratorDecision, state = readyState(), leadAskedForCall = false, harness = H) =>
  applyPolicy({ decision, state, harness, leadAskedForCall });

const codes = (r: ReturnType<typeof run>) => r.overrides.map((o) => o.code);

describe("applyPolicy: score and no-op", () => {
  it("computes the score and leaves a clean decision untouched", () => {
    const decision = bookingDecision();
    const r = run(decision);
    expect(r.score).toBe(8);
    expect(r.overrides).toEqual([]);
    expect(r.decision).toEqual(decision);
  });

  it("does not mutate its input", () => {
    const decision = bookingDecision({ nextAction: "SEND_BOOKING_LINK", offerFit: { offerId: null, status: "undecided", reason: "" } });
    const before = structuredClone(decision);
    run(decision, makeState());
    expect(decision).toEqual(before);
  });

  it("overlays the ratings already in the state with this decision's", () => {
    const state = makeState({ scoreBreakdown: { urgency: { value: 2, evidence: "x", at: "t" } } });
    const r = run(makeDecision({ scoreBreakdown: [{ criterionId: "pain_intensity", value: 8, evidence: "x" }] }), state);
    expect(r.score).toBe(5); // (2 + 8) / 2
  });

  it("score is null with nothing rated", () => {
    expect(run(makeDecision(), makeState()).score).toBeNull();
  });
});

describe("applyPolicy: phase clamp", () => {
  it("clamps an illegal jump and records it", () => {
    const r = run(makeDecision({ phase: "AGENDAR" }), makeState({ phase: "DESCUBRIMIENTO" }));
    expect(r.decision.phase).toBe("CUALIFICACION");
    expect(codes(r)).toContain("phase_clamped");
  });

  it("keeps a legal move", () => {
    const r = run(makeDecision({ phase: "CUALIFICACION" }), makeState({ phase: "DESCUBRIMIENTO" }));
    expect(r.decision.phase).toBe("CUALIFICACION");
    expect(codes(r)).not.toContain("phase_clamped");
  });
});

describe("applyPolicy: booking gates", () => {
  it("allows the booking when every gate holds", () => {
    const r = run(bookingDecision());
    expect(r.decision.nextAction).toBe("OFFER_BOOKING");
    expect(r.overrides).toEqual([]);
  });

  it("gate: has not passed CONEXION_INICIAL / DESCUBRIMIENTO", () => {
    const state = readyState({ phase: "DESCUBRIMIENTO", phaseHistory: [] });
    const r = run(bookingDecision({ phase: "DESCUBRIMIENTO" }), state);
    expect(r.decision.nextAction).toBe("REPLY");
    expect(codes(r)).toContain("booking_blocked");
    expect(r.overrides.find((o) => o.code === "booking_blocked")?.detail).toContain("DESCUBRIMIENTO");
  });

  it("gate: has passed DESCUBRIMIENTO through the decision's own phase", () => {
    // From CONEXION the clamp only reaches DESCUBRIMIENTO: still not past it.
    const r = run(bookingDecision({ phase: "AGENDAR" }), readyState({ phase: "CONEXION_INICIAL", phaseHistory: [] }));
    expect(r.decision.nextAction).toBe("REPLY");
  });

  it("gate: not enough pains", () => {
    const r = run(bookingDecision(), readyState({ pains: [] }));
    expect(r.decision.nextAction).toBe("REPLY");
    expect(r.overrides.find((o) => o.code === "booking_blocked")?.detail).toContain("dolores");
  });

  it("gate: a resolved pain does not count", () => {
    const r = run(bookingDecision(), readyState({ pains: [fact("dolor", { status: "resolved" })] }));
    expect(r.decision.nextAction).toBe("REPLY");
  });

  it("gate: a pain found in this very decision counts", () => {
    const decision = bookingDecision({ facts: { pains: [fact("nuevo")], desires: [], objections: [] } });
    const r = run(decision, readyState({ pains: [] }));
    expect(r.decision.nextAction).toBe("OFFER_BOOKING");
  });

  it("gate: not enough desires", () => {
    const r = run(bookingDecision(), readyState({ desires: [] }));
    expect(r.decision.nextAction).toBe("REPLY");
    expect(r.overrides.find((o) => o.code === "booking_blocked")?.detail).toContain("deseos");
  });

  it("gate: the minimums come from the harness", () => {
    const h = makeTestHarness({ scoring: { ...H.scoring, minPainsBeforeBooking: 2 } });
    expect(run(bookingDecision(), readyState(), false, h).decision.nextAction).toBe("REPLY");
    expect(run(bookingDecision(), readyState({ pains: [fact("a"), fact("b")] }), false, h).decision.nextAction).toBe("OFFER_BOOKING");
  });

  it("gate: score exactly at the threshold is not enough", () => {
    const r = run(bookingDecision({ scoreBreakdown: ratings(5) }), readyState({ scoreBreakdown: {} }));
    expect(r.score).toBe(5);
    expect(r.decision.nextAction).toBe("REPLY");
  });

  it("gate: score just above the threshold passes", () => {
    const decision = bookingDecision({
      scoreBreakdown: [
        { criterionId: "pain_intensity", value: 5, evidence: "x" },
        { criterionId: "desire_clarity", value: 6, evidence: "x" },
        { criterionId: "urgency", value: 5, evidence: "x" },
        { criterionId: "openness", value: 5, evidence: "x" },
        { criterionId: "engagement", value: 5, evidence: "x" },
      ],
    });
    // (5+6+5+5+5)/5 = 5.2
    const r = run(decision, readyState({ scoreBreakdown: {} }));
    expect(r.score).toBe(5.2);
    expect(r.decision.nextAction).toBe("OFFER_BOOKING");
  });

  it.each(["not_asked", "asked", "no", "unclear"] as const)("gate: commitment «%s» blocks", (commitment) => {
    const r = run(bookingDecision({ commitment }), readyState({ commitment: "asked" }));
    expect(r.decision.nextAction).toBe("REPLY");
  });

  it("a given «yes» is not forgotten if the decision says not_asked", () => {
    const r = run(bookingDecision({ commitment: "not_asked" }), readyState({ commitment: "yes" }));
    expect(r.decision.nextAction).toBe("OFFER_BOOKING");
  });

  it.each(["OFFER_BOOKING", "SEND_BOOKING_LINK", "PROPOSE_SLOTS", "REQUEST_SLOT"] as const)("%s is a gated booking action", (nextAction) => {
    const r = run(bookingDecision({ nextAction }), readyState({ pains: [] }));
    expect(r.decision.nextAction).toBe("REPLY");
  });

  it("the downgrade rewrites the brief", () => {
    const decision = bookingDecision({
      nextAction: "SEND_BOOKING_LINK",
      brief: makeBrief({ intent: "send_link", links: ["ENLACE_INTEGRA"], slots: ["lunes 10:00"] }),
    });
    const r = run(decision, readyState({ pains: [] }));
    expect(r.decision.nextAction).toBe("REPLY");
    expect(r.decision.brief?.intent).toBe("reply");
    expect(r.decision.brief?.mustAvoid).toContain("No ofrezcas todavía la llamada");
    expect(r.decision.brief?.links).toEqual([]);
    expect(r.decision.brief?.slots).toEqual([]);
  });

  it("the downgrade drops the booking data of a REQUEST_SLOT", () => {
    const decision = bookingDecision({
      nextAction: "REQUEST_SLOT",
      booking: { offerId: "integra", availabilityText: "martes", timeZone: "", email: "" },
    });
    const r = run(decision, readyState({ pains: [] }));
    expect(r.decision.booking).toBeNull();
  });

  it("does not repeat the mustAvoid entry", () => {
    const decision = bookingDecision({ brief: makeBrief({ mustAvoid: ["No ofrezcas todavía la llamada"] }) });
    const r = run(decision, readyState({ pains: [] }));
    expect(r.decision.brief?.mustAvoid.filter((m) => m === "No ofrezcas todavía la llamada")).toHaveLength(1);
  });

  it("AGENDAR as a phase needs the gate too", () => {
    const decision = makeDecision({ phase: "AGENDAR", nextAction: "REPLY", commitment: "asked" });
    const r = run(decision, readyState({ commitment: "asked" }));
    expect(r.decision.phase).toBe("COMPROMISO");
    expect(codes(r)).toContain("agendar_blocked");
  });

  it("AGENDAR as a phase is kept when the gate holds", () => {
    const r = run(bookingDecision({ phase: "AGENDAR" }));
    expect(r.decision.phase).toBe("AGENDAR");
    expect(r.decision.nextAction).toBe("OFFER_BOOKING");
  });
});

describe("applyPolicy: inbound request for a call", () => {
  const early = (over: Partial<Parameters<typeof makeState>[0]> = {}) =>
    makeState({ phase: "DESCUBRIMIENTO", pains: [fact("dolor")], ...over });
  const decision = (over: Partial<OrchestratorDecision> = {}) =>
    makeDecision({
      phase: "AGENDAR",
      nextAction: "OFFER_BOOKING",
      commitment: "not_asked",
      scoreBreakdown: ratings(2),
      brief: makeBrief({ intent: "offer_booking" }),
      ...over,
    });

  it("lets booking through without commitment, threshold or desires when the lead asked and one pain is known", () => {
    const r = run(decision(), early(), true);
    expect(r.decision.nextAction).toBe("OFFER_BOOKING");
    expect(r.decision.phase).toBe("AGENDAR");
    expect(codes(r)).toEqual(["inbound_booking_exception"]);
  });

  it("needs at least one pain", () => {
    const r = run(decision(), early({ pains: [] }), true);
    expect(r.decision.nextAction).toBe("REPLY");
    expect(r.decision.phase).toBe("CUALIFICACION");
  });

  it("needs the lead to have asked", () => {
    const r = run(decision(), early(), false);
    expect(r.decision.nextAction).toBe("REPLY");
  });

  it("is off when the harness says «gate»", () => {
    const h = makeTestHarness({ scoring: { ...H.scoring, inboundBookingRequest: "gate" } });
    const r = run(decision(), early(), true, h);
    expect(r.decision.nextAction).toBe("REPLY");
  });

  it("a pain from this very decision is enough", () => {
    const r = run(decision({ facts: { pains: [fact("n")], desires: [], objections: [] } }), early({ pains: [] }), true);
    expect(r.decision.nextAction).toBe("OFFER_BOOKING");
  });

  it("a link still needs an offer that fits", () => {
    const d = decision({ nextAction: "SEND_BOOKING_LINK", brief: makeBrief({ intent: "send_link", links: ["ENLACE_INTEGRA"] }) });
    const r = run(d, early(), true);
    expect(r.decision.nextAction).toBe("OFFER_BOOKING");
    expect(codes(r)).toContain("offer_not_fit");
  });
});

describe("applyPolicy: link and slots need a fitting offer", () => {
  const link = (over: Partial<OrchestratorDecision> = {}) =>
    bookingDecision({
      phase: "AGENDAR",
      nextAction: "SEND_BOOKING_LINK",
      brief: makeBrief({ intent: "send_link", links: ["ENLACE_INTEGRA"] }),
      ...over,
    });

  it("passes with a fit offer that exists in the harness", () => {
    const r = run(link());
    expect(r.decision.nextAction).toBe("SEND_BOOKING_LINK");
    expect(r.decision.brief?.links).toEqual(["ENLACE_INTEGRA"]);
  });

  it.each([
    ["undecided", { offerId: null, status: "undecided", reason: "" }],
    ["not_fit", { offerId: "integra", status: "not_fit", reason: "no" }],
    ["fit without id", { offerId: null, status: "fit", reason: "" }],
    ["fit with an unknown id", { offerId: "fantasma", status: "fit", reason: "" }],
  ] as const)("downgrades to OFFER_BOOKING when the offer is %s", (_label, offerFit) => {
    const state = readyState({ offerFit: { offerId: null, status: "undecided", reason: "" } });
    const r = run(link({ offerFit }), state);
    expect(r.decision.nextAction).toBe("OFFER_BOOKING");
    expect(r.decision.brief?.intent).toBe("offer_booking");
    expect(r.decision.brief?.links).toEqual([]);
    expect(r.decision.brief?.slots).toEqual([]);
    expect(codes(r)).toContain("offer_not_fit");
  });

  it("uses the offer fit already in the state when the decision says undecided", () => {
    const r = run(link({ offerFit: { offerId: null, status: "undecided", reason: "" } }));
    expect(r.decision.nextAction).toBe("SEND_BOOKING_LINK");
  });

  it("PROPOSE_SLOTS needs it too", () => {
    const d = link({ nextAction: "PROPOSE_SLOTS", offerFit: { offerId: null, status: "undecided", reason: "" }, brief: makeBrief({ intent: "propose_slots", slots: ["lunes 10:00"] }) });
    const r = run(d, readyState({ offerFit: { offerId: null, status: "undecided", reason: "" } }));
    expect(r.decision.nextAction).toBe("OFFER_BOOKING");
    expect(r.decision.brief?.slots).toEqual([]);
  });

  it("OFFER_BOOKING does not need an offer", () => {
    const r = run(bookingDecision({ offerFit: { offerId: null, status: "undecided", reason: "" } }), readyState({ offerFit: { offerId: null, status: "undecided", reason: "" } }));
    expect(r.decision.nextAction).toBe("OFFER_BOOKING");
  });

  it("the offer downgrade falls to REPLY when the phase does not allow OFFER_BOOKING", () => {
    const phases = H.phases.map((p) => (p.id === "AGENDAR" ? { ...p, allowedActions: ["REPLY" as const, "SEND_BOOKING_LINK" as const] } : p));
    const h = makeTestHarness({ phases });
    const state = readyState({ offerFit: { offerId: null, status: "undecided", reason: "" } });
    const r = run(link({ offerFit: { offerId: null, status: "undecided", reason: "" } }), state, false, h);
    expect(r.decision.nextAction).toBe("REPLY");
    expect(r.decision.brief?.intent).toBe("reply");
  });
});

describe("applyPolicy: action must be allowed in the phase", () => {
  it("downgrades an action the phase does not list", () => {
    const decision = makeDecision({ phase: "DESCUBRIMIENTO", nextAction: "SCHEDULE_FOLLOWUP", followUp: { afterHours: 24, brief: makeBrief({ intent: "follow_up" }) } });
    const r = run(decision, makeState({ phase: "DESCUBRIMIENTO" }));
    expect(r.decision.nextAction).toBe("REPLY");
    expect(r.decision.followUp).toBeNull();
    expect(r.decision.brief?.intent).toBe("reply");
    expect(codes(r)).toContain("action_not_allowed");
  });

  it.each(["HANDOFF", "NO_REPLY", "CLOSE"] as const)("%s is allowed in any phase", (nextAction) => {
    const h = makeTestHarness({ phases: H.phases.map((p) => ({ ...p, allowedActions: ["REPLY" as const] })) });
    const r = run(makeDecision({ nextAction, brief: null }), makeState(), false, h);
    expect(r.decision.nextAction).toBe(nextAction);
    expect(r.overrides).toEqual([]);
  });

  it("keeps a follow-up where the phase allows it", () => {
    const decision = makeDecision({ phase: "OBJECIONES", nextAction: "SCHEDULE_FOLLOWUP", followUp: { afterHours: 24, brief: makeBrief({ intent: "follow_up" }) } });
    const r = run(decision, makeState({ phase: "COMPROMISO" }));
    expect(r.decision.nextAction).toBe("SCHEDULE_FOLLOWUP");
    expect(r.decision.followUp).not.toBeNull();
  });

  it("drops booking / follow-up payloads that do not belong to the action", () => {
    const d = makeDecision({
      booking: { offerId: null, availabilityText: "x", timeZone: "", email: "" },
      followUp: { afterHours: 5, brief: makeBrief() },
    });
    const r = run(d);
    expect(r.decision.booking).toBeNull();
    // REPLY may keep a reminder (answer now, remind later); other actions drop it.
    expect(r.decision.followUp?.afterHours ?? null).toBe(r.decision.nextAction === "REPLY" ? 5 : null);
  });

  it("drops the follow-up for actions that cannot carry one (NO_REPLY)", () => {
    const r = run(makeDecision({ nextAction: "NO_REPLY", brief: null, followUp: { afterHours: 5, brief: makeBrief() } }));
    expect(r.decision.followUp).toBeNull();
  });
});

describe("applyPolicy: name", () => {
  it("nulls addressAs while the name is not confirmed", () => {
    const d = makeDecision({ name: { candidate: "Carmen", status: "to_confirm" }, brief: makeBrief({ addressAs: "Carmen" }) });
    const r = run(d, makeState());
    expect(r.decision.brief?.addressAs).toBeNull();
    expect(codes(r)).toContain("name_unconfirmed");
  });

  it("keeps addressAs when the state has the name confirmed", () => {
    const state = makeState({ name: { value: "Carmen", status: "confirmed" } });
    const d = makeDecision({ name: { candidate: "Carmen", status: "confirmed" }, brief: makeBrief({ addressAs: "Carmen" }) });
    const r = run(d, state);
    expect(r.decision.brief?.addressAs).toBe("Carmen");
    expect(r.overrides).toEqual([]);
  });

  it("keeps addressAs when this very decision confirms the name", () => {
    const d = makeDecision({ name: { candidate: "Carmen", status: "confirmed" }, brief: makeBrief({ addressAs: "carmen" }) });
    const r = run(d, makeState({ name: { value: "Carmen", status: "to_confirm" } }));
    expect(r.decision.brief?.addressAs).toBe("carmen");
  });

  it("corrects an addressAs that is not the confirmed name", () => {
    const state = makeState({ name: { value: "Carmen", status: "confirmed" } });
    const d = makeDecision({ name: { candidate: "Carmen", status: "confirmed" }, brief: makeBrief({ addressAs: "Carla" }) });
    const r = run(d, state);
    expect(r.decision.brief?.addressAs).toBe("Carmen");
    expect(codes(r)).toContain("name_mismatch");
  });

  it("leaves a to_confirm candidate with nameAction none alone (no override, no addressAs)", () => {
    const d = makeDecision({ name: { candidate: "Carmen", status: "to_confirm" }, brief: makeBrief({ nameAction: "none", addressAs: null }) });
    const r = run(d, makeState());
    expect(r.overrides).toEqual([]);
    expect(r.decision.name).toEqual({ candidate: "Carmen", status: "to_confirm" });
  });

  it("applies to the follow-up brief too", () => {
    const d = makeDecision({ phase: "OBJECIONES", nextAction: "SCHEDULE_FOLLOWUP", followUp: { afterHours: 20, brief: makeBrief({ addressAs: "Carmen" }) } });
    const r = run(d);
    expect(r.decision.followUp?.brief.addressAs).toBeNull();
  });
});

describe("applyPolicy: brief clamps", () => {
  it("caps maxBubbles at the harness maximum", () => {
    const r = run(makeDecision({ brief: makeBrief({ maxBubbles: 5 }) }));
    expect(r.decision.brief?.maxBubbles).toBe(3);
    expect(codes(r)).toContain("max_bubbles_clamped");
  });

  it("raises a maxBubbles below 1", () => {
    const r = run(makeDecision({ brief: makeBrief({ maxBubbles: 0 }) }));
    expect(r.decision.brief?.maxBubbles).toBe(1);
  });

  it("keeps a maxBubbles within the cap", () => {
    expect(run(makeDecision({ brief: makeBrief({ maxBubbles: 2 }) }), makeState()).overrides).toEqual([]);
  });

  it("filters link placeholders the harness does not define", () => {
    const d = bookingDecision({ nextAction: "SEND_BOOKING_LINK", phase: "AGENDAR", brief: makeBrief({ intent: "send_link", links: ["ENLACE_INTEGRA", "ENLACE_FANTASMA", "https://evil.example"] }) });
    const r = run(d);
    expect(r.decision.brief?.links).toEqual(["ENLACE_INTEGRA"]);
    const o = r.overrides.find((x) => x.code === "unknown_link_placeholder");
    expect(o?.detail).toContain("ENLACE_FANTASMA");
  });

  it("a null brief stays null (NO_REPLY)", () => {
    const r = run(makeDecision({ nextAction: "NO_REPLY", brief: null }));
    expect(r.decision.brief).toBeNull();
  });
});

describe("applyPolicy: a yes one phase too early (Delfín, 17/12/2026)", () => {
  it("never lets the brief announce a link that does not go out, and asks if she wants it", () => {
    const brief = makeBrief({ intent: "send_link", links: ["ENLACE_AGENDA"], question: null, keyPoints: ["Aquí tienes el formulario, me avisas cuando lo tengas", "Me alegra que quieras dar el paso"] });
    const decision = bookingDecision({ phase: "AGENDAR", nextAction: "SEND_BOOKING_LINK", brief });
    const r = run(decision, readyState({ phase: "CUALIFICACION" }));
    expect(r.decision.nextAction).toBe("REPLY");
    expect(codes(r)).toContain("action_not_allowed");
    expect(r.decision.brief?.links).toEqual([]);
    expect(r.decision.brief?.keyPoints).toEqual(["Me alegra que quieras dar el paso"]);
    expect(r.decision.brief?.question).toMatch(/enlace/);
    expect(r.decision.brief?.mustAvoid.join(" ")).toMatch(/no va ningún enlace/);
    expect(r.decision.brief?.mustAvoid.join(" ")).not.toMatch(/No ofrezcas todavía la llamada/);
  });
});
