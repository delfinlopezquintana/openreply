import { describe, expect, it } from "vitest";
import { detectSafety, safetyText } from "@/lib/setter/core/safety";
import { makeTestHarness } from "./fixtures/setter-v2-harness";

const H = makeTestHarness();

describe("detectSafety: crisis", () => {
  it.each([
    "A veces pienso en el suicidio",
    "he pensado en quitarme la vida",
    "NO QUIERO VIVIR más así",
    "Me da por hacerme daño",
    "tengo autolesiones desde hace años",
  ])("detects «%s»", (text) => {
    expect(detectSafety(text, H)?.kind).toBe("crisis");
  });

  it("ignores accents and case in both text and keywords", () => {
    const h = makeTestHarness({ safety: { ...H.safety, crisisKeywords: { "es-ES": ["Quitarme la Vida", "ya no aguanto más"] } } });
    expect(detectSafety("quitarme la vída", h)?.kind).toBe("crisis");
    expect(detectSafety("QUITARME LA VIDA", h)?.matched).toBe("quitarme la vida");
    expect(detectSafety("ya no aguanto mas", h)?.kind).toBe("crisis");
  });

  it("collapses whitespace inside phrases", () => {
    expect(detectSafety("no   quiero\nvivir", H)?.kind).toBe("crisis");
  });

  it("returns the matched keyword", () => {
    expect(detectSafety("pensé en el suicidio", H)).toEqual({ kind: "crisis", matched: "suicid" });
  });

  it("crisis wins over minor", () => {
    expect(detectSafety("tengo 15 años y no quiero vivir", H)?.kind).toBe("crisis");
  });

  it.each([
    "me muero de ganas de empezar",
    "me muero de risa con esto",
    "me muero de hambre",
    "estoy muerta de cansancio",
    "qué vida más dura la de las madres",
    "vivir sin dolor es lo que quiero",
    "quiero hacerme un chequeo",
  ])("does NOT flag «%s»", (text) => {
    expect(detectSafety(text, H)).toBeNull();
  });

  it("keywords match at word start only", () => {
    const h = makeTestHarness({ safety: { ...H.safety, crisisKeywords: { "es-ES": ["suicid"] } } });
    expect(detectSafety("el bisuicida no existe", h)).toBeNull();
    expect(detectSafety("suicidio", h)?.kind).toBe("crisis");
  });
});

describe("detectSafety: minors", () => {
  it.each([
    "tengo 14 años",
    "Tengo 15",
    "tengo 16 años y quiero adelgazar",
    "tengo 17.",
    "tengo 12 años",
    "tengo 10 años",
    "estoy en el instituto",
    "soy menor de edad",
  ])("detects «%s»", (text) => {
    expect(detectSafety(text, H)?.kind).toBe("minor");
  });

  it("catches ages the keyword list does not have through the age pattern", () => {
    const h = makeTestHarness({ safety: { ...H.safety, minorKeywords: { "es-ES": [] } } });
    expect(detectSafety("tengo 13 años", h)).toEqual({ kind: "minor", matched: "tengo 13" });
    expect(detectSafety("tengo 17", h)?.kind).toBe("minor");
  });

  it.each([
    "tengo 18 años",
    "tengo 45 años",
    "tengo 140 euros para gastar",
    "tengo 150 kilos de peso",
    "tengo 15 kilos que perder",
    "tengo 16 kg de más",
    "tengo 12 euros",
    "tengo 15% de grasa",
    "tengo 10 minutos libres",
    "contengo 15 gramos",
    "tengo 1 hijo",
  ])("does NOT flag «%s»", (text) => {
    expect(detectSafety(text, H)).toBeNull();
  });

  it("does not apply the Spanish age pattern to another locale", () => {
    const h = makeTestHarness({
      client: { ...H.client, locale: "en-GB" },
      safety: { ...H.safety, crisisKeywords: { "en-GB": ["suicide"] }, minorKeywords: { "en-GB": ["i am 15"] } },
    });
    expect(detectSafety("tengo 15 años", h)).toBeNull();
    expect(detectSafety("I am 15 now", h)?.kind).toBe("minor");
    expect(detectSafety("thinking about suicide", h)?.kind).toBe("crisis");
  });
});

describe("detectSafety: edges", () => {
  it("empty or harmless text → null", () => {
    expect(detectSafety("", H)).toBeNull();
    expect(detectSafety("   ", H)).toBeNull();
    expect(detectSafety("hola, quiero información de Integra", H)).toBeNull();
  });

  it("falls back to es-ES keywords when the locale has none", () => {
    const h = makeTestHarness({ client: { ...H.client, locale: "es-MX" } });
    expect(detectSafety("no quiero vivir", h)?.kind).toBe("crisis");
  });
});

describe("safetyText", () => {
  it("returns the harness text for the client's locale", () => {
    expect(safetyText("crisis", H)).toContain("112");
    expect(safetyText("minor", H)).toContain("mayores de edad");
  });

  it("falls back to es-ES", () => {
    const h = makeTestHarness({ client: { ...H.client, locale: "es-AR" } });
    expect(safetyText("crisis", h)).toContain("024");
  });

  it("uses the client's own locale when present", () => {
    const h = makeTestHarness({
      client: { ...H.client, locale: "en-GB" },
      safety: { ...H.safety, crisisLines: { ...H.safety.crisisLines, "en-GB": "Call 999" } },
    });
    expect(safetyText("crisis", h)).toBe("Call 999");
  });

  it("is null when there is no text at all", () => {
    const h = makeTestHarness({ safety: { ...H.safety, minorText: {} } });
    expect(safetyText("minor", h)).toBeNull();
  });
});
