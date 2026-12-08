import { describe, expect, it } from "vitest";
import {
  actionsAgree,
  buildMatrix,
  legacyDecisionOf,
  pairTurns,
  parseShadowTurn,
  percentile,
  renderShadowReport,
  type LegacyDecision,
  type ShadowTurnRow,
} from "@/lib/setter/eval/shadow";

const T0 = new Date("2026-12-09T10:00:00Z");
const at = (min: number) => new Date(T0.getTime() + min * 60_000);

function legacy(over: Partial<LegacyDecision> & { eventId: string }): LegacyDecision {
  return { conversationId: "c1", at: at(0), kind: "REPLY_SENT", action: "seguir", bubbles: ["Geniall !!!"], phase: "fase 2", program: null, reason: null, ...over };
}

function turnRow(over: Partial<ShadowTurnRow> & { id: string }): ShadowTurnRow {
  return {
    conversationId: "c1",
    createdAt: at(1),
    phaseBefore: "CONEXION_INICIAL",
    phaseAfter: "DESCUBRIMIENTO",
    scoreBefore: null,
    scoreAfter: 3,
    decision: { nextAction: "REPLY", reason: "sigue" },
    bubbles: ["Entiendo !!!"],
    validation: { ok: true, violations: [] },
    repaired: false,
    outcome: "SHADOWED",
    error: null,
    latencyMs: 4000,
    ...over,
  };
}

describe("legacyDecisionOf", () => {
  it("reads accion and mensajes from REPLY_SENT and DRAFT", () => {
    const d = legacyDecisionOf({ id: "e1", conversationId: "c1", kind: "DRAFT", createdAt: at(0), detail: { accion: "pedir_hueco", mensajes: ["Perfecto !!!"], fase: "fase 5", programa: "integra", motivo: "dio su hueco" } });
    expect(d).toMatchObject({ action: "pedir_hueco", bubbles: ["Perfecto !!!"], phase: "fase 5", program: "integra", reason: "dio su hueco" });
  });

  it("maps HANDOFF and CLOSED events and ignores the rest", () => {
    expect(legacyDecisionOf({ id: "e", conversationId: "c", kind: "HANDOFF", createdAt: at(0), detail: { reason: "audio" } })).toMatchObject({ action: "pasar_a_humano", reason: "audio" });
    expect(legacyDecisionOf({ id: "e", conversationId: "c", kind: "CLOSED", createdAt: at(0), detail: null })?.action).toBe("cerrar");
    expect(legacyDecisionOf({ id: "e", conversationId: "c", kind: "SKIP", createdAt: at(0), detail: {} })).toBeNull();
    expect(legacyDecisionOf({ id: "e", conversationId: "c", kind: "REPLY_SENT", createdAt: at(0), detail: { accion: "rara" } })).toBeNull();
    expect(legacyDecisionOf({ id: "e", conversationId: null, kind: "REPLY_SENT", createdAt: at(0), detail: { accion: "seguir" } })).toBeNull();
  });
});

describe("agreement", () => {
  it("seguir agrees with every v2 action that keeps talking", () => {
    for (const a of ["REPLY", "OFFER_BOOKING", "SEND_BOOKING_LINK", "PROPOSE_SLOTS", "SCHEDULE_FOLLOWUP"] as const) expect(actionsAgree("seguir", a)).toBe(true);
    expect(actionsAgree("seguir", "HANDOFF")).toBe(false);
    expect(actionsAgree("pedir_hueco", "REQUEST_SLOT")).toBe(true);
    expect(actionsAgree("pasar_a_humano", "HANDOFF")).toBe(true);
    expect(actionsAgree("cerrar", "CLOSE")).toBe(true);
    expect(actionsAgree("no_contestar", "NO_REPLY")).toBe(true);
  });
});

describe("pairTurns", () => {
  const turn = (id: string, conv: string, min: number) => parseShadowTurn(turnRow({ id, conversationId: conv, createdAt: at(min) }), 0);

  it("pairs by conversation and closest time (turns in time order), each legacy decision once", () => {
    const turns = [turn("t1", "c1", 1), turn("t2", "c1", 30), turn("t3", "c2", 2)];
    const decisions = [legacy({ eventId: "a", at: at(0) }), legacy({ eventId: "b", at: at(29) }), legacy({ eventId: "c", conversationId: "c3", at: at(2) })];
    const { pairs, unmatchedLegacy } = pairTurns(turns, decisions);
    expect(pairs.map((p) => [p.turn.row.id, p.legacy?.eventId ?? null])).toEqual([["t1", "a"], ["t3", null], ["t2", "b"]]);
    expect(unmatchedLegacy.map((d) => d.eventId)).toEqual(["c"]);
  });

  it("does not pair outside the window", () => {
    const { pairs } = pairTurns([turn("t1", "c1", 1)], [legacy({ eventId: "far", at: at(120) })], 20 * 60_000);
    expect(pairs[0].legacy).toBeNull();
  });
});

describe("parseShadowTurn", () => {
  it("reads action, overrides and violations tolerantly", () => {
    const t = parseShadowTurn(
      turnRow({
        id: "t",
        decision: { nextAction: "OFFER_BOOKING", overrides: [{ code: "booking_gated", detail: "score" }] },
        validation: { ok: false, violations: [{ code: "banned_phrase", severity: "hard", message: "x" }] },
      }),
      1234
    );
    expect(t).toMatchObject({ nextAction: "OFFER_BOOKING", validationOk: false, costMicroUsd: 1234 });
    expect(t.overrides).toEqual([{ code: "booking_gated", detail: "score" }]);
    expect(t.violations[0].code).toBe("banned_phrase");
  });

  it("survives garbage in the JSON columns", () => {
    const t = parseShadowTurn(turnRow({ id: "t", decision: "nope", validation: null }), 0);
    expect(t.nextAction).toBeNull();
    expect(t.validationOk).toBe(true);
  });
});

describe("matrix and report", () => {
  const turns = [
    parseShadowTurn(turnRow({ id: "t1", createdAt: at(1), decision: { nextAction: "REPLY" } }), 5000),
    parseShadowTurn(turnRow({ id: "t2", conversationId: "c2", createdAt: at(1), decision: { nextAction: "HANDOFF", overrides: [{ code: "safety_handoff", detail: "crisis" }] }, bubbles: ["Siento mucho que estés pasando por esto"], latencyMs: 9000, repaired: true }), 7000),
    parseShadowTurn(turnRow({ id: "t3", conversationId: "c3", createdAt: at(1), decision: { nextAction: "OFFER_BOOKING" }, validation: { ok: false, violations: [{ code: "too_many_questions", severity: "hard", message: "dos" }] }, error: "boom" }), 0),
  ];
  const decisions = [
    legacy({ eventId: "a", conversationId: "c1" }),
    legacy({ eventId: "b", conversationId: "c2", action: "seguir", bubbles: ["Y desde cuándo?"] }),
    legacy({ eventId: "c", conversationId: "c3", action: "seguir" }),
  ];

  it("counts agreements", () => {
    const m = buildMatrix(pairTurns(turns, decisions).pairs);
    expect(m.total).toBe(3);
    expect(m.agree).toBe(2); // seguir/REPLY and seguir/OFFER_BOOKING; seguir/HANDOFF disagrees
    expect(m.counts[m.rows.indexOf("seguir")][m.cols.indexOf("HANDOFF")]).toBe(1);
  });

  it("renders matrix, cost, latency, overrides, validator failures and side-by-side with disagreements first", () => {
    const md = renderShadowReport({
      account: "nahummelgar",
      from: new Date("2026-12-01T00:00:00Z"),
      to: new Date("2026-12-09T00:00:00Z"),
      turns,
      legacy: decisions,
      usages: [
        { turnId: "t1", agent: "orchestrator", costMicroUsd: 2000, latencyMs: 1000 },
        { turnId: "t1", agent: "writer", costMicroUsd: 3000, latencyMs: 3000 },
      ],
      dmLogByStatus: { SENT: 12 },
    });
    expect(md).toContain("# Informe de shadow · @nahummelgar");
    expect(md).toContain("Coinciden **2 de 3** (67 %)");
    expect(md).toContain("| legacy \\ v2 |");
    expect(md).toContain("| seguir |");
    expect(md).toContain("Coste de v2: $0.0120");
    expect(md).toContain("mediana 4000 ms, p95 9000 ms");
    expect(md).toContain("orchestrator: $0.0020");
    expect(md).toContain("safety_handoff 1");
    expect(md).toContain("too_many_questions 1");
    expect(md).toContain("Turnos reparados por el redactor: 1");
    expect(md).toContain("SENT 12");
    const side = md.slice(md.indexOf("## Mensajes lado a lado"));
    expect(side.indexOf("Siento mucho que estés")).toBeLessThan(side.indexOf("Entiendo !!!"));
  });

  it("says so when there is nothing to compare", () => {
    const md = renderShadowReport({ account: "x", from: new Date(0), to: new Date(1), turns: [], legacy: [], usages: [] });
    expect(md).toContain("Aún no hay pares comparables");
    expect(md).toContain("Nada que comparar");
  });
});

describe("percentile", () => {
  it("nearest rank", () => {
    expect(percentile([], 50)).toBe(0);
    expect(percentile([5, 1, 3, 2, 4], 50)).toBe(3);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95)).toBe(10);
  });
});
