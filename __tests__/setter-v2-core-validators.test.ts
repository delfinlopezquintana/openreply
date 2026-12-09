import { describe, expect, it } from "vitest";
import { sanitizeBubbles, validateBubbles } from "@/lib/setter/core/validators";
import { countQuestions } from "@/lib/setter/core/validators/questions";
import { makeTestHarness } from "./fixtures/setter-v2-harness";
import { makeBrief, makeCtx, NOW, withWriter } from "./setter-v2-core-helpers";

type Ctx = Parameters<typeof makeCtx>[0];

/** Violation codes of a draft (hard and soft), sorted for stable comparisons. */
function codes(bubbles: string[], ctx?: Ctx, harness = makeTestHarness()): string[] {
  return validateBubbles(bubbles, makeCtx(ctx, harness)).violations.map((v) => v.code).sort();
}
function hardCodes(bubbles: string[], ctx?: Ctx, harness = makeTestHarness()): string[] {
  return validateBubbles(bubbles, makeCtx(ctx, harness)).violations.filter((v) => v.severity === "hard").map((v) => v.code).sort();
}

describe("validateBubbles: clean draft", () => {
  it("passes a normal DM", () => {
    const r = validateBubbles(["Qué bien que me lo cuentes", "Y desde cuándo te pasa?"], makeCtx());
    expect(r).toEqual({ ok: true, violations: [] });
  });

  it("an empty draft is a hard violation", () => {
    const r = validateBubbles([], makeCtx());
    expect(r.ok).toBe(false);
    expect(r.violations[0].code).toBe("no_bubbles");
  });

  it("ok is false only with hard violations", () => {
    const r = validateBubbles(["a b c d e f g h i j k l m n o p q r s t u v w x y z a b c d e f g h i j k"], makeCtx());
    expect(r.violations.map((v) => v.severity)).toEqual(["soft"]);
    expect(r.ok).toBe(true);
  });
});

describe("questions", () => {
  it.each([
    [["¿Qué tal?"], 1],
    [["Qué tal?"], 1],
    [["¿Cómo estás? ¿Y tú?"], 2],
    [["¿Qué tal??"], 1],
    [["¿Qué tal?!"], 1],
    [["¿Qué tal?", "¿Y tú?"], 2],
    [["Cuéntame más"], 0],
    [["¿Qué tal"], 1],
    [["¿Qué tal ¿y tú?"], 2],
    [["Hola!!! Cómo va?"], 1],
    [["¿Vienes o no? Me dices"], 1],
    [[""], 0],
  ] as Array<[string[], number]>)("counts %j as %i", (bubbles, n) => {
    expect(countQuestions(bubbles)).toBe(n);
  });

  it("one question is fine, two are hard (harness max 1)", () => {
    expect(hardCodes(["¿Qué tal?"])).toEqual([]);
    expect(hardCodes(["¿Qué tal?", "¿Y tú?"])).toEqual(["too_many_questions"]);
  });

  it("follows the harness maximum", () => {
    expect(hardCodes(["¿Qué tal?", "¿Y tú?"], undefined, withWriter({ maxQuestions: 2 }))).toEqual([]);
    expect(hardCodes(["Dime"], undefined, withWriter({ maxQuestions: 0 }))).toEqual([]);
    expect(hardCodes(["¿Dime?"], undefined, withWriter({ maxQuestions: 0 }))).toEqual(["too_many_questions"]);
  });
});

describe("length", () => {
  const words = (n: number) => Array.from({ length: n }, (_, i) => `p${i}`).join(" ");

  it("too many bubbles: harness cap 3", () => {
    expect(hardCodes(["a", "b", "c", "d"], { brief: makeBrief({ maxBubbles: 5 }) })).toEqual(["too_many_bubbles"]);
    expect(hardCodes(["a", "b", "c"], { brief: makeBrief({ maxBubbles: 5 }) })).toEqual([]);
  });

  it("too many bubbles: the brief's cap wins when smaller", () => {
    expect(hardCodes(["a", "b", "c"], { brief: makeBrief({ maxBubbles: 2 }) })).toEqual(["too_many_bubbles"]);
  });

  it("a bubble over the word limit is soft", () => {
    const r = validateBubbles([words(40)], makeCtx());
    expect(r.ok).toBe(true);
    expect(r.violations).toMatchObject([{ code: "bubble_too_long", severity: "soft", bubbleIndex: 0 }]);
  });

  it("exactly at the limit is fine; 1.5x the limit still soft; beyond is hard", () => {
    expect(codes([words(35)])).toEqual([]);
    expect(validateBubbles([words(52)], makeCtx()).violations[0].severity).toBe("soft");
    const r = validateBubbles([words(53)], makeCtx());
    expect(r.violations[0]).toMatchObject({ code: "bubble_too_long", severity: "hard" });
    expect(r.ok).toBe(false);
  });

  it("turn too long is soft", () => {
    const r = validateBubbles([words(30), words(30), words(30)], makeCtx({ brief: makeBrief({ maxBubbles: 3 }) }));
    expect(r.violations.map((v) => v.code)).toEqual(["turn_too_long"]);
    expect(r.violations[0].severity).toBe("soft");
  });

  it("emojis and punctuation are not words", () => {
    expect(codes([`${words(35)} 🔥 !!! ...`])).toEqual([]);
  });
});

describe("emojis", () => {
  it("whitelisted emojis pass", () => {
    expect(codes(["Genial 🙌🏻 vamos 💪🏻 😄 🔥 👉🏻"])).toEqual([]);
  });

  it("a non-whitelisted emoji is hard", () => {
    expect(hardCodes(["Qué bien 😍"])).toEqual(["emoji_not_allowed"]);
  });

  it("DECISION: skin tone matters. Only 💪🏻 is allowed, so plain 💪 is NOT", () => {
    expect(hardCodes(["💪🏻"])).toEqual([]);
    expect(hardCodes(["💪"])).toEqual(["emoji_not_allowed"]);
    expect(hardCodes(["💪🏽"])).toEqual(["emoji_not_allowed"]);
  });

  it("and the other way round: a plain whitelist entry does not allow the toned one", () => {
    const h = makeTestHarness({ writer: { ...makeTestHarness().writer, emojis: { policy: "whitelist", allowed: ["💪"] } } });
    expect(hardCodes(["💪"], undefined, h)).toEqual([]);
    expect(hardCodes(["💪🏻"], undefined, h)).toEqual(["emoji_not_allowed"]);
  });

  it("variation selectors do not matter", () => {
    const h = makeTestHarness({ writer: { ...makeTestHarness().writer, emojis: { policy: "whitelist", allowed: ["❤"] } } });
    expect(hardCodes(["❤️"], undefined, h)).toEqual([]);
    expect(hardCodes(["❤"], undefined, h)).toEqual([]);
    const h2 = makeTestHarness({ writer: { ...makeTestHarness().writer, emojis: { policy: "whitelist", allowed: ["❤️"] } } });
    expect(hardCodes(["❤"], undefined, h2)).toEqual([]);
  });

  it("ZWJ sequences are one emoji: not allowed as a whole, allowed if listed", () => {
    expect(hardCodes(["👩🏻‍💻"])).toEqual(["emoji_not_allowed"]);
    const h = makeTestHarness({ writer: { ...makeTestHarness().writer, emojis: { policy: "whitelist", allowed: ["👩🏻‍💻"] } } });
    expect(hardCodes(["👩🏻‍💻"], undefined, h)).toEqual([]);
  });

  it("a ZWJ sequence is not allowed just because one of its parts is", () => {
    const h = makeTestHarness({ writer: { ...makeTestHarness().writer, emojis: { policy: "whitelist", allowed: ["💻"] } } });
    expect(hardCodes(["👩🏻‍💻"], undefined, h)).toEqual(["emoji_not_allowed"]);
  });

  it("flags and keycaps are emojis", () => {
    expect(hardCodes(["🇪🇸"])).toEqual(["emoji_not_allowed"]);
    expect(hardCodes(["1️⃣ paso"])).toEqual(["emoji_not_allowed"]);
  });

  it("digits, # and * alone are not emojis", () => {
    expect(hardCodes(["Son 10 pasos # *"])).toEqual([]);
  });

  it("policy «none» rejects even the listed ones", () => {
    const h = makeTestHarness({ writer: { ...makeTestHarness().writer, emojis: { policy: "none", allowed: ["🔥"] } } });
    expect(hardCodes(["🔥"], undefined, h)).toEqual(["emoji_not_allowed"]);
  });

  it("policy «any» accepts everything", () => {
    const h = makeTestHarness({ writer: { ...makeTestHarness().writer, emojis: { policy: "any", allowed: [] } } });
    expect(hardCodes(["😍💪🇪🇸👩🏻‍💻"], undefined, h)).toEqual([]);
  });

  it("reports the bubble index", () => {
    const r = validateBubbles(["ok", "mal 😍"], makeCtx());
    expect(r.violations[0]).toMatchObject({ code: "emoji_not_allowed", bubbleIndex: 1 });
  });
});

describe("banned phrases and patterns", () => {
  it("detects a banned phrase case- and accent-insensitively", () => {
    expect(hardCodes(["Excelente pregunta"])).toEqual(["banned_phrase"]);
    expect(hardCodes(["EXCELENTE PREGUNTA!"])).toEqual(["banned_phrase"]);
    expect(hardCodes(["Y COMO LO LLEVAS?"])).toEqual(["banned_phrase"]);
    expect(hardCodes(["y cómo lo llevas"])).toEqual(["banned_phrase"]);
  });

  it("matches inside a sentence and across extra spaces", () => {
    expect(hardCodes(["Oye, sin    prisa, dime"])).toEqual(["banned_phrase"]);
  });

  it("an accented phrase in the harness matches unaccented text", () => {
    const h = withWriter({ bannedPhrases: ["más que nada"] });
    expect(hardCodes(["mas que nada"], undefined, h)).toEqual(["banned_phrase"]);
  });

  it("a phrase is not matched by a different one", () => {
    expect(hardCodes(["Estoy aquí contigo"])).toEqual([]);
  });

  it("banned patterns are regexes with i and u flags", () => {
    expect(hardCodes(["Esto va a transformar tu vida"])).toEqual(["banned_pattern"]);
    expect(hardCodes(["Quiero TRANSFORMA TU VIDA ya"])).toEqual(["banned_pattern"]);
    expect(hardCodes(["transformaré tu vida"])).toEqual([]);
  });

  it("a pattern written without accents still catches accented text", () => {
    const h = withWriter({ bannedPatterns: ["como lo llevas"], bannedPhrases: [] });
    expect(hardCodes(["¿Cómo lo llevas?"], undefined, h)).toEqual(["banned_pattern"]);
  });

  it("an invalid pattern is reported softly and does not break the rest", () => {
    const h = withWriter({ bannedPatterns: ["(sin cerrar", "amiga"], bannedPhrases: [] });
    const r = validateBubbles(["dime amiga hola"], makeCtx({}, h));
    expect(r.violations.map((v) => `${v.code}:${v.severity}`).sort()).toEqual(["banned_pattern:hard", "invalid_banned_pattern:soft"]);
  });

  it("empty banned phrases are ignored", () => {
    expect(hardCodes(["lo que sea"], undefined, withWriter({ bannedPhrases: ["", "  "] }))).toEqual([]);
  });
});

describe("greeting", () => {
  it.each(["Hola!", "hola, qué tal", "Holaaa", "Buenas!!", "Muy buenas !!!", "Buenos días", "Buenos dias!", "Buenas tardes", "Hey, cuéntame", "¡Hola! Cómo va", "Ey", "  hola"])(
    "«%s» is a greeting when the brief says none",
    (text) => {
      expect(hardCodes([text], { brief: makeBrief({ greeting: "none" }) })).toContain("greeting_repeated");
    }
  );

  it.each(["Holanda es bonita", "Cuéntame más", "Qué bien, buenas noticias", "Heyday", "Eyes"])("«%s» is not a greeting", (text) => {
    expect(hardCodes([text], { brief: makeBrief({ greeting: "none" }) })).not.toContain("greeting_repeated");
  });

  it("only the first bubble is checked", () => {
    expect(hardCodes(["Cuéntame", "Hola"], { brief: makeBrief({ greeting: "none" }) })).toEqual([]);
  });

  it("a greeting is fine when allowed or required", () => {
    expect(codes(["Hola!"], { brief: makeBrief({ greeting: "allowed" }) })).toEqual([]);
    expect(codes(["Hola!"], { brief: makeBrief({ greeting: "required" }) })).toEqual([]);
  });

  it("required but missing is soft", () => {
    const r = validateBubbles(["Cuéntame"], makeCtx({ brief: makeBrief({ greeting: "required" }) }));
    expect(r.ok).toBe(true);
    expect(r.violations.map((v) => v.code)).toEqual(["greeting_missing"]);
  });

  it("allowed, but the account wrote 2 h ago (gap 12 h): repeated greeting, soft", () => {
    const r = validateBubbles(["Hola de nuevo"], makeCtx({ brief: makeBrief({ greeting: "allowed" }), lastOutgoingAt: new Date(NOW.getTime() - 2 * 3_600_000) }));
    expect(r.ok).toBe(true);
    expect(r.violations.map((v) => `${v.code}:${v.severity}`)).toEqual(["greeting_repeated:soft"]);
  });

  it("allowed and the last message was 13 h ago: no complaint", () => {
    expect(codes(["Hola de nuevo"], { brief: makeBrief({ greeting: "allowed" }), lastOutgoingAt: new Date(NOW.getTime() - 13 * 3_600_000) })).toEqual([]);
  });
});

describe("unconfirmed name", () => {
  it("flags the candidate name while it is not confirmed", () => {
    expect(hardCodes(["Entiendo, Carmen"], { candidateName: "Carmen" })).toEqual(["unconfirmed_name"]);
  });

  it("is accent- and case-insensitive and whole-word", () => {
    expect(hardCodes(["entiendo, jose"], { candidateName: "José" })).toEqual(["unconfirmed_name"]);
    expect(hardCodes(["Qué banana más buena"], { candidateName: "Ana" })).toEqual([]);
  });

  it("flags brief.addressAs used before it is confirmed", () => {
    expect(hardCodes(["Claro, Lucía"], { brief: makeBrief({ addressAs: "Lucía" }) })).toEqual(["unconfirmed_name"]);
  });

  it("is fine once the name is confirmed", () => {
    expect(codes(["Claro, Carmen"], { confirmedName: "Carmen", candidateName: "Carmen", brief: makeBrief({ addressAs: "Carmen" }) })).toEqual([]);
  });

  it("nameAction «confirm» may say the candidate once", () => {
    expect(codes(["¿Te llamo Carmen?"], { candidateName: "Carmen", brief: makeBrief({ nameAction: "confirm" }) })).toEqual([]);
  });

  it("nothing to flag without a candidate", () => {
    expect(codes(["Claro, Carmen"])).toEqual([]);
  });
});

describe("links", () => {
  const withLink = { brief: makeBrief({ links: ["ENLACE_INTEGRA"] }) };

  it("accepts a placeholder the brief lists (bracketed or bare)", () => {
    expect(codes(["Aquí tienes [ENLACE_INTEGRA]"], withLink)).toEqual([]);
    expect(codes(["Aquí tienes ENLACE_INTEGRA"], withLink)).toEqual([]);
  });

  it("flags a placeholder the brief does not list", () => {
    expect(hardCodes(["Mira [ENLACE_ACTIVA]"], withLink)).toEqual(["unknown_placeholder"]);
    expect(hardCodes(["Mira [ENLACE_INVENTADO]"], withLink)).toEqual(["unknown_placeholder"]);
  });

  it("flags a real placeholder when the brief has no links at all", () => {
    expect(hardCodes(["Mira ENLACE_INTEGRA"])).toEqual(["unknown_placeholder"]);
  });

  it("flags other bracketed upper-case markers", () => {
    expect(hardCodes(["Dime [NOMBRE]"])).toEqual(["unknown_placeholder"]);
  });

  it("does not flag normal bracketed text", () => {
    expect(codes(["Dime [jaja]"])).toEqual([]);
  });

  it.each([
    "Entra en https://calendly.com/test/integra",
    "http://x.es",
    "www.nahum.com",
    "calendly.com/nahum",
    "mira nahummelgar.com",
  ])("flags the raw URL «%s»", (text) => {
    expect(hardCodes([text], withLink)).toContain("raw_url");
  });

  it.each(["Vale.Perfecto", "son las 10.30 h", "ok.si quieres", "e.g. esto"])("does not flag «%s»", (text) => {
    expect(hardCodes([text])).toEqual([]);
  });

  it("a brief link nobody uses is a soft «missing_link»", () => {
    const r = validateBubbles(["Cuéntame"], makeCtx(withLink));
    expect(r.ok).toBe(true);
    expect(r.violations.map((v) => v.code)).toEqual(["missing_link"]);
  });
});

describe("markdown", () => {
  it.each(["- uno\n- dos", "* uno", "• punto", "1. primero", "2) segundo", "Mira **esto**", "__esto__", "# Título", "usa `código`"])(
    "flags «%s»",
    (text) => {
      expect(hardCodes([text])).toContain("markdown_format");
    }
  );

  it.each(["Esto es genial - de verdad", "10-12 semanas", "Tengo 3. Y tú", "solo un *asterisco", "bien -- ok"])("does not flag «%s»", (text) => {
    expect(hardCodes([text])).not.toContain("markdown_format");
  });

  it("flags a list that starts on a later line", () => {
    expect(hardCodes(["Mira:\n- uno\n- dos"])).toContain("markdown_format");
  });

  it("an empty or blank bubble is a hard violation", () => {
    expect(hardCodes(["ok", "   "])).toEqual(["empty_bubble"]);
  });
});

describe("third person about the owner", () => {
  it.each([
    "Nahum te puede ayudar con eso",
    "Eso lo lleva Nahum",
    "Te lo explica Nahum en la llamada",
    "Él te ayuda con eso",
    "Ella te acompaña",
    "Luego Nahum y su equipo te llaman",
  ])("flags «%s»", (text) => {
    expect(hardCodes([text])).toContain("third_person_owner");
  });

  it("accent-insensitive on the name", () => {
    expect(hardCodes(["Eso lo hace nahúm"], { ownerName: "Nahum" })).toContain("third_person_owner");
  });

  it("works with a full owner name through the first name", () => {
    expect(hardCodes(["Yeimy te puede ayudar"], { ownerName: "Yeimy González" })).toContain("third_person_owner");
  });

  it.each(["Nahum, dime", "Vale, Nahum", "Nahum: sí", "Claro, Nahum!"])("allows the name as a vocative: «%s»", (text) => {
    expect(hardCodes([text])).not.toContain("third_person_owner");
  });

  it.each(["Mi equipo te ayuda", "Yo te acompaño", "El plan te ayuda", "Para él es difícil", "Nahumeros"])("does not flag «%s»", (text) => {
    expect(hardCodes([text])).not.toContain("third_person_owner");
  });

  it("is skipped for an empty owner name", () => {
    expect(hardCodes(["Nahum te ayuda"], { ownerName: "" })).toEqual([]);
  });
});

describe("validateBubbles: several problems at once", () => {
  it("aggregates all of them", () => {
    const r = validateBubbles(["Hola 😍 ¿qué tal? ¿y tú?", "- uno", "mira www.x.com", "Excelente pregunta", "otra"], makeCtx());
    expect(r.ok).toBe(false);
    const found = new Set(r.violations.map((v) => v.code));
    for (const code of ["too_many_bubbles", "too_many_questions", "emoji_not_allowed", "greeting_repeated", "markdown_format", "raw_url", "banned_phrase"]) {
      expect(found.has(code)).toBe(true);
    }
  });
});

describe("sanitizeBubbles", () => {
  const run = (bubbles: string[], ctx?: Ctx, harness = makeTestHarness()) => sanitizeBubbles(bubbles, makeCtx(ctx, harness));

  it("keeps a clean draft untouched", () => {
    expect(run(["Qué bien!", "Cuéntame más"])).toEqual(["Qué bien!", "Cuéntame más"]);
  });

  it("strips disallowed emojis and keeps whitelisted ones", () => {
    expect(run(["Genial 😍 vamos 💪🏻 💪"])).toEqual(["Genial vamos 💪🏻"]);
  });

  it("strips a whole ZWJ sequence, not just a part", () => {
    expect(run(["Hola 👩🏻‍💻 amiga"])).toEqual(["Hola amiga"]);
  });

  it("collapses whitespace", () => {
    expect(run(["  Hola    qué \t tal  "])).toEqual(["Hola qué tal"]);
    expect(run(["uno\n\n\n\ndos"])).toEqual(["uno\n\ndos"]);
  });

  it("removes markdown bullets and bold", () => {
    expect(run(["- uno\n- dos"])).toEqual(["uno\ndos"]);
    expect(run(["1. primero\n2. segundo"])).toEqual(["primero\nsegundo"]);
    expect(run(["Mira **esto** ya"])).toEqual(["Mira esto ya"]);
    expect(run(["# Título"])).toEqual(["Título"]);
  });

  it("drops empty bubbles, including ones that were only an emoji", () => {
    expect(run(["Hola", "", "   ", "😍"])).toEqual(["Hola"]);
  });

  it("caps the number of bubbles at the smaller of harness and brief", () => {
    expect(run(["a", "b", "c", "d", "e"], { brief: makeBrief({ maxBubbles: 5 }) })).toEqual(["a", "b", "c"]);
    expect(run(["a", "b", "c"], { brief: makeBrief({ maxBubbles: 2 }) })).toEqual(["a", "b"]);
  });

  it("never rewrites wording: banned phrases and names stay for the repair step; only whole extra questions go", () => {
    const draft = ["Excelente pregunta", "¿Qué tal? ¿Y tú?", "Carmen, mira www.x.com"];
    expect(run(draft, { candidateName: "Carmen", brief: makeBrief({ maxBubbles: 3 }) })).toEqual(["Excelente pregunta", "¿Y tú?", "Carmen, mira www.x.com"]);
  });

  it("is idempotent", () => {
    const once = run(["- Hola 😍   **mundo**", "", "ok"]);
    expect(run(once)).toEqual(once);
  });

  it("fixes what the validator flags as emoji/markdown", () => {
    const draft = ["Qué bien 😍", "- punto"];
    const cleaned = run(draft);
    expect(validateBubbles(cleaned, makeCtx()).violations).toEqual([]);
  });

  it("does not touch anything when the emoji policy is any", () => {
    const h = makeTestHarness({ writer: { ...makeTestHarness().writer, emojis: { policy: "any", allowed: [] } } });
    expect(run(["😍💪"], undefined, h)).toEqual(["😍💪"]);
  });
});
