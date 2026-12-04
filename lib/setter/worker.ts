import type { Job } from "bullmq";
import { prisma } from "@/lib/db/client";
import { Prisma } from "@/app/generated/prisma/client";
import { createInstagramContext, type ZernioContext } from "@/lib/instagram/context";
import { sendDirectMessage } from "@/lib/instagram/send-messages";
import { ZernioApiError } from "@/lib/zernio/client";
import {
  getDMQueue,
  SETTER_REMINDER_JOB_NAME,
  type SetterReminderJob,
  type SetterReplyJob,
} from "@/lib/queue/client";
import { getSetterConfig, setterActiveFor, type SetterConfig } from "./config";
import { fetchThread, type ThreadMessage } from "./thread";
import {
  decide,
  insideMessagingWindow,
  isSetterMessage,
  lastIncomingAt,
  reminderAt,
  withoutTrailingAutomated,
} from "./decide";
import { generateReply, type SetterHandover, type SetterReply } from "./brain";
import { dmLink, sendAlert } from "./alert";
import { rememberedConversationId } from "./enqueue";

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
}) {
  await prisma.setterEvent
    .create({
      data: {
        conversationId: data.conversationId ?? null,
        instagramAccountId: data.instagramAccountId,
        participantId: data.participantId,
        kind: data.kind,
        ...(data.detail ? { detail: data.detail as Prisma.InputJsonValue } : {}),
      },
    })
    .catch((error) => console.error("[Setter] could not log event:", error));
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

/** Keywords of the campaign that handed the conversation over, for the model's context. */
async function loadHandover(record: SetterConversationRow | null): Promise<SetterHandover | undefined> {
  if (!record?.sourceAutomationId) return undefined;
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

function handoffText(username: string | undefined | null, reason: string, dryRun: boolean) {
  const who = username ? `@${username}` : "alguien";
  return `${dryRun ? "[PRUEBA] " : ""}Setter: ${who} necesita que le atiendas tú. Motivo: ${reason}. ${dmLink(username)}`;
}

async function handOff({
  config,
  record,
  job,
  reason,
}: {
  config: SetterConfig;
  record: SetterConversationRow;
  job: { instagramAccountId: string; participantId: string; participantUsername?: string };
  reason: string;
}) {
  if (!config.dryRun) {
    await prisma.setterConversation.update({
      where: { id: record.id },
      data: { status: "HANDED_OFF", statusReason: reason },
    });
    await cancelReminder(record.id);
  }
  await logEvent({ conversationId: record.id, instagramAccountId: job.instagramAccountId, participantId: job.participantId, kind: "HANDOFF", detail: { reason, dryRun: config.dryRun } });
  await sendAlert({
    config,
    target: config.dryRun ? "reviewer" : "owner",
    text: handoffText(record.participantUsername ?? job.participantUsername, reason, config.dryRun),
  });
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
}: {
  config: SetterConfig;
  context: ZernioContext;
  account: { instagramId: string };
  record: SetterConversationRow;
  participantId: string;
  bubbles: string[];
  operationId: string;
}) {
  for (const [index, text] of bubbles.entries()) {
    if (index > 0 && config.bubbleDelayMs > 0) {
      await sleep(config.bubbleDelayMs + Math.round(Math.random() * config.bubbleDelayMs));
    }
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
  }
}

export async function processSetterReply(job: Job<SetterReplyJob>): Promise<void> {
  const data = job.data;
  const found = await findSetterAccount(data.accountConnectionId);
  if (!found) return;
  const { account, config } = found;

  let record = await prisma.setterConversation.findUnique({
    where: { instagramAccountId_participantId: { instagramAccountId: account.id, participantId: data.participantId } },
  });
  // Without a template phrase the setter only answers conversations a campaign
  // handed over: nothing to look up in Zernio for anyone else.
  if (!record && !config.templatePhrase) return;

  const context = (await createInstagramContext(account)) as ZernioContext;
  const fullThread = await fetchThread({ context, conversationId: data.zernioConversationId });
  // In dry run a campaign's fixed follow-up still goes out; draft as if it hadn't.
  const thread = config.dryRun && record?.sourceAutomationId ? withoutTrailingAutomated(fullThread) : fullThread;
  const now = new Date();
  const decision = decide({ state: record, thread, templatePhrase: config.templatePhrase, now, debounceMs: config.debounceMs });

  if (decision.action === "ignore" || decision.action === "wait") {
    if (record) await logEvent({ conversationId: record.id, instagramAccountId: account.instagramId, participantId: data.participantId, kind: "SKIP", detail: { reason: decision.reason } });
    return;
  }

  if (decision.action === "takeover") {
    if (!record) return;
    await prisma.setterConversation.update({ where: { id: record.id }, data: { status: "OWNER_TOOK_OVER", statusReason: decision.reason } });
    await cancelReminder(record.id);
    await logEvent({ conversationId: record.id, instagramAccountId: account.instagramId, participantId: data.participantId, kind: "TAKEOVER" });
    return;
  }

  const incomingAt = lastIncomingAt(thread);
  if (!insideMessagingWindow(incomingAt, now)) return;

  record ??= await prisma.setterConversation.upsert({
    where: { instagramAccountId_participantId: { instagramAccountId: account.id, participantId: data.participantId } },
    create: {
      instagramAccountId: account.id,
      participantId: data.participantId,
      participantUsername: data.participantUsername ?? null,
      zernioConversationId: data.zernioConversationId,
    },
    update: {},
  });
  await cancelReminder(record.id);
  await prisma.setterConversation.update({
    where: { id: record.id },
    data: {
      lastIncomingAt: incomingAt,
      // A campaign registers the conversation before Zernio's id is known.
      ...(record.zernioConversationId !== data.zernioConversationId ? { zernioConversationId: data.zernioConversationId } : {}),
    },
  });

  if (decision.action === "handoff") {
    await handOff({ config, record, job: data, reason: "ha mandado un audio o una foto" });
    return;
  }

  let reply: SetterReply;
  try {
    reply = await generateReply({
      config,
      thread,
      now,
      participantName: data.participantUsername ?? record.participantUsername ?? undefined,
      handover: await loadHandover(record),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await logEvent({ conversationId: record.id, instagramAccountId: account.instagramId, participantId: data.participantId, kind: "ERROR", detail: { stage: "generate", message } });
    await handOff({ config, record, job: data, reason: "no he sabido qué contestar" });
    return;
  }

  if (config.dryRun) {
    await logEvent({ conversationId: record.id, instagramAccountId: account.instagramId, participantId: data.participantId, kind: "DRAFT", detail: { ...reply } });
    const who = data.participantUsername ? `@${data.participantUsername}` : "alguien";
    const bubbles = reply.mensajes.map((m) => `«${m}»`).join("\n");
    await sendAlert({
      config,
      target: "reviewer",
      text: `[PRUEBA] Setter → ${who} (${reply.fase}, ${reply.accion}: ${reply.motivo})\n${bubbles || "(sin mensaje)"}`,
    });
    return;
  }

  if (reply.accion === "no_contestar") {
    await handOff({ config, record, job: data, reason: reply.motivo });
    return;
  }

  try {
    await sendBubbles({ config, context, account, record, participantId: data.participantId, bubbles: reply.mensajes, operationId: `setter:${job.id}` });
  } catch (error) {
    if (error instanceof ZernioApiError && error.code >= 400 && error.code < 500) {
      await logEvent({ conversationId: record.id, instagramAccountId: account.instagramId, participantId: data.participantId, kind: "ERROR", detail: { stage: "send", status: error.code } });
      await handOff({ config, record, job: data, reason: `Instagram no me deja escribir (error ${error.code})` });
      return;
    }
    throw error;
  }

  const linkSent = reply.mensajes.some((m) => config.links.some((link) => m.includes(link.url)));
  record = await prisma.setterConversation.update({
    where: { id: record.id },
    data: {
      phase: reply.fase,
      turns: { increment: 1 },
      lastReplyAt: new Date(),
      ...(linkSent ? { linkSent: true } : {}),
      ...(reply.accion === "cerrar" ? { status: "CLOSED", statusReason: reply.motivo } : {}),
    },
  });
  await logEvent({ conversationId: record.id, instagramAccountId: account.instagramId, participantId: data.participantId, kind: "REPLY_SENT", detail: { ...reply } });

  if (reply.accion === "pasar_a_humano") {
    await handOff({ config, record, job: data, reason: reply.motivo });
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
 */
export async function setterOwnsConversation({
  accountConnectionId,
  participantId,
}: {
  accountConnectionId?: string;
  participantId: string;
}): Promise<boolean> {
  if (!accountConnectionId || !getSetterConfig().enabled) return false;
  const found = await findSetterAccount(accountConnectionId);
  if (!found) return false;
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
