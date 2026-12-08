/**
 * Setter v2 — bubble count and length limits (pure). The bubble cap is the
 * smaller of the harness's and the brief's. A bubble over the word limit is a
 * soft violation, hard past 1.5x the limit; a turn over its limit is soft.
 */

import type { Violation } from "../types";
import { countWords, hard, soft, type ValidatorCtx } from "./types";

export const HARD_LENGTH_FACTOR = 1.5;

/** The effective bubble cap for this draft. */
export function bubbleCap(ctx: ValidatorCtx): number {
  const brief = ctx.brief.maxBubbles;
  const cap = ctx.harness.writer.maxBubbles;
  return Number.isFinite(brief) && brief >= 1 ? Math.min(cap, Math.floor(brief)) : cap;
}

export function validateLength(bubbles: string[], ctx: ValidatorCtx): Violation[] {
  const out: Violation[] = [];
  const cap = bubbleCap(ctx);
  if (bubbles.length > cap) {
    out.push(hard("too_many_bubbles", `Hay ${bubbles.length} burbujas y el máximo es ${cap}.`));
  }

  const { maxWordsPerBubble, maxWordsPerTurn } = ctx.harness.writer;
  let total = 0;
  bubbles.forEach((bubble, i) => {
    const words = countWords(bubble);
    total += words;
    if (words > maxWordsPerBubble * HARD_LENGTH_FACTOR) {
      out.push(hard("bubble_too_long", `La burbuja ${i + 1} tiene ${words} palabras (límite ${maxWordsPerBubble}, y se pasa de largo).`, i));
    } else if (words > maxWordsPerBubble) {
      out.push(soft("bubble_too_long", `La burbuja ${i + 1} tiene ${words} palabras (límite ${maxWordsPerBubble}).`, i));
    }
  });
  if (total > maxWordsPerTurn) {
    out.push(soft("turn_too_long", `El mensaje entero tiene ${total} palabras (límite ${maxWordsPerTurn}).`));
  }
  return out;
}
