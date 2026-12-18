/**
 * Setter v2 — shared bits of the draft validators (pure): the context every
 * validator receives and small text helpers.
 */

import type { Violation, WriterBrief } from "../types";
import type { EffectiveHarness } from "../../harness/schema";

export interface ValidatorCtx {
  harness: EffectiveHarness;
  brief: WriterBrief;
  /** The person's confirmed first name, or null while it is not confirmed. */
  confirmedName: string | null;
  /** When the account last wrote to this person (null = never). */
  lastOutgoingAt: Date | null;
  now: Date;
  ownerName: string;
  /** Name deduced but not confirmed (state.name.value while status is "to_confirm"); it must not be used yet. */
  candidateName?: string | null;
  /** Questions the account already asked in this conversation (most recent last). */
  previousQuestions?: string[];
  /** Texts of the account's earlier messages in this conversation (oldest first). */
  previousOutgoing?: string[];
  /** What the person wrote since the account's last message (the text being answered). */
  lastInbound?: string;
}

export type Validator = (bubbles: string[], ctx: ValidatorCtx) => Violation[];

export function hard(code: string, message: string, bubbleIndex?: number): Violation {
  return bubbleIndex === undefined ? { code, message, severity: "hard" } : { code, message, severity: "hard", bubbleIndex };
}

export function soft(code: string, message: string, bubbleIndex?: number): Violation {
  return bubbleIndex === undefined ? { code, message, severity: "soft" } : { code, message, severity: "soft", bubbleIndex };
}

/** Lowercase, no accents, collapsed spaces: for accent- and case-insensitive matching. */
export function plain(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

export function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Words = whitespace-separated tokens that carry a letter or digit (a lone emoji or "!!!" is not a word). */
export function countWords(text: string): number {
  return text.split(/\s+/).filter((t) => /[\p{L}\p{N}]/u.test(t)).length;
}

/** Whole-word, accent- and case-insensitive occurrence of `name` in `text`. */
export function containsWord(text: string, name: string): boolean {
  const n = plain(name);
  if (!n) return false;
  return new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegex(n).replace(/ /g, "\\s+")}(?![\\p{L}\\p{N}])`, "u").test(plain(text));
}
