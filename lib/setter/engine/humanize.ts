/**
 * Setter v2 engine — how long to wait before the first bubble goes out.
 *
 * Pure function. Two reasons to wait:
 *  - business hours (`runtime.businessHours` with `outside: "delay"`): outside them
 *    the reply is held until the next opening;
 *  - a random first-reply jitter, only on the very first message of a conversation.
 *
 * Meta's 24 h messaging window always wins: if waiting would push the reply past
 * `lastInbound + 24 h - margin`, the answer is 0 (reply now). Overnight ranges
 * (to <= from) are not supported: an account that works across midnight lists
 * the days and hours of each side or leaves `businessHours` null.
 */

import type { HarnessRuntime } from "../harness/schema";

type BusinessHours = NonNullable<HarnessRuntime["businessHours"]>;

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const DEFAULT_WINDOW_MARGIN_MS = 30 * 60_000;
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export interface HumanizeInput {
  now: Date;
  runtime: Pick<HarnessRuntime, "businessHours" | "firstReplyJitterMs">;
  /** When the person wrote last; null disables the window rule. */
  lastInboundAt: Date | null;
  /** True only for the first message the setter ever sends in the conversation. */
  isFirstReply: boolean;
  random?: () => number;
  windowMarginMs?: number;
}

interface LocalParts {
  year: number;
  month: number;
  day: number;
  weekday: number;
  minutes: number;
}

function localParts(date: Date, timeZone: string): LocalParts {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    weekday: "short",
  }).formatToParts(date);
  const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? "0";
  return {
    year: Number(get("year")),
    month: Number(get("month")),
    day: Number(get("day")),
    weekday: Math.max(0, WEEKDAYS.indexOf(get("weekday"))),
    minutes: Number(get("hour")) * 60 + Number(get("minute")),
  };
}

function offsetMs(at: number, timeZone: string): number {
  const p = localParts(new Date(at), timeZone);
  return Date.UTC(p.year, p.month - 1, p.day, Math.floor(p.minutes / 60), p.minutes % 60) - Math.floor(at / 60_000) * 60_000;
}

/** The UTC instant at which the wall clock of `timeZone` reads the given date and time. */
function zonedToUtc(year: number, month: number, day: number, minutes: number, timeZone: string): number {
  const guess = Date.UTC(year, month - 1, day, Math.floor(minutes / 60), minutes % 60);
  const first = guess - offsetMs(guess, timeZone);
  return guess - offsetMs(first, timeZone);
}

function toMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
}

export function insideBusinessHours(now: Date, hours: BusinessHours): boolean {
  const p = localParts(now, hours.tz);
  return hours.days.includes(p.weekday) && p.minutes >= toMinutes(hours.from) && p.minutes < toMinutes(hours.to);
}

/** The next moment the business opens after `now`, or null when no day is listed. */
export function nextOpening(now: Date, hours: BusinessHours): Date | null {
  const today = localParts(now, hours.tz);
  for (let offset = 0; offset <= 7; offset++) {
    const day = new Date(Date.UTC(today.year, today.month - 1, today.day + offset));
    if (!hours.days.includes(day.getUTCDay())) continue;
    const open = zonedToUtc(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), toMinutes(hours.from), hours.tz);
    if (open > now.getTime()) return new Date(open);
  }
  return null;
}

function jitterMs(runtime: HumanizeInput["runtime"], random: () => number): number {
  const { min, max } = runtime.firstReplyJitterMs;
  const low = Math.max(0, Math.min(min, max));
  const high = Math.max(low, max);
  return low + random() * (high - low);
}

/** Milliseconds to wait before sending the first bubble. */
export function humanizeDelayMs(input: HumanizeInput): number {
  const { now, runtime, lastInboundAt, isFirstReply } = input;
  const random = input.random ?? Math.random;
  const hours = runtime.businessHours;

  let wait = 0;
  if (hours && hours.outside === "delay" && !insideBusinessHours(now, hours)) {
    const opening = nextOpening(now, hours);
    if (opening) wait += opening.getTime() - now.getTime();
  }
  if (isFirstReply) wait += jitterMs(runtime, random);

  if (lastInboundAt) {
    const deadline = lastInboundAt.getTime() + DAY_MS - (input.windowMarginMs ?? DEFAULT_WINDOW_MARGIN_MS);
    if (now.getTime() + wait > deadline) return 0;
  }
  return Math.max(0, Math.round(wait));
}
