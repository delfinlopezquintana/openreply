import type { Job } from "bullmq";
import { prisma } from "@/lib/db/client";
import { Prisma } from "@/app/generated/prisma/client";
import { createInstagramContext, type ZernioContext } from "@/lib/instagram/context";
import { sendDirectMessage } from "@/lib/instagram/send-messages";
import { ZernioApiError } from "@/lib/zernio/client";
import {
  getDMQueue,
  SETTER_REMINDER_JOB_NAME,
  SETTER_REPLY_JOB_NAME,
  type SetterReminderJob,
  type SetterReplyJob,
} from "@/lib/queue/client";
import { getSetterConfig, setterActiveFor, type SetterConfig } from "./config";
import { fetchThread, type ThreadMessage } from "./thread";
import {
  decide,
  insideMessagingWindow,
  isAutomatedTemplate,
  isOwnerTyped,
  isSetterMessage,
  lastIncomingAt,
  reminderAt,
  withoutTrailingAutomated,
} from "./decide";
import { generateReply, type SetterHandover, type SetterReply } from "./brain";
import { slotLookupFor } from "./calendly";
import { dmLink, sendAlert, type AlertLink } from "./alert";
import { rememberedConversationId } from "./enqueue";
import { setterTakesCampaignsFor } from "./campaign";
import { moveStage, recordOpened, type SetterStage } from "./stages";
import { loadLessons } from "./lessons";
import { setterLink } from "./links";
import { typingDelayMs } from "./typing";
import { getSendPacer } from "./pacing";
import { handoffBubbles } from "./handoff-silence";

type SetterConversationRow = Awaited<ReturnType<typeof prisma.setterConversation.findUnique>> & {};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function reminderJobId(conversationId: string) {
  return `setter_reminder_${conversationId}`;
}

async function cancelReminder(conversationId: string) {
  const job = await getDMQueue().getJob(reminderJobId(conversationId));
  if (job && (await job.isDelayed())) await job.remove();
}

async function logEvent(data: {
  conversationId?: string | null;
  instagramAccountId: string;
  participantId: string;
  kind: string;
  detail?: Record<string, unknown>;
}): Promise<string | undefined> {
  return prisma.setterEvent
    .create({
      data: {
        conversationId: data.conversationId ?? null,
        instagramAccountId: data.instagramAccountId,
        participantId: data.participantId,
        kind: data.kind,
        ...(data.detail ? { detail: data.detail as Prisma.InputJsonValue } : {}),
      },
    })
    .then((row) => (row as { id?: string } | undefined)?.id)
    .catch((error) => {
      console.error("[Setter] could not log event:", error);
      return undefined;
    });
}

/** The account and its own setter settings, when the setter may act for it. */
async function findSetterAccount(accountConnectionId: string) {
  const account = await prisma.instagramAccount.findUnique({ where: { id: accountConnectionId } });
  if (!account || account.provider !== "ZERNIO") return null;
  const config = getSetterConfig(account.username);
  if (!setterActiveFor(account.username, config)) return null;
  return { account, config };
}

async function loadAccount(accountConnectionId: string) {
  const found = await findSetterAccount(accountConnectionId);
  if (!found) return null;
  const context = (await createInstagramContext(found.account)) as ZernioContext;
  return { ...found, context };
}

/**
 * Whether the person started this conversation on their own (a DM or a story
 * reply). The row has no field for it, so it is derived: no campaign handed it
 * over, the account takes new conversations, and nothing typed by hand from the
 * account comes before the setter took it (the template path always has the
 * hand-typed template there; a new conversation is only taken without one).
 */
function startedByContact(record: SetterConversationRow, config: SetterConfig, thread: ThreadMessage[]): boolean {
  if (record.sourceAutomationId || !config.takeNewConversations) return false;
  const takenAt = record.createdAt.getTime();
  return !thread.some((m) => m.createdAt.getTime() <= takenAt && isOwnerTyped(m, record) && !isAutomatedTemplate(m));
}

/**
 * How the conversation reached the setter, for the model's context: the
 * keywords of the campaign that handed it over, or that the person started it.
 * Undefined for the template (the model's default reading).
 */
async function loadHandover(
  record: SetterConversationRow | null,
  config: SetterConfig,
  thread: ThreadMessage[],
  startedNow = false
): Promise<SetterHandover | undefined> {
  if (!record) return undefined;
  if (!record.sourceAutomationId) {
    return startedNow || startedByContact(record, config, thread) ? { keywords: [], state: record, source: "contact" } : undefined;
  }
  try {
    const automation = await prisma.automation.findUnique({
      where: { id: record.sourceAutomationId },
      select: { keywords: true },
    });
    return { keywords: automation?.keywords ?? [], state: record };
  } catch {
    return { keywords: [], state: record };
  }
}

interface DraftDetail {
  mensajes?: string[];
  review?: { status?: string; mensajes?: string[] };
}

/**
 * In dry run nothing is sent, so the thread lacks the setter's earlier turns.
 * Put its earlier drafts back where they were made (the corrected version when
 * the reviewer corrected one), so it carries on from them instead of starting
 * over. Marked sentVia "draft" so they never pass for the owner's own typing.
 */
async function withEarlierDrafts(thread: ThreadMessage[], record: SetterConversationRow): Promise<ThreadMessage[]> {
  let drafts: { id: string; createdAt: Date; detail: unknown }[] = [];
  try {
    drafts =
      (await prisma.setterEvent.findMany({
        where: { conversationId: record.id, kind: "DRAFT", createdAt: { gte: record.createdAt } },
        orderBy: { createdAt: "asc" },
        select: { id: true, createdAt: true, detail: true },
        take: 30,
      })) ?? [];
  } catch {
    return thread;
  }
  if (!drafts.length) return thread;
  const lastIncoming = lastIncomingAt(thread)?.getTime() ?? Infinity;
  const extra: ThreadMessage[] = drafts.flatMap((draft) => {
    const detail = (draft.detail ?? {}) as DraftDetail;
    const bubbles = detail.review?.status === "corrected" && detail.review.mensajes?.length ? detail.review.mensajes : detail.mensajes ?? [];
    // A draft made after her newest message would answer it twice.
    if (draft.createdAt.getTime() >= lastIncoming) return [];
    return bubbles.map((text, i) => ({
      id: `draft:${draft.id}:${i}`,
      direction: "outgoing" as const,
      text,
      createdAt: new Date(draft.createdAt.getTime() + i),
      sentVia: "draft",
      hasAttachments: false,
    }));
  });
  return [...thread, ...extra].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
}

/** Her newest messages, for the reviewer's page (kept in the database, never in an email). */
function recentIncoming(thread: ThreadMessage[], count = 3): string[] {
  return thread
    .filter((m) => m.direction === "incoming")
    .slice(-count)
    .map((m) => m.text || (m.hasAttachments ? "[audio, foto o archivo sin texto]" : ""))
    .filter(Boolean);
}

function handoffText(username: string | undefined | null, reason: string, dryRun: boolean) {
  const who = username ? `@${username}` : "alguien";
  return `${dryRun ? "[PRUEBA] " : ""}Setter: ${who} necesita que le atiendas tú. Motivo: ${reason}. ${dmLink(username)}`;
}

/** What the owner reads when the campaign's link has not gone out and the conversation is theirs now. */
function resourceNotice(url: string) {
  return `Ojo: todavía no le ha llegado el enlace que prometía la campaña. Mándaselo tú: ${url}`;
}

/** Actions that keep the conversation with the setter: the promised link goes out with their bubbles. */
const RESOURCE_ACTIONS: SetterReply["accion"][] = ["seguir", "pedir_hueco", "cerrar"];

/**
 * The link the campaign that handed the conversation over promised
 * (SETTER_RESOURCES), while none of `texts` (the thread so far) carries it.
 * The model may forget it; the person must always get it, and only once.
 */
function missingResource(config: SetterConfig, record: SetterConversationRow, texts: string[]): string | null {
  const automationId = record.sourceAutomationId;
  if (!automationId || !Object.hasOwn(config.resources, automationId)) return null;
  const url = config.resources[automationId];
  return texts.some((text) => text.includes(url)) ? null : url;
}

/** The reply with the link as its own bubble right after the first (the only case with four bubbles). */
function withResource(reply: SetterReply, url: string): SetterReply {
  return { ...reply, mensajes: [...reply.mensajes.slice(0, 1), url, ...reply.mensajes.slice(1)] };
}

async function handOff({
  config,
  record,
  job,
  reason,
  resource,
}: {
  config: SetterConfig;
  record: SetterConversationRow;
  job: { instagramAccountId: string; participantId: string; participantUsername?: string };
  reason: string;
  /** The campaign's link when it has not gone out: the owner is told to send it. */
  resource?: string | null;
}) {
  if (!config.dryRun) {
    await prisma.setterConversation.update({
      where: { id: record.id },
      data: { status: "HANDED_OFF", statusReason: reason },
    });
    await cancelReminder(record.id);
  }
  await moveStage({ record, to: "HANDED_OFF", reason, dryRun: config.dryRun });
  await logEvent({
    conversationId: record.id,
    instagramAccountId: job.instagramAccountId,
    participantId: job.participantId,
    kind: "HANDOFF",
    detail: { reason, dryRun: config.dryRun, ...(resource ? { resourcePending: resource } : {}) },
  });
  const text = handoffText(record.participantUsername ?? job.participantUsername, reason, config.dryRun);
  const alertText = resource ? `${text}\n${resourceNotice(resource)}` : text;
  await sendAlert({ config, target: config.dryRun ? "reviewer" : "owner", text: alertText });
  // Live: a copy to the reviewer (Delfín) too, when one is configured.
  if (!config.dryRun && (config.dryRunEmail || config.dryRunTelegramChatId || config.dryRunPhone)) {
    const who = record.participantUsername ?? job.participantUsername ?? "alguien";
    await sendAlert({ config, target: "reviewer", subject: `[copia] Setter: @${who} pasa a la cuenta`, text: alertText });
  }
}

/** Send bubbles one by one, remembering each so the owner check never mistakes them for hers. */
async function sendBubbles({
  config,
  context,
  account,
  record,
  participantId,
  bubbles,
  operationId,
  sent = [],
  ownerWrote,
}: {
  config: SetterConfig;
  context: ZernioContext;
  account: { instagramId: string };
  record: SetterConversationRow;
  participantId: string;
  bubbles: string[];
  operationId: string;
  /** Filled with each bubble once it went out, so a caller knows how far it got if a send fails. */
  sent?: string[];
  /**
   * Checked right before each bubble: true when someone from the account
   * wrote by hand since the reply was decided. The rest is not sent.
   */
  ownerWrote?: () => Promise<boolean>;
}): Promise<{ stoppedForOwner: boolean }> {
  for (const [index, text] of bubbles.entries()) {
    // Wait as long as typing this bubble would take, so two long texts never land together.
    const pause =
      index > 0
        ? typingDelayMs(text, {
            minMs: config.bubbleDelayMs,
            charsPerSecond: config.typingCharsPerSecond,
            maxMs: config.typingMaxMs,
          })
        : 0;
    if (pause > 0) await sleep(pause);
    // Writing the reply takes seconds and the pauses up to tens of seconds:
    // the owner may have stepped in meanwhile, and then the setter stays quiet.
    if (ownerWrote && (await ownerWrote())) return { stoppedForOwner: true };
    // Per-account send budget: waits here if the last minutes were busy.
    await (await getSendPacer()).acquire(record.instagramAccountId, config.account);
    const result = await sendDirectMessage({
      context: { ...context, operationId: `${operationId}:${index}` },
      instagramAccountId: account.instagramId,
      userId: participantId,
      message: text,
    });
    const messageId = "message_id" in result ? String(result.message_id) : undefined;
    await prisma.setterConversation.update({
      where: { id: record.id },
      data: {
        sentTexts: { push: text },
        ...(messageId ? { sentMessageIds: { push: messageId } } : {}),
      },
    });
    sent.push(text);
  }
  return { stoppedForOwner: false };
}

/**
 * A check for sendBubbles: whether a message typed by hand from the account
 * (the app, Meta Business Suite) has appeared since `known`, the thread the
 * reply was decided on. The setter's own sends carry sentVia, and so do
 * campaigns. If Zernio cannot be read, the reply goes out as before.
 */
function ownerWroteSince({
  context,
  conversationId,
  known,
  record,
  sent,
}: {
  context: ZernioContext;
  conversationId: string;
  known: ThreadMessage[];
  record: SetterConversationRow;
  sent: string[];
}): () => Promise<boolean> {
  const seen = new Set(known.map((m) => m.id));
  return async () => {
    try {
      const latest = await fetchThread({ context, conversationId, limit: 10 });
      const own = { sentMessageIds: record.sentMessageIds, sentTexts: [...record.sentTexts, ...sent] };
      return latest.some((m) => !seen.has(m.id) && isOwnerTyped(m, own) && !isAutomatedTemplate(m));
    } catch (error) {
      console.error("[setter] could not check the thread before a bubble:", error instanceof Error ? error.message : error);
      return false;
    }
  };
}

/** A real programme name the prompt gave, not "undecided". */
function decidedProgram(reply: SetterReply): string | null {
  const program = reply.programa?.trim().toLowerCase();
  return program && program !== "sin_decidir" ? program.slice(0, 60) : null;
}

/** What the owner needs to book the call: the lines of the email. */
function slotLines(reply: SetterReply, username?: string | null): string[] {
  const slot = reply.hueco;
  const program = decidedProgram(reply);
  return [
    ...(program ? [`Programa: ${program}. ${reply.motivo}`] : [`Motivo: ${reply.motivo}`]),
    `Disponibilidad: ${slot?.disponibilidad?.trim() || "no la ha dicho"}`,
    `Zona horaria: ${slot?.zona_horaria?.trim() || "no la ha dicho"}`,
    `Correo: ${slot?.correo?.trim() || "no lo ha dado"}`,
    `DM: ${dmLink(username)}`,
  ];
}

function callLinks(config: SetterConfig, record: SetterConversationRow, username?: string | null): AlertLink[] {
  const call = setterLink(config.publicUrl, "call", record.id);
  return [...(call ? [{ label: "Llamada confirmada / No encaja", url: call }] : []), { label: "Abrir el DM", url: dmLink(username) }];
}

/** The stages a reply moves the conversation through, in order. */
function stagesFor(reply: SetterReply, linkSent: boolean): { to: SetterStage; reason: string }[] {
  const moves: { to: SetterStage; reason: string }[] = [];
  if (linkSent) moves.push({ to: "LINK_SENT", reason: reply.motivo });
  if (reply.accion === "pedir_hueco") moves.push({ to: "SLOT_REQUESTED", reason: reply.motivo });
  if (reply.llamada_reservada) moves.push({ to: "CALL_BOOKED", reason: "dice que ya ha reservado" });
  else if (reply.accion === "cerrar") moves.push({ to: "CLOSED", reason: reply.motivo });
  return moves;
}

/**
 * Whether a notice already went out in this conversation: one per conversation,
 * because the model tends to repeat the same fact in other words. Anything more
 * serious goes through a hand-off anyway.
 */
async function noticeAlreadySent(conversationId: string): Promise<boolean> {
  try {
    const events = (await prisma.setterEvent.findMany({ where: { conversationId, kind: "NOTICE" }, select: { id: true }, take: 1 })) ?? [];
    return events.length > 0;
  } catch {
    return false;
  }
}

export async function processSetterReply(job: Job<SetterReplyJob>): Promise<void> {
  // Setter v2 (flag SETTER_V2_ENABLED, off by default): conversations the router sends to the v2 engine are answered there.
  if (process.env.SETTER_V2_ENABLED === "true" && (await (await import("./engine/shadow")).delegateReplyToV2(job))) return;
  const data = job.data;
  const found = await findSetterAccount(data.accountConnectionId);
  if (!found) return;
  const { account, config } = found;

  let record = await prisma.setterConversation.findUnique({
    where: { instagramAccountId_participantId: { instagramAccountId: account.id, participantId: data.participantId } },
  });
  // Without a template phrase, and without taking new conversations, the setter
  // only answers conversations a campaign handed over: nothing to look up in
  // Zernio for anyone else.
  if (!record && !config.templatePhrase && !config.takeNewConversations) return;

  const context = (await createInstagramContext(account)) as ZernioContext;
  const fullThread = await fetchThread({ context, conversationId: data.zernioConversationId });
  // In dry run a campaign's fixed follow-up still goes out; draft as if it hadn't.
  const thread = config.dryRun && record?.sourceAutomationId ? withoutTrailingAutomated(fullThread) : fullThread;
  const now = new Date();
  const decision = decide({
    state: record,
    thread,
    templatePhrase: config.templatePhrase,
    takeNewConversations: config.takeNewConversations,
    now,
    debounceMs: config.debounceMs,
  });

  if (decision.action === "ignore" || decision.action === "wait") {
    if (record) await logEvent({ conversationId: record.id, instagramAccountId: account.instagramId, participantId: data.participantId, kind: "SKIP", detail: { reason: decision.reason } });
    return;
  }

  if (decision.action === "takeover") {
    if (!record) return;
    await prisma.setterConversation.update({ where: { id: record.id }, data: { status: "OWNER_TOOK_OVER", statusReason: decision.reason } });
    await cancelReminder(record.id);
    await moveStage({ record, to: "HANDED_OFF", reason: "la cuenta escribió a mano" });
    await logEvent({ conversationId: record.id, instagramAccountId: account.instagramId, participantId: data.participantId, kind: "TAKEOVER" });
    return;
  }

  const incomingAt = lastIncomingAt(thread);
  if (!insideMessagingWindow(incomingAt, now)) return;

  // Setter v2 shadow run beside this reply (flag SETTER_V2_ENABLED): queued only for SHADOW accounts, never affects legacy.
  if (process.env.SETTER_V2_ENABLED === "true") {
    await import("./engine/shadow")
      .then((v2) => v2.shadowAfterLegacyReply({ accountConnectionId: account.id, instagramAccountId: account.instagramId, participantId: data.participantId, thread }))
      .catch(() => undefined);
  }

  const startedNow = decision.action === "reply" && decision.origin === "contact";
  if (!record) {
    // The same row for the template and for a conversation the person started:
    // no campaign. The model is told which one it is (see loadHandover).
    record = await prisma.setterConversation.upsert({
      where: { instagramAccountId_participantId: { instagramAccountId: account.id, participantId: data.participantId } },
      create: {
        instagramAccountId: account.id,
        participantId: data.participantId,
        participantUsername: data.participantUsername ?? null,
        zernioConversationId: data.zernioConversationId,
      },
      update: {},
    });
    await recordOpened({ record, reason: startedNow ? "la empezó la persona" : "plantilla" });
  }
  await cancelReminder(record.id);
  await prisma.setterConversation.update({
    where: { id: record.id },
    data: {
      lastIncomingAt: incomingAt,
      // A campaign registers the conversation before Zernio's id is known.
      ...(record.zernioConversationId !== data.zernioConversationId ? { zernioConversationId: data.zernioConversationId } : {}),
    },
  });

  // What the model reads: in dry run, with its earlier drafts as if they had gone out.
  const modelThread = config.dryRun ? await withEarlierDrafts(thread, record) : thread;
  // The link the campaign promised, while it has not gone out (SETTER_RESOURCES).
  const threadTexts = modelThread.map((m) => m.text);
  let resource = missingResource(config, record, threadTexts);

  if (decision.action === "handoff") {
    await handOff({ config, record, job: data, reason: "ha mandado un audio o una foto", resource });
    return;
  }

  // Send pacing (lib/setter/pacing.ts): if the account's budget is full, try again later without writing yet.
  const pacingWait = await (await getSendPacer()).waitBeforeReply(account.id, config.account, 2);
  if (pacingWait > 0) {
    await getDMQueue().add(SETTER_REPLY_JOB_NAME, data, {
      delay: pacingWait,
      attempts: 2,
      deduplication: { id: `setter_${account.id}_${data.participantId}`, ttl: pacingWait, extend: true, replace: true },
    });
    await logEvent({ conversationId: record.id, instagramAccountId: account.instagramId, participantId: data.participantId, kind: "PACED", detail: { waitMs: pacingWait } });
    return;
  }

  const username = data.participantUsername ?? record.participantUsername ?? undefined;
  let reply: SetterReply;
  try {
    reply = await generateReply({
      config,
      thread: modelThread,
      now,
      participantName: username,
      handover: await loadHandover(record, config, thread, startedNow),
      lessons: await loadLessons(account.id),
      slots: slotLookupFor(config),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await logEvent({ conversationId: record.id, instagramAccountId: account.instagramId, participantId: data.participantId, kind: "ERROR", detail: { stage: "generate", message } });
    await handOff({ config, record, job: data, reason: "no he sabido qué contestar", resource });
    return;
  }

  // The model may forget the promised link: it goes as its own bubble right
  // after the first one, unless the conversation passes to the owner, who is
  // told to send it.
  resource = missingResource(config, record, [...threadTexts, ...reply.mensajes]);
  const resourceAdded = Boolean(resource && RESOURCE_ACTIONS.includes(reply.accion) && reply.mensajes.length);
  if (resource && resourceAdded) {
    reply = withResource(reply, resource);
    resource = null;
  }

  const linkSent = reply.mensajes.some((m) => config.links.some((link) => m.includes(link.url)));

  if (config.dryRun) {
    await reviewDraft({ config, account, record, data, reply, thread, linkSent, username, resource, resourceAdded });
    return;
  }

  if (reply.accion === "no_contestar") {
    await handOff({ config, record, job: data, reason: reply.motivo, resource });
    return;
  }

  const sent: string[] = [];
  let stoppedForOwner = false;
  try {
    ({ stoppedForOwner } = await sendBubbles({
      config,
      context,
      account,
      record,
      participantId: data.participantId,
      // Silent hand-offs: on pasar_a_humano only a crisis help line may go out (lib/setter/handoff-silence.ts).
      bubbles: reply.accion === "pasar_a_humano" ? handoffBubbles(reply.mensajes) : reply.mensajes,
      operationId: `setter:${job.id}`,
      sent,
      ownerWrote: ownerWroteSince({ context, conversationId: data.zernioConversationId, known: fullThread, record, sent }),
    }));
  } catch (error) {
    if (error instanceof ZernioApiError && error.code >= 400 && error.code < 500) {
      await logEvent({ conversationId: record.id, instagramAccountId: account.instagramId, participantId: data.participantId, kind: "ERROR", detail: { stage: "send", status: error.code } });
      // The link was in this reply but Instagram stopped the send before it went out.
      const unsent = missingResource(config, record, [...threadTexts, ...sent]);
      await handOff({ config, record, job: data, reason: `Instagram no me deja escribir (error ${error.code})`, resource: unsent });
      return;
    }
    throw error;
  }

  if (stoppedForOwner) {
    // The owner stepped in while the setter was writing: the conversation is theirs from now on.
    await prisma.setterConversation.update({ where: { id: record.id }, data: { status: "OWNER_TOOK_OVER", statusReason: "owner_typed" } });
    await cancelReminder(record.id);
    await moveStage({ record, to: "HANDED_OFF", reason: "la cuenta escribió a mano" });
    await logEvent({
      conversationId: record.id,
      instagramAccountId: account.instagramId,
      participantId: data.participantId,
      kind: "TAKEOVER",
      detail: { during: "reply", sentBubbles: sent.length, bubbles: reply.mensajes.length },
    });
    // The campaign's link may not have reached her yet: the owner, who has the conversation now, sends it.
    const unsent = missingResource(config, record, [...threadTexts, ...sent]);
    if (unsent) {
      const who = record.participantUsername ?? data.participantUsername;
      await sendAlert({
        config,
        target: "owner",
        text: `Setter: has escrito tú a ${who ? `@${who}` : "esta persona"} y me aparto de la conversación. ${resourceNotice(unsent)} ${dmLink(who)}`,
      });
    }
    return;
  }

  const program = decidedProgram(reply);
  record = await prisma.setterConversation.update({
    where: { id: record.id },
    data: {
      phase: reply.fase,
      turns: { increment: 1 },
      lastReplyAt: new Date(),
      ...(linkSent ? { linkSent: true } : {}),
      ...(program ? { program } : {}),
      ...(reply.accion === "cerrar" ? { status: "CLOSED", statusReason: reply.motivo } : {}),
    },
  });
  await logEvent({ conversationId: record.id, instagramAccountId: account.instagramId, participantId: data.participantId, kind: "REPLY_SENT", detail: { ...reply, ...(resourceAdded ? { resourceAdded: true } : {}) } });
  const slotAlreadyRequested = record.stage === "SLOT_REQUESTED";
  for (const move of stagesFor(reply, linkSent)) await moveStage({ record, ...move });

  if (reply.accion === "pedir_hueco") {
    await logEvent({ conversationId: record.id, instagramAccountId: account.instagramId, participantId: data.participantId, kind: "SLOT_REQUEST", detail: { programa: program, hueco: reply.hueco } });
    await sendAlert({
      config,
      target: "owner",
      // A second request in the same conversation carries new data (her email, another day).
      subject: `${slotAlreadyRequested ? "Datos nuevos · " : ""}Llamada: @${username ?? "alguien"}${program ? ` (${program})` : ""}`,
      text: `Setter: @${username ?? "alguien"} quiere la llamada. Agéndala y confírmasela por DM.`,
      details: slotLines(reply, username),
      links: callLinks(config, record, username),
    });
  }

  const notice = reply.avisar?.trim();
  if (notice && reply.accion !== "pasar_a_humano" && !(await noticeAlreadySent(record.id))) {
    await logEvent({ conversationId: record.id, instagramAccountId: account.instagramId, participantId: data.participantId, kind: "NOTICE", detail: { text: notice } });
    await sendAlert({
      config,
      target: "owner",
      subject: `Para que lo sepas: @${username ?? "alguien"}`,
      text: `Setter: sigo con @${username ?? "alguien"}, pero para que lo sepas: ${notice}. ${dmLink(username)}`,
    });
  }

  if (reply.accion === "pasar_a_humano") {
    await handOff({ config, record, job: data, reason: reply.motivo, resource });
    return;
  }

  if (reply.accion === "seguir" && !record.reminderSentAt && incomingAt) {
    const at = reminderAt(incomingAt, config.reminderMinHours, config.reminderMaxHours);
    await getDMQueue().add(
      SETTER_REMINDER_JOB_NAME,
      {
        accountConnectionId: account.id,
        instagramAccountId: account.instagramId,
        participantId: data.participantId,
        setterConversationId: record.id,
      },
      { jobId: reminderJobId(record.id), delay: Math.max(0, at.getTime() - Date.now()), attempts: 1 }
    );
  }
}

/**
 * Dry run: save the draft and send it to the reviewer with a link to approve
 * or correct it, plus what the owner would have received. Stage changes are
 * recorded as dry runs; the conversation keeps its real stage.
 */
async function reviewDraft({
  config,
  account,
  record,
  data,
  reply,
  thread,
  linkSent,
  username,
  resource,
  resourceAdded,
}: {
  config: SetterConfig;
  account: { id: string; instagramId: string };
  record: SetterConversationRow;
  data: SetterReplyJob;
  reply: SetterReply;
  thread: ThreadMessage[];
  linkSent: boolean;
  username?: string;
  /** The campaign's link when it would not go out with this reply (the owner would be told). */
  resource: string | null;
  /** Whether the campaign's link was added to the model's bubbles. */
  resourceAdded: boolean;
}) {
  const eventId = await logEvent({
    conversationId: record.id,
    instagramAccountId: account.instagramId,
    participantId: data.participantId,
    kind: "DRAFT",
    detail: { ...reply, contexto: recentIncoming(thread), ...(resourceAdded ? { resourceAdded: true } : {}) },
  });
  for (const move of stagesFor(reply, linkSent)) await moveStage({ record, ...move, dryRun: true });
  if (reply.accion === "pasar_a_humano" || reply.accion === "no_contestar") {
    await moveStage({ record, to: "HANDED_OFF", reason: reply.motivo, dryRun: true });
  }

  const who = username ? `@${username}` : "alguien";
  const bubbles = reply.mensajes.map((m) => `«${m}»`).join("\n");
  const program = decidedProgram(reply);
  const owner = config.ownerName;
  const wouldSend: string[] = [];
  if (reply.accion === "pedir_hueco") wouldSend.push(`A ${owner} le llegaría la petición de llamada:`, ...slotLines(reply, username));
  if (reply.avisar?.trim()) wouldSend.push(`A ${owner} le llegaría este aviso: ${reply.avisar.trim()}`);
  if (reply.accion === "pasar_a_humano" || reply.accion === "no_contestar") wouldSend.push(`Pasaría la conversación a ${owner}: ${reply.motivo}`);
  if (resource) wouldSend.push(`Y le avisaría: ${resourceNotice(resource)}`);
  if (resourceAdded) wouldSend.push("El enlace de la campaña lo ha añadido el sistema: el setter no lo había puesto.");

  const review = eventId ? setterLink(config.publicUrl, "review", eventId) : null;
  const lessons = setterLink(config.publicUrl, "lessons", account.id);
  await sendAlert({
    config,
    target: "reviewer",
    subject: `[PRUEBA] Borrador para ${who} (${reply.fase})`,
    text: `[PRUEBA] Setter → ${who} (${reply.fase}, ${reply.accion}${program ? `, ${program}` : ""}: ${reply.motivo})\n${bubbles || "(sin mensaje)"}`,
    details: wouldSend,
    links: [
      ...(review ? [{ label: "Aprobar o corregir", url: review }] : []),
      ...(lessons ? [{ label: "Reglas aprendidas", url: lessons }] : []),
      { label: "Abrir el DM", url: dmLink(username) },
    ],
  });
}

/** The person stopped answering: one reminder, only inside Meta's 24 h window. */
export async function processSetterReminder(job: Job<SetterReminderJob>): Promise<void> {
  const data = job.data;
  const record = await prisma.setterConversation.findUnique({ where: { id: data.setterConversationId } });
  if (!record || record.status !== "ACTIVE" || record.reminderSentAt || !record.zernioConversationId) return;
  const loaded = await loadAccount(data.accountConnectionId);
  if (!loaded || loaded.config.dryRun) return;
  const { account, context, config } = loaded;

  const thread: ThreadMessage[] = await fetchThread({ context, conversationId: record.zernioConversationId });
  const last = thread.at(-1);
  // She wrote back, or the owner typed something: no reminder.
  if (!last || last.direction !== "outgoing" || !isSetterMessage(last, record)) return;
  if (!insideMessagingWindow(lastIncomingAt(thread), new Date())) return;

  const text = record.linkSent ? config.reminderAfterLink : config.reminderNoReply;
  await prisma.setterConversation.update({ where: { id: record.id }, data: { reminderSentAt: new Date() } });
  await sendBubbles({ config, context, account, record, participantId: data.participantId, bubbles: [text], operationId: `setter-reminder:${record.id}` });
  await logEvent({ conversationId: record.id, instagramAccountId: account.instagramId, participantId: data.participantId, kind: "REMINDER", detail: { text } });
}

/**
 * Whether the setter owns this person's conversation, so keyword campaigns
 * stay out of it. True when there is a setter record, or when the owner's
 * last message is the template (the setter is about to take it on).
 *
 * A new conversation the setter could take (takeNewConversations) is not
 * owned yet: a keyword it carries (a story reply "PROTOCOLO") still gets its
 * campaign first, and the setter takes the conversation from the person's next
 * message, once there is a record. So decide runs here without that mode.
 */
/** setterOwnsConversation for an account with no legacy setter: v2 on (engine V2) and a record for this person. */
async function v2OwnsConversation(accountConnectionId: string, participantId: string): Promise<boolean> {
  const account = await prisma.instagramAccount.findUnique({
    where: { id: accountConnectionId },
    select: { id: true, username: true, provider: true },
  });
  if (!account || !(await setterTakesCampaignsFor(account))) return false;
  const record = await prisma.setterConversation.findUnique({
    where: { instagramAccountId_participantId: { instagramAccountId: accountConnectionId, participantId } },
    select: { id: true },
  });
  return Boolean(record);
}

export async function setterOwnsConversation({
  accountConnectionId,
  participantId,
}: {
  accountConnectionId?: string;
  participantId: string;
}): Promise<boolean> {
  if (!accountConnectionId || !getSetterConfig().enabled) return false;
  const found = await findSetterAccount(accountConnectionId);
  // An account run only by setter v2 (no legacy prompt): the campaign hand-over
  // registers its conversations too (registerCampaignHandover), so a record
  // means the setter has it. Without this, a "wait for a reply" campaign sent
  // its fixed reveal over the person's answer (Eva, 14-12-2026).
  if (!found) return v2OwnsConversation(accountConnectionId, participantId);
  const { config } = found;
  // In dry run the setter sends nothing, so campaigns keep working as before.
  if (config.dryRun) return false;
  const record = await prisma.setterConversation.findUnique({
    where: { instagramAccountId_participantId: { instagramAccountId: accountConnectionId, participantId } },
    select: { id: true },
  });
  if (record) return true;
  if (!config.templatePhrase) return false;
  const conversationId = await rememberedConversationId(accountConnectionId, participantId);
  if (!conversationId) return false;
  const context = (await createInstagramContext(found.account)) as ZernioContext;
  const thread = await fetchThread({ context, conversationId, limit: 20 });
  const decision = decide({ state: null, thread, templatePhrase: config.templatePhrase, now: new Date(), debounceMs: 0 });
  return decision.action !== "ignore";
}
