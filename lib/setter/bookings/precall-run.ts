/**
 * Pre-call brief — the IO half: picks the calls that start within the hour, builds
 * each e-mail (precall.ts) and sends it. Run by the worker every 5 minutes, and by
 * scripts/setter-precall.ts to try it on one call with another recipient.
 */

import { prisma } from "@/lib/db/client";
import { createInstagramContext } from "@/lib/instagram/context";
import { fetchThread, type ThreadMessage } from "@/lib/setter/thread";
import { mailConfigured, sendSetterMail } from "@/lib/setter/mail";
import type { EffectiveHarness } from "@/lib/setter/harness/schema";
import { findCrmRecord, PRECALL_LEAD_MS, renderPreCallEmail, verifyQuotes, writeBrief, type PreCallBrief } from "./precall";

type Env = Record<string, string | undefined>;

let harnessProvider: { get(clientKey: string, username?: string, accountId?: string): Promise<EffectiveHarness> } | null = null;
let llmByAccount: ((accountKey: string) => import("../ports/llm").LlmPort) | null = null;

async function deps(env: Env) {
  if (!harnessProvider) {
    const [{ prismaStoreFromRuntime }, { createHarnessProvider }, { clientLayerFromEnv }] = await Promise.all([
      import("../adapters/prisma-store"),
      import("../harness/store"),
      import("../harness/env-fallback"),
    ]);
    const { store } = await prismaStoreFromRuntime();
    harnessProvider = createHarnessProvider({ store, envFallback: (username) => clientLayerFromEnv(username, env) });
  }
  if (!llmByAccount) {
    const { createLlmByAccount } = await import("../engine/wire");
    llmByAccount = createLlmByAccount(env);
  }
  return { harnessProvider, llmFor: llmByAccount };
}

export interface PreCallMail {
  subject: string;
  text: string;
  html: string;
  fromSetter: boolean;
  briefFailed: boolean;
}

/** Builds the e-mail of one booking (no sending, no marking). */
export async function buildPreCallMail(bookingId: string, env: Env = process.env): Promise<PreCallMail> {
  const booking = await prisma.setterBooking.findUniqueOrThrow({ where: { id: bookingId } });
  const account = await prisma.instagramAccount.findUniqueOrThrow({ where: { id: booking.instagramAccountId } });
  const settings = await prisma.setterAccountSettings.findUnique({ where: { instagramAccountId: account.id } });
  const { harnessProvider, llmFor } = await deps(env);
  const username = account.username ?? account.id;

  let harness: EffectiveHarness | null = null;
  try {
    harness = await harnessProvider.get(settings?.clientKey ?? username, username, account.id);
  } catch (error) {
    console.error("[precall] harness:", error instanceof Error ? error.message : error);
  }
  const ownerName = harness?.client.ownerName ?? username;
  const timeZone = settings?.preCallTimeZone ?? harness?.client.timeZone ?? "Europe/Madrid";

  const conv = booking.conversationId ? await prisma.setterConversation.findUnique({ where: { id: booking.conversationId } }) : null;
  const state = conv ? await prisma.setterConversationState.findUnique({ where: { conversationId: conv.id } }) : null;
  const campaign = conv?.sourceAutomationId
    ? (await prisma.automation.findUnique({ where: { id: conv.sourceAutomationId }, select: { name: true } }))?.name ?? null
    : null;

  // Labels the CRM already uses for the programme.
  const airtable = harness?.crm?.airtable;
  const programLabel = (p: string | null | undefined) =>
    p ? (airtable?.valueLabels?.offerInterest?.[p] as string | undefined) ?? p.charAt(0).toUpperCase() + p.slice(1) : null;

  // The DMs and the brief.
  let thread: ThreadMessage[] = [];
  let brief: PreCallBrief | null = null;
  let briefFailed = false;
  if (conv) {
    try {
      if (conv.zernioConversationId && account.provider === "ZERNIO") {
        const context = await createInstagramContext(account as Parameters<typeof createInstagramContext>[0]);
        if (context.provider === "ZERNIO") thread = await fetchThread({ context, conversationId: conv.zernioConversationId, limit: 100 });
      }
      if (harness && thread.some((m) => m.direction === "incoming")) {
        const raw = await writeBrief({
          harness,
          thread,
          llm: llmFor(username),
          facts: {
            callAt: new Intl.DateTimeFormat("es-ES", { timeZone, weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit", timeZoneName: "short" }).format(booking.startAt),
            phase: state?.phase ?? conv.phase,
            score: state?.score ?? null,
            program: programLabel(conv.program),
            campaign,
            pains: state?.pains,
            desires: state?.desires,
            objections: state?.objections,
            rollingSummary: state?.rollingSummary,
          },
        });
        brief = verifyQuotes(raw, thread);
      } else {
        briefFailed = true;
      }
    } catch (error) {
      briefFailed = true;
      console.error("[precall] brief:", error instanceof Error ? error.message : error);
    }
  }

  // The CRM record (Airtable), for the link.
  let crm: Awaited<ReturnType<typeof findCrmRecord>> = null;
  const token = harness?.crm?.secretEnv ? env[harness.crm.secretEnv] : undefined;
  if (airtable && token) {
    crm = await findCrmRecord(
      {
        baseId: airtable.baseId,
        table: airtable.table,
        token,
        participantField: airtable.fields.participantId,
        emailField: airtable.fields.email ?? "Email",
        stageField: airtable.fields.stage,
        programField: airtable.categoryFields?.offerInterest,
      },
      { participantId: conv?.participantId ?? null, emails: booking.inviteeEmails }
    );
  }

  const mail = renderPreCallEmail({
    ownerName,
    timeZone,
    startAt: booking.startAt,
    title: booking.title,
    name: state?.nameValue ?? booking.inviteeName,
    emails: booking.inviteeEmails,
    username: conv?.participantUsername ?? null,
    fromSetter: Boolean(conv),
    campaign,
    program: programLabel(conv?.program),
    score: state?.score ?? null,
    crm,
    brief,
    briefFailed,
  });
  return { ...mail, fromSetter: Boolean(conv), briefFailed };
}

export interface PreCallRunSummary {
  due: number;
  sent: number;
  failed: number;
}

/** Sends the brief of every call that starts within the hour and has not had one. */
export async function runPreCallBriefs({ now = new Date(), env = process.env }: { now?: Date; env?: Env } = {}): Promise<PreCallRunSummary> {
  const summary: PreCallRunSummary = { due: 0, sent: 0, failed: 0 };
  if (!mailConfigured(env as NodeJS.ProcessEnv)) return summary;
  const accounts = await prisma.setterAccountSettings.findMany({ where: { preCallEmail: { not: null } }, select: { instagramAccountId: true, preCallEmail: true } });
  for (const a of accounts) {
    const due = await prisma.setterBooking.findMany({
      where: {
        instagramAccountId: a.instagramAccountId,
        status: "SCHEDULED",
        excluded: false,
        preCallSentAt: null,
        startAt: { gt: now, lte: new Date(now.getTime() + PRECALL_LEAD_MS) },
      },
      orderBy: { startAt: "asc" },
      select: { id: true },
    });
    summary.due += due.length;
    for (const { id } of due) {
      // Claim it first, so two runs never send it twice.
      const claimed = await prisma.setterBooking.updateMany({ where: { id, preCallSentAt: null }, data: { preCallSentAt: now } });
      if (claimed.count !== 1) continue;
      try {
        const mail = await buildPreCallMail(id, env);
        await sendSetterMail({ to: a.preCallEmail!, subject: mail.subject, text: mail.text, html: mail.html }, env as NodeJS.ProcessEnv);
        summary.sent++;
        console.log(`[precall] sent for booking ${id} (${mail.fromSetter ? "setter" : "agenda"}${mail.briefFailed ? ", sin resumen" : ""})`);
      } catch (error) {
        summary.failed++;
        await prisma.setterBooking.update({ where: { id }, data: { preCallSentAt: null } });
        console.error(`[precall] booking ${id} not sent:`, error instanceof Error ? error.message : error);
      }
    }
  }
  return summary;
}
