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
