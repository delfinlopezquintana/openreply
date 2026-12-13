/**
 * Bookings tracker — reads each tracked account's calendar, keeps one
 * SetterBooking per call, attributes it to the setter conversation it came
 * from and moves that conversation to CALL_BOOKED. Runs from the worker every
 * 15 minutes; never writes to the calendar and never sends anything.
 *
 * An account is tracked when SetterAccountSettings.bookingCalendarId is set (one
 * calendar id, or several separated by commas: the owner's own calendar first,
 * then e.g. the one Calendly writes to) and GOOGLE_SERVICE_ACCOUNT_JSON holds the
 * service account's key.
 */

import { prisma } from "@/lib/db/client";
import { createInstagramContext } from "@/lib/instagram/context";
import { fetchThread } from "@/lib/setter/thread";
import { getSetterConfig } from "@/lib/setter/config";
import { moveStage, type SetterStage } from "@/lib/setter/stages";
import { listEvents, serviceAccountFromEnv, type ServiceAccountKey } from "./google-calendar";
import { findInvitee, listCalendlyInvitees, type CalendlyInvitee } from "./calendly-invitees";
import { attribute, emailsIn, toCallEvent, type CallEvent, type CandidateConversation } from "./match";

const DAY = 86_400_000;
const LOOKBACK_DAYS = 45;
const LOOKAHEAD_DAYS = 60;
const EMAIL_CACHE_MS = 60 * 60_000;
const MAX_THREADS = 60;

export interface SyncSummary {
  account: string;
  events: number;
  calls: number;
  attributed: number;
  newlyBooked: number;
  calendly: "ok" | "off" | "error";
  error?: string;
}

/** E-mails found in each conversation's DMs, per process, so threads are not re-read every run. */
const emailCache = new Map<string, { at: number; emails: string[] }>();

async function threadEmails(
  account: { id: string; provider: string; zernioAccountId: string | null; workspaceId: string; instagramId: string; accessToken: string },
  conversations: { id: string; zernioConversationId: string | null }[]
): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  const stale = conversations.filter((c) => {
    const hit = emailCache.get(c.id);
    if (hit && Date.now() - hit.at < EMAIL_CACHE_MS) {
      out.set(c.id, hit.emails);
      return false;
    }
    return Boolean(c.zernioConversationId);
  });
  if (!stale.length || account.provider !== "ZERNIO") return out;
  const context = await createInstagramContext(account as Parameters<typeof createInstagramContext>[0]);
  if (context.provider !== "ZERNIO") return out;
  for (const c of stale.slice(0, MAX_THREADS)) {
    try {
      const thread = await fetchThread({ context, conversationId: c.zernioConversationId!, limit: 60 });
      const emails = [...new Set(thread.flatMap((m) => emailsIn(m.text)))];
      emailCache.set(c.id, { at: Date.now(), emails });
      out.set(c.id, emails);
    } catch (error) {
      console.error("[bookings] thread not read:", error instanceof Error ? error.message : error);
    }
  }
  return out;
}

/** "a@gmail.com, x@group.calendar.google.com" → both ids. */
export function calendarList(value: string): string[] {
  return [...new Set(value.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean))];
}

export async function syncAccountBookings(
  settings: { instagramAccountId: string; bookingCalendarId: string },
  key: ServiceAccountKey,
  { now = new Date() }: { now?: Date } = {}
): Promise<SyncSummary> {
  const account = await prisma.instagramAccount.findUniqueOrThrow({ where: { id: settings.instagramAccountId } });
  const summary: SyncSummary = { account: account.username ?? account.id, events: 0, calls: 0, attributed: 0, newlyBooked: 0, calendly: "off" };

  const first = await prisma.setterConversation.findFirst({ where: { instagramAccountId: account.id }, orderBy: { createdAt: "asc" }, select: { createdAt: true } });
  const timeMin = new Date(Math.max(now.getTime() - LOOKBACK_DAYS * DAY, (first?.createdAt ?? now).getTime() - DAY));
  const timeMax = new Date(now.getTime() + LOOKAHEAD_DAYS * DAY);

  const calendarIds = calendarList(settings.bookingCalendarId);
  const calendarOf = new Map<string, string>();
  const calls: CallEvent[] = [];
  const seen = new Set<string>();
  for (const calendarId of calendarIds) {
    const events = await listEvents(key, calendarId, { timeMin, timeMax });
    summary.events += events.length;
    for (const e of events) {
      const call = toCallEvent(e, calendarIds);
      // The same event can sit in two of the owner's calendars (an invitation): keep it once.
      if (!call || seen.has(call.externalId)) continue;
      seen.add(call.externalId);
      calendarOf.set(call.externalId, calendarId);
      calls.push(call);
    }
  }

  // Calendly detail (utm_content with the conversation id, no-shows), when the account has a token.
  let invitees: CalendlyInvitee[] = [];
  const token = getSetterConfig(account.username ?? "").calendlyToken;
  if (token && calls.some((c) => c.viaCalendly)) {
    try {
      invitees = await listCalendlyInvitees(token, { since: timeMin, until: timeMax });
      summary.calendly = "ok";
    } catch (error) {
      summary.calendly = "error";
      console.error("[bookings] calendly:", error instanceof Error ? error.message : error);
    }
  }

  const existing = await prisma.setterBooking.findMany({ where: { source: "GOOGLE", externalId: { in: calls.map((c) => c.externalId) } } });
  const byId = new Map(existing.map((b) => [b.externalId, b]));

  // Conversations and what we know of each: name, when the call was offered, e-mails (lazily).
  const convs = await prisma.setterConversation.findMany({
    where: { instagramAccountId: account.id },
    select: { id: true, participantUsername: true, createdAt: true, zernioConversationId: true, stage: true, instagramAccountId: true },
  });
  const states = await prisma.setterConversationState.findMany({ where: { conversationId: { in: convs.map((c) => c.id) } }, select: { conversationId: true, nameValue: true } });
  const names = new Map(states.map((s) => [s.conversationId, s.nameValue]));
  const offers = await prisma.setterStageChange.findMany({
    where: { instagramAccountId: account.id, dryRun: false, toStage: { in: ["LINK_SENT", "SLOT_REQUESTED", "HANDED_OFF", "CALL_BOOKED"] } },
    orderBy: { createdAt: "asc" },
    select: { conversationId: true, createdAt: true, toStage: true },
  });
  const offeredAt = new Map<string, Date>();
  const linkAt = new Map<string, Date>();
  for (const o of offers) {
    if (!offeredAt.has(o.conversationId)) offeredAt.set(o.conversationId, o.createdAt);
    if ((o.toStage === "LINK_SENT" || o.toStage === "SLOT_REQUESTED") && !linkAt.has(o.conversationId)) linkAt.set(o.conversationId, o.createdAt);
  }
  const candidates: CandidateConversation[] = convs.map((c) => ({
    id: c.id,
    username: c.participantUsername,
    createdAt: c.createdAt,
    name: names.get(c.id) ?? null,
    emails: [],
    callOfferedAt: offeredAt.get(c.id) ?? null,
    linkSentAt: linkAt.get(c.id) ?? null,
  }));
  let emailsLoaded = false;

  for (const call of calls) {
    const known = byId.get(call.externalId);
    if (call.startAt.getTime() === 0) {
      // A cancelled instance with no details: only update a booking we already have.
      if (known && known.status !== "CANCELED") await prisma.setterBooking.update({ where: { id: known.id }, data: { status: "CANCELED", lastSeenAt: now } });
      continue;
    }
    summary.calls++;
    const invitee = call.viaCalendly ? findInvitee(invitees, call.startAt, call.inviteeEmails) : null;
    if (invitee) {
      call.utmContent = invitee.utmContent;
      call.inviteeName = call.inviteeName ?? invitee.name;
      if (invitee.canceled) call.status = "CANCELED";
    }

    // Keep a manual decision; otherwise (re)attribute until something is found.
    let conversationId = known?.conversationId ?? null;
    let matchMethod = known?.matchMethod ?? null;
    if (matchMethod !== "MANUAL" && !known?.excluded) {
      let found = attribute(call, candidates);
      if (!found && call.inviteeEmails.length && !emailsLoaded) {
        emailsLoaded = true;
        const offered = convs.filter((c) => offeredAt.has(c.id) || c.stage !== "OPEN");
        const emails = await threadEmails(account, offered);
        for (const cand of candidates) cand.emails = emails.get(cand.id) ?? [];
        found = attribute(call, candidates);
      }
      if (found) {
        conversationId = found.conversationId;
        matchMethod = found.method;
      }
    }

    // Booked before the setter took its first conversation: it cannot be the setter's.
    let excluded = known?.excluded ?? false;
    let note = known?.note ?? null;
    if (!conversationId && !known?.matchMethod && first && call.bookedAt && call.bookedAt < first.createdAt) {
      excluded = true;
      note = "reservada antes de que empezara el setter";
    }

    const data = {
      instagramAccountId: account.id,
      calendarId: calendarOf.get(call.externalId) ?? null,
      title: call.title?.slice(0, 300) ?? null,
      startAt: call.startAt,
      endAt: call.endAt,
      bookedAt: call.bookedAt,
      status: call.status,
      noShow: invitee?.noShow ?? known?.noShow ?? false,
      inviteeName: call.inviteeName?.slice(0, 200) ?? null,
      inviteeEmails: call.inviteeEmails.slice(0, 10),
      utmContent: call.utmContent ?? known?.utmContent ?? null,
      conversationId,
      matchMethod,
      excluded,
      note,
      lastSeenAt: now,
    };
    if (known) await prisma.setterBooking.update({ where: { id: known.id }, data });
    else await prisma.setterBooking.create({ data: { ...data, source: "GOOGLE", externalId: call.externalId } });

    if (conversationId) {
      summary.attributed++;
      const conv = convs.find((c) => c.id === conversationId);
      if (conv && call.status === "SCHEDULED" && conv.stage !== "CALL_BOOKED") {
        const record = { id: conv.id, instagramAccountId: conv.instagramAccountId, stage: conv.stage as SetterStage };
        const moved = await moveStage({ record, to: "CALL_BOOKED", reason: `reserva en el calendario (${matchMethod?.toLowerCase()})` });
        if (moved) {
          conv.stage = "CALL_BOOKED";
          summary.newlyBooked++;
        }
      }
    }
  }
  return summary;
}

/** Every tracked account, one after the other. Never throws. */
export async function syncAllBookings(env: NodeJS.ProcessEnv = process.env): Promise<SyncSummary[]> {
  const key = serviceAccountFromEnv(env);
  if (!key) return [];
  const tracked = await prisma.setterAccountSettings.findMany({ where: { bookingCalendarId: { not: null } }, select: { instagramAccountId: true, bookingCalendarId: true } });
  const out: SyncSummary[] = [];
  for (const t of tracked) {
    try {
      out.push(await syncAccountBookings({ instagramAccountId: t.instagramAccountId, bookingCalendarId: t.bookingCalendarId! }, key));
    } catch (error) {
      out.push({ account: t.instagramAccountId, events: 0, calls: 0, attributed: 0, newlyBooked: 0, calendly: "off", error: error instanceof Error ? error.message : String(error) });
    }
  }
  return out;
}
