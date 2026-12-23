/**
 * Setter v2 — draft validation and deterministic sanitizing (pure).
 *
 * `validateBubbles` runs every validator and aggregates the violations
 * (ok = no hard one). `sanitizeBubbles` applies only safe, mechanical fixes —
 * strip disallowed emojis, markdown markers and extra whitespace, drop empty
 * bubbles, cap the bubble count, take off a greeting the brief ruled out — and
 * never rewrites a word of the wording.
 * Whatever it cannot fix (too many questions, banned phrase…) is left for the
 * repair step.
 */

import { validationResult, type ValidationResult, type Violation } from "../types";
import { validateEmojis, stripDisallowedEmojis } from "./emojis";
import { validateFormat } from "./format";
import { stripGreeting, validateGreeting } from "./greeting";
import { bubbleCap, validateLength } from "./length";
import { validateLinks } from "./links";
import { validateLinkQuestion } from "./link-question";
import { validateName } from "./name";
import { validatePhrases } from "./phrases";
import { countQuestions, validateQuestions } from "./questions";
import { validateRepeatedQuestion } from "./repeat";
import { validateEcho, validateRepeatedIdea, validateRepeatedOpener, validateRepeatedStatement, validateRepeatedTic } from "./echo";
import { validateThirdPerson } from "./third-person";
import { hard, type Validator, type ValidatorCtx } from "./types";

export type { ValidatorCtx } from "./types";
export { REPAIR_SOFT_CODES } from "./echo";
export { STYLE_CODES, blockingViolations, salvageBubbles } from "./salvage";

const VALIDATORS: Validator[] = [
  validateQuestions,
  validateRepeatedQuestion,
  validateEcho,
  validateRepeatedStatement,
  validateRepeatedIdea,
  validateRepeatedOpener,
  validateRepeatedTic,
  validateLength,
  validateEmojis,
  validatePhrases,
  validateGreeting,
  validateName,
  validateLinks,
  validateLinkQuestion,
  validateFormat,
  validateThirdPerson,
];

export function validateBubbles(bubbles: string[], ctx: ValidatorCtx): ValidationResult {
  const violations: Violation[] = [];
  if (!bubbles.length) violations.push(hard("no_bubbles", "El mensaje no tiene ninguna burbuja."));
  for (const validator of VALIDATORS) violations.push(...validator(bubbles, ctx));
  return validationResult(violations);
}

function removeMarkdown(text: string): string {
  return text
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, "")
    .replace(/^[ \t]*(?:[-*•]|\d{1,2}[.)])[ \t]+/gm, "")
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/__([^_\n]+)__/g, "$1")
    .replace(/`([^`\n]+)`/g, "$1");
}

function collapseWhitespace(text: string): string {
  return text
    .replace(/[ \t\u00A0]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Too many questions: drop the earlier question sentences, keep the last ones (the one
 * that closes the message). Whole sentences only; no word is rewritten.
 */
export function trimExtraQuestions(bubbles: string[], max: number): string[] {
  let extra = countQuestions(bubbles) - Math.max(0, Math.floor(max));
  if (extra <= 0) return bubbles;
  const out: string[] = [];
  for (const bubble of bubbles) {
    let text = bubble;
    // Raw question sentences, with their opening "¿" and leading spaces.
    for (const q of bubble.match(/[^.!?\n¡]*\?+/g) ?? []) {
      if (extra <= 0) break;
      text = text.replace(q, " ");
      extra--;
    }
    out.push(collapseWhitespace(text.replace(/^[\s,;:]+/, "")));
  }
  return out.filter((b) => /[\p{L}\p{N}]/u.test(b));
}

export function sanitizeBubbles(bubbles: string[], ctx: ValidatorCtx): string[] {
  const cleaned = bubbles
    .map((b) => collapseWhitespace(removeMarkdown(stripDisallowedEmojis(b, ctx.harness))))
    .filter((b) => b.length > 0);
  const ungreeted = ctx.brief.greeting === "none" ? stripGreeting(cleaned) : cleaned;
  return trimExtraQuestions(ungreeted, ctx.harness.writer.maxQuestions).slice(0, bubbleCap(ctx));
}
