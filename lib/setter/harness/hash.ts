/**
 * Setter v2 harness — stable hashing.
 *
 * `canonicalJson` serialises any JSON-like value with object keys sorted and
 * `undefined` dropped, so two equal harnesses always give the same bytes (and
 * the same `sha256Hex`) whatever the order the keys were built in.
 */

import { createHash } from "node:crypto";

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    const source = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      const child = source[key];
      if (child !== undefined) sorted[key] = canonicalize(child);
    }
    return sorted;
  }
  return value;
}

/** JSON with sorted keys and no `undefined` values (arrays keep their order). */
export function canonicalJson(value: unknown): string {
  const json = JSON.stringify(canonicalize(value));
  return json === undefined ? "null" : json;
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}
