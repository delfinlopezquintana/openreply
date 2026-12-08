/**
 * Pause before each bubble after the first, as long as a person would take to
 * type it, so a reply never lands as two long texts in the same second.
 *
 * - minMs: the shortest pause (SETTER_BUBBLE_DELAY_MS). 0 turns pauses off.
 * - charsPerSecond: typing speed (SETTER_TYPING_CHARS_PER_SEC). 0 keeps minMs only.
 * - maxMs: the longest pause for one bubble (SETTER_TYPING_MAX_MS).
 *
 * A ±15% jitter keeps the rhythm from looking mechanical.
 */
export function typingDelayMs(
  text: string,
  { minMs, charsPerSecond, maxMs }: { minMs: number; charsPerSecond: number; maxMs: number },
  random: () => number = Math.random,
): number {
  if (minMs <= 0) return 0;
  const typing = charsPerSecond > 0 ? (Array.from(text).length / charsPerSecond) * 1000 : 0;
  const jitter = 0.85 + random() * 0.3;
  return Math.round(Math.min(Math.max(maxMs, minMs), Math.max(minMs, typing) * jitter));
}
