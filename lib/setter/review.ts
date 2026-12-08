import { prisma } from "@/lib/db/client";
import type { Prisma } from "@/app/generated/prisma/client";
import { readSetterToken, type SetterLinkPayload } from "./links";
import { moveStage, STAGE_LABELS, type SetterStage } from "./stages";
import { forgetLessons } from "./lessons";

/**
 * What the pages behind the setter's email links show and do. Each one is
 * reached only through a signed link (see links.ts) and only touches the one
 * row the link names.
 */

export interface DraftView {
  kind: "review";
  eventId: string;
  username: string | null;
  fase: string;
  accion: string;
  motivo: string;
  programa: string | null;
  mensajes: string[];
  contexto: string[];
  review: { status: string; mensajes?: string[] } | null;
  createdAt: Date;
}

export interface CallView {
  kind: "call";
  conversationId: string;
  username: string | null;
  program: string | null;
  stage: SetterStage;
  stageLabel: string;
  slot: { disponibilidad?: string; zona_horaria?: string; correo?: string } | null;
}

export interface LessonsView {
  kind: "lessons";
  accountId: string;
  username: string | null;
  lessons: { id: string; kind: string; text: string; reply: string | null; active: boolean; createdAt: Date }[];
}

export type SetterPageView = DraftView | CallView | LessonsView;

interface DraftDetail {
  mensajes?: string[];
  fase?: string;
  accion?: string;
  motivo?: string;
  programa?: string;
  contexto?: string[];
  review?: { status: string; mensajes?: string[] };
}

export function verifyLink(token: string, action?: SetterLinkPayload["a"]): SetterLinkPayload | null {
  const payload = readSetterToken(token);
  if (!payload || (action && payload.a !== action)) return null;
  return payload;
}

async function loadDraft(eventId: string) {
  const event = await prisma.setterEvent.findUnique({ where: { id: eventId } });
  if (!event || event.kind !== "DRAFT") return null;
  const conversation = event.conversationId
    ? await prisma.setterConversation.findUnique({ where: { id: event.conversationId } })
    : null;
  return { event, conversation };
}

export async function loadSetterPage(token: string): Promise<SetterPageView | null> {
  const link = verifyLink(token);
  if (!link) return null;

  if (link.a === "review") {
    const found = await loadDraft(link.id);
    if (!found) return null;
    const detail = (found.event.detail ?? {}) as DraftDetail;
    return {
      kind: "review",
      eventId: found.event.id,
      username: found.conversation?.participantUsername ?? null,
      fase: detail.fase ?? "",
      accion: detail.accion ?? "",
      motivo: detail.motivo ?? "",
      programa: detail.programa ?? null,
      mensajes: detail.mensajes ?? [],
      contexto: detail.contexto ?? [],
      review: detail.review ?? null,
      createdAt: found.event.createdAt,
    };
  }

  if (link.a === "call") {
    const conversation = await prisma.setterConversation.findUnique({ where: { id: link.id } });
    if (!conversation) return null;
    const request = await prisma.setterEvent.findFirst({
      where: { conversationId: conversation.id, kind: "SLOT_REQUEST" },
      orderBy: { createdAt: "desc" },
    });
    const slot = ((request?.detail ?? null) as { hueco?: CallView["slot"] } | null)?.hueco ?? null;
    const stage = conversation.stage as SetterStage;
    return {
      kind: "call",
      conversationId: conversation.id,
      username: conversation.participantUsername,
      program: conversation.program,
      stage,
      stageLabel: STAGE_LABELS[stage] ?? stage,
      slot,
    };
  }

  const account = await prisma.instagramAccount.findUnique({ where: { id: link.id }, select: { id: true, username: true } });
  if (!account) return null;
  const lessons = await prisma.setterLesson.findMany({
    where: { instagramAccountId: account.id },
    orderBy: { createdAt: "desc" },
    take: 200,
  });
  return {
    kind: "lessons",
    accountId: account.id,
    username: account.username,
    lessons: lessons.map((l) => ({ id: l.id, kind: l.kind, text: l.text, reply: l.reply, active: l.active, createdAt: l.createdAt })),
  };
}

/**
 * Most bubbles in a corrected draft: the model's three, plus the campaign's
 * link the worker adds when the model forgot it (SETTER_RESOURCES).
 */
const MAX_CORRECTED_BUBBLES = 4;

/** Bubbles typed in a textarea: one per paragraph (blank line between them), at most four. */
export function bubblesFromText(text: string): string[] {
  return text
    .replace(/\r\n/g, "\n")
    .split(/\n\s*\n/)
    .map((b) => b.trim())
    .filter(Boolean)
    .slice(0, MAX_CORRECTED_BUBBLES)
    .map((b) => b.slice(0, 900));
}

async function saveReview(eventId: string, detail: DraftDetail, review: DraftDetail["review"]) {
  await prisma.setterEvent.update({
    where: { id: eventId },
    data: { detail: { ...detail, review: { ...review, at: new Date().toISOString() } } as Prisma.InputJsonValue },
  });
}

export async function approveDraft(token: string): Promise<boolean> {
  const link = verifyLink(token, "review");
  if (!link) return false;
  const found = await loadDraft(link.id);
  if (!found) return false;
  await saveReview(found.event.id, (found.event.detail ?? {}) as DraftDetail, { status: "approved" });
  return true;
}

/**
 * The reviewer rewrote the draft. The corrected bubbles replace it in the
 * setter's memory of this conversation; optionally, the correction becomes a
 * rule (one line) or a worked example (situation + good reply) for the account.
 */
export async function correctDraft(
  token: string,
  input: { mensajes: string; guardar: string; regla?: string; situacion?: string }
): Promise<"ok" | "invalid" | "empty"> {
  const link = verifyLink(token, "review");
  if (!link) return "invalid";
  const found = await loadDraft(link.id);
  if (!found) return "invalid";
  const mensajes = bubblesFromText(input.mensajes);
  if (!mensajes.length) return "empty";
  const detail = (found.event.detail ?? {}) as DraftDetail;
  await saveReview(found.event.id, detail, { status: "corrected", mensajes });

  const accountId = found.conversation?.instagramAccountId;
  if (accountId) {
    if (input.guardar === "regla" && input.regla?.trim()) {
      await prisma.setterLesson.create({
        data: { instagramAccountId: accountId, kind: "RULE", text: input.regla.trim().slice(0, 500), draftEventId: found.event.id },
      });
      forgetLessons(accountId);
    } else if (input.guardar === "ejemplo") {
      const situation = (input.situacion?.trim() || detail.contexto?.join(" / ") || "").slice(0, 600);
      if (situation) {
        await prisma.setterLesson.create({
          data: { instagramAccountId: accountId, kind: "EXAMPLE", text: situation, reply: mensajes.join("\n\n"), draftEventId: found.event.id },
        });
        forgetLessons(accountId);
      }
    }
  }
  return "ok";
}

/** The owner booked the call, or decided the person is not a fit. */
export async function settleCall(token: string, outcome: "booked" | "not_a_fit"): Promise<boolean> {
  const link = verifyLink(token, "call");
  if (!link) return false;
  const conversation = await prisma.setterConversation.findUnique({ where: { id: link.id } });
  if (!conversation) return false;
  const record = { id: conversation.id, instagramAccountId: conversation.instagramAccountId, stage: conversation.stage as SetterStage };
  if (outcome === "booked") {
    await moveStage({ record, to: "CALL_BOOKED", reason: "confirmada por la cuenta" });
    return true;
  }
  await moveStage({ record, to: "CLOSED", reason: "no encaja (lo dice la cuenta)" });
  if (conversation.status === "ACTIVE") {
    await prisma.setterConversation.update({ where: { id: conversation.id }, data: { status: "CLOSED", statusReason: "no encaja (lo dice la cuenta)" } });
  }
  return true;
}

export async function setLessonActive(token: string, lessonId: string, active: boolean): Promise<boolean> {
  const link = verifyLink(token, "lessons");
  if (!link) return false;
  const lesson = await prisma.setterLesson.findUnique({ where: { id: lessonId } });
  if (!lesson || lesson.instagramAccountId !== link.id) return false;
  await prisma.setterLesson.update({ where: { id: lessonId }, data: { active } });
  forgetLessons(link.id);
  return true;
}
