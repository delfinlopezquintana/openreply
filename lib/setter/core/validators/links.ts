/**
 * Setter v2 — link hygiene (pure). The writer may only use link PLACEHOLDERS
 * (e.g. ENLACE_INTEGRA) and only the ones the brief lists; real URLs are put in
 * by `finalizeBubbles`. Hard: a placeholder the brief does not list, or a raw URL.
 * Soft: a placeholder the brief lists but no bubble uses.
 */

import type { Violation } from "../types";
import { hard, soft, type ValidatorCtx } from "./types";

const BRACKETED = /\[\s*([A-Z][A-Z0-9_]{2,})\s*\]/g;
const BARE_ENLACE = /(?<![A-Za-z0-9_])(ENLACE_[A-Z0-9_]+)(?![A-Za-z0-9_])/g;
const RAW_URL =
  /https?:\/\/|www\.|(?<![@\w.-])[a-z0-9][a-z0-9-]*\.(?:com|es|net|org|io|me|co|app|link|ly|ai|dev|info|eu|page)(?![a-z0-9])/i;

function bare(placeholder: string): string {
  return placeholder.replace(/^\[+|\]+$/g, "").trim();
}

/** Placeholder names written in a text: "[ENLACE_X]" or a bare "ENLACE_X". */
export function placeholdersIn(text: string): string[] {
  const found = new Set<string>();
  for (const m of text.matchAll(BRACKETED)) found.add(m[1]);
  for (const m of text.matchAll(BARE_ENLACE)) found.add(m[1]);
  return [...found];
}

export function validateLinks(bubbles: string[], ctx: ValidatorCtx): Violation[] {
  const out: Violation[] = [];
  const allowed = new Set(ctx.brief.links.map(bare));
  const used = new Set<string>();

  bubbles.forEach((bubble, i) => {
    for (const name of placeholdersIn(bubble)) {
      used.add(name);
      if (!allowed.has(name)) {
        out.push(hard("unknown_placeholder", `La burbuja ${i + 1} usa el marcador ${name}, que el brief no incluye.`, i));
      }
    }
    if (RAW_URL.test(bubble)) {
      out.push(hard("raw_url", `La burbuja ${i + 1} lleva una URL escrita a mano: usa solo los marcadores de enlace.`, i));
    }
  });

  for (const name of allowed) {
    if (!used.has(name)) out.push(soft("missing_link", `El brief pide incluir ${name} y ninguna burbuja lo lleva.`));
  }

  // A promised link that is not there: «aquí tienes el enlace» with no placeholder in any bubble.
  if (used.size === 0) {
    const i = bubbles.findIndex((b) => PROMISED_LINK.test(b) || PROMISED_IT.test(b));
    if (i >= 0) out.push(hard("promised_link_missing", `La burbuja ${i + 1} promete un enlace que no va en el mensaje: quita la promesa o incluye el marcador.`, i));
  }
  return out;
}

const PROMISED_LINK =
  /(aqu[ií]\s+(tienes|te\s+dejo|va|abajo)|te\s+((la|lo)\s+)?(paso|dejo|mando|env[ií]o)|ah[ií]\s+tienes|por\s+aqu[ií]\s+te\s+dejo)[^.!?\n]{0,40}\b(enlace|link|agenda|calendario|p[aá]gina)\b/iu;

/** «Te la paso por aquí», «te lo dejo abajo»: the thing promised is the link (the guide, the agenda). */
const PROMISED_IT = /(^|[^\p{L}])te\s+(la|lo)\s+(paso|dejo|mando|env[ií]o)\s+(por\s+)?(aqu[ií]|abajo|ahora)(?![\p{L}])/iu;
