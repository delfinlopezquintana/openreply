/**
 * Setter v2 — webhook signing.
 *
 * HMAC-SHA256 over `${timestamp}.${body}` (timestamp in Unix seconds, body is the
 * exact bytes sent), hex encoded. Sent as the header
 *
 *     X-Setter-Signature: t=<timestamp>,v1=<hex>
 *
 * The receiver recomputes it from the raw body and rejects stale timestamps
 * (default tolerance 300 s) to stop replays.
 */

import { createHmac, timingSafeEqual } from "node:crypto";

export const SIGNATURE_HEADER = "X-Setter-Signature";
export const DEFAULT_TOLERANCE_SEC = 300;

/** Hex HMAC of `${timestamp}.${body}`. */
export function signPayload(body: string, secret: string, timestamp: number): string {
  return createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
}

/** Value of the X-Setter-Signature header. */
export function signatureHeader(body: string, secret: string, timestamp: number): string {
  return `t=${timestamp},v1=${signPayload(body, secret, timestamp)}`;
}

/** Parses `t=<ts>,v1=<hex>`; null when malformed. */
export function parseSignatureHeader(header: string): { timestamp: number; signature: string } | null {
  let timestamp: number | null = null;
  let signature: string | null = null;
  for (const part of header.split(",")) {
    const [k, v] = part.trim().split("=");
    if (k === "t" && v !== undefined && /^\d+$/.test(v)) timestamp = Number(v);
    if (k === "v1" && v !== undefined) signature = v;
  }
  return timestamp !== null && signature !== null ? { timestamp, signature } : null;
}

/**
 * Constant-time check. `signature` is the hex digest (the `v1` part). Returns false for
 * a wrong digest, a malformed one, or a timestamp farther than `toleranceSec` from now.
 */
export function verifySignature(
  body: string,
  secret: string,
  timestamp: number,
  signature: string,
  toleranceSec: number = DEFAULT_TOLERANCE_SEC,
  nowSec: number = Math.floor(Date.now() / 1000)
): boolean {
  if (!Number.isFinite(timestamp) || Math.abs(nowSec - timestamp) > toleranceSec) return false;
  if (!/^[0-9a-f]{64}$/i.test(signature)) return false;
  const expected = Buffer.from(signPayload(body, secret, timestamp), "hex");
  const given = Buffer.from(signature, "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}
