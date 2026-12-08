import { describe, expect, it } from "vitest";
import { convertLegacyScenarios, isLegacyScenarioFile, parseScenarioFile, ScenarioSchema } from "@/lib/setter/eval/scenario";

const LEGACY = {
  _apertura: "Muy buenas !!! Soy Nahum. Cuéntame, qué quieres mejorar?",
  _palabra: "CAMBIO",
  "01 · Camino hasta el hueco": {
    usuario: "marta.runs",
    persona: ["perder grasa", "desde hace dos años"],
  },
  "02 · Con mensajes antiguos": {
    usuario: "delfo_lopez",
    palabra: "DESAYUNO",
    apertura: "Hola {username}, te paso mis desayunos",
    antes: [
      { de: "persona", texto: "Oxalatos???", hace_dias: 10 },
      { de: "cuenta", texto: "Jajajajaja", hace_dias: 10 },
    ],
    persona: ["Hola! me levanto cansado"],
  },
};

describe("ScenarioSchema", () => {
  it("fills the defaults (opening null, noBookingBeforeDiscovery true)", () => {
    const s = ScenarioSchema.parse({ id: "a", description: "d", client: "c", origin: null, participantUsername: "u", turns: ["hola"] });
    expect(s.opening).toBeNull();
    expect(s.expect.noBookingBeforeDiscovery).toBe(true);
  });

  it("rejects unknown keys, empty turns and out-of-range judge minimums", () => {
    const base = { id: "a", description: "d", client: "c", origin: null, participantUsername: "u", turns: ["hola"] };
    expect(ScenarioSchema.safeParse({ ...base, extra: 1 }).success).toBe(false);
    expect(ScenarioSchema.safeParse({ ...base, turns: [] }).success).toBe(false);
    expect(ScenarioSchema.safeParse({ ...base, expect: { noBookingBeforeDiscovery: true, judgeMin: { voice: 6 } } }).success).toBe(false);
    expect(ScenarioSchema.safeParse({ ...base, expect: { noBookingBeforeDiscovery: true, finalPhaseIn: ["NOPE"] } }).success).toBe(false);
  });
});

describe("legacy escenarios.json", () => {
  it("is detected, and a v2 array is not", () => {
    expect(isLegacyScenarioFile(LEGACY)).toBe(true);
    expect(isLegacyScenarioFile([{ id: "x" }])).toBe(false);
    expect(isLegacyScenarioFile({ scenarios: [] })).toBe(false);
  });

  it("converts a whole conversation, with the default opening and keyword", () => {
    const [s] = convertLegacyScenarios(LEGACY, { client: "nahummelgar" });
    expect(s.id).toBe("01-camino-hasta-el-hueco");
    expect(s.client).toBe("nahummelgar");
    expect(s.participantUsername).toBe("marta.runs");
    expect(s.opening).toContain("Soy Nahum");
    expect(s.origin).toBe("Campaña por palabra clave «CAMBIO»");
    expect(s.turns).toEqual(["perder grasa", "desde hace dos años"]);
  });

  it("converts `antes`, the per-entry keyword and {username} in the opening", () => {
    const s = convertLegacyScenarios(LEGACY, { client: "n" })[1];
    expect(s.opening).toBe("Hola delfo_lopez, te paso mis desayunos");
    expect(s.origin).toContain("DESAYUNO");
    expect(s.antes).toEqual([
      { from: "lead", text: "Oxalatos???", minutesAgo: 14400, via: undefined },
      { from: "owner", text: "Jajajajaja", minutesAgo: 14400, via: "manual" },
    ]);
  });

  it("converts the single-reply mode: the trailing lead messages are the turns, the rest is history", () => {
    const legacy = {
      _plantilla: "Hola Laura, qué tal estás?",
      "contesta corto": [
        { de: "cuenta", texto: "{{plantilla}}", hace_min: 90 },
        { de: "persona", texto: "🥰", hace_min: 2 },
      ],
    };
    const [s] = convertLegacyScenarios(legacy, { client: "yeimy" });
    expect(s.turns).toEqual(["🥰"]);
    expect(s.antes).toEqual([{ from: "owner", text: "Hola Laura, qué tal estás?", minutesAgo: 90, via: "manual" }]);
    expect(s.opening).toBeNull();
  });

  it("rejects a single-reply entry that does not end with the person", () => {
    expect(() => convertLegacyScenarios({ x: [{ de: "persona", texto: "a" }, { de: "cuenta", texto: "b" }] }, { client: "c" })).toThrow(/último mensaje/);
  });

  it("applies default expectations to every converted scenario", () => {
    const all = convertLegacyScenarios(LEGACY, { client: "n", expect: { mustNotHandoff: true } });
    expect(all.every((s) => s.expect.mustNotHandoff === true)).toBe(true);
  });
});

describe("parseScenarioFile", () => {
  const v2 = { id: "a", description: "d", client: "c", origin: null, participantUsername: "u", turns: ["hola"] };

  it("accepts an array and { scenarios }", () => {
    expect(parseScenarioFile([v2])).toHaveLength(1);
    expect(parseScenarioFile({ scenarios: [v2] })).toHaveLength(1);
  });

  it("accepts the legacy format with the given client", () => {
    const out = parseScenarioFile(LEGACY, { client: "nahummelgar" });
    expect(out).toHaveLength(2);
    expect(out[0].client).toBe("nahummelgar");
  });

  it("lists every problem and rejects repeated ids", () => {
    expect(() => parseScenarioFile([{ ...v2, turns: [] }, { id: 3 }])).toThrow(/Escenarios no válidos/);
    expect(() => parseScenarioFile([v2, v2])).toThrow(/repetido/);
    expect(() => parseScenarioFile("nada")).toThrow(/array/);
  });
});
