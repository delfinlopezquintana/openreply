import { describe, expect, it } from "vitest";
import { applyKeyedListPatch, applyListPatch, deepMerge, mergeLayers, normalizeItem } from "@/lib/setter/harness/merge";
import { canonicalJson, sha256Hex } from "@/lib/setter/harness/hash";
import type { HarnessLayer } from "@/lib/setter/harness/schema";

describe("hash", () => {
  it("canonicalJson sorts keys at every depth and drops undefined", () => {
    expect(canonicalJson({ b: 1, a: { d: [3, { y: 1, x: 2 }], c: undefined } })).toBe('{"a":{"d":[3,{"x":2,"y":1}]},"b":1}');
  });
  it("is independent of key order", () => {
    expect(canonicalJson({ a: 1, b: 2 })).toBe(canonicalJson({ b: 2, a: 1 }));
  });
  it("sha256Hex matches the known digest", () => {
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
});

describe("normalizeItem", () => {
  it.each([
    ["  Sin Prisa ", "sin prisa"],
    ["ÉXITO", "exito"],
    ["Cómo lo llevas", "como lo llevas"],
  ])("%j -> %j", (input, expected) => {
    expect(normalizeItem(input)).toBe(expected);
  });
});

describe("applyListPatch (table)", () => {
  const base = ["Sin prisa", "Excelente pregunta", "No dudes en"];
  const cases: Array<[string, Parameters<typeof applyListPatch<string>>[1], string[]]> = [
    ["undefined keeps the base", undefined, base],
    ["bare array replaces", ["x"], ["x"]],
    ["$replace replaces wholesale", { $replace: ["a", "b"] }, ["a", "b"]],
    ["$remove ignores case and accents", { $remove: ["sin PRISA", "excélente pregunta"] }, ["No dudes en"]],
    ["$append adds new items", { $append: ["nuevo"] }, [...base, "nuevo"]],
    ["$append does not duplicate (normalized)", { $append: ["SIN PRISA", "Nuevo", "nuevo"] }, [...base, "Nuevo"]],
    ["$replace then $remove then $append", { $replace: ["a", "b"], $remove: ["A"], $append: ["c", "B"] }, ["b", "c"]],
    ["empty patch keeps the base", {}, base],
  ];
  it.each(cases)("%s", (_name, patch, expected) => {
    expect(applyListPatch(base, patch)).toEqual(expected);
  });

  it("does not mutate the base", () => {
    const copy = [...base];
    applyListPatch(base, { $remove: ["Sin prisa"] });
    expect(base).toEqual(copy);
  });
});

describe("applyKeyedListPatch", () => {
  type Item = { id: string; label: string; tags: string[]; nested?: { a: number; b: number } };
  const base: Item[] = [
    { id: "a", label: "A", tags: ["x"], nested: { a: 1, b: 2 } },
    { id: "b", label: "B", tags: [] },
  ];

  it("deep-merges a known id and keeps order", () => {
    const out = applyKeyedListPatch<Item>(base, [{ id: "a", label: "A2", nested: { a: 9 } as Item["nested"] }]);
    expect(out[0]).toEqual({ id: "a", label: "A2", tags: ["x"], nested: { a: 9, b: 2 } });
    expect(out.map((i) => i.id)).toEqual(["a", "b"]);
  });
  it("replaces arrays inside a known item", () => {
    expect(applyKeyedListPatch<Item>(base, [{ id: "a", tags: ["y", "z"] }])[0].tags).toEqual(["y", "z"]);
  });
  it("appends unknown ids at the end preserving the patch order", () => {
    const out = applyKeyedListPatch<Item>(base, [
      { id: "d", label: "D", tags: [] },
      { id: "c", label: "C", tags: [] },
    ]);
    expect(out.map((i) => i.id)).toEqual(["a", "b", "d", "c"]);
  });
  it("{id,$remove:true} deletes, and ignores unknown ids", () => {
    const out = applyKeyedListPatch<Item>(base, [{ id: "a", $remove: true }, { id: "zzz", $remove: true }]);
    expect(out.map((i) => i.id)).toEqual(["b"]);
  });
  it("null inside an item resets that field to the base value", () => {
    const withNull = applyKeyedListPatch<Item & { m: string | null }>(
      [{ id: "a", label: "A", tags: [], m: "hola" }],
      [{ id: "a", m: null }]
    );
    expect(withNull[0].m).toBe("hola");
  });
  it("does not mutate the base", () => {
    const copy = structuredClone(base);
    applyKeyedListPatch<Item>(base, [{ id: "a", label: "Z" }, { id: "b", $remove: true }]);
    expect(base).toEqual(copy);
  });
});

describe("deepMerge", () => {
  it.each([
    ["scalar overrides", { a: 1 }, { a: 2 }, { a: 2 }],
    ["objects merge by key", { a: { b: 1, c: 2 } }, { a: { c: 3 } }, { a: { b: 1, c: 3 } }],
    ["arrays replace", { a: [1, 2] }, { a: [3] }, { a: [3] }],
    ["null resets to base", { a: 5 }, { a: null }, { a: 5 }],
    ["undefined is ignored", { a: 5 }, { a: undefined }, { a: 5 }],
    ["null with no base stays null", {}, { a: null }, { a: null }],
  ])("%s", (_n, base, over, expected) => {
    expect(deepMerge(base, over)).toEqual(expected);
  });
});

describe("mergeLayers", () => {
  const global: HarnessLayer = {
    schemaVersion: 1,
    client: { locale: "es-ES", timeZone: "Europe/Madrid" },
    runtime: { debounceMs: 60000, dryRun: true, typing: { charsPerSecond: 5, minMs: 2500, maxMs: 40000, jitter: 0.15 }, businessHours: null },
    writer: { maxBubbles: 3, emojis: { policy: "any", allowed: [] }, bannedPhrases: ["excelente pregunta"] },
    rules: {
      never: ["Dar precios"],
      handoff: [
        { id: "crisis", when: "daño", message: "msg", urgent: true },
        { id: "minor", when: "menor", message: null, urgent: false },
      ],
      close: ["spam"],
    },
    phases: [
      { id: "CONEXION_INICIAL", label: "Conexión", goal: "g", exitCriteria: ["a"], allowedActions: ["REPLY"], enabled: true },
      { id: "DESCUBRIMIENTO", label: "Descubrimiento", goal: "g", exitCriteria: [], allowedActions: ["REPLY"], enabled: true },
    ],
    links: { A: "https://a" },
    texts: { orchestrator: "ORCH", writer: "WRI", safety: "SAFE", playbook: "PB-global", examples: ["ej-global"] },
    locks: ["safety"],
  };

  it("returns a copy and never mutates its inputs", () => {
    const g = structuredClone(global);
    const c: HarnessLayer = { writer: { bannedPhrases: { $append: ["nuevo"] } }, locks: ["x"] };
    const cc = structuredClone(c);
    mergeLayers(g, c);
    expect(g).toEqual(global);
    expect(c).toEqual(cc);
  });

  it("merges objects, overrides scalars and keeps untouched fields", () => {
    const m = mergeLayers(global, { runtime: { debounceMs: 1000, typing: { jitter: 0.3 } } });
    expect(m.runtime?.debounceMs).toBe(1000);
    expect(m.runtime?.dryRun).toBe(true);
    expect(m.runtime?.typing).toEqual({ charsPerSecond: 5, minMs: 2500, maxMs: 40000, jitter: 0.3 });
  });

  it("null resets to the base value", () => {
    const m = mergeLayers(global, { writer: { maxBubbles: undefined }, runtime: { debounceMs: null as unknown as number } });
    expect(m.runtime?.debounceMs).toBe(60000);
  });

  it("keeps a legal null (businessHours) when the base has null", () => {
    expect(mergeLayers(global, {}).runtime?.businessHours).toBeNull();
  });

  it("applies plain list patches at their paths", () => {
    const m = mergeLayers(
      global,
      { writer: { bannedPhrases: { $append: ["Nuevo"] }, emojis: { allowed: ["😄"] } }, rules: { never: { $remove: ["dar PRECIOS"] }, close: ["otro"] } }
    );
    expect(m.writer?.bannedPhrases).toEqual(["excelente pregunta", "Nuevo"]);
    expect(m.writer?.emojis).toEqual({ policy: "any", allowed: ["😄"] });
    expect(m.rules?.never).toEqual([]);
    expect(m.rules?.close).toEqual(["otro"]);
  });

  it("merges keyed lists: edit, delete, append", () => {
    const m = mergeLayers(global, {
      rules: { handoff: [{ id: "crisis", message: "otro" }, { id: "minor", $remove: true }, { id: "nuevo", when: "w", message: null, urgent: false }] },
      phases: [{ id: "DESCUBRIMIENTO", goal: "nuevo goal" }],
    });
    expect(m.rules?.handoff?.map((h) => h.id)).toEqual(["crisis", "nuevo"]);
    expect(m.rules?.handoff?.[0]).toEqual({ id: "crisis", when: "daño", message: "otro", urgent: true });
    expect(m.phases?.[1].goal).toBe("nuevo goal");
    expect(m.phases?.[1].label).toBe("Descubrimiento");
  });

  it("merges record fields by key", () => {
    expect(mergeLayers(global, { links: { B: "https://b" } }).links).toEqual({ A: "https://a", B: "https://b" });
  });

  it("texts: orchestrator/writer/safety only from the first layer", () => {
    const m = mergeLayers(global, { texts: { orchestrator: "HACK", writer: "HACK", safety: "HACK" } });
    expect(m.texts).toMatchObject({ orchestrator: "ORCH", writer: "WRI", safety: "SAFE" });
  });

  it("texts: playbook/voice/knowledge concatenate with a blank line and skip empties; examples append", () => {
    const m = mergeLayers(global, { texts: { playbook: "PB-pack", voice: "VOZ", knowledge: "", examples: ["ej-pack"] } }, { texts: { playbook: "PB-client", voice: "", examples: ["ej-client"] } });
    expect(m.texts?.playbook).toBe("PB-global\n\nPB-pack\n\nPB-client");
    expect(m.texts?.voice).toBe("VOZ");
    expect(m.texts?.knowledge).toBeUndefined();
    expect(m.texts?.examples).toEqual(["ej-global", "ej-pack", "ej-client"]);
  });

  it("locks accumulate without duplicates", () => {
    expect(mergeLayers(global, { locks: ["safety", "writer.maxQuestions:max"] }).locks).toEqual(["safety", "writer.maxQuestions:max"]);
  });

  it("packs are decided by the last layer that sets them", () => {
    expect(mergeLayers({ packs: ["a"] }, { packs: ["b"] }).packs).toEqual(["b"]);
    expect(mergeLayers({ packs: ["a"] }, {}).packs).toEqual(["a"]);
  });

  it("a base that still holds a list patch is applied to an empty list first", () => {
    const m = mergeLayers({ writer: { bannedPhrases: { $append: ["x"] } } }, { writer: { bannedPhrases: { $append: ["y"] } } });
    expect(m.writer?.bannedPhrases).toEqual(["x", "y"]);
  });
});
