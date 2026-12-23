import { describe, expect, it } from "vitest";
import { stripGreeting } from "@/lib/setter/core/validators/greeting";
import { STYLE_CODES, blockingViolations, salvageBubbles } from "@/lib/setter/core/validators/salvage";
import type { ValidationResult } from "@/lib/setter/core/types";

/** Bans «sin prisa» and any hand-written URL; flags greetings as style. */
const validate = (bubbles: string[]): ValidationResult => {
  const violations = bubbles.flatMap((b, i) => [
    ...(/sin prisa/i.test(b) ? [{ code: "banned_phrase", message: "x", severity: "hard" as const, bubbleIndex: i }] : []),
    ...(/www\./i.test(b) ? [{ code: "raw_url", message: "x", severity: "hard" as const, bubbleIndex: i }] : []),
    ...(/^hola/i.test(b) ? [{ code: "greeting_repeated", message: "x", severity: "hard" as const, bubbleIndex: i }] : []),
  ]);
  return { ok: violations.length === 0, violations };
};

describe("stripGreeting", () => {
  it.each([
    [["Hola, buenos días, siento que estés así"], ["Siento que estés así"]],
    [["Buenos días 😊 Si lo haces poco a poco, puedes"], ["Si lo haces poco a poco, puedes"]],
    [["Hola!!\nte entiendo"], ["Te entiendo"]],
    [["Hola!!", "Te entiendo"], ["Te entiendo"]],
    [["Good morning! that sounds hard"], ["That sounds hard"]],
  ])("%j", (input, expected) => expect(stripGreeting(input)).toEqual(expected));

  it("leaves alone what is not a greeting on its own, and a message that is only a greeting", () => {
    for (const b of [["Buenas noticias para ti"], ["Hola bonita, te cuento"], ["Holanda me encanta"], ["Hola!!"], []]) expect(stripGreeting(b)).toEqual(b);
  });
});

describe("salvageBubbles", () => {
  it("style never blocks", () => {
    expect(STYLE_CODES.has("greeting_repeated")).toBe(true);
    expect(blockingViolations(validate(["Hola, qué tal estás hoy"]))).toEqual([]);
  });

  it("drops only the offending sentence", () => {
    expect(salvageBubbles(["Te entiendo mucho. Aquí lo vemos sin prisa. Qué te gustaría hacer?"], validate)).toEqual(["Te entiendo mucho. Qué te gustaría hacer?"]);
  });

  it("drops the whole bubble when it is all there is, and keeps the others", () => {
    expect(salvageBubbles(["Vamos sin prisa", "Qué te gustaría volver a hacer?"], validate)).toEqual(["Qué te gustaría volver a hacer?"]);
  });

  it("a URL is dropped with its sentence, not cut at its dots", () => {
    expect(salvageBubbles(["Te cuento cómo va esto. Mira www.x.com/a.b ahora."], validate)).toEqual(["Te cuento cómo va esto."]);
  });

  it("never drops a health or emergency caveat", () => {
    expect(salvageBubbles(["Puedes hacerlo adaptado a ti. Pero sin prisa y con el visto bueno de tu médico."], validate)).toBeNull();
    expect(salvageBubbles(["Te leo con cariño. Sin prisa, llama al 112."], validate)).toBeNull();
  });

  it("is blocked when nothing worth sending is left", () => {
    expect(salvageBubbles(["Vamos sin prisa"], validate)).toBeNull();
    expect(salvageBubbles(["Claro. Vamos sin prisa"], validate)).toBeNull();
  });

  it("is blocked when the violation has no bubble to blame", () => {
    expect(salvageBubbles([], () => ({ ok: false, violations: [{ code: "no_bubbles", message: "x", severity: "hard" }] }))).toBeNull();
  });
});
