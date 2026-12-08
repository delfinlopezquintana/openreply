/**
 * Setter v2 — name check (pure). While the person's name is not confirmed the
 * writer must not use it: not the candidate the system deduced (`candidateName`)
 * nor `brief.addressAs`. The exception is `nameAction: "confirm"`, whose whole
 * point is to say the candidate once ("¿te llamo Carmen?").
 */

import type { Violation } from "../types";
import { containsWord, hard, type ValidatorCtx } from "./types";

export function validateName(bubbles: string[], ctx: ValidatorCtx): Violation[] {
  if (ctx.confirmedName !== null) return [];
  if (ctx.brief.nameAction === "confirm") return [];

  const forbidden = [ctx.candidateName, ctx.brief.addressAs].filter((n): n is string => Boolean(n && n.trim()));
  const out: Violation[] = [];
  bubbles.forEach((bubble, i) => {
    const used = forbidden.find((name) => containsWord(bubble, name));
    if (used) out.push(hard("unconfirmed_name", `La burbuja ${i + 1} usa el nombre «${used}» y todavía no está confirmado.`, i));
  });
  return out;
}
