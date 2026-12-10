import { prisma } from "@/lib/db/client";
import type { Prisma } from "@/app/generated/prisma/client";
import { getSetterConfig, setterActiveFor, setterListedFor } from "./config";
import { dmLink, sendAlert } from "./alert";
import { recordOpened } from "./stages";

/**
 * An account run only by setter v2 (engine V2, no legacy prompt) is still "setter on":
 * the legacy check alone would leave its campaign conversations unregistered.
 */
async function v2SetterOn(accountId: string, username: string, config: ReturnType<typeof getSetterConfig>): Promise<boolean> {
  if (process.env.SETTER_V2_ENABLED !== "true" || !setterListedFor(username, config)) return false;
  const settings = await prisma.setterAccountSettings.findUnique({ where: { instagramAccountId: accountId }, select: { engine: true } });
  return settings?.engine === "V2";
}

/**
 * Whether a "hand over to the setter" campaign on this account would really be
 * taken by the setter (same check as registerCampaignHandover). New campaigns
 * on such an account start with the hand-over on.
 */
export async function setterTakesCampaignsFor(account: { id: string; username: string; provider: string }): Promise<boolean> {
  try {
    if (account.provider !== "ZERNIO") return false;
    const config = getSetterConfig(account.username);
    return setterActiveFor(account.username, config) || (await v2SetterOn(account.id, account.username, config));
  } catch {
    return false;
  }
}

/** The campaign option: wait for a written reply and let the setter take it. */
export function handsOverToSetter(automation: {
  openingDmEnabled: boolean;
  openingDmMessage: string | null;
  openingDmAwaitReply: boolean;
  openingDmHandToSetter?: boolean | null;
}): boolean {
  return (
    automation.openingDmEnabled &&
    automation.openingDmAwaitReply &&
    Boolean(automation.openingDmHandToSetter) &&
    Boolean(automation.openingDmMessage?.trim())
  );
}

/**
 * The same option on a campaign with a follow-up message: once the follow-up
 * (usually a question) is sent, the person's answer goes to the setter. This is
 * how a campaign can deliver its link with a button and still let the setter
 * carry the conversation that follows.
 */
export function followUpHandsOverToSetter(automation: {
  followUpEnabled: boolean;
  followUpMessage: string | null;
  openingDmHandToSetter?: boolean | null;
}): boolean {
  return (
    automation.followUpEnabled &&
    Boolean(automation.followUpMessage?.trim()) &&
    Boolean(automation.openingDmHandToSetter)
  );
}

/**
 * A "hand over to the setter" campaign has just sent its opening DM: register
 * the conversation for the setter, with the campaign as its origin. When the
 * person writes back, the setter answers instead of the campaign's fixed
 * follow-up (keyword campaigns stay out of conversations the setter runs).
 * If the setter is off, in dry run or not set up for the account, the
 * follow-up still goes out as before.
 *
 * - No row yet: a new ACTIVE one.
 * - ACTIVE: stays the setter's; the opening text is remembered as its own.
 * - CLOSED: reopened for this campaign.
 * - HANDED_OFF / OWNER_TOOK_OVER: the owner has it. Left alone, and the owner
 *   is told, because nobody else will answer that person.
 *
 * Returns true when the setter will take the reply. Never throws: the opening
 * DM has already gone out.
 */
export async function registerCampaignHandover({
  account,
  participantId,
  participantUsername,
  automationId,
  keyword,
  openingText,
  openingMessageId,
}: {
  account: { id: string; instagramId: string; username: string; provider: string };
  participantId: string;
  participantUsername?: string | null;
  automationId: string;
  keyword?: string | null;
  openingText: string;
  openingMessageId?: string | null;
}): Promise<boolean> {
  try {
    if (account.provider !== "ZERNIO") return false;
    const config = getSetterConfig(account.username);
    if (!setterActiveFor(account.username, config) && !(await v2SetterOn(account.id, account.username, config))) return false;

    const where = { instagramAccountId_participantId: { instagramAccountId: account.id, participantId } };
    const opening = {
      sentTexts: { push: openingText },
      ...(openingMessageId ? { sentMessageIds: { push: openingMessageId } } : {}),
    };
    const existing = await prisma.setterConversation.findUnique({ where });
    let record = existing;

    if (!existing) {
      record = await prisma.setterConversation.upsert({
        where,
        create: {
          instagramAccountId: account.id,
          participantId,
          participantUsername: participantUsername ?? null,
          sourceAutomationId: automationId,
          sentTexts: [openingText],
          sentMessageIds: openingMessageId ? [openingMessageId] : [],
        },
        update: opening,
      });
      await recordOpened({ record, reason: keyword ? `campaña «${keyword}»` : "campaña" });
    } else if (existing.status === "ACTIVE") {
      record = await prisma.setterConversation.update({
        where: { id: existing.id },
        data: { ...opening, ...(existing.sourceAutomationId ? {} : { sourceAutomationId: automationId }) },
      });
    } else if (existing.status === "CLOSED") {
      record = await prisma.setterConversation.update({
        where: { id: existing.id },
        data: {
          ...opening,
          status: "ACTIVE",
          statusReason: null,
          sourceAutomationId: automationId,
          phase: null,
          linkSent: false,
          reminderSentAt: null,
          // A new pass through the funnel; the old one stays in SetterStageChange.
          stage: "OPEN",
          stageChangedAt: new Date(),
          program: null,
          // The owner check looks at messages typed after this moment.
          createdAt: new Date(),
        },
      });
      await recordOpened({ record, reason: keyword ? `campaña «${keyword}» (reabierta)` : "campaña (reabierta)" });
    } else {
      const who = participantUsername ? `@${participantUsername}` : "alguien";
      const word = keyword ? ` «${keyword}»` : "";
      await sendAlert({
        config,
        target: config.dryRun ? "reviewer" : "owner",
        text: `${config.dryRun ? "[PRUEBA] " : ""}Setter: ${who} ha vuelto a escribir${word} y le ha llegado la pregunta de la campaña, pero su conversación la llevas tú: si contesta, te toca a ti. ${dmLink(participantUsername)}`,
      });
      await logHandoverEvent(existing.id, account.instagramId, participantId, { automationId, taken: false, status: existing.status });
      return false;
    }

    await logHandoverEvent(record?.id ?? null, account.instagramId, participantId, { automationId, taken: true, dryRun: config.dryRun });
    return true;
  } catch (error) {
    console.error("[Setter] campaign handover failed:", error instanceof Error ? error.message : error);
    return false;
  }
}

async function logHandoverEvent(
  conversationId: string | null,
  instagramAccountId: string,
  participantId: string,
  detail: Record<string, unknown>
) {
  await prisma.setterEvent
    .create({ data: { conversationId, instagramAccountId, participantId, kind: "CAMPAIGN_HANDOVER", detail: detail as Prisma.InputJsonValue } })
    .catch((error) => console.error("[Setter] could not log event:", error));
}
