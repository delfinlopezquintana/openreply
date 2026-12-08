/**
 * Setter v2 harness — locks.
 *
 * A lock is a dot path that a later layer must not change. Grammar:
 *  - `safety`                      whole section (any difference is a violation)
 *  - `rules.handoff[crisis]`       one item of a keyed list (by id)
 *  - `phases[CONEXION_INICIAL].enabled`   a field of a keyed item
 *  - `writer.maxQuestions:max`     number: the layer may only lower it or keep it (`:min` = only raise)
 *  - `crm.fieldPolicy.deny`        list: the layer may only append (every base item must stay)
 *  - `texts.orchestrator|writer|safety`   the layer must not define a different text
 *
 * `checkLocks(base, layer, locks)` returns the violated lock paths (empty = fine).
 * `base` is whatever the layers before this one already produced; the check
 * looks at the effect of merging `layer` onto it, so list patches are judged by
 * what they do and not by how they are written.
 */

import { canonicalJson } from "./hash";
import { mergeLayers, normalizeItem } from "./merge";
import type { HarnessLayer } from "./schema";

interface Token {
  key: string;
  /** Item id for `key[id]`. */
  id?: string;
}

interface ParsedLock {
  tokens: Token[];
  bound: "max" | "min" | null;
}

export function parseLockPath(lock: string): ParsedLock {
  let bound: "max" | "min" | null = null;
  let path = lock.trim();
  const colon = path.lastIndexOf(":");
  if (colon > 0) {
    const suffix = path.slice(colon + 1);
    if (suffix === "max" || suffix === "min") {
      bound = suffix;
      path = path.slice(0, colon);
    }
  }
  const tokens: Token[] = [];
  // Split on dots that are not inside [...].
  let depth = 0;
  let current = "";
  const parts: string[] = [];
  for (const ch of path) {
    if (ch === "[") depth++;
    if (ch === "]") depth--;
    if (ch === "." && depth === 0) {
      parts.push(current);
      current = "";
    } else current += ch;
  }
  parts.push(current);
  for (const part of parts) {
    const match = /^([^[\]]+)(?:\[([^\]]+)\])?$/.exec(part);
    if (!match) throw new Error(`Lock inválido: "${lock}"`);
    tokens.push({ key: match[1], id: match[2] });
  }
  return { tokens, bound };
}

interface Lookup {
  found: boolean;
  value: unknown;
}

function lookup(root: unknown, tokens: Token[]): Lookup {
  let node: unknown = root;
  for (const token of tokens) {
    if (node === null || typeof node !== "object" || Array.isArray(node)) return { found: false, value: undefined };
    const child = (node as Record<string, unknown>)[token.key];
    if (child === undefined) return { found: false, value: undefined };
    if (token.id !== undefined) {
      if (!Array.isArray(child)) return { found: false, value: undefined };
      const item = child.find((i) => i !== null && typeof i === "object" && (i as { id?: unknown }).id === token.id);
      if (item === undefined) return { found: false, value: undefined };
      node = item;
    } else node = child;
  }
  return { found: true, value: node };
}

function isViolated(base: Lookup, merged: Lookup, bound: "max" | "min" | null): boolean {
  if (!base.found) return false; // nothing inherited, nothing to protect
  if (!merged.found) return true; // removed
  if (bound) {
    if (typeof base.value !== "number" || typeof merged.value !== "number") return canonicalJson(base.value) !== canonicalJson(merged.value);
    return bound === "max" ? merged.value > base.value : merged.value < base.value;
  }
  if (Array.isArray(base.value)) {
    if (!Array.isArray(merged.value)) return true;
    const kept = new Set(merged.value.map(normalizeItem));
    return base.value.some((item) => !kept.has(normalizeItem(item)));
  }
  return canonicalJson(base.value) !== canonicalJson(merged.value);
}

const TEXT_LOCK = /^texts\.(orchestrator|writer|safety)$/;

/** Violated lock paths when `layer` is applied on top of `base`. */
export function checkLocks(base: HarnessLayer, layer: HarnessLayer, locks: string[]): string[] {
  if (locks.length === 0) return [];
  const merged = mergeLayers(base, layer);
  const violated: string[] = [];
  for (const lock of locks) {
    const text = TEXT_LOCK.exec(lock);
    if (text) {
      const key = text[1] as "orchestrator" | "writer" | "safety";
      const proposed = layer.texts?.[key];
      if (typeof proposed === "string" && proposed.trim() !== "" && proposed !== base.texts?.[key]) violated.push(lock);
      continue;
    }
    const { tokens, bound } = parseLockPath(lock);
    if (isViolated(lookup(base, tokens), lookup(merged, tokens), bound)) violated.push(lock);
  }
  return violated;
}
