import { describe, expect, it } from "vitest";
import { isCompoundQuestion, questionSentences, validateQuestions } from "@/lib/setter/core/validators/questions";
import { overlap, validateRepeatedQuestion } from "@/lib/setter/core/validators/repeat";
import { previousQuestions } from "@/lib/setter/engine/context";
import type { ValidatorCtx } from "@/lib/setter/core/validators/types";
import { makeTestHarness } from "./fixtures/setter-v2-harness";

const brief = {
  intent: "reply" as const, goal: "", acknowledge: "", keyPoints: [], question: null, facts: [], links: [], slots: [],
  nameAction: "none" as const, addressAs: null, greeting: "none" as const, tone: "", maxBubbles: 3, mustAvoid: [],
};
const ctx = (previous: string[] = []): ValidatorCtx => ({
  harness: makeTestHarness(), brief, confirmedName: null, lastOutgoingAt: null, now: new Date(), ownerName: "Nahum", previousQuestions: previous,
});

describe("compound questions (seen in the v2 simulations)", () => {
  it.each([
    "cómo es un día normal para ti así y desde cuándo la arrastras?",
    "desde cuándo llevas con este objetivo y qué has probado hasta ahora?",
    "has probado ya algo para cambiarlo y qué tal te fue?",
    "Cuéntame, qué objetivo quieres conseguir y cómo estás entrenando ahora mismo?",
  ])("flags «%s»", (q) => {
    expect(isCompoundQuestion(q)).toBe(true);
    expect(validateQuestions([q], ctx()).map((v) => v.code)).toContain("compound_question");
  });

  it.each([
    "qué es lo que más te cansa o te frena?",
    "te viene mejor por la mañana o por la tarde?",
    "cómo es un día normal para ti y lo que más te pesa?",
    "has probado algo para cambiarlo?",
    "y cómo lo llevas?",
  ])("allows «%s»", (q) => {
    expect(isCompoundQuestion(q)).toBe(false);
  });

  it("extracts question sentences", () => {
    expect(questionSentences("Te entiendo !!! Cuéntame, desde cuándo te pasa? Y qué has probado?")).toEqual(["Cuéntame, desde cuándo te pasa?", "Y qué has probado?"]);
  });
});

describe("repeated questions", () => {
  it("flags a question the account already asked", () => {
    const previous = ["has probado ya algún plan o cambio en la alimentación para mejorarlo?"];
    const v = validateRepeatedQuestion(["Y dime, has probado algún plan o cambio en la alimentación para mejorarlo?"], ctx(previous));
    expect(v.map((x) => x.code)).toEqual(["repeated_question"]);
  });

  it("lets a different question through", () => {
    const previous = ["has probado ya algún plan o cambio en la alimentación?"];
    expect(validateRepeatedQuestion(["qué te gustaría poder hacer por las tardes cuando esto mejore?"], ctx(previous))).toEqual([]);
    expect(overlap("hola?", "qué tal?")).toBe(0);
  });

  it("collects previous questions from outgoing messages only", () => {
    const thread = [
      { id: "1", direction: "outgoing", text: "Muy buenas !!! qué te gustaría mejorar?", createdAt: new Date() },
      { id: "2", direction: "incoming", text: "y tú qué haces?", createdAt: new Date() },
    ] as unknown as Parameters<typeof previousQuestions>[0];
    expect(previousQuestions(thread)).toEqual(["qué te gustaría mejorar?"]);
  });
});

import { trimExtraQuestions } from "@/lib/setter/core/validators/index";

describe("trimExtraQuestions (last-resort, deterministic)", () => {
  it("keeps only the closing question (the case Sonnet produced)", () => {
    const out = trimExtraQuestions(
      ["Qué bonito, meditar casi cada mañana es un hábito precioso✨", "Y cuál es tu objetivo en los próximos meses? Cómo te gustaría vivir tus días?"],
      1
    );
    expect(out).toEqual(["Qué bonito, meditar casi cada mañana es un hábito precioso✨", "Cómo te gustaría vivir tus días?"]);
  });
  it("drops a bubble that was only an extra question", () => {
    expect(trimExtraQuestions(["Desde cuándo te pasa?", "Te entiendo !!!", "Y qué has probado?"], 1)).toEqual(["Te entiendo !!!", "Y qué has probado?"]);
  });
  it("leaves messages within the limit untouched", () => {
    const b = ["Te entiendo !!!", "Qué has probado?"];
    expect(trimExtraQuestions(b, 1)).toBe(b);
  });
});

import { validateLinks } from "@/lib/setter/core/validators/links";

describe("promised link that is not there", () => {
  it("flags «aquí tienes el enlace» without a placeholder", () => {
    const v = validateLinks(["Son solo 15 minutos. Aquí tienes el enlace, y si la reservas hoy te regalo 3 recetas"], ctx());
    expect(v.map((x) => x.code)).toContain("promised_link_missing");
  });
  it("lets it through when the placeholder is there", () => {
    const c = { ...ctx(), brief: { ...ctx().brief, links: ["ENLACE_INTEGRA"] } };
    expect(validateLinks(["Aquí tienes el enlace 👉🏻 [ENLACE_INTEGRA]"], c).map((x) => x.code)).not.toContain("promised_link_missing");
  });
  it("does not fire on ordinary sentences", () => {
    expect(validateLinks(["Te paso a contar cómo lo hago yo"], ctx())).toEqual([]);
  });
});

import { leadAskedForCall } from "@/lib/setter/engine/context";

describe("purchase intent counts as asking for the next step", () => {
  it.each(["Sí la quiero", "cómo la compro?", "pásame el enlace", "quiero comprarla"])("«%s»", (t) => {
    expect(leadAskedForCall(t)).toBe(true);
  });
  it("ordinary messages do not", () => {
    expect(leadAskedForCall("me cuesta sacar tiempo")).toBe(false);
  });
  it("«te la paso por aquí» without a link is a promised link", () => {
    expect(validateLinks(["Genial!! Te la paso por aquí, se paga con tarjeta"], ctx()).map((x) => x.code)).toContain("promised_link_missing");
  });
});
