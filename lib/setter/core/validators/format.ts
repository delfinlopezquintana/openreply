/**
 * Setter v2 — plain-text format (pure). A DM has no markdown: no bullet or
 * numbered lists, no **bold**, no headings, no backticks. Empty bubbles are a
 * defect too.
 */

import type { Violation } from "../types";
import { hard, type ValidatorCtx } from "./types";

export const LIST_LINE = /^[ \t]*(?:[-*•]\s+|\d{1,2}[.)]\s+)/m;
export const BOLD = /\*\*[^*\n]+\*\*|__[^_\n]+__/;
export const HEADING = /^[ \t]*#{1,6}\s+\S/m;
export const CODE = /`[^`\n]+`/;

export function hasMarkdown(text: string): boolean {
  return LIST_LINE.test(text) || BOLD.test(text) || HEADING.test(text) || CODE.test(text);
}

export function validateFormat(bubbles: string[], _ctx: ValidatorCtx): Violation[] {
  const out: Violation[] = [];
  bubbles.forEach((bubble, i) => {
    if (!bubble.trim()) out.push(hard("empty_bubble", `La burbuja ${i + 1} está vacía.`, i));
    else if (hasMarkdown(bubble)) out.push(hard("markdown_format", `La burbuja ${i + 1} lleva formato markdown (lista, negrita, título o código).`, i));
  });
  return out;
}
