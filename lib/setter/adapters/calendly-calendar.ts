/**
 * Setter v2 — CalendarPort over Calendly (read only, like legacy calendly.ts).
 *
 * The offer's `linkPlaceholder` is mapped to its Calendly URL through the harness links
 * (`harness.links`), then the free start times of that event type are read and the first
 * `max` slots are picked on different days where possible and formatted in the person's time
 * zone: "jue 11 dic, 10:00". Any failure, a non-Calendly link or a missing token gives [] and
 * the engine falls back to sending the booking link.
 */

import { availableTimes, eventTypeUri, isCalendlyLink, validTimeZone } from "../calendly";
import type { CalendarPort } from "../ports/calendar";

export interface CalendlyCalendarDeps {
  /** SETTER_CALENDLY_TOKEN. Without it there is no calendar. */
  token: string | undefined;
  /** harness.links: placeholder -> URL. */
  links: Record<string, string>;
  now?: () => Date;
  /** Injected for tests; defaults to the legacy calendly.ts functions. */
  eventTypeUri?: (token: string, link: string) => Promise<string>;
  availableTimes?: (token: string, eventType: string, opts: { now: Date }) => Promise<string[]>;
}

/** The first slot of each of the first `max` days, then later slots of those days if there are fewer days. */
export function pickSlots(startsUtc: string[], timeZone: string, max: number): string[] {
  const zone = validTimeZone(timeZone);
  const day = new Intl.DateTimeFormat("es-ES", { timeZone: zone, weekday: "short", day: "numeric", month: "short" });
  const time = new Intl.DateTimeFormat("es-ES", { timeZone: zone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const sorted = startsUtc.map((iso) => new Date(iso)).filter((d) => !Number.isNaN(d.getTime())).sort((a, b) => a.getTime() - b.getTime());
  const firstOfDay: Date[] = [];
  const rest: Date[] = [];
  const seenDays = new Set<string>();
  for (const date of sorted) {
    const key = day.format(date);
    if (seenDays.has(key)) rest.push(date);
    else {
      seenDays.add(key);
      firstOfDay.push(date);
    }
  }
  return [...firstOfDay, ...rest]
    .slice(0, max)
    .sort((a, b) => a.getTime() - b.getTime())
    .map((date) => `${day.format(date)}, ${time.format(date)}`);
}

export function createCalendlyCalendar(deps: CalendlyCalendarDeps): CalendarPort {
  const lookupType = deps.eventTypeUri ?? ((token, link) => eventTypeUri(token, link));
  const lookupTimes = deps.availableTimes ?? ((token, eventType, opts) => availableTimes(token, eventType, opts));
  return {
    async freeSlots(req) {
      const link = deps.links[req.linkPlaceholder];
      if (!deps.token || !link || !isCalendlyLink(link)) return [];
      try {
        const uri = await lookupType(deps.token, link);
        const times = await lookupTimes(deps.token, uri, { now: (deps.now ?? (() => new Date()))() });
        return pickSlots(times, req.timeZone, req.max);
      } catch (error) {
        console.error("[setter-v2] calendly availability failed:", error instanceof Error ? error.message : error);
        return [];
      }
    },
  };
}
