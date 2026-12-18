import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { PHASE_IDS } from "@/lib/setter/core/types";
import { canonicalJson, sha256Hex } from "@/lib/setter/harness/hash";
import { clearLayerCache, globalHarnessDir, loadGlobalLayer, loadLayerFromDir, loadPack } from "@/lib/setter/harness/load-global";
import { HarnessResolveError, resolveHarness } from "@/lib/setter/harness/resolve";
import { EffectiveHarnessSchema, type HarnessLayer } from "@/lib/setter/harness/schema";

const MINIMAL: HarnessLayer = {
  schemaVersion: 1,
  meta: { name: "t", description: "t", updatedAt: "2026-12-08" },
  client: { key: "demo", accounts: ["demo.account"], ownerName: "Ana" },
};

beforeEach(() => clearLayerCache());

describe("global layer", () => {
  it("loads and has complete defaults", () => {
    const g = loadGlobalLayer();
    expect(g.runtime?.engine).toBe("LEGACY");
    expect(g.runtime?.dryRun).toBe(true);
    expect(g.runtime?.takeNewConversations).toBe(false);
    expect(g.runtime?.debounceMs).toBe(60000);
    expect(g.runtime?.typing).toEqual({ charsPerSecond: 5, minMs: 2500, maxMs: 40000, jitter: 0.15 });
    expect(g.runtime?.followUps).toEqual({ max: 1, minHours: 20, maxHours: 22 });
    expect(g.models?.orchestrator).toEqual({ model: "deepseek/deepseek-v4.1-flash-1017", effort: "medium", maxTokens: 8000 });
    expect(g.models?.writer).toEqual({ model: "deepseek/deepseek-v4.1-flash-1017", effort: "medium", maxTokens: 4000 });
    expect(g.cache?.ttl).toBe("1h");
    expect(g.phases?.map((p) => p.id)).toEqual([...PHASE_IDS]);
    expect(g.scoring?.criteria?.map((c) => c.id)).toEqual(["pain_intensity", "desire_clarity", "urgency", "offer_fit", "openness", "engagement"]);
    expect(g.scoring?.bookingThreshold).toBe(5);
    expect(g.writer).toMatchObject({ maxBubbles: 3, maxWordsPerBubble: 35, maxWordsPerTurn: 70, maxQuestions: 1, greetingGapHours: 12 });
    const crisisEs = g.safety?.crisisLines?.["es-ES"] ?? "";
    expect(crisisEs).toContain("112");
    expect(crisisEs).toContain("024");
    expect(crisisEs).toContain("número de emergencias de tu país");
    expect(Object.keys(g.safety?.crisisLines ?? {}).sort()).toEqual(["en-US", "es-419", "es-ES"]);
    expect(g.crm?.enabled).toBe(false);
  });

  it("inlines the markdown texts", () => {
    const t = loadGlobalLayer().texts;
    for (const key of ["orchestrator", "writer", "safety", "playbook"] as const) expect(t?.[key]?.length ?? 0).toBeGreaterThan(500);
    expect(t?.orchestrator).not.toContain("\r");
  });

  it("returns an independent copy each call", () => {
    const a = loadGlobalLayer();
    a.runtime = { debounceMs: 1 };
    expect(loadGlobalLayer().runtime?.debounceMs).toBe(60000);
  });

  it("loads the health_coaching pack and rejects unknown or malicious pack names", () => {
    expect(loadPack("health_coaching").rules?.handoff).toBeDefined();
    expect(() => loadPack("nope")).toThrow(/pack/);
    expect(() => loadPack("../x")).toThrow(/Nombre de pack/);
  });
});

describe("loadLayerFromDir", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "harness-"));
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));

  it("inlines markdown (CRLF normalised), sorts examples and ignores sub-folders", () => {
    const dir = path.join(tmp, "a");
    mkdirSync(path.join(dir, "examples", "sub"), { recursive: true });
    writeFileSync(path.join(dir, "harness.yaml"), "schemaVersion: 1\nclient:\n  key: k\n");
    writeFileSync(path.join(dir, "voice.md"), "﻿Hola\r\nmundo  \r\n");
    writeFileSync(path.join(dir, "examples", "02.md"), "segundo\n");
    writeFileSync(path.join(dir, "examples", "01.md"), "primero\n");
    writeFileSync(path.join(dir, "examples", "notes.txt"), "no");
    const layer = loadLayerFromDir(dir);
    expect(layer.texts?.voice).toBe("Hola\nmundo");
    expect(layer.texts?.examples).toEqual(["primero", "segundo"]);
  });

  it("reports every schema problem with its path", () => {
    const dir = path.join(tmp, "bad");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "harness.yaml"), "schemaVersion: 1\nwriterr:\n  maxBubbles: 3\nruntime:\n  debounceMs: rápido\n");
    expect(() => loadLayerFromDir(dir)).toThrow(/writerr|debounceMs/);
  });

  it("fails clearly on a missing folder or broken yaml", () => {
    expect(() => loadLayerFromDir(path.join(tmp, "nope"))).toThrow(/No existe/);
    const dir = path.join(tmp, "broken");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "harness.yaml"), "a: [unclosed\n");
    expect(() => loadLayerFromDir(dir)).toThrow(/YAML/);
  });
});

describe("resolveHarness", () => {
  it("global alone + a minimal client resolves to a valid EffectiveHarness", () => {
    const h = resolveHarness({ client: MINIMAL });
    expect(EffectiveHarnessSchema.safeParse(h).success).toBe(true);
    expect(h.client).toMatchObject({ key: "demo", accounts: ["demo.account"], ownerName: "Ana", contactLabel: "Persona", locale: "es-ES", timeZone: "Europe/Madrid" });
    expect(h.packs).toEqual([]);
    expect(h.texts.orchestrator.length).toBeGreaterThan(500);
    expect(h.texts.voice).toBe("");
    expect(h.texts.examples).toEqual([]);
    expect(h.locks).toContain("safety");
    expect(h.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(h.sources.map((s) => s.layer)).toEqual(["global", "client"]);
  });

  it("the hash covers everything but hash and sources, and is deterministic", () => {
    const a = resolveHarness({ client: MINIMAL });
    const b = resolveHarness({ client: MINIMAL, clientSource: { name: "otra", version: 7, hash: "f".repeat(64) } });
    expect(a.hash).toBe(b.hash);
    const { hash, sources, ...rest } = a;
    void sources;
    expect(hash).toBe(sha256Hex(canonicalJson(rest)));
    expect(b.sources[1]).toEqual({ layer: "client", name: "otra", version: 7, hash: "f".repeat(64) });
    const changed = resolveHarness({ client: { ...MINIMAL, runtime: { debounceMs: 5 } } });
    expect(changed.hash).not.toBe(a.hash);
  });

  it("applies the health_coaching pack and keeps its locks", () => {
    const h = resolveHarness({ client: { ...MINIMAL, packs: ["health_coaching"] } });
    expect(h.packs).toEqual(["health_coaching"]);
    expect(h.rules.handoff.map((r) => r.id)).toEqual(expect.arrayContaining(["crisis", "eating_disorder", "pregnancy", "alarm_symptoms", "medication_question"]));
    expect(h.locks).toContain("rules.handoff[alarm_symptoms]");
    expect(h.texts.playbook).toContain("Método de venta por DM");
    expect(h.texts.playbook).toContain("Pack de coaching de salud");
    expect(h.sources.map((s) => `${s.layer}:${s.name}`)).toEqual(["global:global", "pack:health_coaching", "client:demo"]);
  });

  it("client overrides: playbook/voice/knowledge concatenate, offers and links are added", () => {
    const h = resolveHarness({
      client: {
        ...MINIMAL,
        texts: { playbook: "Cómo lo hace Ana.", voice: "Voz de Ana", knowledge: "Estado de la agenda: abierta", examples: ["Hola!"] },
        links: { ENLACE_X: "https://x.test" },
        offers: [{ id: "x", name: "X", summary: "s", fit: ["a"], notFit: [], booking: { linkPlaceholder: "ENLACE_X", calendar: "none" } }],
        writer: { bannedPhrases: { $append: ["Sin prisa"] }, emojis: { policy: "whitelist", allowed: ["😄"] } },
        scoring: { bookingThreshold: 6, criteria: [{ id: "urgency", weight: 2 }] },
      },
    });
    expect(h.texts.playbook.endsWith("Cómo lo hace Ana.")).toBe(true);
    expect(h.texts.voice).toBe("Voz de Ana");
    expect(h.texts.examples).toEqual(["Hola!"]);
    expect(h.offers).toHaveLength(1);
    expect(h.links.ENLACE_X).toBe("https://x.test");
    expect(h.writer.bannedPhrases).toContain("Sin prisa");
    expect(h.writer.emojis).toEqual({ policy: "whitelist", allowed: ["😄"] });
    expect(h.scoring.bookingThreshold).toBe(6);
    expect(h.scoring.criteria.find((c) => c.id === "urgency")).toMatchObject({ weight: 2, label: "Urgencia" });
  });

  it.each([
    ["raising maxQuestions", { writer: { maxQuestions: 2 } }, "writer.maxQuestions:max"],
    ["editing the crisis rule", { rules: { handoff: [{ id: "crisis", message: "x" }] } }, "rules.handoff[crisis]"],
    ["changing safety", { safety: { crisisLines: { "es-ES": "x" } } }, "safety"],
    ["disabling a locked phase", { phases: [{ id: "CONEXION_INICIAL", enabled: false }] }, "phases[CONEXION_INICIAL].enabled"],
    ["shrinking the CRM deny list", { crm: { fieldPolicy: { deny: ["pains"] } } }, "crm.fieldPolicy.deny"],
    ["overriding texts.orchestrator", { texts: { orchestrator: "otro" } }, "texts.orchestrator"],
  ] as Array<[string, Partial<HarnessLayer>, string]>)("throws a clear error when %s", (_name, extra, lock) => {
    try {
      resolveHarness({ client: { ...MINIMAL, ...extra } });
      throw new Error("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(HarnessResolveError);
      expect((error as HarnessResolveError).message).toContain(lock);
      expect((error as HarnessResolveError).message).toContain("candados");
    }
  });

  it("a pack's lock protects its rule from the client", () => {
    expect(() =>
      resolveHarness({ client: { ...MINIMAL, packs: ["health_coaching"], rules: { handoff: [{ id: "pregnancy", $remove: true }] } } })
    ).toThrow(/rules\.handoff\[pregnancy\]/);
  });

  it("lists every missing required field of the client", () => {
    try {
      resolveHarness({ client: { schemaVersion: 1 } });
      throw new Error("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(HarnessResolveError);
      const message = (error as HarnessResolveError).message;
      expect(message).toContain("client.key");
      expect(message).toContain("client.accounts");
      expect(message).toContain("client.ownerName");
    }
  });

  it("rejects an invalid client layer (typo) and unknown packs", () => {
    expect(() => resolveHarness({ client: { ...MINIMAL, writter: {} } as unknown as HarnessLayer })).toThrow(HarnessResolveError);
    expect(() => resolveHarness({ client: { ...MINIMAL, packs: ["no_existe"] } })).toThrow(/pack/);
  });

  it("checks cross-field invariants (phases, regex, crm)", () => {
    expect(() => resolveHarness({ client: { ...MINIMAL, phases: [{ id: "NURTURE", $remove: true }] } })).toThrow(/falta la fase NURTURE/);
    expect(() => resolveHarness({ client: { ...MINIMAL, writer: { bannedPatterns: { $append: ["(sin cerrar"] } } } })).toThrow(/expresión regular/);
    expect(() => resolveHarness({ client: { ...MINIMAL, crm: { enabled: true } } })).toThrow(/url y secretEnv/);
  });

  it("the shipped example client resolves", () => {
    const layer = loadLayerFromDir(path.join(globalHarnessDir(), "examples", "minimal-client"));
    const h = resolveHarness({ client: layer });
    expect(h.client.key).toBe("ejemplo");
    expect(h.packs).toEqual(["health_coaching"]);
  });
});
