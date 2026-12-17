import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  ConversationStateSchema,
  CrmEventSchema,
  OrchestratorDecisionSchema,
  PHASE_IDS,
  NEXT_ACTIONS,
  WriterOutputSchema,
  initialConversationState,
  validateDecisionBounds,
  validationResult,
  type OrchestratorDecision,
  type WriterBrief,
} from "@/lib/setter/core/types";
import {
  EffectiveHarnessSchema,
  HarnessLayerSchema,
  keyedListPatch,
  listPatch,
} from "@/lib/setter/harness/schema";

const brief: WriterBrief = {
  intent: "reply",
  goal: "Que se sienta escuchada y cuente cuánto lleva con el dolor de espalda.",
  acknowledge: "Lleva meses sin dormir bien por la espalda.",
  keyPoints: ["Reflejar el cansancio", "Preguntar desde cuándo"],
  question: "Desde cuándo le pasa",
  facts: ["Tiene 54 años", "Trabaja sentada"],
  links: [],
  slots: [],
  nameAction: "confirm",
  addressAs: null,
  greeting: "none",
  tone: "cercano y tranquilo, sin prisa",
  maxBubbles: 2,
  mustAvoid: ["No hablar de precios"],
};

const decision: OrchestratorDecision = {
  phase: "DESCUBRIMIENTO",
  phaseReason: "Cuenta su dolor pero aún no su deseo.",
  scoreBreakdown: [
    { criterionId: "dolor", value: 6, evidence: "«llevo meses sin dormir por la espalda»" },
    { criterionId: "urgencia", value: 3, evidence: "no menciona fecha" },
  ],
  facts: {
    pains: [
      { id: "dolor_espalda", text: "Dolor de espalda que no la deja dormir", intensity: 4, evidence: "llevo meses sin dormir", status: "new" },
    ],
    desires: [],
    objections: [
      { id: "precio", text: "Teme que sea caro", intensity: null, evidence: "no sé si me lo puedo permitir", status: "new", handled: false },
    ],
  },
  offerFit: { offerId: null, status: "undecided", reason: "" },
  commitment: "not_asked",
  name: { candidate: "Carmen", status: "to_confirm" },
  sensitiveFlags: [],
  nextAction: "REPLY",
  specialist: null,
  brief,
  booking: null,
  followUp: null,
  ownerNotice: null,
  reason: "Seguir descubriendo antes de ofrecer nada.",
  rollingSummary: "Mujer de 54 años con dolor de espalda crónico, duerme mal. Teme el precio.",
};

describe("OrchestratorDecision / WriterOutput", () => {
  it("parses a realistic decision and rejects an unknown phase", () => {
    expect(OrchestratorDecisionSchema.parse(decision)).toEqual(decision);
    expect(() => OrchestratorDecisionSchema.parse({ ...decision, phase: "INVENTADA" })).toThrow();
    expect(PHASE_IDS).toHaveLength(10);
    expect(NEXT_ACTIONS).toHaveLength(9);
  });

  it("parses a writer output", () => {
    const out = { bubbles: ["Uf, qué duro dormir mal tantos meses", "¿Desde cuándo te pasa?"], selfCheck: "Una pregunta, sin enlaces, 2 burbujas." };
    expect(WriterOutputSchema.parse(out)).toEqual(out);
    expect(() => WriterOutputSchema.parse({ bubbles: "hola", selfCheck: "" })).toThrow();
  });

  it("LLM-facing schemas have no numeric/length bounds in JSON Schema", () => {
    for (const schema of [OrchestratorDecisionSchema, WriterOutputSchema]) {
      const json = JSON.stringify(z.toJSONSchema(schema));
      for (const key of ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "minLength", "maxLength", "minItems", "maxItems", "multipleOf", "pattern", "format"]) {
        expect(json, key).not.toContain(`"${key}"`);
      }
    }
  });
});

describe("validateDecisionBounds", () => {
  it("is clean for a valid decision", () => {
    expect(validateDecisionBounds(decision)).toEqual([]);
  });

  it("flags score, intensity and maxBubbles out of range (also in the follow-up brief)", () => {
    const bad: OrchestratorDecision = {
      ...decision,
      scoreBreakdown: [
        { criterionId: "dolor", value: 11, evidence: "x" },
        { criterionId: "urgencia", value: 2.5, evidence: "x" },
      ],
      facts: {
        ...decision.facts,
        pains: [{ ...decision.facts.pains[0], intensity: 0 }],
      },
      brief: { ...brief, maxBubbles: 9 },
      followUp: { afterHours: 22, brief: { ...brief, intent: "follow_up", maxBubbles: 0 } },
    };
    const codes = validateDecisionBounds(bad).map((v) => v.code);
    expect(codes.filter((c) => c === "score_out_of_range")).toHaveLength(2);
    expect(codes).toContain("intensity_out_of_range");
    expect(codes.filter((c) => c === "max_bubbles_out_of_range")).toHaveLength(2);
    expect(validateDecisionBounds(bad).every((v) => v.severity === "hard")).toBe(true);
  });

  it("honours custom limits", () => {
    const d = { ...decision, brief: { ...brief, maxBubbles: 3 } };
    expect(validateDecisionBounds(d, { maxBubblesMax: 2 }).map((v) => v.code)).toEqual(["max_bubbles_out_of_range"]);
  });

  it("validationResult is ok only without hard violations", () => {
    expect(validationResult([{ code: "x", message: "m", severity: "soft" }]).ok).toBe(true);
    expect(validationResult([{ code: "x", message: "m", severity: "hard" }]).ok).toBe(false);
  });
});

describe("ConversationState", () => {
  it("initialConversationState is valid and empty", () => {
    const s = initialConversationState("conv_1", "V2");
    expect(ConversationStateSchema.parse(s)).toEqual(s);
    expect(s).toMatchObject({ conversationId: "conv_1", engine: "V2", phase: "CONEXION_INICIAL", score: null, turns: 0, version: 0, nextAction: null, followUp: null });
    expect(s.name).toEqual({ value: null, status: "unknown" });
    expect(initialConversationState("a", "SHADOW")).not.toBe(initialConversationState("a", "SHADOW"));
  });
});

describe("CrmEvent", () => {
  const event = {
    id: "3f1b8c5e-7a52-4b8e-9d3a-2c6f4f7a1e10",
    type: "lead.phase_changed",
    occurredAt: "2026-12-09T10:00:00.000Z",
    client: "yeimy",
    account: "yeimy.gonzalez",
    lead: { participantId: "17841400000000", username: "carmen_54", phase: "CUALIFICACION", score: 6.5, categories: { interes: "alto" } },
    previous: { phase: "DESCUBRIMIENTO", score: 4 },
  };

  it("parses a valid event", () => {
    expect(CrmEventSchema.parse(event)).toEqual(event);
  });

  it("rejects unknown keys at every level (no pains, summaries or text)", () => {
    expect(() => CrmEventSchema.parse({ ...event, lead: { ...event.lead, pains: [{ id: "x" }] } })).toThrow();
    expect(() => CrmEventSchema.parse({ ...event, rollingSummary: "..." })).toThrow();
    expect(() => CrmEventSchema.parse({ ...event, previous: { ...event.previous, pains: [] } })).toThrow();
    expect(() => CrmEventSchema.parse({ ...event, type: "lead.deleted" })).toThrow();
  });
});

describe("harness schemas", () => {
  it("patch builders accept arrays and patch objects, reject stray keys", () => {
    const strs = listPatch(z.string());
    expect(strs.parse(["a"])).toEqual(["a"]);
    expect(strs.parse({ $append: ["b"], $remove: ["a"] })).toEqual({ $append: ["b"], $remove: ["a"] });
    expect(() => strs.parse({ $push: ["b"] })).toThrow();

    const keyed = keyedListPatch(z.object({ id: z.string(), label: z.string(), n: z.number() }));
    expect(keyed.parse([{ id: "a", label: "x" }, { id: "b", $remove: true }])).toHaveLength(2);
    expect(() => keyed.parse([{ label: "sin id" }])).toThrow();
  });

  it("parses a client layer with patches and locks", () => {
    const layer = {
      schemaVersion: 1,
      meta: { name: "yeimy", description: "Cliente Yeimy", updatedAt: "2026-12-09" },
      extends: "global",
      packs: ["health-coaching"],
      client: { key: "yeimy", accounts: ["yeimy.gonzalez"], locale: "es-ES", timeZone: "Europe/Madrid" },
      runtime: { engine: "SHADOW", dryRun: true, typing: { charsPerSecond: 9 }, businessHours: null },
      phases: [{ id: "AGENDAR", goal: "Cerrar la llamada" }, { id: "NURTURE", $remove: true }],
      scoring: { bookingThreshold: 6, criteria: [{ id: "dolor", weight: 2 }] },
      offers: [{ id: "integra", name: "Integra", summary: "Programa de 3 meses", fit: ["+40"], notFit: [], booking: { linkPlaceholder: "ENLACE_INTEGRA", calendar: "calendly" } }],
      links: { ENLACE_INTEGRA: "https://calendly.com/x/integra" },
      writer: { maxQuestions: 1, emojis: { allowed: { $append: ["🌿"] } }, bannedPhrases: { $append: ["estimada"], $remove: ["hola"] }, bannedPatterns: ["\\bsanar\\b"] },
      rules: { never: { $append: ["Prometer curas"] }, handoff: [{ id: "crisis", when: "Habla de hacerse daño", message: null, urgent: true }], objections: [{ id: "precio", trigger: "Es caro", response: "Valor antes que precio" }] },
      crm: { enabled: true, events: ["lead.created"], fieldPolicy: { allow: { $append: ["phase"] }, deny: ["pains"] } },
      texts: { voice: "# Voz\nCercana." },
      locks: ["safety", "writer.maxQuestions:max"],
    };
    expect(HarnessLayerSchema.parse(layer)).toBeTruthy();
    // typos fail loudly
    expect(() => HarnessLayerSchema.parse({ ...layer, writter: {} })).toThrow();
    expect(() => HarnessLayerSchema.parse({ ...layer, runtime: { engine: "TURBO" } })).toThrow();
    // an empty layer is valid
    expect(HarnessLayerSchema.parse({})).toEqual({});
  });

  it("parses an effective harness (no patches, everything present)", () => {
    const effective = {
      schemaVersion: 1,
      meta: { name: "yeimy", description: "Cliente Yeimy", updatedAt: "2026-12-09" },
      packs: [],
      client: { key: "yeimy", accounts: ["yeimy.gonzalez"], ownerName: "Yeimy", contactLabel: "Yeimy y su equipo", locale: "es-ES", timeZone: "Europe/Madrid" },
      runtime: {
        engine: "V2",
        dryRun: false,
        takeNewConversations: true,
        templatePhrase: null,
        debounceMs: 20000,
        typing: { charsPerSecond: 8, minMs: 1500, maxMs: 9000, jitter: 0.25 },
        businessHours: { tz: "Europe/Madrid", days: [1, 2, 3, 4, 5], from: "09:00", to: "21:00", outside: "delay" },
        firstReplyJitterMs: { min: 5000, max: 60000 },
        historyWindow: 30,
        followUps: { max: 2, minHours: 20, maxHours: 22 },
        canaryNewConversations: false,
      },
      models: {
        orchestrator: { model: "claude-sonnet-5-5", effort: "medium", maxTokens: 4000 },
        writer: { model: "claude-opus-5-5", effort: "low", maxTokens: 1500 },
        judge: { model: "claude-sonnet-5-5", effort: "low", maxTokens: 1000 },
        pricing: { "claude-sonnet-5-5": { inputPerMTok: 3, outputPerMTok: 15 } },
      },
      cache: { ttl: "1h" },
      phases: [{ id: "CONEXION_INICIAL", label: "Conexión", goal: "Romper el hielo", exitCriteria: ["Ha contestado"], allowedActions: ["REPLY", "NO_REPLY"], enabled: true }],
      scoring: { criteria: [{ id: "dolor", label: "Dolor", description: "Cuánto le duele", weight: 2 }], bookingThreshold: 6, minPainsBeforeBooking: 1, minDesiresBeforeBooking: 1, minLeadRepliesBeforeBooking: 5, inboundBookingRequest: "allow_after_one_pain" },
      offers: [],
      links: {},
      resources: {},
      writer: { maxBubbles: 3, maxWordsPerBubble: 40, maxWordsPerTurn: 90, maxQuestions: 1, emojis: { policy: "whitelist", allowed: ["🌿"] }, bannedPhrases: [], bannedPatterns: [], greetingGapHours: 12, questionWithLink: null },
      rules: { never: [], handoff: [], close: [], objections: [] },
      safety: { crisisLines: { "es-ES": "024" }, minorText: {}, aiDisclosure: {}, crisisKeywords: {}, minorKeywords: {} },
      texts: { orchestrator: "", writer: "", safety: "", playbook: "", voice: "", knowledge: "", examples: [] },
      crm: { enabled: false, provider: "webhook", url: null, secretEnv: null, airtable: null, categoryHints: {}, events: [], fieldPolicy: { allow: [], categories: {}, deny: [] } },
      locks: [],
      hash: "a".repeat(64),
      sources: [{ layer: "global", name: "global", version: null, hash: "b".repeat(64) }],
    };
    expect(EffectiveHarnessSchema.parse(effective)).toEqual(effective);
    // a patch object where a plain list is required must fail
    expect(() => EffectiveHarnessSchema.parse({ ...effective, writer: { ...effective.writer, bannedPhrases: { $append: ["x"] } } })).toThrow();
    // a missing required section must fail
    const { crm: _crm, ...incomplete } = effective;
    void _crm;
    expect(() => EffectiveHarnessSchema.parse(incomplete)).toThrow();
  });
});
