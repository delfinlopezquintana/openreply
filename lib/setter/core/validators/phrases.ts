/**
 * Setter v2 — banned phrases and patterns (pure). Phrases match as accent- and
 * case-insensitive substrings. Patterns are regex sources compiled with "iu";
 * they are tried on the text as written and on its accent-stripped form, so a
 * pattern written without accents still catches "cómo". A pattern that does not
 * compile is reported once as a soft violation and otherwise ignored.
 */

import type { Violation } from "../types";
import { hard, plain, soft, type ValidatorCtx } from "./types";

export function validatePhrases(bubbles: string[], ctx: ValidatorCtx): Violation[] {
  const out: Violation[] = [];
  const phrases = ctx.harness.writer.bannedPhrases.map((p) => ({ raw: p, norm: plain(p) })).filter((p) => p.norm);
  const patterns: Array<{ source: string; re: RegExp }> = [];
  for (const source of ctx.harness.writer.bannedPatterns) {
    try {
      patterns.push({ source, re: new RegExp(source, "iu") });
    } catch {
      out.push(soft("invalid_banned_pattern", `El patrón prohibido «${source}» del arnés no es una expresión regular válida.`));
    }
  }

  bubbles.forEach((bubble, i) => {
    const normalized = plain(bubble);
    for (const p of phrases) {
      if (normalized.includes(p.norm)) out.push(hard("banned_phrase", `La burbuja ${i + 1} contiene la frase prohibida «${p.raw}».`, i));
    }
    const stripped = bubble.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    for (const p of patterns) {
      if (p.re.test(bubble) || p.re.test(stripped)) {
        out.push(hard("banned_pattern", `La burbuja ${i + 1} encaja con el patrón prohibido «${p.source}».`, i));
      }
    }
  });
  return out;
}
