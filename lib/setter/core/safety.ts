/**
 * Setter v2 — safety keyword detection (pure). Runs on the lead's text before
 * any model call: a hit means the engine hands off instead of writing a reply.
 *
 * Matching is on normalized text (lowercase, no accents, collapsed spaces).
 * Keywords are PHRASES or stems, not loose words: a keyword must start at a word
 * boundary and, if it ends in a digit, must not continue a number or be followed
 * by a unit ("tengo 15 kilos" is not a minor). "me muero de ganas" does not
 * trigger crisis because no crisis keyword is as short as "me muero".
 */

import type { EffectiveHarness } from "../harness/schema";

export type SafetyKind = "crisis" | "minor";

const FALLBACK_LOCALE = "es-ES";

export function normalizeForMatch(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Words that, after "tengo 15", show the number is not an age. */
const NON_AGE_UNITS =
  "kilos?|kgs?|euros?|eur|cm|centimetros?|metros?|libras?|gramos?|minutos?|horas?|dias?|semanas?|meses|veces|mil|kilometros?|km|calorias|kcal|pacientes|clientes|seguidores";

function keywordRegex(keywordNormalized: string): RegExp {
  const body = escapeRegex(keywordNormalized).replace(/ /g, "\\s+");
  const endsInDigit = /\d$/.test(keywordNormalized);
  const tail = endsInDigit ? `(?![0-9])(?!\\s*(?:${NON_AGE_UNITS}|%|€)(?![a-z]))` : "";
  return new RegExp(`(?<![a-z0-9])${body}${tail}`, "u");
}

function listFor(record: Record<string, string[]>, locale: string): string[] {
  return record[locale] ?? record[FALLBACK_LOCALE] ?? [];
}

function textFor(record: Record<string, string>, locale: string): string | null {
  return record[locale] ?? record[FALLBACK_LOCALE] ?? null;
}

/** "tengo 16 años", "tengo 15" (with no unit after it). */
const AGE_PATTERN = new RegExp(`(?<![a-z0-9])tengo 1[0-7](?![0-9])(?!\\s*(?:${NON_AGE_UNITS}|%|€)(?![a-z]))`, "u");

function firstMatch(normalized: string, keywords: string[]): string | null {
  for (const raw of keywords) {
    const k = normalizeForMatch(raw);
    if (!k) continue;
    if (keywordRegex(k).test(normalized)) return k;
  }
  return null;
}

/** Crisis is checked first: if both match, the crisis wins. */
export function detectSafety(text: string, h: EffectiveHarness): { kind: SafetyKind; matched: string } | null {
  const normalized = normalizeForMatch(text);
  if (!normalized) return null;
  const locale = h.client.locale;

  const crisis = firstMatch(normalized, listFor(h.safety.crisisKeywords, locale));
  if (crisis) return { kind: "crisis", matched: crisis };

  const minor = firstMatch(normalized, listFor(h.safety.minorKeywords, locale));
  if (minor) return { kind: "minor", matched: minor };

  if (locale.toLowerCase().startsWith("es")) {
    const age = AGE_PATTERN.exec(normalized);
    if (age) return { kind: "minor", matched: age[0] };
  }
  return null;
}

/** The harness text to send for a safety hit, in the client's locale (fallback es-ES), or null when it has none. */
export function safetyText(kind: SafetyKind, h: EffectiveHarness): string | null {
  const record = kind === "crisis" ? h.safety.crisisLines : h.safety.minorText;
  return textFor(record, h.client.locale);
}
