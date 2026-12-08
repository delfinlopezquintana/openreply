/**
 * Setter v2 harness — layer merge.
 *
 * Implements the patch semantics documented in `schema.ts`:
 *  - objects merge key by key; scalars override; `null` resets to the base value
 *    (when the base has none, the `null` itself is kept: it is a legal value of
 *    fields such as `crm.url`);
 *  - plain lists: a bare array replaces; a patch object applies `$replace`, then
 *    `$remove`, then `$append`. Items are compared lowercased, without accents
 *    and trimmed, and `$append` never adds an item already present;
 *  - keyed lists merge by `id`: a known id is deep-merged, `{id, $remove: true}`
 *    deletes it, an unknown id is appended (order: inherited first).
 *
 * Texts: `orchestrator`, `writer` and `safety` only come from the first layer
 * (the global one); `playbook`, `voice` and `knowledge` are concatenated with a
 * blank line; `examples` are appended. `locks` accumulate.
 *
 * `mergeLayers(base, ...layers)` folds left. When `base` still holds a list
 * patch instead of a concrete list, the patch is first applied to an empty
 * list, so the usual call is `mergeLayers(global, ...packs, client)`.
 */

import { canonicalJson } from "./hash";
import type { HarnessLayer, KeyedListPatch, ListPatch } from "./schema";

type Dict = Record<string, unknown>;

/** Lists patched with `ListPatch` semantics (dot paths of a layer). */
const PLAIN_LIST_PATHS: ReadonlySet<string> = new Set([
  "writer.emojis.allowed",
  "writer.bannedPhrases",
  "writer.bannedPatterns",
  "rules.never",
  "rules.close",
  "crm.events",
  "crm.fieldPolicy.allow",
  "crm.fieldPolicy.deny",
]);

/** Lists patched with `KeyedListPatch` semantics. */
const KEYED_LIST_PATHS: ReadonlySet<string> = new Set([
  "phases",
  "scoring.criteria",
  "offers",
  "rules.handoff",
  "rules.objections",
]);

/** Texts that only the first (global) layer may define. */
const GLOBAL_ONLY_TEXTS = ["orchestrator", "writer", "safety"] as const;
/** Texts concatenated across layers. */
const CONCAT_TEXTS = ["playbook", "voice", "knowledge"] as const;

function isDict(value: unknown): value is Dict {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

/** Lowercase, strip accents/diacritics, trim: the comparison key of plain-list items. */
export function normalizeItem(item: unknown): string {
  if (typeof item === "string") {
    return item
      .normalize("NFD")
      .replace(/\p{M}+/gu, "")
      .toLowerCase()
      .trim();
  }
  return canonicalJson(item);
}

/** Generic deep merge: objects by key, arrays and scalars replace, `null` keeps the base value. */
export function deepMerge(base: unknown, over: unknown): unknown {
  if (over === undefined) return clone(base);
  if (over === null) return base === undefined ? null : clone(base);
  if (isDict(base) && isDict(over)) {
    const out: Dict = clone(base);
    for (const key of Object.keys(over)) {
      if (over[key] === undefined) continue;
      out[key] = deepMerge(base[key], over[key]);
    }
    return out;
  }
  return clone(over);
}

/** Applies a `ListPatch` to a concrete list. */
export function applyListPatch<T>(base: readonly T[] | undefined, patch: ListPatch<T> | undefined): T[] {
  const current: T[] = base ? clone([...base]) : [];
  if (patch === undefined) return current;
  if (Array.isArray(patch)) return clone(patch);

  let list: T[] = patch.$replace ? clone(patch.$replace) : current;
  if (patch.$remove && patch.$remove.length > 0) {
    const drop = new Set(patch.$remove.map(normalizeItem));
    list = list.filter((item) => !drop.has(normalizeItem(item)));
  }
  if (patch.$append) {
    const seen = new Set(list.map(normalizeItem));
    for (const item of patch.$append) {
      const key = normalizeItem(item);
      if (seen.has(key)) continue;
      seen.add(key);
      list.push(clone(item));
    }
  }
  return list;
}

/** Applies a `KeyedListPatch` to a concrete list of `{id}` items. */
export function applyKeyedListPatch<T extends { id: string }>(
  base: readonly T[] | undefined,
  patch: KeyedListPatch<T> | undefined
): T[] {
  const list: T[] = base ? clone([...base]) : [];
  if (!patch) return list;
  for (const entry of patch) {
    const index = list.findIndex((item) => item.id === entry.id);
    if (entry.$remove === true) {
      if (index >= 0) list.splice(index, 1);
      continue;
    }
    const { $remove: _ignored, ...fields } = entry;
    void _ignored;
    if (index >= 0) list[index] = deepMerge(list[index], fields) as T;
    else list.push(clone(fields) as unknown as T);
  }
  return list;
}

/** A base list value that may still be a patch (never applied): turn it into a concrete list. */
function concreteList(value: unknown): unknown[] | undefined {
  if (value === undefined) return undefined;
  if (Array.isArray(value)) return value;
  if (isDict(value)) return applyListPatch<unknown>([], value as ListPatch<unknown>);
  return undefined;
}

function mergeAt(path: string, base: unknown, over: unknown): unknown {
  if (over === undefined) return base === undefined ? undefined : clone(base);
  if (PLAIN_LIST_PATHS.has(path)) {
    if (over === null) return base === undefined ? null : clone(base);
    return applyListPatch(concreteList(base), over as ListPatch<unknown>);
  }
  if (KEYED_LIST_PATHS.has(path)) {
    if (over === null) return base === undefined ? null : clone(base);
    const baseList = Array.isArray(base) ? (base as Array<{ id: string }>) : undefined;
    return applyKeyedListPatch(baseList, over as KeyedListPatch<{ id: string }>);
  }
  if (isDict(over)) {
    const baseDict = isDict(base) ? base : {};
    const out: Dict = isDict(base) ? clone(base) : {};
    for (const key of Object.keys(over)) {
      if (over[key] === undefined) continue;
      const child = mergeAt(path ? `${path}.${key}` : key, baseDict[key], over[key]);
      if (child !== undefined) out[key] = child;
    }
    return out;
  }
  return deepMerge(base, over);
}

function joinTexts(a: unknown, b: unknown): string | undefined {
  const parts = [a, b].filter((t): t is string => typeof t === "string" && t.trim() !== "");
  return parts.length === 0 ? undefined : parts.join("\n\n");
}

function mergeTexts(base: Dict | undefined, over: Dict | undefined, isFirst: boolean): Dict | undefined {
  if (!base && !over) return undefined;
  const out: Dict = base ? clone(base) : {};
  if (!over) return out;
  for (const key of GLOBAL_ONLY_TEXTS) {
    // Only the very first layer can set them; later layers are ignored (checkLocks reports the attempt).
    if (isFirst && typeof over[key] === "string") out[key] = over[key];
  }
  for (const key of CONCAT_TEXTS) {
    const joined = joinTexts(out[key], over[key]);
    if (joined !== undefined) out[key] = joined;
  }
  if (over.examples !== undefined && over.examples !== null) {
    const baseExamples = Array.isArray(out.examples) ? (out.examples as string[]) : [];
    const patch = over.examples as ListPatch<string>;
    // A bare array of examples appends (it is how every layer adds its own); a patch object works as usual.
    out.examples = Array.isArray(patch) ? applyListPatch(baseExamples, { $append: patch }) : applyListPatch(baseExamples, patch);
  }
  return out;
}

function mergeLocks(a: unknown, b: unknown): string[] | undefined {
  const lists = [a, b].filter((l): l is string[] => Array.isArray(l));
  if (lists.length === 0) return undefined;
  return [...new Set(lists.flat())];
}

function mergeTwo(base: HarnessLayer, over: HarnessLayer, isFirst: boolean): HarnessLayer {
  const out: Dict = {};
  const a = base as Dict;
  const b = over as Dict;
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (key === "texts") continue;
    if (key === "locks") continue;
    if (key === "packs") {
      // The list of packs is decided by the client layer (the last one that sets it).
      const value = b.packs !== undefined ? b.packs : a.packs;
      if (value !== undefined) out.packs = clone(value);
      continue;
    }
    const merged = mergeAt(key, a[key], b[key]);
    if (merged !== undefined) out[key] = merged;
  }
  const texts = mergeTexts(a.texts as Dict | undefined, b.texts as Dict | undefined, isFirst);
  if (texts) out.texts = texts;
  const locks = mergeLocks(a.locks, b.locks);
  if (locks) out.locks = locks;
  return out as HarnessLayer;
}

/**
 * Merges layers left to right. The first argument is the global layer: it is the
 * only one whose `texts.orchestrator|writer|safety` survive. Inputs are not mutated.
 */
export function mergeLayers(base: HarnessLayer, ...layers: HarnessLayer[]): HarnessLayer {
  // Normalise the base through an empty merge so lists that are still patches become concrete.
  let acc = mergeTwo({}, base, true);
  for (const layer of layers) acc = mergeTwo(acc, layer, false);
  return acc;
}
