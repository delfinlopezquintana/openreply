/**
 * Setter v2 — echo and self-repetition checks (pure). Delfín, 17/12/2026: the setter
 * sounded like a parrot. It handed the person her own sentence back («estancada y cansada
 * de gastar en cursos…») and said the same idea turn after turn («el freno interno», «no es
 * falta de hacer», «tiras de fuerza y el cuerpo va por detrás»).
 *
 * Three soft checks, so a false positive never blocks a message: they only ask the writer
 * for one rewrite (REPAIR_SOFT_CODES in the write stage).
 *  - echo: a sentence that mostly restates the person's last message.
 *  - repeated_statement: a sentence that mostly restates one the account already wrote.
 *  - repeated_idea: a pair of words the account already used in two earlier messages.
 *
 * Words are compared by a crude stem (first 5 letters, no accents) so «estancada» and
 * «estancado», «tiras» and «tirando» still meet. Link bubbles are ignored.
 */

import type { Violation } from "../types";
import { plain, soft, type ValidatorCtx } from "./types";

/** Soft violations that still deserve the one repair call. */
export const REPAIR_SOFT_CODES = new Set(["echo", "repeated_statement", "repeated_idea", "repeated_opener", "repeated_tic"]);

const STOP = new Set([
  "para", "algo", "como", "esto", "esta", "este", "estas", "estos", "pero", "cuando", "desde", "ahora", "mismo", "misma",
  "tienes", "tiene", "tengo", "todo", "toda", "todos", "cosa", "cosas", "porque", "sobre", "entre", "hasta", "donde",
  "cual", "cuales", "quieres", "quiero", "puedes", "puedo", "estar", "estoy", "estan", "eres", "hace", "hacer", "haces",
  "tambien", "verdad", "cuentame", "dime", "vale", "bien", "muy", "mucho", "mucha", "muchas", "muchos", "solo", "sola",
  "nada", "siempre", "nunca", "otra", "otro", "otras", "otros", "aqui", "alli", "luego", "despues", "antes", "pues",
  "claro", "sabes", "creo", "cada", "tanto", "tanta", "menos", "algun", "alguna", "alguien", "ella", "ellos", "nosotros",
  "vosotros", "usted", "ustedes", "mismo", "seria", "sido", "sera", "fue", "habia", "hemos", "eso", "esos", "esas",
  // English (accounts that write in English)
  "that", "this", "with", "have", "what", "your", "about", "they", "them", "then", "than", "there", "their", "just",
  "really", "would", "could", "should", "been", "from", "when", "where", "which", "while", "into", "like", "some",
  "more", "also", "only", "very", "much", "want", "know", "think", "feel", "make", "does", "doing", "done", "being",
  "here", "still", "even", "because", "thing", "things", "something", "anything", "everything", "right", "yeah",
  "okay", "sure", "thanks", "thank", "youre", "dont", "cant", "its", "thats", "what's", "you're", "don't",
]);

const URL = /https?:\/\/\S+|\[[A-Z0-9_]+\]/g;

function stems(text: string): string[] {
  return plain(text.replace(URL, " "))
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 4 && !STOP.has(w))
    .map((w) => w.slice(0, 5));
}

/** Sentences of a text (split on . ! ? … and line breaks), links removed. */
export function sentences(text: string): string[] {
  return text
    .replace(URL, " ")
    .split(/(?<=[.!?…])\s+|\n+/)
    .map((s) => s.trim())
    .filter((s) => /[\p{L}]/u.test(s));
}

function shareOf(sentence: Set<string>, other: Set<string>): { shared: number; ratio: number } {
  let shared = 0;
  for (const w of sentence) if (other.has(w)) shared++;
  return { shared, ratio: sentence.size ? shared / sentence.size : 0 };
}

/** Content-word pairs (consecutive after dropping stop words) of one sentence. */
function pairs(sentence: string): string[] {
  const s = stems(sentence);
  const out: string[] = [];
  for (let i = 0; i + 1 < s.length; i++) if (s[i] !== s[i + 1]) out.push(`${s[i]} ${s[i + 1]}`);
  return out;
}

export const ECHO_MIN_SHARED = 3;
export const ECHO_RATIO = 0.45;
export const STATEMENT_RATIO = 0.6;

export function validateEcho(bubbles: string[], ctx: ValidatorCtx): Violation[] {
  const inbound = ctx.lastInbound?.trim();
  if (!inbound) return [];
  const theirs = new Set(stems(inbound));
  if (theirs.size < ECHO_MIN_SHARED) return [];
  const out: Violation[] = [];
  bubbles.forEach((bubble, i) => {
    for (const s of sentences(bubble)) {
      const mine = new Set(stems(s));
      const { shared, ratio } = shareOf(mine, theirs);
      if (shared >= ECHO_MIN_SHARED && ratio >= ECHO_RATIO) {
        out.push(soft("echo", `«${s}» le repite a la persona lo que acaba de escribir: reacciona a ello sin devolverle sus palabras, o quita la frase.`, i));
        return;
      }
    }
  });
  return out;
}

export function validateRepeatedStatement(bubbles: string[], ctx: ValidatorCtx): Violation[] {
  const previous = (ctx.previousOutgoing ?? []).flatMap(sentences).map((s) => ({ s, w: new Set(stems(s)) })).filter((p) => p.w.size >= 3);
  if (!previous.length) return [];
  const out: Violation[] = [];
  bubbles.forEach((bubble, i) => {
    for (const s of sentences(bubble)) {
      const mine = new Set(stems(s));
      if (mine.size < 3) continue;
      const hit = previous.find((p) => {
        const small = mine.size <= p.w.size ? mine : p.w;
        const big = small === mine ? p.w : mine;
        return shareOf(small, big).ratio >= STATEMENT_RATIO;
      });
      if (hit) {
        out.push(soft("repeated_statement", `«${s}» dice lo mismo que ya escribiste antes («${hit.s}»): no lo repitas, ni con otras palabras; avanza o acorta el mensaje.`, i));
        return;
      }
    }
  });
  return out;
}

export function validateRepeatedIdea(bubbles: string[], ctx: ValidatorCtx): Violation[] {
  const messages = ctx.previousOutgoing ?? [];
  if (messages.length < 2) return [];
  const seen = new Map<string, number>();
  for (const m of messages) for (const p of new Set(sentences(m).flatMap(pairs))) seen.set(p, (seen.get(p) ?? 0) + 1);
  const out: Violation[] = [];
  bubbles.forEach((bubble, i) => {
    for (const s of sentences(bubble)) {
      const tired = pairs(s).find((p) => (seen.get(p) ?? 0) >= 2);
      if (tired) {
        out.push(soft("repeated_idea", `«${s}» vuelve a una idea que ya has dicho varias veces en esta conversación: dala por dicha y di otra cosa.`, i));
        return;
      }
    }
  });
  return out;
}

/** First two words of a bubble, lowercase, no accents, no emojis or punctuation. */
export function opener(text: string): string {
  return plain(text.replace(URL, " "))
    .replace(/[^\p{L}\p{N}\s']/gu, " ")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .join(" ");
}

/**
 * Starting a message the same way as an earlier one («Love that…», «Honestly…», «Grandeee…»)
 * is the tic people notice first (Delfín, 18/12/2026). Soft: asks for the rewrite, never blocks.
 */
export function validateRepeatedOpener(bubbles: string[], ctx: ValidatorCtx): Violation[] {
  const seen = new Set(
    (ctx.previousOutgoing ?? [])
      .flatMap((m) => m.split(/\n+/))
      .map(opener)
      .filter((o) => o.split(" ").length === 2)
  );
  if (!seen.size) return [];
  const out: Violation[] = [];
  bubbles.forEach((bubble, i) => {
    const o = opener(bubble);
    if (o.split(" ").length === 2 && seen.has(o)) {
      out.push(soft("repeated_opener", `La burbuja empieza igual que un mensaje anterior («${o}…»): empieza de otra forma o entra directo.`, i));
    }
  });
  return out;
}

/**
 * Filler words that sound like a tic the second time («honestly», «genuinely», «ugh»…):
 * once per conversation. English and Spanish. Soft: asks for the rewrite, never blocks.
 */
const TICS = [
  "honestly", "genuinely", "literally", "totally", "basically", "actually", "ugh", "yay", "love that", "omg",
  "sinceramente", "literalmente", "totalmente", "la verdad", "te leo",
];

function ticsIn(text: string): string[] {
  const t = plain(text.replace(URL, " "));
  return TICS.filter((tic) => new RegExp(`(?<![\\p{L}])${tic.replace(/ /g, "\\s+")}(?![\\p{L}])`, "u").test(t));
}

export function validateRepeatedTic(bubbles: string[], ctx: ValidatorCtx): Violation[] {
  const used = new Set((ctx.previousOutgoing ?? []).flatMap(ticsIn));
  if (!used.size) return [];
  const out: Violation[] = [];
  bubbles.forEach((bubble, i) => {
    const again = ticsIn(bubble).filter((tic) => used.has(tic));
    if (again.length) out.push(soft("repeated_tic", `«${again.join("», «")}» ya lo has usado en esta conversación: suena a muletilla; quítalo o dilo de otra forma.`, i));
  });
  return out;
}
