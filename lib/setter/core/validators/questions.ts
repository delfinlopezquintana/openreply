/**
 * Setter v2 — question counter (pure). Counts questions across all bubbles:
 * "¿Qué tal?" is one, "¿Cómo estás? ¿Y tú?" is two, "qué tal??" is one, and a
 * question without "¿" (DM style) still counts through its "?". An opening "¿"
 * that never closes also counts once. It also flags compound questions: one "?"
 * that asks two things joined by «y».
 */

import type { Violation } from "../types";
import { hard, plain, type ValidatorCtx } from "./types";

/** The question sentences of a text: the stretches that end in "?". */
export function questionSentences(text: string): string[] {
  return (text.match(/[^.!?\n¡]*\?/g) ?? []).map((q) => q.replace(/^[\s¿]+/, "").trim()).filter(Boolean);
}

const INTERROGATIVE = /^(?:desde\s+)?(?:que|como|cuando|cuanto|cuanta|cuantos|cuantas|donde|por que|cual|cuales)(?![\p{L}])/u;

/**
 * A question that asks two things joined by «y»: «desde cuándo te pasa y qué has probado?»,
 * «has probado algo y qué tal te fue?». One «?» but two questions for the person.
 * An either/or inside one question («te viene mejor mañana o tarde?») is fine.
 */
export function isCompoundQuestion(question: string): boolean {
  const parts = plain(question).replace(/\?+$/, "").split(/\s+y\s+/);
  return parts.slice(1).some((part) => INTERROGATIVE.test(part.trim()));
}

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
  const out: Violation[] = [];
  if (n > max) out.push(hard("too_many_questions", `Hay ${n} preguntas y el máximo es ${max}: deja solo la que cierra el mensaje.`));
  bubbles.forEach((bubble, i) => {
    const compound = questionSentences(bubble).find(isCompoundQuestion);
    if (compound) out.push(hard("compound_question", `«${compound}» pregunta dos cosas unidas por «y»: pregunta solo una.`, i));
  });
  return out;
}
