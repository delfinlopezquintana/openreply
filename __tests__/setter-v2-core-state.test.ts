import { describe, expect, it } from "vitest";
import { reduceState } from "@/lib/setter/core/state";
import { ConversationStateSchema } from "@/lib/setter/core/types";
import { fact, makeBrief, makeDecision, makeState, NOW } from "./setter-v2-core-helpers";

const at = NOW.toISOString();
const reduce = (prevOver = {}, decOver = {}, score: number | null = null) =>
  reduceState(makeState(prevOver), makeDecision(decOver), score, NOW);

describe("reduceState: bookkeeping", () => {
  it("increments turns and version, and returns a valid state without mutating prev", () => {
    const prev = makeState({ turns: 4, version: 7 });
    const frozen = structuredClone(prev);
    const next = reduceState(prev, makeDecision(), null, NOW);
    expect(next.turns).toBe(5);
    expect(next.version).toBe(8);
    expect(prev).toEqual(frozen);
    expect(() => ConversationStateSchema.parse(next)).not.toThrow();
  });

  it("stores score, nextAction and the rolling summary", () => {
    const next = reduce({ rollingSummary: "viejo" }, { nextAction: "NO_REPLY", rollingSummary: "nuevo" }, 6.4);
    expect(next.score).toBe(6.4);
    expect(next.nextAction).toBe("NO_REPLY");
    expect(next.rollingSummary).toBe("nuevo");
  });

  it("keeps the previous summary when the decision's is empty", () => {
    expect(reduce({ rollingSummary: "viejo" }, { rollingSummary: "  " }).rollingSummary).toBe("viejo");
  });

  it("keeps ids, engine and summaryThroughMessageId", () => {
    const next = reduce({ summaryThroughMessageId: "m9", engine: "SHADOW" });
    expect(next.conversationId).toBe("conv-1");
    expect(next.engine).toBe("SHADOW");
    expect(next.summaryThroughMessageId).toBe("m9");
  });
});

describe("reduceState: phase", () => {
  it("appends to phaseHistory only when the phase changes", () => {
    const same = reduce({ phase: "DESCUBRIMIENTO" }, { phase: "DESCUBRIMIENTO" });
    expect(same.phaseHistory).toEqual([]);
    const moved = reduce({ phase: "DESCUBRIMIENTO" }, { phase: "CUALIFICACION" });
    expect(moved.phase).toBe("CUALIFICACION");
    expect(moved.phaseHistory).toEqual([{ phase: "CUALIFICACION", at }]);
  });

  it("keeps earlier history", () => {
    const prev = [{ phase: "DESCUBRIMIENTO" as const, at: "2026-12-01T00:00:00.000Z" }];
    const next = reduce({ phase: "DESCUBRIMIENTO", phaseHistory: prev }, { phase: "CUALIFICACION" });
    expect(next.phaseHistory).toHaveLength(2);
    expect(next.phaseHistory[0]).toEqual(prev[0]);
  });
});

describe("reduceState: score breakdown", () => {
  it("stamps entries with `at` and keeps the ones the decision does not mention", () => {
    const next = reduce(
      { scoreBreakdown: { urgency: { value: 3, evidence: "antes", at: "2026-12-01T00:00:00.000Z" } } },
      { scoreBreakdown: [{ criterionId: "pain_intensity", value: 7, evidence: "dolor fuerte" }] }
    );
    expect(next.scoreBreakdown.pain_intensity).toEqual({ value: 7, evidence: "dolor fuerte", at });
    expect(next.scoreBreakdown.urgency.value).toBe(3);
  });

  it("a new rating replaces the old one", () => {
    const next = reduce(
      { scoreBreakdown: { urgency: { value: 3, evidence: "antes", at: "t" } } },
      { scoreBreakdown: [{ criterionId: "urgency", value: 9, evidence: "ahora" }] }
    );
    expect(next.scoreBreakdown.urgency).toEqual({ value: 9, evidence: "ahora", at });
  });
});

describe("reduceState: facts", () => {
  it("adds new facts", () => {
    const next = reduce({}, { facts: { pains: [fact("a")], desires: [fact("d")], objections: [] } });
    expect(next.pains.map((f) => f.id)).toEqual(["a"]);
    expect(next.desires.map((f) => f.id)).toEqual(["d"]);
    expect(next.pains[0].status).toBe("new");
  });

  it("updates a known id: text, intensity and evidence replaced, status «updated»", () => {
    const next = reduce(
      { pains: [fact("a", { text: "viejo", intensity: 2, evidence: "e1" })] },
      { facts: { pains: [fact("a", { text: "nuevo", intensity: 5, evidence: "e2", status: "updated" })], desires: [], objections: [] } }
    );
    expect(next.pains).toHaveLength(1);
    expect(next.pains[0]).toMatchObject({ text: "nuevo", intensity: 5, evidence: "e2", status: "updated" });
  });

  it("a known id reported as «new» is still the same fact", () => {
    const next = reduce({ pains: [fact("a")] }, { facts: { pains: [fact("a", { text: "otra vez" })], desires: [], objections: [] } });
    expect(next.pains).toHaveLength(1);
    expect(next.pains[0].text).toBe("otra vez");
    expect(next.pains[0].status).toBe("updated");
  });

  it("a null intensity keeps the one we knew", () => {
    const next = reduce({ pains: [fact("a", { intensity: 4 })] }, { facts: { pains: [fact("a", { intensity: null, status: "updated" })], desires: [], objections: [] } });
    expect(next.pains[0].intensity).toBe(4);
  });

  it("«resolved» keeps the fact with that status", () => {
    const next = reduce({ pains: [fact("a")] }, { facts: { pains: [fact("a", { status: "resolved" })], desires: [], objections: [] } });
    expect(next.pains).toHaveLength(1);
    expect(next.pains[0].status).toBe("resolved");
  });

  it("untouched facts stay", () => {
    const next = reduce({ pains: [fact("a"), fact("b")] }, { facts: { pains: [fact("b", { status: "updated" })], desires: [], objections: [] } });
    expect(next.pains.map((f) => f.id)).toEqual(["a", "b"]);
  });

  it("tracks the handled flag of objections", () => {
    const open = { ...fact("precio"), handled: false };
    const first = reduce({}, { facts: { pains: [], desires: [], objections: [open] } });
    expect(first.objections[0].handled).toBe(false);
    const second = reduceState(first, makeDecision({ facts: { pains: [], desires: [], objections: [{ ...open, status: "updated", handled: true }] } }), null, NOW);
    expect(second.objections).toHaveLength(1);
    expect(second.objections[0].handled).toBe(true);
  });
});

describe("reduceState: offer fit and categories", () => {
  it("stores the fit and tags offerInterest with the offer id", () => {
    const next = reduce({}, { offerFit: { offerId: "integra", status: "fit", reason: "ok" } });
    expect(next.offerFit.status).toBe("fit");
    expect(next.categories.offerInterest).toBe("integra");
  });

  it("tags «no_encaja» when it does not fit", () => {
    const next = reduce({}, { offerFit: { offerId: null, status: "not_fit", reason: "menor" } });
    expect(next.categories.offerInterest).toBe("no_encaja");
  });

  it("undecided changes nothing and does not erase a fit already known", () => {
    const prev = { offerFit: { offerId: "activa", status: "fit" as const, reason: "ok" }, categories: { offerInterest: "activa", otra: "x" } };
    const next = reduce(prev, { offerFit: { offerId: null, status: "undecided", reason: "" } });
    expect(next.offerFit.offerId).toBe("activa");
    expect(next.categories).toEqual({ offerInterest: "activa", otra: "x" });
  });

  it("a fit can change to another offer", () => {
    const next = reduce({ categories: { offerInterest: "activa" } }, { offerFit: { offerId: "integra", status: "fit", reason: "" } });
    expect(next.categories.offerInterest).toBe("integra");
  });
});

describe("reduceState: commitment", () => {
  it("takes the decision's value", () => {
    expect(reduce({ commitment: "not_asked" }, { commitment: "asked" }).commitment).toBe("asked");
    expect(reduce({ commitment: "asked" }, { commitment: "no" }).commitment).toBe("no");
  });

  it("does not regress yes → not_asked", () => {
    expect(reduce({ commitment: "yes" }, { commitment: "not_asked" }).commitment).toBe("yes");
  });

  it("yes → no is a real change", () => {
    expect(reduce({ commitment: "yes" }, { commitment: "no" }).commitment).toBe("no");
  });
});

describe("reduceState: name", () => {
  it("keeps the candidate while it is to_confirm", () => {
    const next = reduce({}, { name: { candidate: "Carmen", status: "to_confirm" } });
    expect(next.name).toEqual({ value: "Carmen", status: "to_confirm" });
  });

  it("sets the value when confirmed", () => {
    const next = reduce({ name: { value: "Carmen", status: "to_confirm" } }, { name: { candidate: "Carmen", status: "confirmed" } });
    expect(next.name).toEqual({ value: "Carmen", status: "confirmed" });
  });

  it("a confirmed name is not lost when the decision stops mentioning it", () => {
    const next = reduce({ name: { value: "Carmen", status: "confirmed" } }, { name: { candidate: null, status: "unknown" } });
    expect(next.name).toEqual({ value: "Carmen", status: "confirmed" });
  });

  it("declined clears the value", () => {
    const next = reduce({ name: { value: "Carmen", status: "confirmed" } }, { name: { candidate: null, status: "declined" } });
    expect(next.name).toEqual({ value: null, status: "declined" });
  });

  it("unknown stays unknown", () => {
    expect(reduce({}, {}).name).toEqual({ value: null, status: "unknown" });
  });
});

describe("reduceState: follow-up, flags", () => {
  it("schedules the follow-up afterHours from now", () => {
    const brief = makeBrief({ intent: "follow_up" });
    const next = reduce({}, { nextAction: "SCHEDULE_FOLLOWUP", followUp: { afterHours: 22, brief } });
    expect(next.followUp).toEqual({ at: new Date(NOW.getTime() + 22 * 3_600_000).toISOString(), brief });
  });

  it("clears the follow-up when the decision has none", () => {
    const prev = { followUp: { at, brief: makeBrief() } };
    expect(reduce(prev, {}).followUp).toBeNull();
  });

  it("unions the sensitive flags without duplicates", () => {
    const next = reduce({ sensitiveFlags: ["medicacion"] }, { sensitiveFlags: ["medicacion", "embarazo"] });
    expect(next.sensitiveFlags).toEqual(["medicacion", "embarazo"]);
  });
});
