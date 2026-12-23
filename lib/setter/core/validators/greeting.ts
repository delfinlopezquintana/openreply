/**
 * Setter v2 — greeting check (pure). Hard: the brief says "none" and the first
 * bubble greets. Soft: the brief says "allowed" but the account wrote to this
 * person less than `greetingGapHours` ago (a repeated greeting), or the brief
 * says "required" and there is no greeting.
 */

import type { Violation } from "../types";
import { hard, plain, soft, type ValidatorCtx } from "./types";

const GREETING = /^[\s¡!¿?"'.…\-—]*(?:hola+|holi+|buenas(?:\s+(?:tardes|noches|dias))?|muy\s+buenas|buenos\s+dias|buen\s+dia|hey+|ey+|saludos|hi+|hello+|hiya|heya|howdy|good\s+(?:morning|afternoon|evening))(?![a-z])/u;

export function startsWithGreeting(text: string): boolean {
  return GREETING.test(plain(text));
}

/** One greeting closed by punctuation, an emoji or the end; «hola bonita» or «buenas noticias» do not match. */
const GREETING_PREFIX =
  /^[\s¡!¿?"'.…\-—]*(?:hola+|holi+|muy\s+buenas|buenas(?:\s+(?:tardes|noches|d[ií]as))?|buenos\s+d[ií]as|buen\s+d[ií]a|hey+|ey+|saludos|hi+|hello+|hiya|heya|howdy|good\s+(?:morning|afternoon|evening))(?:\s*[,.!…:;\n]+|(?=\s*\p{Extended_Pictographic})|\s*$)[\s\p{Extended_Pictographic}\p{Emoji_Modifier}\u200d\ufe0f]*/iu;

/** Takes the greeting off the first bubble; only when it stands on its own and something is left to say. */
export function stripGreeting(bubbles: string[]): string[] {
  if (!bubbles.length) return bubbles;
  let first = bubbles[0];
  while (GREETING_PREFIX.test(first)) first = first.replace(GREETING_PREFIX, "");
  if (first === bubbles[0]) return bubbles;
  if (!first.trim()) return bubbles.length > 1 ? bubbles.slice(1) : bubbles;
  return [first.charAt(0).toLocaleUpperCase() + first.slice(1), ...bubbles.slice(1)];
}

export function validateGreeting(bubbles: string[], ctx: ValidatorCtx): Violation[] {
  if (!bubbles.length) return [];
  const greets = startsWithGreeting(bubbles[0]);
  const mode = ctx.brief.greeting;

  if (mode === "none" && greets) return [hard("greeting_repeated", "El brief pide no saludar y la primera burbuja empieza con un saludo.", 0)];
  if (mode === "required" && !greets) return [soft("greeting_missing", "El brief pide saludar y la primera burbuja no saluda.", 0)];
  if (mode === "allowed" && greets && ctx.lastOutgoingAt) {
    const hours = (ctx.now.getTime() - ctx.lastOutgoingAt.getTime()) / 3_600_000;
    if (hours >= 0 && hours < ctx.harness.writer.greetingGapHours) {
      return [soft("greeting_repeated", `Se saluda otra vez cuando solo han pasado ${Math.round(hours * 10) / 10} h desde el último mensaje.`, 0)];
    }
  }
  return [];
}
