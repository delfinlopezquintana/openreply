/**
 * Setter v2 — final bubble assembly (pure). The writer only ever sees link
 * placeholders; this is where they become real URLs, just before sending.
 */

import type { EffectiveHarness } from "../harness/schema";
import { tagCalendlyLink } from "../bookings/calendly-invitees";

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Replace "[KEY]" and a bare "KEY" with the harness URL. Longer keys first so ENLACE_A_B is not eaten by ENLACE_A.
 * With `trackingId`, Calendly links carry it as utm_content, so a booking can be traced back to the conversation.
 */
function replacePlaceholders(text: string, links: Record<string, string>, trackingId?: string | null): string {
  let out = text;
  const keys = Object.keys(links).sort((a, b) => b.length - a.length);
  for (const key of keys) {
    const url = trackingId ? tagCalendlyLink(links[key], trackingId) : links[key];
    const k = escapeRegex(key);
    out = out.replace(new RegExp(`\\[\\s*${k}\\s*\\]`, "g"), () => url);
    out = out.replace(new RegExp(`(?<![A-Za-z0-9_])${k}(?![A-Za-z0-9_])`, "g"), () => url);
  }
  return out;
}

/**
 * Placeholders → URLs, " / " separators → separate bubbles, trim, drop empties,
 * and append `resourceUrl` as its own bubble unless some bubble already has it.
 */
export function finalizeBubbles(
  bubbles: string[],
  h: EffectiveHarness,
  opts: { resourceUrl?: string | null; trackingId?: string | null } = {}
): string[] {
  const out: string[] = [];
  for (const bubble of bubbles) {
    for (const part of replacePlaceholders(bubble, h.links, opts.trackingId).split(/\s+\/\s+/)) {
      const text = part.trim();
      if (text) out.push(text);
    }
  }
  const resource = opts.resourceUrl?.trim();
  if (resource && !out.some((b) => b.includes(resource))) out.push(resource);
  return out;
}
