/**
 * Read-only Calendly availability for the setter: the free slots of the event
 * type behind one of the account's links, so it can offer one or two real
 * times before sending the link. It never books: the person books on the page.
 *
 * Needs a Personal Access Token of the Calendly account that owns the link
 * (scope event_types:read), in SETTER_CALENDLY_TOKEN. Free plan: 50 requests a
 * minute per user.
 */

import type { SetterConfig } from "./config";
import type { SlotLookup } from "./brain";

const API = "https://api.calendly.com";
const CACHE_MS = 6 * 3_600_000;
const DEFAULT_ZONE = "Europe/Madrid";

export class CalendlyError extends Error {
  constructor(public status: number, message?: string) {
    super(message ?? `calendly HTTP ${status}`);
  }
}

export function isCalendlyLink(url: string): boolean {
  return /^https:\/\/(www\.)?calendly\.com\/[^/\s]+\/[^/\s?#]+/.test(url);
}

/** "https://calendly.com/owner/event-slug?x" → "event-slug". */
function eventSlug(url: string): string {
  const path = new URL(url).pathname.split("/").filter(Boolean);
  return decodeURIComponent(path[1] ?? "");
}

type Fetch = typeof fetch;

async function calendlyGet<T>(token: string, path: string, params: Record<string, string>, fetchImpl: Fetch): Promise<T> {
  const url = new URL(`${API}${path}`);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  const res = await fetchImpl(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new CalendlyError(res.status);
  return (await res.json()) as T;
}

const eventTypes = new Map<string, { at: number; uri: string }>();

/** Event type URI of a public scheduling link, found among the token owner's event types. */
export async function eventTypeUri(token: string, link: string, fetchImpl: Fetch = fetch): Promise<string> {
  const hit = eventTypes.get(link);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.uri;
  const me = await calendlyGet<{ resource: { uri: string } }>(token, "/users/me", {}, fetchImpl);
  const slug = eventSlug(link);
  let pageToken: string | undefined;
  for (let page = 0; page < 5; page++) {
    const list = await calendlyGet<{
      collection: { uri: string; slug?: string; scheduling_url?: string }[];
      pagination?: { next_page_token?: string | null };
    }>(token, "/event_types", { user: me.resource.uri, count: "100", ...(pageToken ? { page_token: pageToken } : {}) }, fetchImpl);
    const found = list.collection.find((e) => e.slug === slug || e.scheduling_url?.replace(/\/$/, "") === link.replace(/[?#].*$/, "").replace(/\/$/, ""));
    if (found) {
      eventTypes.set(link, { at: Date.now(), uri: found.uri });
      return found.uri;
    }
    pageToken = list.pagination?.next_page_token ?? undefined;
    if (!pageToken) break;
  }
  throw new CalendlyError(404, `no event type for ${slug}`);
}

/** Free start times (UTC ISO) of an event type in the next `days` days (Calendly allows up to 31). */
export async function availableTimes(
  token: string,
  eventType: string,
  { now = new Date(), days = 14, fetchImpl = fetch }: { now?: Date; days?: number; fetchImpl?: Fetch } = {}
): Promise<string[]> {
  const start = new Date(now.getTime() + 5 * 60_000);
  const end = new Date(start.getTime() + Math.min(days, 31) * 86_400_000 - 60_000);
  const result = await calendlyGet<{ collection: { status: string; start_time: string }[] }>(
    token,
    "/event_type_available_times",
    { event_type: eventType, start_time: start.toISOString(), end_time: end.toISOString() },
    fetchImpl
  );
  return result.collection.filter((slot) => slot.status === "available").map((slot) => slot.start_time);
}

export function validTimeZone(zone: string | undefined): string {
  if (!zone) return DEFAULT_ZONE;
  try {
    new Intl.DateTimeFormat("es-ES", { timeZone: zone });
    return zone;
  } catch {
    return DEFAULT_ZONE;
  }
}

/**
 * Slots grouped by day in the person's time zone, for the model to pick from:
 * "jue, 11 dic: 10:00, 10:30, 18:00". At most `maxDays` days.
 */
export function formatSlots(startsUtc: string[], timeZone: string, maxDays = 10): string {
  const zone = validTimeZone(timeZone);
  const day = new Intl.DateTimeFormat("es-ES", { timeZone: zone, weekday: "short", day: "numeric", month: "short" });
  const time = new Intl.DateTimeFormat("es-ES", { timeZone: zone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const byDay = new Map<string, string[]>();
  for (const iso of [...startsUtc].sort()) {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) continue;
    const key = day.format(date);
    if (!byDay.has(key) && byDay.size >= maxDays) break;
    byDay.set(key, [...(byDay.get(key) ?? []), time.format(date)]);
  }
  return [...byDay.entries()].map(([key, times]) => `${key}: ${times.join(", ")}`).join("\n");
}

/** What the setter's tool returns: free slots in her time zone, or why there are none. */
export async function freeSlotsText({
  token,
  link,
  timeZone,
  now,
  fetchImpl = fetch,
}: {
  token: string;
  link: string;
  timeZone: string;
  now?: Date;
  fetchImpl?: Fetch;
}): Promise<string> {
  const zone = validTimeZone(timeZone);
  try {
    const uri = await eventTypeUri(token, link, fetchImpl);
    const times = await availableTimes(token, uri, { now, fetchImpl });
    if (!times.length) return "No hay huecos libres en los próximos 14 días. Manda el enlace sin proponer horas.";
    return `Huecos libres de la llamada (30 min), en hora de ${zone}:\n${formatSlots(times, zone)}`;
  } catch (error) {
    const status = error instanceof CalendlyError ? error.status : 0;
    console.error("[Setter] calendly availability failed:", status || (error instanceof Error ? error.message : error));
    return "No he podido ver la agenda ahora mismo. Manda el enlace sin proponer horas concretas.";
  }
}

export function forgetCalendlyCache() {
  eventTypes.clear();
}

/** A lookup over the account's Calendly links, or undefined without a token or such links. */
export function slotLookupFor(
  config: Pick<SetterConfig, "calendlyToken" | "links">,
  freeSlots: (link: string, timeZone: string) => Promise<string> = (link, timeZone) =>
    freeSlotsText({ token: config.calendlyToken as string, link, timeZone })
): SlotLookup | undefined {
  const calendly = config.links.filter((link) => isCalendlyLink(link.url));
  if (!config.calendlyToken || !calendly.length) return undefined;
  return {
    links: calendly.map((link) => link.placeholder),
    lookup: (placeholder, timeZone) => {
      const link = calendly.find((l) => l.placeholder === placeholder);
      return link ? freeSlots(link.url, timeZone) : Promise.resolve("Ese enlace no tiene agenda que consultar.");
    },
  };
}
