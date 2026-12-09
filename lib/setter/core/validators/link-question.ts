/**
 * Setter v2 — with `writer.questionWithLink`, the message that sends the offer link must
 * end the turn with a question (so the conversation goes on after the link).
 */

import { countQuestions } from "./questions";
import { hard, type Validator } from "./types";

export const validateLinkQuestion: Validator = (bubbles, ctx) => {
  if (!ctx.harness.writer?.questionWithLink || ctx.brief.intent !== "send_link") return [];
  if (countQuestions(bubbles) > 0) return [];
  return [
    hard(
      "missing_question_after_link",
      `El mensaje manda el enlace y no termina con una pregunta: añade una al final (${ctx.harness.writer.questionWithLink}).`,
      bubbles.length ? bubbles.length - 1 : undefined
    ),
  ];
};
