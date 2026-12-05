import { prisma } from "@/lib/db/client";

/**
 * Funnel stages of a setter conversation. They only move forward, with two
 * exceptions: a closed conversation reopens when a campaign brings the person
 * back, and a call can be confirmed whatever happened before (the owner
 * books it after taking the conversation over).
 */
export type SetterStage = "OPEN" | "LINK_SENT" | "SLOT_REQUESTED" | "CALL_BOOKED" | "HANDED_OFF" | "CLOSED";

export const STAGE_LABELS: Record<SetterStage, string> = {
  OPEN: "abierta",
  LINK_SENT: "enlace enviado",
  SLOT_REQUESTED: "hueco pedido",
  CALL_BOOKED: "llamada confirmada",
  HANDED_OFF: "pasada a la cuenta",
  CLOSED: "cerrada",
};

const FUNNEL: SetterStage[] = ["OPEN", "LINK_SENT", "SLOT_REQUESTED", "CALL_BOOKED"];

export function canMoveStage(from: SetterStage | null | undefined, to: SetterStage): boolean {
  if (!from) return true;
  if (from === to) return false;
  switch (to) {
    case "OPEN":
      return from === "CLOSED";
    case "LINK_SENT":
    case "SLOT_REQUESTED":
      return FUNNEL.includes(from) && FUNNEL.indexOf(from) < FUNNEL.indexOf(to);
    case "CALL_BOOKED":
      return true;
    case "HANDED_OFF":
      // Once a call was asked for, the owner taking over is part of booking it.
      return from === "OPEN" || from === "LINK_SENT";
    case "CLOSED":
      return from !== "CALL_BOOKED";
  }
}

/** Record that a conversation entered the funnel (a new row starts OPEN). Never throws. */
export async function recordOpened({
  record,
  reason,
}: {
  record: { id: string; instagramAccountId: string };
  reason?: string | null;
}): Promise<void> {
  try {
    await prisma.setterStageChange.create({
      data: { conversationId: record.id, instagramAccountId: record.instagramAccountId, fromStage: null, toStage: "OPEN", reason: reason ?? null },
    });
  } catch (error) {
    console.error("[Setter] could not record stage:", error instanceof Error ? error.message : error);
  }
}

/**
 * Move a conversation to `to` when allowed, and record the change. In dry run
 * nothing was really sent, so the conversation keeps its stage and the change
 * is only recorded, marked as a dry run. Returns whether it moved. Never throws:
 * the funnel must not break a reply.
 */
export async function moveStage({
  record,
  to,
  reason,
  dryRun = false,
}: {
  record: { id: string; instagramAccountId: string; stage?: SetterStage | null };
  to: SetterStage;
  reason?: string | null;
  dryRun?: boolean;
}): Promise<boolean> {
  const from = record.stage ?? null;
  if (!canMoveStage(from, to)) return false;
  try {
    const now = new Date();
    if (!dryRun) {
      await prisma.setterConversation.update({ where: { id: record.id }, data: { stage: to, stageChangedAt: now } });
      record.stage = to;
    }
    await prisma.setterStageChange.create({
      data: {
        conversationId: record.id,
        instagramAccountId: record.instagramAccountId,
        fromStage: from,
        toStage: to,
        reason: reason ? reason.slice(0, 300) : null,
        dryRun,
        createdAt: now,
      },
    });
    return true;
  } catch (error) {
    console.error("[Setter] could not move stage:", error instanceof Error ? error.message : error);
    return false;
  }
}
