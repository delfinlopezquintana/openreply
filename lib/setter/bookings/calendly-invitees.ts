/**
 * Bookings tracker — optional Calendly detail for the calendar events that came
 * from Calendly: the utm_content the setter put in the link (the conversation
 * id) and whether the owner marked a no-show. Only with SETTER_CALENDLY_TOKEN
 * (scope scheduled_events:read); without it the tracker still works from the
 * calendar alone.
 */

const API = "https://api.calendly.com";

type Fetch = typeof fetch;

export interface CalendlyInvitee {
  startAt: Date;
  email: string;
  name: string | null;
  utmContent: string | null;
  noShow: boolean;
  canceled: boolean;
}

async function get<T>(token: string, url: string, fetchImpl: Fetch): Promise<T> {
  const res = await fetchImpl(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`calendly HTTP ${res.status}`);
  return (await res.json()) as T;
}

export async function listCalendlyInvitees(
  token: string,
  { since, until, fetchImpl = fetch }: { since: Date; until: Date; fetchImpl?: Fetch }
): Promise<CalendlyInvitee[]> {
  const me = await get<{ resource: { uri: string } }>(token, `${API}/users/me`, fetchImpl);
  const events: { uri: string; start_time: string; status: string }[] = [];
  let next: string | null = (() => {
    const u = new URL(`${API}/scheduled_events`);
    u.searchParams.set("user", me.resource.uri);
    u.searchParams.set("min_start_time", since.toISOString());
    u.searchParams.set("max_start_time", until.toISOString());
    u.searchParams.set("count", "100");
    return u.toString();
  })();
  for (let page = 0; next && page < 10; page++) {
    const list: { collection: typeof events; pagination?: { next_page?: string | null } } = await get(token, next, fetchImpl);
    events.push(...list.collection);
    next = list.pagination?.next_page ?? null;
  }
  const out: CalendlyInvitee[] = [];
  for (const ev of events) {
    const inv = await get<{
      collection: { email: string; name?: string; status?: string; no_show?: unknown; tracking?: { utm_content?: string | null } }[];
    }>(token, `${ev.uri}/invitees?count=100`, fetchImpl);
    for (const i of inv.collection) {
      out.push({
        startAt: new Date(ev.start_time),
        email: i.email.toLowerCase(),
        name: i.name ?? null,
        utmContent: i.tracking?.utm_content?.trim() || null,
        noShow: Boolean(i.no_show),
        canceled: ev.status === "canceled" || i.status === "canceled",
      });
    }
  }
  return out;
}

/** The Calendly invitee behind a calendar event: same start (within 2 minutes) and one of its e-mails. */
export function findInvitee(invitees: CalendlyInvitee[], startAt: Date, emails: string[]): CalendlyInvitee | null {
  const set = new Set(emails.map((e) => e.toLowerCase()));
  return invitees.find((i) => Math.abs(i.startAt.getTime() - startAt.getTime()) <= 120_000 && set.has(i.email)) ?? null;
}

/** A Calendly link with the conversation id as utm_content (and utm_source=openreply). Other links unchanged. */
export function tagCalendlyLink(url: string, conversationId: string): string {
  if (!/^https:\/\/(www\.)?calendly\.com\//.test(url) || /[?&]utm_content=/.test(url)) return url;
  return `${url}${url.includes("?") ? "&" : "?"}utm_source=openreply&utm_content=${encodeURIComponent(conversationId)}`;
}
