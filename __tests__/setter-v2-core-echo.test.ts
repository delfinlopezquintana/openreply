import { describe, expect, it } from "vitest";
import { validateBubbles } from "@/lib/setter/core/validators";
import { validateEcho, validateRepeatedIdea, validateRepeatedStatement } from "@/lib/setter/core/validators/echo";
import { makeCtx } from "./setter-v2-core-helpers";

// Real drafts from the @diekpower simulation (17/12/2026) that sounded like a parrot.
describe("echo and self-repetition (soft, repairable)", () => {
  it("flags a sentence that hands the person her own words back", () => {
    const ctx = makeCtx({ lastInbound: "pues me siento estancada y cansada de gastar en cursos" });
    const v = validateEcho(["Estancada y cansada de gastar en cursos que no mueven el dinero. Eso pesa."], ctx);
    expect(v.map((x) => x.code)).toEqual(["echo"]);
    expect(v[0].severity).toBe("soft");
  });

  it("does not flag a reaction that only shares a word or two", () => {
    const ctx = makeCtx({ lastInbound: "pues me siento estancada y cansada de gastar en cursos" });
    expect(validateEcho(["Uf, normal que se te quiten las ganas. Qué te gustaría que fuera distinto esta vez?"], ctx)).toEqual([]);
  });

  it("flags restating an earlier sentence of the account with other words", () => {
    const ctx = makeCtx({ previousOutgoing: ["Eso de que el dinero entre y se vaya no es que lo gestiones mal. Es lo típico cuando tiras de fuerza y el cuerpo va por detrás"] });
    const v = validateRepeatedStatement(["Eso que sientes no es falta de capacidad: es que estás tirando de fuerza con el cuerpo por detrás"], ctx);
    expect(v.map((x) => x.code)).toEqual(["repeated_statement"]);
  });

  it("flags an idea already used in two earlier messages", () => {
    const ctx = makeCtx({
      previousOutgoing: ["Aquí no va de más información: va del freno interno, de la conexión.", "Aquí no miramos una técnica nueva, miramos el freno interno."],
    });
    expect(validateRepeatedIdea(["Y ojo: no es falta de saber, es el freno interno."], ctx).map((x) => x.code)).toEqual(["repeated_idea"]);
  });

  it("ignores links and never blocks the message", () => {
    const ctx = makeCtx({
      previousOutgoing: ["Aquí tienes el formulario, al final eliges tú el horario de la llamada", "https://admision.metahumanos.app/form"],
      lastInbound: "si pasamelo porfa",
    });
    const r = validateBubbles(["Claro, te lo dejo otra vez por aquí", "https://admision.metahumanos.app/form"], ctx);
    expect(r.violations.filter((x) => ["echo", "repeated_statement", "repeated_idea"].includes(x.code))).toEqual([]);
    const again = validateBubbles(["Son unas preguntas cortas y al final eliges tú el horario de la llamada"], ctx);
    expect(again.violations.some((x) => x.code === "repeated_statement")).toBe(true);
    expect(again.violations.filter((x) => x.code === "repeated_statement").every((x) => x.severity === "soft")).toBe(true);
  });
});

describe("English accounts (setter-ingles)", () => {
  it("the writer is told the language from the locale, Spanish accounts unchanged", async () => {
    const { writerLanguage } = await import("@/lib/setter/agents/writer/prompt");
    expect(writerLanguage("es-ES")).toBe("Escribe en español de España.");
    expect(writerLanguage("en-US")).toMatch(/inglés \(American English\)/);
  });

  it("English greetings count as greetings", async () => {
    const { startsWithGreeting } = await import("@/lib/setter/core/validators/greeting");
    expect(startsWithGreeting("Hey girl!")).toBe(true);
    expect(startsWithGreeting("Hi! so good to hear from you")).toBe(true);
    expect(startsWithGreeting("Honestly that makes sense")).toBe(false);
  });

  it("English crisis help lines go out with a hand-off, promises do not", async () => {
    const { handoffBubbles } = await import("@/lib/setter/handoff-silence");
    expect(handoffBubbles(["If you're in danger right now, please call 911. You can also call or text 988 any time."])).toHaveLength(1);
    expect(handoffBubbles(["I'll get back to you personally in a bit"])).toEqual([]);
  });
});

describe("repeated opener", () => {
  it("flags a bubble that starts like an earlier message, in English or Spanish", async () => {
    const { validateRepeatedOpener } = await import("@/lib/setter/core/validators/echo");
    const en = makeCtx({ previousOutgoing: ["Love that 🙌 that's a real base already", "Love that you want to develop out the closing side too 🙌"] });
    expect(validateRepeatedOpener(["Love that you're ready to invest in yourself"], en).map((v) => v.code)).toEqual(["repeated_opener"]);
    expect(validateRepeatedOpener(["That's a big shift honestly"], en)).toEqual([]);
    const es = makeCtx({ previousOutgoing: ["Esooo, nos vemos el jueves 🔥"] });
    expect(validateRepeatedOpener(["¡Esooo, nos vemos!"], es).map((v) => v.severity)).toEqual(["soft"]);
  });
});

describe("repeated tic", () => {
  it("allows «honestly» once per conversation, then asks for a rewrite", async () => {
    const { validateRepeatedTic } = await import("@/lib/setter/core/validators/echo");
    const ctx = makeCtx({ previousOutgoing: ["Hey! Honestly it depends on what you need"] });
    expect(validateRepeatedTic(["Honestly there's no ballpark I can give you"], ctx).map((v) => v.code)).toEqual(["repeated_tic"]);
    expect(validateRepeatedTic(["There's no ballpark I can give you over DM"], ctx)).toEqual([]);
    expect(validateRepeatedTic(["Honestly it's fine"], makeCtx({ previousOutgoing: [] }))).toEqual([]);
  });
});
