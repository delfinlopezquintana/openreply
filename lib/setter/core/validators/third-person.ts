/**
 * Setter v2 — the writer speaks AS the owner, never about them (pure,
 * heuristic). Flags a bubble that names the owner ("Nahum te puede ayudar") or
 * uses "él/ella + verb" ("él te ayuda"). Not flagged: the owner's name as a
 * vocative at the very start ("Nahum, ...") or end (", Nahum").
 */

import type { Violation } from "../types";
import { escapeRegex, hard, plain, type ValidatorCtx } from "./types";

const PRONOUN_VERB =
  /(?<![\p{L}])(?:él|ella)\s+(?:te|le|os|puede|podrá|ayuda|ayudará|lleva|llevará|trabaja|ofrece|prepara|acompaña|escribe)(?![\p{L}])/iu;

function ownerNames(ownerName: string): string[] {
  const names = new Set<string>();
  const full = plain(ownerName);
  if (full) names.add(full);
  const first = full.split(" ")[0];
  if (first && first.length >= 2) names.add(first);
  return [...names];
}

function mentionsOwner(text: string, names: string[]): boolean {
  const n = plain(text);
  return names.some((name) => {
    const word = `(?<![a-z0-9])${escapeRegex(name).replace(/ /g, "\\s+")}(?![a-z0-9])`;
    const re = new RegExp(word, "gu");
    for (const m of n.matchAll(re)) {
      const before = n.slice(0, m.index).replace(/[\s¡!¿?"'.…-]+$/u, "");
      const after = n.slice((m.index ?? 0) + m[0].length);
      const vocativeStart = before === "" && /^\s*[,:!]/.test(after);
      const vocativeEnd = before.endsWith(",") && /^[\s!?.…]*$/.test(after);
      if (!vocativeStart && !vocativeEnd) return true;
    }
    return false;
  });
}

export function validateThirdPerson(bubbles: string[], ctx: ValidatorCtx): Violation[] {
  const names = ownerNames(ctx.ownerName);
  const out: Violation[] = [];
  bubbles.forEach((bubble, i) => {
    if ((names.length && mentionsOwner(bubble, names)) || PRONOUN_VERB.test(bubble)) {
      out.push(hard("third_person_owner", `La burbuja ${i + 1} habla de ${ctx.ownerName} en tercera persona: debe hablar como él/ella («yo», «mi equipo»).`, i));
    }
  });
  return out;
}
