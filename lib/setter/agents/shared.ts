/**
 * Setter v2 — small helpers shared by the orchestrator and writer prompts.
 *
 * Kept private to `agents/`: a minimal transcript renderer (the canonical one
 * lives in core/transcript.ts and belongs to another workstream), the "now in
 * the client's time zone" formatter, and the link redaction that guarantees the
 * models only ever see link placeholders, never real URLs.
 */

import type { CachedBlock } from "../ports/llm";
import type { EffectiveHarness } from "../harness/schema";
import type { ThreadMessage } from "../thread";

/** Last `n` items (all of them when there are fewer). */
export function lastOf<T>(items: T[], n: number): T[] {
  return n <= 0 ? [] : items.slice(-n);
}

/** A block of the system prompt, cached with the harness TTL. */
export function cachedBlock(text: string, h: EffectiveHarness): CachedBlock {
  return { text, cache: h.cache.ttl };
}

/** Joins non-empty trimmed parts with a blank line. */
export function joinSections(parts: Array<string | null | undefined>): string {
  return parts
    .map((p) => (p ?? "").trim())
    .filter((p) => p.length > 0)
    .join("\n\n");
}

/** Replaces every real URL of `links` with its `[PLACEHOLDER]`. Longest URLs first, so a prefix never wins. */
export function redactLinks(text: string, links: Record<string, string>): string {
  const entries = Object.entries(links)
    .filter(([, url]) => url.trim().length > 0)
    .sort((a, b) => b[1].length - a[1].length);
  let out = text;
  for (const [placeholder, url] of entries) {
    out = out.split(url).join(`[${placeholder}]`);
  }
  return out;
}

/** "lunes 08/12 16:30" in the given IANA zone (es-ES, 24 h). */
export function formatLocalNow(now: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("es-ES", {
    timeZone,
    weekday: "long",
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const get = (type: Intl.DateTimeFormatPartTypes): string => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("weekday")} ${get("day")}/${get("month")} ${get("hour")}:${get("minute")}`;
}

/** "hace 5 min" / "hace 3 h" / "hace 4 días". */
export function agoText(from: Date, now: Date): string {
  const minutes = Math.max(0, Math.round((now.getTime() - from.getTime()) / 60_000));
  if (minutes < 60) return `hace ${minutes} min`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `hace ${hours} h` : `hace ${Math.round(hours / 24)} días`;
}

function bodyOf(m: ThreadMessage): string {
  const types = m.attachmentTypes ?? [];
  if (m.direction === "outgoing" && !m.text && types.length > 0 && types.every((t) => t === "template")) {
    return "[mensaje automático con botones, de una herramienta anterior]";
  }
  if (m.direction === "incoming" && m.storyReply) return `[respuesta a una historia tuya] ${m.text || "(sin texto)"}`;
  if (m.direction === "incoming" && m.storyMention) return `[te ha mencionado en su historia] ${m.text}`.trim();
  return m.text || (m.hasAttachments ? "[audio, foto o archivo sin texto]" : "[mensaje vacío]");
}

export interface RenderThreadOptions {
  ownerName: string;
  contactLabel: string;
  now: Date;
  links: Record<string, string>;
}

/** One line per message, oldest first: "Nahum (hace 2 h): texto". Real URLs become placeholders. */
export function renderThreadLines(messages: ThreadMessage[], o: RenderThreadOptions): string {
  if (messages.length === 0) return "(todavía no hay mensajes)";
  return messages
    .map((m) => {
      const who = m.direction === "outgoing" ? o.ownerName : o.contactLabel;
      return `${who} (${agoText(m.createdAt, o.now)}): ${redactLinks(bodyOf(m), o.links)}`;
    })
    .join("\n\n");
}

/** Newest message time of the thread, or null. */
export function lastMessageAt(messages: ThreadMessage[]): Date | null {
  let last: Date | null = null;
  for (const m of messages) if (!last || m.createdAt.getTime() > last.getTime()) last = m.createdAt;
  return last;
}
