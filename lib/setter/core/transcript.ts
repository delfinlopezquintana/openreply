/**
 * Setter v2 — transcript rendering (pure). Mirrors the legacy `renderTranscript`
 * lines (role label, relative timestamp, media placeholders) but returns only
 * the lines: the agents' prompts add their own framing around them.
 */

import type { ThreadMessage } from "../thread";

export interface TranscriptOptions {
  ownerName: string;
  contactLabel: string;
  /** When set, timestamps are relative ("hace 5 min"); otherwise ISO minutes in UTC. */
  now?: Date;
}

/** An outgoing message with no text whose attachments are all "template" (an old automation's buttons). */
function isAutomatedTemplate(m: ThreadMessage): boolean {
  const types = m.attachmentTypes ?? [];
  return m.direction === "outgoing" && !m.text && types.length > 0 && types.every((t) => t === "template");
}

/** What a message says, with the context Zernio gives (a story reply, old automation buttons). */
function messageBody(m: ThreadMessage): string {
  if (isAutomatedTemplate(m)) return "[mensaje automático con botones, de una herramienta anterior]";
  const body = m.text || (m.hasAttachments ? "[audio, foto o archivo sin texto]" : "[mensaje vacío]");
  if (m.direction === "incoming" && m.storyReply) return `[respuesta a una historia tuya] ${m.text || "(sin texto)"}`;
  if (m.direction === "incoming" && m.storyMention) return `[te ha mencionado en su historia] ${m.text}`.trim();
  return body;
}

function ago(from: Date, now: Date): string {
  const minutes = Math.max(0, Math.round((now.getTime() - from.getTime()) / 60_000));
  if (minutes < 60) return `hace ${minutes} min`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `hace ${hours} h` : `hace ${Math.round(hours / 24)} días`;
}

function absolute(at: Date): string {
  return Number.isNaN(at.getTime()) ? "fecha desconocida" : at.toISOString().slice(0, 16).replace("T", " ") + " UTC";
}

/** One block per message, oldest first, separated by a blank line. */
export function renderTranscript(messages: ThreadMessage[], opts: TranscriptOptions): string {
  return messages
    .map((m) => {
      const who = m.direction === "outgoing" ? opts.ownerName : opts.contactLabel;
      const when = opts.now ? ago(m.createdAt, opts.now) : absolute(m.createdAt);
      return `${who} (${when}): ${messageBody(m)}`;
    })
    .join("\n\n");
}

/** The last `n` items (all of them when n is larger; none when n <= 0). */
export function lastN<T>(messages: T[], n: number): T[] {
  if (!(n > 0)) return [];
  return messages.slice(-Math.floor(n));
}
