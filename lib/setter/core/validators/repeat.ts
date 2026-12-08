/**
 * Setter v2 — repeated-question check (pure). Asking again what the account
 * already asked sounds like a form: this flags a question whose content words
 * mostly coincide with an earlier one of the conversation.
 */

import type { Violation } from "../types";
import { questionSentences } from "./questions";
import { hard, plain, type ValidatorCtx } from "./types";

const STOP = new Set([
  "para", "algo", "como", "esto", "esta", "este", "pero", "cuando", "desde", "ahora", "mismo", "misma", "tienes", "tiene",
  "todo", "toda", "cosa", "cosas", "porque", "sobre", "entre", "hasta", "donde", "cual", "cuales", "quieres", "puedes",
  "estas", "estar", "eres", "hace", "hacer", "tambien", "verdad", "cuentame", "dime", "vale", "bien", "muy", "mucho",
]);

export function contentWords(text: string): Set<string> {
  return new Set(plain(text).replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter((w) => w.length >= 4 && !STOP.has(w)));
}

/** Share of the smaller question's content words that also appear in the other one. */
export function overlap(a: string, b: string): number {
  const wa = contentWords(a);
  const wb = contentWords(b);
  const small = wa.size <= wb.size ? wa : wb;
  const big = small === wa ? wb : wa;
  if (small.size < 3) return 0;
  let shared = 0;
  for (const w of small) if (big.has(w)) shared++;
  return shared / small.size;
}

export const REPEAT_THRESHOLD = 0.7;

export function validateRepeatedQuestion(bubbles: string[], ctx: ValidatorCtx): Violation[] {
  const previous = ctx.previousQuestions ?? [];
  if (!previous.length) return [];
  const out: Violation[] = [];
  bubbles.forEach((bubble, i) => {
    for (const q of questionSentences(bubble)) {
      const repeated = previous.find((p) => overlap(q, p) >= REPEAT_THRESHOLD);
      if (repeated) out.push(hard("repeated_question", `«${q}» repite una pregunta ya hecha («${repeated}»): pregunta otra cosa o no preguntes.`, i));
    }
  });
  return out;
}
