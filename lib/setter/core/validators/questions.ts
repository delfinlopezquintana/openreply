/**
 * Setter v2 — question counter (pure). Counts questions across all bubbles:
 * "¿Qué tal?" is one, "¿Cómo estás? ¿Y tú?" is two, "qué tal??" is one, and a
 * question without "¿" (DM style) still counts through its "?". An opening "¿"
 * that never closes also counts once.
 */

import type { Violation } from "../types";
import { hard, type ValidatorCtx } from "./types";

export function countQuestions(bubbles: string[]): number {
  let count = 0;
  for (const bubble of bubbles) {
    let open = false;
    for (let i = 0; i < bubble.length; i++) {
      const ch = bubble[i];
      if (ch === "¿") {
        // A previous "¿" never closed: it was a question of its own.
        if (open) count++;
        open = true;
      } else if (ch === "?") {
        count++;
        open = false;
        // "??", "?!", "?!?" are one question mark cluster.
        while (i + 1 < bubble.length && (bubble[i + 1] === "?" || bubble[i + 1] === "!")) i++;
      }
    }
    if (open) count++;
  }
  return count;
}

export function validateQuestions(bubbles: string[], ctx: ValidatorCtx): Violation[] {
  const max = ctx.harness.writer.maxQuestions;
  const n = countQuestions(bubbles);
  return n > max
    ? [hard("too_many_questions", `Hay ${n} preguntas y el máximo es ${max}: deja solo la que cierra el mensaje.`)]
    : [];
}
