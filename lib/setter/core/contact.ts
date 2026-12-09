/**
 * Setter v2 — contact extraction (deterministic, no LLM).
 *
 * Reads an e-mail address and a phone / WhatsApp number out of what the lead wrote.
 * Nothing here decides whether the contact may leave the system: that is the
 * waitlist consent (state) plus the field policy (crm/field-policy.ts).
 *
 *  - email: standard pattern, lowercased; trailing punctuation never belongs to it.
 *  - phone: a run of digits with optional `+` and single separators (space, dash, dot,
 *    parentheses); 9–15 digits in total. Normalised to `+` (only if she wrote it) and
 *    digits. Shorter runs (prices, years, times, dates) are ignored, and no country
 *    code is ever invented.
 *
 * When there is more than one of a kind in the text, the last one wins.
 */

export interface ExtractedContact {
  email?: string;
  phone?: string;
}

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;

/** dd-mm-yyyy, dd/mm/yy, yyyy-mm-dd… so their digits are not mistaken for a phone number. */
const DATE_RE = /(?<![\d])\d{1,4}[-/.]\d{1,2}[-/.]\d{2,4}(?![\d])/g;

/** Digit groups joined by single separators; `+` only at the start; "(34)" style groups allowed. */
const PHONE_RUN_RE = /\+?(?:\(\d+\)|\d)(?:[  .\-]?(?:\(\d+\)|\d))*/g;

const MIN_DIGITS = 9;
const MAX_DIGITS = 15;

export function extractEmail(text: string): string | undefined {
  const all = text.match(EMAIL_RE);
  if (!all || all.length === 0) return undefined;
  return all[all.length - 1].toLowerCase().replace(/[.,;:!?)\]]+$/, "");
}

export function extractPhone(text: string): string | undefined {
  const cleaned = text.replace(EMAIL_RE, " ").replace(DATE_RE, " ");
  let found: string | undefined;
  for (const run of cleaned.match(PHONE_RUN_RE) ?? []) {
    const digits = run.replace(/\D/g, "");
    if (digits.length < MIN_DIGITS || digits.length > MAX_DIGITS) continue;
    found = `${run.startsWith("+") ? "+" : ""}${digits}`;
  }
  return found;
}

export function extractContact(text: string): ExtractedContact {
  const email = extractEmail(text);
  const phone = extractPhone(text);
  return { ...(email ? { email } : {}), ...(phone ? { phone } : {}) };
}
