/**
 * Bookings tracker — pure part: which calendar events are calls, and which
 * setter conversation each call came from.
 *
 * Attribution, strongest first:
 *   UTM       the Calendly link the setter sent carried the conversation id (utm_content)
 *   EMAIL     an attendee's e-mail was written in that conversation's DMs
 *   USERNAME  the event title or description names the person's Instagram user (@usuario)
 *   TIMING    booked within an hour of the setter sending the agenda link, and nobody
 *             else got the link in that time
 *   NAME      the attendee's first name is the name the setter learnt (or how the Instagram
 *             user starts), and that is the only conversation offered a call in the weeks
 *             before: needs a look before billing
 */

import type { GoogleEvent } from "./google-calendar";

export type MatchMethod = "UTM" | "EMAIL" | "USERNAME" | "TIMING" | "NAME" | "MANUAL";

export interface CallEvent {
  externalId: string;
  title: string | null;
  description: string | null;
  startAt: Date;
  endAt: Date | null;
  bookedAt: Date | null;
  status: "SCHEDULED" | "CANCELED";
  inviteeName: string | null;
  inviteeEmails: string[];
  utmContent: string | null;
  /** Booked through Calendly (its own description footer). */
  viaCalendly: boolean;
}

export interface CandidateConversation {
  id: string;
  username: string | null;
  createdAt: Date;
  /** First name the setter learnt (SetterConversationState.nameValue). */
  name: string | null;
  /** E-mails written in the DMs (filled lazily, only when needed). */
  emails: string[];
  /** When the call was first offered or the link sent (first LINK_SENT / SLOT_REQUESTED / HANDED_OFF change). */
  callOfferedAt: Date | null;
  /** When the setter sent the agenda link or asked for availability (LINK_SENT / SLOT_REQUESTED). */
  linkSentAt?: Date | null;
}

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const CALENDLY_RE = /calendly\.com\/(cancellations|reschedulings|events)\//i;
const HANDLE_RE = /(^|[^A-Za-z0-9._])@([A-Za-z0-9._]{3,30})/g;

export function emailsIn(text: string | null | undefined): string[] {
  return [...new Set((text ?? "").match(EMAIL_RE)?.map((e) => e.toLowerCase().replace(/\.$/, "")) ?? [])];
}

function fold(text: string): string {
  return text.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();
}

function firstName(name: string | null | undefined): string | null {
  const first = fold(name ?? "").split(/[\s,.;:()]+/).find((w) => w.length >= 2);
  return first ?? null;
}

/**
 * A calendar event that is a call with someone: a timed event with a guest who is not the
 * calendar's owner, or one booked through Calendly, or one whose title names an Instagram
 * user ("Llamada · @usuario"). All-day events and the owner's own blocks are not calls.
 */
export function toCallEvent(event: GoogleEvent, ownCalendars: string | string[]): CallEvent | null {
  const startIso = event.start?.dateTime;
  if (!startIso) {
    // Cancelled instances come back with only id and status: keep them so a known booking is marked cancelled.
    if (event.status === "cancelled" && event.id) {
      return { externalId: event.id, title: null, description: null, startAt: new Date(0), endAt: null, bookedAt: null, status: "CANCELED", inviteeName: null, inviteeEmails: [], utmContent: null, viaCalendly: false };
    }
    return null;
  }
  // The owner's own addresses (their e-mail and their secondary calendars) are never guests.
  const own = new Set((Array.isArray(ownCalendars) ? ownCalendars : [ownCalendars]).map((c) => c.toLowerCase()));
  const guests = (event.attendees ?? []).filter((a) => !a.self && !a.organizer && !a.resource && a.email && !own.has(a.email.toLowerCase()));
  const description = event.description ?? null;
  const viaCalendly = CALENDLY_RE.test(description ?? "");
  const namesHandle = /@[A-Za-z0-9._]{3,30}/.test(event.summary ?? "");
  if (!guests.length && !viaCalendly && !namesHandle) return null;
  const emails = new Set(guests.map((g) => g.email!.toLowerCase()));
  if (viaCalendly) for (const e of emailsIn(description)) if (!own.has(e) && !e.endsWith("@calendly.com")) emails.add(e);
  return {
    externalId: event.id,
    title: event.summary ?? null,
    description,
    startAt: new Date(startIso),
    endAt: event.end?.dateTime ? new Date(event.end.dateTime) : null,
    bookedAt: event.created ? new Date(event.created) : null,
    status: event.status === "cancelled" ? "CANCELED" : "SCHEDULED",
    inviteeName: guests.find((g) => g.displayName)?.displayName ?? nameFromTitle(event.summary, viaCalendly),
    inviteeEmails: [...emails],
    utmContent: null,
    viaCalendly,
  };
}

/**
 * The person's name as the title gives it: "ADMISIÓN | INTEGRA 1:1 — Rocío" (after a dash) or,
 * for Calendly, "Ariel Magdalena y Nahum Melgar" (before " y ").
 */
export function nameFromTitle(title: string | null | undefined, viaCalendly: boolean): string | null {
  const t = (title ?? "").trim();
  const dash = t.match(/\s[—–-]\s+([^|@—–-]{2,60})$/);
  if (dash) return dash[1].trim();
  const pair = viaCalendly ? t.match(/^([^|@]{2,60}?)\s+y\s+\S/) : null;
  return pair ? pair[1].trim() : null;
}

/** Instagram users named in a text as "@usuario". */
export function handlesIn(text: string | null | undefined): string[] {
  const out = new Set<string>();
  for (const m of (text ?? "").matchAll(HANDLE_RE)) out.add(m[2].toLowerCase().replace(/\.+$/, ""));
  return [...out];
}

const NAME_WINDOW_MS = 21 * 86_400_000;
const TIMING_WINDOW_MS = 60 * 60_000;

export interface Attribution {
  conversationId: string;
  method: Exclude<MatchMethod, "MANUAL">;
}

function only<T>(list: T[]): T | null {
  return list.length === 1 ? list[0] : null;
}

/** The conversation a call came from, or null. `conversations` are the account's setter conversations. */
export function attribute(call: CallEvent, conversations: CandidateConversation[]): Attribution | null {
  if (call.utmContent) {
    const hit = conversations.find((c) => c.id === call.utmContent);
    if (hit) return { conversationId: hit.id, method: "UTM" };
  }
  const bookedAt = call.bookedAt ?? call.startAt;
  // A conversation that started after the booking cannot have produced it (one day of slack for clocks).
  const before = conversations.filter((c) => c.createdAt.getTime() <= bookedAt.getTime() + 86_400_000);

  const emails = new Set(call.inviteeEmails.map((e) => e.toLowerCase()));
  if (emails.size) {
    const hit = only(before.filter((c) => c.emails.some((e) => emails.has(e.toLowerCase()))));
    if (hit) return { conversationId: hit.id, method: "EMAIL" };
  }

  const handles = new Set([...handlesIn(call.title), ...handlesIn(call.description)]);
  if (handles.size) {
    const hit = only(before.filter((c) => c.username && handles.has(c.username.toLowerCase())));
    if (hit) return { conversationId: hit.id, method: "USERNAME" };
  }

  if (call.bookedAt) {
    const sentJustBefore = before.filter((c) => {
      const gap = bookedAt.getTime() - (c.linkSentAt?.getTime() ?? Number.NaN);
      return gap >= 0 && gap <= TIMING_WINDOW_MS;
    });
    const hit = only(sentJustBefore);
    if (hit) return { conversationId: hit.id, method: "TIMING" };
  }

  const first = firstName(call.inviteeName);
  if (first) {
    const offered = before.filter(
      (c) =>
        c.callOfferedAt &&
        c.callOfferedAt.getTime() <= bookedAt.getTime() + 86_400_000 &&
        bookedAt.getTime() - c.callOfferedAt.getTime() <= NAME_WINDOW_MS &&
        (firstName(c.name) === first || (first.length >= 4 && fold(c.username ?? "").startsWith(first)))
    );
    const hit = only(offered);
    if (hit) return { conversationId: hit.id, method: "NAME" };
  }
  return null;
}

/** Whether a call counts for the bill, needs a look, or does not count. */
export function billingVerdict(b: {
  status: string;
  excluded: boolean;
  noShow: boolean;
  conversationId: string | null;
  matchMethod: string | null;
}): "SI" | "REVISAR" | "NO" {
  if (b.excluded || b.status === "CANCELED") return "NO";
  if (!b.conversationId) return "REVISAR";
  if (b.matchMethod === "NAME") return "REVISAR";
  return "SI";
}
