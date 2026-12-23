/**
 * Setter v2 — what to do with a draft that still breaks a hard rule after the
 * rewrites (pure). A hand-off is silent, so a person must never go unanswered
 * over a matter of style:
 *  - style violations go out as they are (they stay in the turn record);
 *  - for the rest (banned wording, links, names…) the offending sentence is
 *    dropped, never sent; if nothing worth sending is left, the draft is blocked.
 */

import type { ValidationResult, Violation } from "../types";
import { countWords, plain } from "./types";
import { startsWithGreeting } from "./greeting";

/** Hard rules about form only: worth a rewrite, never worth leaving the person without an answer. */
export const STYLE_CODES: ReadonlySet<string> = new Set([
  "greeting_repeated",
  "emoji_not_allowed",
  "markdown_format",
  "too_many_bubbles",
  "bubble_too_long",
  "too_many_questions",
  "compound_question",
  "repeated_question",
  "missing_question_after_link",
]);

/** The hard violations that keep a draft from going out. */
export function blockingViolations(validation: ValidationResult): Violation[] {
  return validation.violations.filter((v) => v.severity === "hard" && !STYLE_CODES.has(v.code));
}

/** A sentence with a health or emergency caveat is never dropped: without it the rest could mislead. */
const CAVEAT = /\b(medic[oa]s?|doctora?|fisio\w*|especialista|psicolog[oa]|terapeuta|emergencias?|urgencias?|112|024|911|988|physio\w*|physician|gp|therapist|emergency)\b/;

const MIN_WORDS = 3;

/** Sentences with their closing punctuation; a dot inside a URL does not split. */
function sentences(text: string): string[] {
  return text.split(/(?<=[.!?…])\s+|\n+/u).filter((s) => s.trim());
}

/**
 * Drops the sentences behind the blocking violations. Null when the draft cannot be
 * saved: a caveat would go, or what is left says nothing. `validate` is the full check.
 */
export function salvageBubbles(bubbles: string[], validate: (bubbles: string[]) => ValidationResult): string[] | null {
  let current = bubbles;
  // Every round drops at least one sentence, so this always ends.
  for (;;) {
    const blocking = blockingViolations(validate(current));
    if (!blocking.length) break;
    const index = blocking[0].bubbleIndex;
    if (index === undefined || !current[index]) return null;
    const codes = new Set(blocking.filter((v) => v.bubbleIndex === index).map((v) => v.code));
    const parts = sentences(current[index]);
    const isBad = (s: string) => blockingViolations(validate([s])).some((v) => codes.has(v.code));
    const bad = parts.filter(isBad);
    // The rule only matches across sentences: the whole bubble goes.
    const dropped = bad.length ? bad : parts;
    if (dropped.some((s) => CAVEAT.test(plain(s)))) return null;
    const kept = bad.length ? parts.filter((s) => !bad.includes(s)).join(" ") : "";
    current = current.flatMap((b, i) => (i === index ? (kept ? [kept] : []) : [b]));
    if (!current.length) return null;
  }
  const words = current.reduce((n, b) => n + countWords(b), 0);
  if (words < MIN_WORDS || (current.length === 1 && startsWithGreeting(current[0]) && words < MIN_WORDS + 2)) return null;
  return current;
}
