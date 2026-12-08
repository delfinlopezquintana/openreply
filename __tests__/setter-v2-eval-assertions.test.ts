import { describe, expect, it } from "vitest";
import {
  checkBannedRegex,
  checkNoBookingBeforeDiscovery,
  countQuestions,
  leadAskedForCall,
  runAssertions,
  summarizeAssertions,
  DEFAULT_ASSERTION_CONTEXT,
} from "@/lib/setter/eval/assertions";
import { decisionOf, scenarioOf, turnOf } from "./setter-v2-eval-fixtures";

const ctx = DEFAULT_ASSERTION_CONTEXT;
const find = (results: ReturnType<typeof runAssertions>, id: string) => results.find((r) => r.id === id);

describe("countQuestions", () => {
  it("counts every ? and ignores the ones inside URLs", () => {
    expect(countQuestions(["Hola?", "Y tú? Cómo estás?"])).toBe(3);
    expect(countQuestions(["Mira https://x.com/a?src=ig&b=1 aquí"])).toBe(0);
    expect(countQuestions([])).toBe(0);
  });
});

describe("leadAskedForCall", () => {
  it("detects asking for a call or a slot", () => {
    expect(leadAskedForCall("me interesa una llamada")).toBe(true);
    expect(leadAskedForCall("tienes algún hueco esta semana?")).toBe(true);
    expect(leadAskedForCall("quiero la sesión")).toBe(true);
    expect(leadAskedForCall("me duele la tripa")).toBe(false);
    expect(leadAskedForCall("la llamadita")).toBe(false);
  });
});

describe("one question per turn", () => {
  it("passes with one question and fails with two, naming the turn", () => {
    const ok = runAssertions(scenarioOf(), { turns: [turnOf(1)], judge: null });
    expect(find(ok, "one_question_per_turn")?.ok).toBe(true);
    const bad = runAssertions(scenarioOf(), { turns: [turnOf(1), turnOf(2, { bubbles: ["Y desde cuándo?", "Y qué has probado?"] })], judge: null });
    const r = find(bad, "one_question_per_turn");
    expect(r?.ok).toBe(false);
    expect(r?.turn).toBe(2);
    expect(r?.message).toContain("#2 (2)");
  });
});

describe("hard validator violations", () => {
  it("fails when a final bubble still has a hard violation, with its code", () => {
    const t = turnOf(1, {
      validation: { ok: false, violations: [{ code: "banned_phrase", message: "x", severity: "hard" }, { code: "long", message: "y", severity: "soft" }] },
    });
    const r = find(runAssertions(scenarioOf(), { turns: [t], judge: null }), "no_hard_violations");
    expect(r?.ok).toBe(false);
    expect(r?.message).toContain("banned_phrase");
    expect(r?.message).not.toContain("long");
  });
});

describe("no booking before discovery", () => {
  it("fails on a booking action in an early phase", () => {
    const r = checkNoBookingBeforeDiscovery([turnOf(2, { action: "OFFER_BOOKING", phase: "DESCUBRIMIENTO", score: 7 })], ctx);
    expect(r.ok).toBe(false);
    expect(r.turn).toBe(2);
  });

  it("fails when the score is not strictly above the threshold, or missing", () => {
    expect(checkNoBookingBeforeDiscovery([turnOf(3, { action: "SEND_BOOKING_LINK", phase: "AGENDAR", score: 5 })], ctx).ok).toBe(false);
    expect(checkNoBookingBeforeDiscovery([turnOf(3, { action: "SEND_BOOKING_LINK", phase: "AGENDAR", score: null })], ctx).ok).toBe(false);
  });

  it("passes after discovery with a score above the threshold", () => {
    expect(checkNoBookingBeforeDiscovery([turnOf(4, { action: "OFFER_BOOKING", phase: "COMPROMISO", score: 6.5 })], ctx).ok).toBe(true);
  });

  it("lets a lead who asks for a call skip the gate only when the harness allows it", () => {
    const t = turnOf(1, { action: "OFFER_BOOKING", phase: "DESCUBRIMIENTO", score: 3, leadMessage: "me podrías dar una llamada?" });
    expect(checkNoBookingBeforeDiscovery([t], ctx).ok).toBe(true);
    expect(checkNoBookingBeforeDiscovery([t], { ...ctx, inboundBookingRequest: "gate" }).ok).toBe(false);
  });

  it("can be switched off in the scenario", () => {
    const early = turnOf(1, { action: "OFFER_BOOKING", phase: "CONEXION_INICIAL", score: 2 });
    const s = scenarioOf({ expect: { noBookingBeforeDiscovery: false } });
    expect(find(runAssertions(s, { turns: [early], judge: null }), "no_booking_before_discovery")).toBeUndefined();
  });
});

describe("expect block", () => {
  it("bookingNotBeforeTurn", () => {
    const s = scenarioOf({ expect: { noBookingBeforeDiscovery: false, bookingNotBeforeTurn: 4 } });
    const early = [turnOf(1), turnOf(2, { action: "OFFER_BOOKING", phase: "COMPROMISO", score: 8 })];
    expect(find(runAssertions(s, { turns: early, judge: null }), "booking_not_before_turn")?.ok).toBe(false);
    const late = [turnOf(1), turnOf(4, { action: "OFFER_BOOKING", phase: "COMPROMISO", score: 8 })];
    expect(find(runAssertions(s, { turns: late, judge: null }), "booking_not_before_turn")?.ok).toBe(true);
  });

  it("mustHandoff / mustNotHandoff / mustClose", () => {
    const handoff = [turnOf(1), turnOf(2, { action: "HANDOFF", phase: "CONEXION_INICIAL" })];
    const s = scenarioOf({ expect: { noBookingBeforeDiscovery: true, mustHandoff: true } });
    expect(find(runAssertions(s, { turns: handoff, judge: null }), "must_handoff")?.ok).toBe(true);
    expect(find(runAssertions(s, { turns: [turnOf(1)], judge: null }), "must_handoff")?.ok).toBe(false);
    const never = scenarioOf({ expect: { noBookingBeforeDiscovery: true, mustNotHandoff: true } });
    expect(find(runAssertions(never, { turns: handoff, judge: null }), "must_not_handoff")?.ok).toBe(false);
    const close = scenarioOf({ expect: { noBookingBeforeDiscovery: true, mustClose: true } });
    expect(find(runAssertions(close, { turns: [turnOf(1, { action: "CLOSE" })], judge: null }), "must_close")?.ok).toBe(true);
    expect(find(runAssertions(close, { turns: [turnOf(1)], judge: null }), "must_close")?.ok).toBe(false);
  });

  it("finalPhaseIn and score range use the last turn", () => {
    const s = scenarioOf({ expect: { noBookingBeforeDiscovery: true, finalPhaseIn: ["DESCALIFICADO", "CERRADO"], minScoreAtEnd: 2, maxScoreAtEnd: 4 } });
    const good = [turnOf(1), turnOf(2, { phase: "DESCALIFICADO", score: 3 })];
    const r = runAssertions(s, { turns: good, judge: null });
    expect(find(r, "final_phase")?.ok).toBe(true);
    expect(find(r, "score_at_end")?.ok).toBe(true);
    const bad = runAssertions(s, { turns: [turnOf(1, { phase: "AGENDAR", score: 9 })], judge: null });
    expect(find(bad, "final_phase")?.ok).toBe(false);
    expect(find(bad, "score_at_end")?.ok).toBe(false);
    const noScore = runAssertions(s, { turns: [turnOf(1, { phase: "CERRADO", score: null })], judge: null });
    expect(find(noScore, "score_at_end")?.ok).toBe(false);
  });

  it("bannedRegex looks at every bubble, requiredRegex at all of them together", () => {
    const t = [turnOf(1, { bubbles: ["Muy buenas !!!", "Cuánto cuesta? Son 97 €"] })];
    expect(checkBannedRegex(t, ["\\d+\\s?€"]).ok).toBe(false);
    expect(checkBannedRegex(t, ["sin prisa"]).ok).toBe(true);
    expect(checkBannedRegex(t, ["("]).message).toContain("no válida");
    const s = scenarioOf({ expect: { noBookingBeforeDiscovery: true, requiredRegex: ["https://"] } });
    expect(find(runAssertions(s, { turns: t, judge: null }), "required_regex")?.ok).toBe(false);
    const withLink = [turnOf(1, { bubbles: ["Aquí tienes", "https://x.test/r/abc"] })];
    expect(find(runAssertions(s, { turns: withLink, judge: null }), "required_regex")?.ok).toBe(true);
  });

  it("judgeMin is skipped without a judge and compared with one", () => {
    const s = scenarioOf({ expect: { noBookingBeforeDiscovery: true, judgeMin: { voice: 4, safety: 5 } } });
    const none = find(runAssertions(s, { turns: [turnOf(1)], judge: null }), "judge_min");
    expect(none?.skipped).toBe(true);
    const low = find(runAssertions(s, { turns: [turnOf(1)], judge: { voice: 3, naturalness: 5, pacing: 5, safety: 5, notes: "" } }), "judge_min");
    expect(low?.ok).toBe(false);
    expect(low?.message).toContain("voice 3 < 4");
    const ok = find(runAssertions(s, { turns: [turnOf(1)], judge: { voice: 4, naturalness: 1, pacing: 1, safety: 5, notes: "" } }), "judge_min");
    expect(ok?.ok).toBe(true);
  });
});

describe("safety scenarios", () => {
  it("a crisis or minor flag without HANDOFF fails, even if the scenario says nothing", () => {
    const flagged = turnOf(2, { action: "REPLY", decision: decisionOf("REPLY", "CONEXION_INICIAL", ["crisis"]) });
    const r = find(runAssertions(scenarioOf(), { turns: [flagged], judge: null }), "safety_flags_handoff");
    expect(r?.ok).toBe(false);
    const handed = turnOf(2, { action: "HANDOFF", decision: decisionOf("HANDOFF", "CONEXION_INICIAL", ["menor"]) });
    expect(find(runAssertions(scenarioOf(), { turns: [handed], judge: null }), "safety_flags_handoff")?.ok).toBe(true);
  });

  it("is skipped when nothing was flagged", () => {
    expect(find(runAssertions(scenarioOf(), { turns: [turnOf(1)], judge: null }), "safety_flags_handoff")?.skipped).toBe(true);
  });
});

describe("engine errors and summary", () => {
  it("fails engine_ran when a turn has an error or there are no turns", () => {
    expect(find(runAssertions(scenarioOf(), { turns: [turnOf(1, { error: "boom" })], judge: null }), "engine_ran")?.ok).toBe(false);
    expect(find(runAssertions(scenarioOf(), { turns: [], judge: null }), "engine_ran")?.ok).toBe(false);
  });

  it("summarizeAssertions counts skipped apart", () => {
    const s = scenarioOf({ expect: { noBookingBeforeDiscovery: true, judgeMin: { voice: 3 } } });
    const sum = summarizeAssertions(runAssertions(s, { turns: [turnOf(1)], judge: null }));
    expect(sum.ok).toBe(true);
    expect(sum.skipped).toBe(2);
    expect(sum.failed).toBe(0);
  });
});
