import { describe, expect, it } from "vitest";
import { applyPolicy, NO_AGENDA_YET } from "@/lib/setter/core/policy";
import { sanitizeBubbles, validateBubbles } from "@/lib/setter/core/validators";
import { mentionsAgendaEarly } from "@/lib/setter/core/validators/early-agenda";
import { leadReplies } from "@/lib/setter/engine/context";
import type { OrchestratorDecision, ScoreEntry } from "@/lib/setter/core/types";
import type { ThreadMessage } from "@/lib/setter/thread";
import { makeTestHarness } from "./fixtures/setter-v2-harness";
import { makeBrief, makeCtx, makeDecision, makeState, NOW, readyState } from "./setter-v2-core-helpers";

const H = makeTestHarness();
const ratings = (v: number): ScoreEntry[] =>
  ["pain_intensity", "desire_clarity"].map((criterionId) => ({ criterionId, value: v, evidence: "x" }));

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

describe("booking gate: minimum replies from the person", () => {
  it("blocks the call while she has written back fewer times than the harness asks", () => {
    const r = applyPolicy({ decision: bookingDecision(), state: readyState(), harness: H, leadAskedForCall: false, leadReplies: 2 });
    expect(r.decision.nextAction).toBe("REPLY");
    expect(r.overrides.find((o) => o.code === "booking_blocked")?.detail).toContain("solo ha contestado 2 veces");
    expect(r.decision.brief?.mustAvoid).toContain(NO_AGENDA_YET);
  });

  it("opens once she has written back enough times", () => {
    const r = applyPolicy({ decision: bookingDecision(), state: readyState(), harness: H, leadAskedForCall: false, leadReplies: 5 });
    expect(r.decision.nextAction).toBe("OFFER_BOOKING");
    expect(r.decision.brief?.mustAvoid).not.toContain(NO_AGENDA_YET);
  });

  it("her own request still goes through with one pain (inboundBookingRequest)", () => {
    const r = applyPolicy({ decision: bookingDecision(), state: readyState(), harness: H, leadAskedForCall: true, leadReplies: 1 });
    expect(r.decision.nextAction).toBe("OFFER_BOOKING");
  });

  it("a plain early REPLY is told not to mention the agenda", () => {
    const decision = makeDecision({ phase: "DESCUBRIMIENTO", nextAction: "REPLY", brief: makeBrief() });
    const r = applyPolicy({ decision, state: makeState({ phase: "CONEXION_INICIAL" }), harness: H, leadAskedForCall: false, leadReplies: 1 });
    expect(r.decision.brief?.mustAvoid).toContain(NO_AGENDA_YET);
  });

  it("once the conversation reached AGENDAR, the agenda may be talked about", () => {
    const at = NOW.toISOString();
    const state = readyState({ phase: "SEGUIMIENTO", phaseHistory: [{ phase: "AGENDAR", at }], commitment: "not_asked" });
    const decision = makeDecision({ phase: "SEGUIMIENTO", nextAction: "REPLY", brief: makeBrief() });
    const r = applyPolicy({ decision, state, harness: H, leadAskedForCall: false, leadReplies: 2 });
    expect(r.decision.brief?.mustAvoid ?? []).not.toContain(NO_AGENDA_YET);
  });
});

describe("leadReplies", () => {
  const msg = (id: string, direction: ThreadMessage["direction"]): ThreadMessage =>
    ({ id, direction, text: id, createdAt: NOW }) as ThreadMessage;

  it("counts runs of incoming messages, not bubbles", () => {
    const thread = [msg("a", "outgoing"), msg("b", "incoming"), msg("c", "incoming"), msg("d", "outgoing"), msg("e", "incoming")];
    expect(leadReplies(thread)).toBe(2);
    expect(leadReplies([])).toBe(0);
  });
});

describe("early agenda validator", () => {
  const closed = { brief: makeBrief({ mustAvoid: [NO_AGENDA_YET] }) };

  it("detects agenda announcements and call invitations", () => {
    expect(mentionsAgendaEarly("Por cierto, estoy abriendo agenda para llamadas esta semana")).toBe(true);
    expect(mentionsAgendaEarly("Me quedan pocas plazas")).toBe(true);
    expect(mentionsAgendaEarly("Te apetece que lo veamos en una llamada?")).toBe(true);
    expect(mentionsAgendaEarly("Tengo una llamada gratuita de valoración")).toBe(true);
  });

  it("lets the price go to the call and ordinary talk through", () => {
    expect(mentionsAgendaEarly("El precio depende de tu caso y eso se ve en la llamada")).toBe(false);
    expect(mentionsAgendaEarly("Y desde cuándo te pasa?")).toBe(false);
  });

  it("is a hard violation only while the gate is closed", () => {
    const bubbles = ["Qué bien que me escribas", "Estoy abriendo agenda para llamadas, por si te interesa"];
    const closedCodes = validateBubbles(bubbles, makeCtx(closed)).violations.filter((v) => v.severity === "hard").map((v) => v.code);
    expect(closedCodes).toContain("early_agenda");
    const open = validateBubbles(bubbles, makeCtx()).violations.map((v) => v.code);
    expect(open).not.toContain("early_agenda");
  });

  it("the sanitizer drops the sentence and keeps the rest", () => {
    const out = sanitizeBubbles(["Me alegra que me escribas. Estoy abriendo agenda para llamadas.", "Qué es lo que más te pesa ahora?"], makeCtx(closed));
    expect(out).toEqual(["Me alegra que me escribas.", "Qué es lo que más te pesa ahora?"]);
  });
});
