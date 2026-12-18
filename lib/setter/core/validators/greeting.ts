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
