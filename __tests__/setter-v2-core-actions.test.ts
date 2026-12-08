import { describe, expect, it } from "vitest";
import { stageMovesFor, toLegacyReply } from "@/lib/setter/core/actions";
import { NEXT_ACTIONS, type NextAction } from "@/lib/setter/core/types";
import { SetterReplySchema } from "@/lib/setter/brain";
import { makeBrief, makeDecision } from "./setter-v2-core-helpers";

describe("stageMovesFor", () => {
  const cases: Array<[NextAction, string[]]> = [
    ["SEND_BOOKING_LINK", ["LINK_SENT"]],
    ["PROPOSE_SLOTS", ["LINK_SENT"]],
    ["REQUEST_SLOT", ["SLOT_REQUESTED"]],
    ["HANDOFF", ["HANDED_OFF"]],
    ["CLOSE", ["CLOSED"]],
    ["REPLY", []],
    ["OFFER_BOOKING", []],
    ["NO_REPLY", []],
    ["SCHEDULE_FOLLOWUP", []],
  ];
  it.each(cases)("%s → %j", (nextAction, stages) => {
    expect(stageMovesFor(makeDecision({ nextAction }))).toEqual(stages);
  });

  it("covers every action", () => {
    expect(cases.map(([a]) => a).sort()).toEqual([...NEXT_ACTIONS].sort());
  });
});

describe("toLegacyReply", () => {
  const legacyAction: Array<[NextAction, string]> = [
    ["REPLY", "seguir"],
    ["OFFER_BOOKING", "seguir"],
    ["SEND_BOOKING_LINK", "seguir"],
    ["PROPOSE_SLOTS", "seguir"],
    ["SCHEDULE_FOLLOWUP", "seguir"],
    ["REQUEST_SLOT", "pedir_hueco"],
    ["HANDOFF", "pasar_a_humano"],
    ["NO_REPLY", "no_contestar"],
    ["CLOSE", "cerrar"],
  ];

  it.each(legacyAction)("maps %s → %s and parses with the legacy schema", (nextAction, accion) => {
    const bubbles = nextAction === "NO_REPLY" ? [] : ["Hola", "¿Qué tal?"];
    const reply = toLegacyReply(
      makeDecision({
        nextAction,
        reason: "porque sí",
        phase: "COMPROMISO",
        booking: nextAction === "REQUEST_SLOT" ? { offerId: "integra", availabilityText: "martes por la tarde", timeZone: "Europe/Madrid", email: "a@b.es" } : null,
      }),
      bubbles
    );
    expect(reply.accion).toBe(accion);
    expect(reply.mensajes).toEqual(bubbles);
    expect(reply.motivo).toBe("porque sí");
    expect(reply.fase).toBe("COMPROMISO");
    expect(reply.llamada_reservada).toBe(false);
    expect(SetterReplySchema.safeParse(reply).success).toBe(true);
  });

  it("builds «hueco» from the booking request", () => {
    const reply = toLegacyReply(
      makeDecision({ nextAction: "REQUEST_SLOT", booking: { offerId: "integra", availabilityText: "lunes", timeZone: "Atlantic/Canary", email: "x@y.com" } }),
      ["Te confirmo en un rato"]
    );
    expect(reply.hueco).toEqual({ disponibilidad: "lunes", zona_horaria: "Atlantic/Canary", correo: "x@y.com" });
  });

  it("hueco is null unless the action is REQUEST_SLOT", () => {
    const reply = toLegacyReply(makeDecision({ booking: { offerId: null, availabilityText: "x", timeZone: "", email: "" } }), ["ok"]);
    expect(reply.hueco).toBeNull();
  });

  it("maps the offer to «programa»", () => {
    expect(toLegacyReply(makeDecision({ offerFit: { offerId: "integra", status: "fit", reason: "" } }), ["a"]).programa).toBe("integra");
    expect(toLegacyReply(makeDecision({ offerFit: { offerId: null, status: "not_fit", reason: "" } }), ["a"]).programa).toBe("no_encaja");
    expect(toLegacyReply(makeDecision({ offerFit: { offerId: null, status: "undecided", reason: "" } }), ["a"]).programa).toBe("sin_decidir");
    expect(toLegacyReply(makeDecision({ offerFit: { offerId: null, status: "fit", reason: "" } }), ["a"]).programa).toBe("sin_decidir");
  });

  it("passes the owner notice through", () => {
    expect(toLegacyReply(makeDecision({ ownerNotice: "toma medicación" }), ["a"]).avisar).toBe("toma medicación");
    expect(toLegacyReply(makeDecision({ ownerNotice: null }), ["a"]).avisar).toBeNull();
  });

  it("copies the bubbles instead of sharing the array", () => {
    const bubbles = ["a"];
    const reply = toLegacyReply(makeDecision({ brief: makeBrief() }), bubbles);
    reply.mensajes.push("b");
    expect(bubbles).toEqual(["a"]);
  });
});
