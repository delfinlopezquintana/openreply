import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { CrmEventSchema, initialConversationState, type ConversationState, type CrmEvent } from "@/lib/setter/core/types";
import { diffCrmEvents } from "@/lib/setter/crm/events";
import { assertNoSensitiveData, projectEvent, projectEvents } from "@/lib/setter/crm/field-policy";
import { TEST_HARNESS } from "./fixtures/setter-v2-harness";

const POLICY = TEST_HARNESS.crm.fieldPolicy;
const SENTINELS = ["SIBO", "reflujo", "medicación", "ansiedad_XYZ", "embarazada_Q"];

function baseEvent(over: Partial<CrmEvent["lead"]> = {}, previous: CrmEvent["previous"] = {}): CrmEvent {
  return CrmEventSchema.parse({
    id: randomUUID(),
    type: "lead.score_changed",
    occurredAt: "2026-12-08T10:00:00.000Z",
    client: "nahum",
    account: "nahum.melgar",
    lead: { participantId: "p1", username: "marta", stage: "LINK_SENT", phase: "AGENDAR", score: 7.4, categories: { offerInterest: "integra" }, ...over },
    previous,
  });
}

describe("projectEvent", () => {
  it("keeps only allowed fields", () => {
    const e = projectEvent(baseEvent(), { allow: ["phase"], categories: {}, deny: [] });
    expect(e.lead).toEqual({ participantId: "p1", username: "marta", phase: "AGENDAR", categories: {} });
  });

  it("maps stage, phase, score and offerInterest, also in previous", () => {
    const e = projectEvent(
      baseEvent({}, { stage: "OPEN", phase: "COMPROMISO", score: 5 }),
      { allow: ["stage", "phase", "score", "offerInterest"], categories: { offerInterest: ["integra", "activa"] }, deny: [] }
    );
    expect(e.lead).toMatchObject({ stage: "LINK_SENT", phase: "AGENDAR", score: 7.4, categories: { offerInterest: "integra" } });
    expect(e.previous).toEqual({ stage: "OPEN", phase: "COMPROMISO", score: 5 });
  });

  it("drops category values outside the list and categories not listed", () => {
    const ev = baseEvent({ categories: { offerInterest: "fuera_de_lista", origen: "reel", otra: "x" } });
    const e = projectEvent(ev, { allow: ["offerInterest"], categories: { offerInterest: ["integra"], origen: ["reel"] }, deny: [] });
    expect(e.lead.categories).toEqual({ origen: "reel" });
  });

  it("drops offerInterest when it is not in allow even if listed in categories", () => {
    const e = projectEvent(baseEvent(), { allow: ["phase"], categories: { offerInterest: ["integra"] }, deny: [] });
    expect(e.lead.categories).toEqual({});
  });

  it("deny beats allow", () => {
    const e = projectEvent(baseEvent(), {
      allow: ["stage", "phase", "score", "offerInterest"],
      categories: { offerInterest: ["integra"] },
      deny: ["score", "offerInterest", "lead.phase"],
    });
    expect(e.lead.score).toBeUndefined();
    expect(e.lead.phase).toBeUndefined();
    expect(e.lead.stage).toBe("LINK_SENT");
    expect(e.lead.categories).toEqual({});
  });

  it("a category named like a denied free-text field never passes", () => {
    const ev = baseEvent({ categories: { pains: "SIBO", desires: "x" } });
    const e = projectEvent(ev, { allow: [], categories: { pains: ["SIBO"], desires: ["x"] }, deny: ["pains", "Desires"] });
    expect(e.lead.categories).toEqual({});
  });

  it("ignores prototype keys", () => {
    const ev = baseEvent({ categories: { constructor: "x", toString: "y" } });
    const e = projectEvent(ev, { allow: [], categories: {}, deny: [] });
    expect(e.lead.categories).toEqual({});
  });

  it("nulls the username when denied", () => {
    expect(projectEvent(baseEvent(), { allow: [], categories: {}, deny: ["username"] }).lead.username).toBeNull();
  });

  it("output always parses with the strict schema", () => {
    const e = projectEvent(baseEvent(), POLICY);
    expect(CrmEventSchema.safeParse(e).success).toBe(true);
  });
});

describe("projectEvents (whole harness step)", () => {
  const events = [
    baseEvent(),
    { ...baseEvent(), type: "lead.phase_changed" as const },
    { ...baseEvent(), type: "lead.stage_changed" as const },
    { ...baseEvent(), type: "lead.created" as const },
  ];
  it("returns [] when the CRM is disabled", () => {
    expect(projectEvents(events, TEST_HARNESS.crm)).toEqual([]);
  });
  it("filters by enabled event types", () => {
    const out = projectEvents(events, { ...TEST_HARNESS.crm, enabled: true, events: ["lead.phase_changed", "lead.created"] });
    expect(out.map((e) => e.type)).toEqual(["lead.phase_changed", "lead.created"]);
  });
  it("drops change events whose field is not allowed", () => {
    const crm = { ...TEST_HARNESS.crm, enabled: true, fieldPolicy: { ...POLICY, allow: ["phase" as const] } };
    expect(projectEvents(events, crm).map((e) => e.type)).toEqual(["lead.phase_changed", "lead.created"]);
  });
});

describe("assertNoSensitiveData", () => {
  it("throws on a denied key at any depth, case-insensitive", () => {
    expect(() => assertNoSensitiveData({ a: { b: [{ Pains: [] }] } }, ["pains"])).toThrow(/a\.b\[0\]\.Pains/);
  });
  it("throws on a dotted path", () => {
    expect(() => assertNoSensitiveData({ lead: { score: 1 } }, ["lead.score"])).toThrow();
  });
  it("passes a clean payload and tolerates cycles", () => {
    const o: Record<string, unknown> = { x: 1 };
    o.self = o;
    expect(() => assertNoSensitiveData(o, ["pains"])).not.toThrow();
  });
});

// ─── Property-style: no sentinel ever leaves, whatever the state looks like ──

/** Small deterministic PRNG (mulberry32). */
function rng(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomState(r: () => number, turns: number): ConversationState {
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)];
  const sentinel = () => `${pick(SENTINELS)} ${pick(SENTINELS)}`;
  const fact = (i: number) => ({ id: `f${i}_${pick(SENTINELS)}`, text: sentinel(), intensity: 1 + Math.floor(r() * 5), evidence: sentinel(), status: "new" as const });
  const list = (n: number) => Array.from({ length: Math.floor(r() * n) }, (_, i) => fact(i));
  const base = initialConversationState("conv-" + Math.floor(r() * 1e6), "V2");
  return {
    ...base,
    turns,
    phase: pick(["CONEXION_INICIAL", "DESCUBRIMIENTO", "CUALIFICACION", "COMPROMISO", "OBJECIONES", "AGENDAR", "NURTURE", "DESCALIFICADO"] as const),
    score: r() < 0.2 ? null : Math.round(r() * 100) / 10,
    scoreBreakdown: { dolor: { value: 5, evidence: sentinel(), at: "2026-12-08T10:00:00.000Z" } },
    pains: list(4),
    desires: list(4),
    objections: list(3).map((f) => ({ ...f, handled: r() < 0.5 })),
    offerFit: { offerId: r() < 0.5 ? "integra" : r() < 0.5 ? sentinel() : null, status: pick(["undecided", "fit", "not_fit"] as const), reason: sentinel() },
    name: { value: sentinel(), status: "confirmed" },
    rollingSummary: sentinel() + " " + sentinel(),
    sensitiveFlags: [pick(SENTINELS), "medicacion"],
    // Hostile categories: the orchestrator tagged things it must not have.
    categories: {
      offerInterest: r() < 0.5 ? "activa" : sentinel(),
      salud: sentinel(),
      pains: sentinel(),
      ...(r() < 0.5 ? { [pick(SENTINELS)]: sentinel() } : {}),
    },
  };
}

describe("property: no sensitive data ever leaves the setter", () => {
  it("projected events never contain sentinels or denied keys", () => {
    const r = rng(20261208);
    let total = 0;
    for (let i = 0; i < 400; i++) {
      const prev = r() < 0.15 ? null : randomState(r, 1 + Math.floor(r() * 5));
      const next = randomState(r, (prev?.turns ?? 0) + 1);
      const events = diffCrmEvents(prev, next, {
        stageBefore: r() < 0.5 ? "OPEN" : "LINK_SENT",
        stageAfter: r() < 0.5 ? "OPEN" : "CALL_BOOKED",
        client: "nahum",
        account: "nahum.melgar",
        participantId: "17841400000000001",
        username: "marta_lopez",
        now: new Date("2026-12-08T10:00:00.000Z"),
        newId: randomUUID,
        threshold: 5,
      });
      const projected = projectEvents(events, { ...TEST_HARNESS.crm, enabled: true });
      total += projected.length;
      const wire = JSON.stringify(projected);
      for (const s of SENTINELS) expect(wire).not.toContain(s);
      expect(() => assertNoSensitiveData(projected, [...POLICY.deny, "rollingSummary", "name"])).not.toThrow();
      for (const e of projected) {
        expect(CrmEventSchema.safeParse(e).success).toBe(true);
        for (const [k, v] of Object.entries(e.lead.categories)) {
          expect(Object.keys(POLICY.categories)).toContain(k);
          expect(POLICY.categories[k]).toContain(v);
        }
      }
    }
    expect(total).toBeGreaterThan(100); // the generator really exercised the pipeline
  });

  it("even with a permissive policy, free-text state has no way into an event", () => {
    const r = rng(7);
    const permissive = { allow: ["stage", "phase", "score", "offerInterest", "leadSource", "turns", "lastActivityAt", "callBooked"], categories: { offerInterest: ["integra", "activa", "no_encaja"] }, deny: [] };
    for (let i = 0; i < 100; i++) {
      const next = randomState(r, 2);
      const events = diffCrmEvents(null, next, {
        stageBefore: null, stageAfter: "OPEN", client: "c", account: "a", participantId: "p", username: null,
        now: new Date(), newId: randomUUID,
      });
      const wire = JSON.stringify(events.map((e) => projectEvent(e, permissive)));
      for (const s of SENTINELS) expect(wire).not.toContain(s);
    }
  });
});
