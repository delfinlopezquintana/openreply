/**
 * Setter v2 — action mapping (pure).
 *
 *  - `stageMovesFor`: which legacy funnel stages (SetterStage) a decision moves a
 *    conversation into. The caller still runs them through `canMoveStage`.
 *  - `toLegacyReply`: the decision rendered in the shape of the legacy engine's
 *    `SetterReply`, so the existing worker/notification code can consume it.
 */

import type { SetterReply } from "../brain";
import type { SetterStage } from "../stages";
import type { NextAction, OrchestratorDecision } from "./types";

export type SetterStageName = SetterStage;
export type LegacyReplyShape = SetterReply;

export function stageMovesFor(decision: OrchestratorDecision): SetterStageName[] {
  switch (decision.nextAction) {
    case "SEND_BOOKING_LINK":
    case "PROPOSE_SLOTS":
      return ["LINK_SENT"];
    case "REQUEST_SLOT":
      return ["SLOT_REQUESTED"];
    case "HANDOFF":
      return ["HANDED_OFF"];
    case "CLOSE":
      return ["CLOSED"];
    case "REPLY":
    case "OFFER_BOOKING":
    case "NO_REPLY":
    case "SCHEDULE_FOLLOWUP":
      return [];
  }
}

const LEGACY_ACTION: Record<NextAction, SetterReply["accion"]> = {
  REPLY: "seguir",
  OFFER_BOOKING: "seguir",
  SEND_BOOKING_LINK: "seguir",
  PROPOSE_SLOTS: "seguir",
  SCHEDULE_FOLLOWUP: "seguir",
  REQUEST_SLOT: "pedir_hueco",
  HANDOFF: "pasar_a_humano",
  NO_REPLY: "no_contestar",
  CLOSE: "cerrar",
};

function legacyProgram(decision: OrchestratorDecision): string {
  const { status, offerId } = decision.offerFit;
  if (status === "not_fit") return "no_encaja";
  if (status === "fit" && offerId) return offerId;
  return "sin_decidir";
}

export function toLegacyReply(decision: OrchestratorDecision, bubbles: string[]): LegacyReplyShape {
  const slot = decision.nextAction === "REQUEST_SLOT" ? decision.booking : null;
  return {
    mensajes: [...bubbles],
    accion: LEGACY_ACTION[decision.nextAction],
    motivo: decision.reason,
    fase: decision.phase,
    programa: legacyProgram(decision),
    hueco: slot
      ? { disponibilidad: slot.availabilityText, zona_horaria: slot.timeZone, correo: slot.email }
      : null,
    avisar: decision.ownerNotice,
    llamada_reservada: false,
  };
}
