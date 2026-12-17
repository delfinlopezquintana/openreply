/**
 * Setter v2 — no agenda talk before the booking gate opens.
 *
 * 17/12/2026 (Delfín): Nahum's setter said it was opening its agenda for calls in the
 * first bubbles of a plain reply, long before the person had shown real interest.
 * The policy adds NO_AGENDA_YET to the brief's mustAvoid while the gate is closed;
 * with that line present, any bubble that announces the agenda, free spots or invites
 * to a call is a hard violation (repair), and the sanitizer drops the sentence as a
 * last resort. Saying that the price "se ve en una llamada" is still fine.
 */

import { hard, plain, type Validator } from "./types";

/** Added to every brief while the booking gate is closed (see core/policy.ts). */
export const NO_AGENDA_YET =
  "No menciones todavía la agenda, que abres huecos o plazas, ni invites a una llamada: aún os estáis conociendo. Si pregunta el precio o cómo funciona, puedes decir que eso se ve en una llamada, sin invitarla aún";

/** Matched against plain text (lowercase, no accents). */
const EARLY_AGENDA_PATTERNS: RegExp[] = [
  /\bagenda\b/,
  /\b(abro|abrimos|abriendo|abrire|abriremos|abierto|abierta|abiertas)\b.{0,40}\b(huecos?|plazas?|llamadas?|sesiones)\b/,
  /\b(quedan|me quedan|nos quedan|tengo|tenemos|hay)\b.{0,20}\b(huecos?|plazas?)\b/,
  /\b(agendar|agendamos|agendemos|agendarte|agendarla|reservar|reservamos|reserva|reservate|apuntarte|apuntate)\b.{0,30}\b(llamada|videollamada|sesion)\b/,
  /\b(llamada|videollamada|sesion)\b.{0,20}\b(gratuita|gratis|de valoracion|de diagnostico|de descubrimiento)\b/,
  /\b(te apetece|te gustaria|te animas|quieres|te parece|que te parece si|hacemos|tengamos|tener)\b.{0,40}\b(llamada|videollamada)\b/,
];

export function mentionsAgendaEarly(text: string): boolean {
  const t = plain(text);
  return EARLY_AGENDA_PATTERNS.some((re) => re.test(t));
}

function gateClosed(mustAvoid: string[]): boolean {
  return mustAvoid.includes(NO_AGENDA_YET);
}

export const validateEarlyAgenda: Validator = (bubbles, ctx) => {
  if (!gateClosed(ctx.brief.mustAvoid)) return [];
  const out = [];
  for (let i = 0; i < bubbles.length; i++) {
    if (mentionsAgendaEarly(bubbles[i])) {
      out.push(
        hard(
          "early_agenda",
          "Todavía no se puede hablar de la agenda ni invitar a la llamada: la persona aún no ha mostrado interés suficiente. Quita esa parte y sigue la conversación.",
          i
        )
      );
    }
  }
  return out;
};

/** Last resort: drop the sentences that announce the agenda; keep the bubble if nothing else is left. */
export function stripEarlyAgenda(bubbles: string[], mustAvoid: string[]): string[] {
  if (!gateClosed(mustAvoid)) return bubbles;
  const out: string[] = [];
  for (const bubble of bubbles) {
    if (!mentionsAgendaEarly(bubble)) {
      out.push(bubble);
      continue;
    }
    const sentences = bubble.match(/[^.!?\n]+[.!?]*\s*/g) ?? [bubble];
    const kept = sentences.filter((s) => !mentionsAgendaEarly(s)).join("").trim();
    if (/[\p{L}\p{N}]/u.test(kept)) out.push(kept);
  }
  return out.length ? out : bubbles;
}
