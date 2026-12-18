/**
 * Silent hand-offs (Delfín, 09/12/2026): when the setter passes a conversation to a person,
 * it says nothing ("te escribo yo personalmente en un rato" and the like are not sent); the
 * owner is alerted instead.
 *
 * One exception, for safety: a crisis. Someone who says they want to hurt themselves still
 * gets the emergency and help lines (112 / 024 / "número de emergencias"), without any promise
 * that someone will write back.
 *
 * Used by both engines: the legacy worker (accion "pasar_a_humano") and v2 (every HANDOFF).
 */

const HELPLINE = /\b(112|024|911|988)\b|n[uú]mero de emergencias|l[ií]nea de ayuda|emergency number|crisis line/i;

/** Sentences that promise a follow-up from a person: never sent. */
const PROMISE = /[^.!?\n]*\b(te escribo|ahora te escribo|te escribir[eé]|te contesto|te respondo|te cuento yo|i'll (?:write|message|text|get back to) you|i will (?:write|message|text|get back to) you)\b[^.!?\n]*[.!?]*/gi;

function clean(text: string): string {
  return text.replace(PROMISE, "").replace(/\s{2,}/g, " ").trim();
}

/** What may still go out with a hand-off: only crisis help-line bubbles, without promises. */
export function handoffBubbles(bubbles: string[]): string[] {
  return bubbles
    .filter((b) => HELPLINE.test(b))
    .map(clean)
    .filter((b) => /[\p{L}\p{N}]/u.test(b));
}
