/**
 * Setter v2 — emoji policy (pure).
 *
 * Emojis are found as grapheme clusters (Intl.Segmenter), so skin tones, ZWJ
 * sequences ("👩🏻‍💻"), flags and keycaps are each one emoji. A whitelist entry
 * matches EXACTLY one emoji, ignoring only the variation selectors (U+FE0F /
 * U+FE0E): "❤" and "❤️" are the same, but "💪" and "💪🏻" are different. So if the
 * harness whitelists only "💪🏻", a plain "💪" is NOT allowed (and vice versa).
 */

import type { Violation } from "../types";
import { hard, type ValidatorCtx } from "./types";
import type { EffectiveHarness } from "../../harness/schema";

const EMOJI_LIKE = /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20E3|[\u{1F3FB}-\u{1F3FF}]/u;

const segmenter = new Intl.Segmenter("es", { granularity: "grapheme" });

export function graphemes(text: string): string[] {
  return Array.from(segmenter.segment(text), (s) => s.segment);
}

export function isEmoji(grapheme: string): boolean {
  return EMOJI_LIKE.test(grapheme);
}

function key(emoji: string): string {
  return emoji.replace(/[\uFE0E\uFE0F]/g, "");
}

export function isEmojiAllowed(emoji: string, h: EffectiveHarness): boolean {
  const { policy, allowed } = h.writer.emojis;
  if (policy === "any") return true;
  if (policy === "none") return false;
  const k = key(emoji);
  return allowed.some((a) => key(a) === k);
}

/** The emojis of `text` the harness does not allow, in order of appearance. */
export function disallowedEmojis(text: string, h: EffectiveHarness): string[] {
  if (h.writer.emojis.policy === "any") return [];
  return graphemes(text).filter((g) => isEmoji(g) && !isEmojiAllowed(g, h));
}

/** `text` without its disallowed emojis (nothing else is touched). */
export function stripDisallowedEmojis(text: string, h: EffectiveHarness): string {
  if (h.writer.emojis.policy === "any") return text;
  return graphemes(text)
    .filter((g) => !(isEmoji(g) && !isEmojiAllowed(g, h)))
    .join("");
}

export function validateEmojis(bubbles: string[], ctx: ValidatorCtx): Violation[] {
  const out: Violation[] = [];
  bubbles.forEach((bubble, i) => {
    const bad = disallowedEmojis(bubble, ctx.harness);
    if (bad.length) {
      out.push(hard("emoji_not_allowed", `La burbuja ${i + 1} usa emojis que no están permitidos: ${[...new Set(bad)].join(" ")}`, i));
    }
  });
  return out;
}
