import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { CrmEventSchema, initialConversationState, type ConversationState } from "@/lib/setter/core/types";
import { diffCrmEvents, scoreChanged, toOutboxItems, type CrmDiffContext } from "@/lib/setter/crm/events";

const NOW = new Date("2026-12-08T10:00:00.000Z");

function ctx(over: Partial<CrmDiffContext> = {}): CrmDiffContext {
  return {
    stageBefore: "OPEN",
    stageAfter: "OPEN",
    client: "nahum",
    account: "nahum.melgar",
    participantId: "17841400000000001",
    username: "marta_lopez",
    now: NOW,
    newId: randomUUID,
    ...over,
  };
}

function state(over: Partial<ConversationState> = {}): ConversationState {
  return { ...initialConversationState("conv-1", "V2"), turns: 3, ...over };
}

const types = (events: { type: string }[]) => events.map((e) => e.type);

describe("diffCrmEvents", () => {
  it("emits only lead.created when there is no previous state", () => {
    const events = diffCrmEvents(null, state({ phase: "DESCUBRIMIENTO", score: 3 }), ctx());
    expect(types(events)).toEqual(["lead.created"]);
    expect(events[0].lead).toMatchObject({ participantId: "17841400000000001", username: "marta_lopez", stage: "OPEN", phase: "DESCUBRIMIENTO", score: 3 });
    expect(events[0].previous).toEqual({});
    expect(events[0].occurredAt).toBe(NOW.toISOString());
  });

  it("treats prev.turns === 0 as creation", () => {
    const prev = state({ turns: 0 });
    expect(types(diffCrmEvents(prev, state({ phase: "DESCUBRIMIENTO" }), ctx()))).toEqual(["lead.created"]);
  });

  it("emits nothing when nothing relevant changed", () => {
    const s = state({ score: 6.1 });
    expect(diffCrmEvents(s, state({ score: 6.2 }), ctx())).toEqual([]);
  });

  it("emits phase_changed with the previous phase", () => {
    const events = diffCrmEvents(state({ phase: "DESCUBRIMIENTO" }), state({ phase: "CUALIFICACION" }), ctx());
    expect(types(events)).toEqual(["lead.phase_changed"]);
    expect(events[0].lead.phase).toBe("CUALIFICACION");
    expect(events[0].previous.phase).toBe("DESCUBRIMIENTO");
  });

  it("emits stage_changed from ctx stages", () => {
    const events = diffCrmEvents(state(), state(), ctx({ stageBefore: "OPEN", stageAfter: "CALL_BOOKED" }));
    expect(types(events)).toEqual(["lead.stage_changed"]);
    expect(events[0].lead.stage).toBe("CALL_BOOKED");
    expect(events[0].previous.stage).toBe("OPEN");
  });

  it("emits several events in a stable order with distinct ids", () => {
    const events = diffCrmEvents(
      state({ phase: "COMPROMISO", score: 5.5 }),
      state({ phase: "AGENDAR", score: 7 }),
      ctx({ stageAfter: "LINK_SENT", threshold: 5 })
    );
    expect(types(events)).toEqual(["lead.phase_changed", "lead.score_changed", "lead.stage_changed"]);
    expect(new Set(events.map((e) => e.id)).size).toBe(3);
    for (const e of events) expect(CrmEventSchema.safeParse(e).success).toBe(true);
  });

  it("takes categories from the state and falls back to the decided offer", () => {
    const tagged = diffCrmEvents(null, state({ categories: { offerInterest: "activa", origen: "reel" } }), ctx());
    expect(tagged[0].lead.categories).toEqual({ offerInterest: "activa", origen: "reel" });

    const fit = diffCrmEvents(null, state({ offerFit: { offerId: "integra", status: "fit", reason: "contiene SIBO" } }), ctx());
    expect(fit[0].lead.categories).toEqual({ offerInterest: "integra" });

    const notFit = diffCrmEvents(null, state({ offerFit: { offerId: null, status: "not_fit", reason: "x" } }), ctx());
    expect(notFit[0].lead.categories).toEqual({ offerInterest: "no_encaja" });
    expect(JSON.stringify(fit)).not.toContain("SIBO");
  });
});

describe("scoreChanged rule", () => {
  it("ignores movement inside the same whole number", () => {
    expect(scoreChanged(6.1, 6.2)).toBe(false);
    expect(scoreChanged(6.0, 6.9)).toBe(false);
  });
  it("fires when the integer part changes", () => {
    expect(scoreChanged(5.9, 6.0)).toBe(true);
    expect(scoreChanged(6.9, 6.0)).toBe(false);
    expect(scoreChanged(6.5, 5.4)).toBe(true);
  });
  it("fires when crossing the booking threshold (strictly greater)", () => {
    expect(scoreChanged(5.0, 5.4, 5)).toBe(true); // 5.0 is not above 5, 5.4 is
    expect(scoreChanged(5.4, 5.8, 5)).toBe(false);
  });
  it("fires on null transitions, not on null -> null", () => {
    expect(scoreChanged(null, 3)).toBe(true);
    expect(scoreChanged(3, null)).toBe(true);
    expect(scoreChanged(null, null)).toBe(false);
  });
});

describe("toOutboxItems", () => {
  it("builds unique dedupe keys per type", () => {
    const events = diffCrmEvents(state({ phase: "COMPROMISO" }), state({ phase: "AGENDAR", score: 8 }), ctx({ stageAfter: "LINK_SENT" }));
    const items = toOutboxItems(events, { conversationId: "conv-1", triggerMessageId: "mid-9" });
    expect(items.map((i) => i.dedupeKey)).toEqual([
      "conv-1:lead.phase_changed:mid-9",
      "conv-1:lead.score_changed:mid-9",
      "conv-1:lead.stage_changed:mid-9",
    ]);
  });
});
