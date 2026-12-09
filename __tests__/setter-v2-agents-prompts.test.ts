import { OrchestratorDecisionDtoSchema, decisionToDto } from "@/lib/setter/agents/orchestrator/decision-dto";
import { describe, expect, it } from "vitest";
import { createFakeLlm } from "@/lib/setter/adapters/fake/llm";
import { buildOrchestratorSystem, buildOrchestratorUserTurn, type OrchestratorInput } from "@/lib/setter/agents/orchestrator/prompt";
import { orchestratorSpecialist } from "@/lib/setter/agents/orchestrator/run";
import {
  DEFAULT_WRITER_ID,
  getSpecialist,
  hasSpecialist,
  registerSpecialist,
} from "@/lib/setter/agents/registry";
import type { Specialist, SpecialistCtx, WriterInput } from "@/lib/setter/agents/types";
import { buildWriterSystem, buildWriterUserTurn } from "@/lib/setter/agents/writer/prompt";
import { buildRepairUserTurn, repairWriterOutput } from "@/lib/setter/agents/writer/repair";
import { dmWriterSpecialist } from "@/lib/setter/agents/writer/run";
import {
  initialConversationState,
  OrchestratorDecisionSchema,
  type OrchestratorDecision,
  type Violation,
  type WriterBrief,
  type WriterOutput,
} from "@/lib/setter/core/types";
import type { EffectiveHarness } from "@/lib/setter/harness/schema";
import type { ThreadMessage } from "@/lib/setter/thread";
import { makeTestHarness, TEST_HARNESS } from "./fixtures/setter-v2-harness";

// ─── Fixtures ────────────────────────────────────────────────────────────────

const NOW = new Date("2026-12-08T15:30:00Z"); // martes 08/12 16:30 en Madrid

function msg(i: number, direction: "incoming" | "outgoing", text: string, minutesAgo = 60 - i): ThreadMessage {
  return { id: `m${i}`, direction, text, createdAt: new Date(NOW.getTime() - minutesAgo * 60_000), sentVia: null, hasAttachments: false };
}

function thread(n: number, prefix = "mensaje"): ThreadMessage[] {
  return Array.from({ length: n }, (_, i) => msg(i, i % 2 === 0 ? "incoming" : "outgoing", `${prefix} ${i}`));
}

const BRIEF: WriterBrief = {
  intent: "reply",
  goal: "Que se sienta escuchada",
  acknowledge: "Lleva meses con hinchazón",
  keyPoints: ["Reflejar la hinchazón"],
  question: "Desde cuándo le pasa",
  facts: ["Se llama Marta"],
  links: [],
  slots: [],
  nameAction: "none",
  addressAs: "Marta",
  greeting: "none",
  tone: "cercano y tranquilo",
  maxBubbles: 2,
  mustAvoid: ["no nombrar precios"],
};

function decision(overrides: Partial<OrchestratorDecision> = {}): OrchestratorDecision {
  return {
    phase: "DESCUBRIMIENTO",
    phaseReason: "Cuenta su situación",
    scoreBreakdown: [],
    facts: { pains: [], desires: [], objections: [] },
    offerFit: { offerId: null, status: "undecided", reason: "" },
    commitment: "not_asked",
    name: { candidate: null, status: "unknown" },
    sensitiveFlags: [],
    nextAction: "REPLY",
    specialist: null,
    brief: BRIEF,
    booking: null,
    followUp: null,
    ownerNotice: null,
    reason: "Seguir descubriendo",
    rollingSummary: "Resumen previo",
    ...overrides,
  };
}

function orchestratorInput(overrides: Partial<OrchestratorInput> = {}): OrchestratorInput {
  return {
    state: { ...initialConversationState("conv-1", "V2"), rollingSummary: "Resumen secreto del estado", turns: 3 },
    thread: thread(6),
    origin: "Respondió a una historia sobre digestión",
    now: NOW,
    participantUsername: "marta_ruiz",
    ...overrides,
  };
}

/** Same global layer, different client layer. */
function otherClient(): EffectiveHarness {
  return makeTestHarness({
    client: { ...TEST_HARNESS.client, key: "otra", ownerName: "Yeimy", contactLabel: "Chica", timeZone: "America/Lima" },
    offers: [{ ...TEST_HARNESS.offers[0], id: "mentoria", name: "Mentoría", booking: { linkPlaceholder: "ENLACE_MENTORIA", calendar: "none" } }],
    links: { ENLACE_MENTORIA: "https://cal.example.org/yeimy/mentoria" },
    texts: { ...TEST_HARNESS.texts, playbook: "Otro playbook", knowledge: "Otro conocimiento", voice: "Otra voz", examples: ["Otro ejemplo"] },
  });
}

function allUrls(h: EffectiveHarness): string[] {
  return Object.values(h.links);
}

const H = makeTestHarness();

// ─── Orchestrator prompt ─────────────────────────────────────────────────────

describe("buildOrchestratorSystem", () => {
  it("has exactly 3 blocks with lessons and 2 without; all cached with the harness TTL", () => {
    const three = buildOrchestratorSystem(H, "Lección: no hagas dos preguntas");
    expect(three).toHaveLength(3);
    expect(three.every((b) => b.cache === "1h")).toBe(true);
    expect(three[2].text).toContain("Lección: no hagas dos preguntas");
    expect(buildOrchestratorSystem(H, null)).toHaveLength(2);
    expect(buildOrchestratorSystem(H, "   ")).toHaveLength(2);
    expect(buildOrchestratorSystem(makeTestHarness({ cache: { ttl: "5m" } }), null).every((b) => b.cache === "5m")).toBe(true);
  });

  it("B1 = orchestrator text + safety + output contract", () => {
    const [b1] = buildOrchestratorSystem(H, null);
    expect(b1.text.startsWith("Eres el orquestador del setter.")).toBe(true);
    expect(b1.text).toContain("Reglas de seguridad.");
    expect(b1.text.indexOf("Reglas de seguridad.")).toBeLessThan(b1.text.indexOf("## Los campos de la decisión"));
    for (const field of ["phase", "scoreBreakdown", "facts", "offerFit", "commitment", "nextAction", "brief", "rollingSummary"]) {
      expect(b1.text).toContain(`- ${field}:`);
    }
    expect(b1.text).toContain("entero de 0 a 10");
    expect(b1.text).toContain("reutiliza su id");
    expect(b1.text).toContain("UNA pregunta");
    expect(b1.text).toContain("no es lo mismo que puntuarlo con 0");
  });

  it("B1 is byte-identical for harnesses that differ only in the client layer", () => {
    const a = buildOrchestratorSystem(H, null)[0].text;
    const b = buildOrchestratorSystem(otherClient(), "lecciones distintas")[0].text;
    expect(b).toBe(a);
  });

  it("B2 renders the client config in Spanish: phases, rubric, offers, rules, links", () => {
    const b2 = buildOrchestratorSystem(H, null)[1].text;
    expect(b2).toContain("## Fases");
    expect(b2).toContain("CONEXION_INICIAL (Conexión)");
    expect(b2).toContain("Para pasar a la siguiente: Ha contado algo suyo.");
    expect(b2).toContain("## Rúbrica de puntuación");
    expect(b2).toContain("pain_intensity (Dolor, peso 1)");
    expect(b2).toContain("Agendar solo si la puntuación supera 5");
    expect(b2).toContain("## Ofertas");
    expect(b2).toContain("integra — Integra");
    expect(b2).toContain("Para quién es:");
    expect(b2).toContain("- Problemas digestivos de meses");
    expect(b2).toContain("Para quién no es:");
    expect(b2).toContain("- TCA activo");
    expect(b2).toContain("Nunca:");
    expect(b2).toContain("- Dar precios por DM");
    expect(b2).toContain("crisis (urgente) — Habla de hacerse daño o de no querer vivir");
    expect(b2).toContain("Cerrar la conversación (CLOSE) cuando:");
    expect(b2).toContain("time — si dice algo como «No tengo tiempo»");
    expect(b2).toContain("## Enlaces disponibles");
    expect(b2).toContain("- ENLACE_INTEGRA (llamada de Integra)");
    expect(b2).toContain("- ENLACE_ACTIVA");
  });

  it("B2 puts the playbook before the knowledge section", () => {
    const b2 = buildOrchestratorSystem(H, null)[1].text;
    const play = b2.indexOf("Cómo lleva Nahum la conversación.");
    const know = b2.indexOf("## Conocimiento del negocio");
    expect(play).toBeGreaterThan(-1);
    expect(know).toBeGreaterThan(play);
    expect(b2.indexOf("Estado de la agenda: plazas abiertas.")).toBeGreaterThan(know);
  });

  it("B2 changes with the client layer and marks disabled phases", () => {
    const phases = TEST_HARNESS.phases.map((p) => (p.id === "NURTURE" ? { ...p, enabled: false } : p));
    const b2 = buildOrchestratorSystem(makeTestHarness({ phases }), null)[1].text;
    expect(b2).toContain("Fases desactivadas en esta cuenta (no las uses): NURTURE.");
    expect(b2).not.toContain("- NURTURE (");
    expect(buildOrchestratorSystem(otherClient(), null)[1].text).not.toBe(buildOrchestratorSystem(H, null)[1].text);
  });

  it("never shows a URL from harness.links, even if a text pasted one", () => {
    const h = makeTestHarness({ texts: { ...TEST_HARNESS.texts, playbook: "Agenda aquí: https://calendly.com/test/integra" } });
    const joined = buildOrchestratorSystem(h, "Lección con https://calendar.app.google/test").map((b) => b.text).join("\n");
    for (const url of allUrls(h)) expect(joined).not.toContain(url);
    expect(joined).toContain("[ENLACE_INTEGRA]");
    expect(joined).not.toMatch(/https?:\/\//);
  });

  it("holds no dynamic content", () => {
    const system = buildOrchestratorSystem(H, null).map((b) => b.text).join("\n");
    const input = orchestratorInput();
    expect(system).not.toContain(input.state.rollingSummary);
    expect(system).not.toContain("marta_ruiz");
    expect(system).not.toContain("Ahora:");
    expect(system).not.toContain("mensaje 3");
  });
});

describe("buildOrchestratorUserTurn", () => {
  it("carries state, origin, local time, username and transcript", () => {
    const text = buildOrchestratorUserTurn(orchestratorInput(), H);
    expect(text).toContain("Cómo empezó la conversación: Respondió a una historia sobre digestión.");
    expect(text).toContain("Ahora: martes 08/12 16:30 (Europe/Madrid)");
    expect(text).toContain("@marta_ruiz");
    expect(text).toContain("Resumen secreto del estado");
    expect(text).toContain('"phase":"CONEXION_INICIAL"');
    expect(text).toContain('"turns":3');
    expect(text).toContain("Persona (hace 1 h): mensaje 0");
    expect(text).toContain("Nahum (hace 59 min): mensaje 1");
    expect(text).toContain("Devuelve solo el JSON de la decisión");
  });

  it("uses the client's time zone", () => {
    const text = buildOrchestratorUserTurn(orchestratorInput(), otherClient());
    expect(text).toContain("Ahora: martes 08/12 10:30 (America/Lima)");
  });

  it("falls back gracefully when origin and username are unknown", () => {
    const text = buildOrchestratorUserTurn(orchestratorInput({ origin: null, participantUsername: null }), H);
    expect(text).toContain("no consta");
    expect(text).toContain("Usuario de Instagram de la persona: desconocido");
  });

  it("keeps only the last runtime.historyWindow messages", () => {
    const h = makeTestHarness({ runtime: { ...TEST_HARNESS.runtime, historyWindow: 3 } });
    const text = buildOrchestratorUserTurn(orchestratorInput({ thread: thread(10) }), h);
    expect(text).toContain("mensaje 9");
    expect(text).toContain("mensaje 7");
    expect(text).not.toContain("mensaje 6");
  });

  it("hides real URLs sent earlier in the thread", () => {
    const t = [...thread(2), msg(2, "outgoing", "Reserva aquí https://calendly.com/test/integra cuando quieras")];
    const text = buildOrchestratorUserTurn(orchestratorInput({ thread: t }), H);
    expect(text).not.toContain("calendly.com");
    expect(text).toContain("[ENLACE_INTEGRA]");
  });

  it("tells the model about the greeting gap", () => {
    const text = buildOrchestratorUserTurn(orchestratorInput(), H);
    expect(text).toContain("más de 12 h de silencio");
    expect(buildOrchestratorUserTurn(orchestratorInput({ thread: [] }), H)).toContain("todavía no ha escrito");
  });
});

describe("orchestratorSpecialist", () => {
  it("calls the LLM with the orchestrator model, schema and agent name", async () => {
    const llm = createFakeLlm(() => decisionToDto(decision()));
    const ctx: SpecialistCtx = { harness: H, llm, lessons: "Lección X", accountKey: "test.client" };
    const res = await orchestratorSpecialist.run(orchestratorInput(), ctx);
    expect(res.output.phase).toBe("DESCUBRIMIENTO");
    expect(res.usage).toHaveLength(1);
    expect(res.usage[0].agent).toBe("orchestrator");
    const req = llm.calls[0];
    expect(req.agent).toBe("orchestrator");
    expect(req.model).toBe("claude-opus-5-5");
    expect(req.effort).toBe("medium");
    expect(req.maxTokens).toBe(8000);
    expect(req.schema).toBe(OrchestratorDecisionDtoSchema);
    expect(res.output).toEqual(OrchestratorDecisionSchema.parse(res.output));
    expect(req.system).toHaveLength(3);
    expect(req.messages).toHaveLength(1);
    expect(req.messages[0].role).toBe("user");
    expect(orchestratorSpecialist.id).toBe("orchestrator");
    expect(orchestratorSpecialist.agent).toBe("orchestrator");
  });
});

// ─── Writer prompt ───────────────────────────────────────────────────────────

describe("buildWriterSystem", () => {
  it("has 3 blocks with lessons and 2 without", () => {
    expect(buildWriterSystem(H, "Lección: menos signos de exclamación")).toHaveLength(3);
    expect(buildWriterSystem(H, null)).toHaveLength(2);
    expect(buildWriterSystem(H, "").every((b) => b.cache === "1h")).toBe(true);
  });

  it("B1 is texts.writer + contract, identical across client layers", () => {
    const a = buildWriterSystem(H, null)[0].text;
    expect(a.startsWith("Eres el redactor de DMs.")).toBe(true);
    expect(a).toContain("bubbles");
    expect(a).toContain("[ENLACE_AGENDA]");
    expect(buildWriterSystem(otherClient(), "x")[0].text).toBe(a);
  });

  it("B2 has identity, voice, examples and constraints in plain Spanish", () => {
    const b2 = buildWriterSystem(H, null)[1].text;
    expect(b2).toContain("Escribes como Nahum");
    expect(b2).toContain("«Persona»");
    expect(b2).toContain("## Así escribe Nahum");
    expect(b2).toContain("Escribe rápido, con !!! y sin ¿.");
    expect(b2).toContain("## Ejemplos reales");
    expect(b2).toContain("Muy buenas !!! Has podido revisar mi mensaje? 🙌🏻");
    expect(b2).toContain("Máximo 3 mensajes (burbujas) por respuesta, de unas 35 palabras cada uno como mucho, y unas 70 palabras en total.");
    expect(b2).toContain("Una sola pregunta como mucho.");
    expect(b2).toContain("🙌🏻 💪🏻 😄 👉🏻 🔥");
    expect(b2).toContain("«excelente pregunta»");
    expect(b2).toContain("«sin prisa»");
    expect(b2).toContain("transforma(r)? tu vida");
  });

  it("adapts the constraint wording to the harness", () => {
    const h = makeTestHarness({
      writer: { ...TEST_HARNESS.writer, maxQuestions: 0, emojis: { policy: "none", allowed: [] }, bannedPhrases: [], bannedPatterns: [] },
    });
    const b2 = buildWriterSystem(h, null)[1].text;
    expect(b2).toContain("No hagas ninguna pregunta.");
    expect(b2).toContain("No uses emojis.");
    expect(b2).not.toContain("Nunca escribas estas frases");
    const two = makeTestHarness({ writer: { ...TEST_HARNESS.writer, maxQuestions: 2, emojis: { policy: "any", allowed: [] } } });
    expect(buildWriterSystem(two, null)[1].text).toContain("Como mucho 2 preguntas.");
    expect(buildWriterSystem(two, null)[1].text).toContain("Puedes usar emojis");
  });

  it("never gets the knowledge base nor the playbook, nor any URL", () => {
    const h = makeTestHarness({ texts: { ...TEST_HARNESS.texts, voice: "Manda siempre https://calendly.com/test/integra" } });
    const joined = buildWriterSystem(h, null).map((b) => b.text).join("\n");
    expect(joined).not.toContain("Estado de la agenda");
    expect(joined).not.toContain("Cómo lleva Nahum la conversación.");
    for (const url of allUrls(h)) expect(joined).not.toContain(url);
    expect(joined).toContain("[ENLACE_INTEGRA]");
  });
});

describe("buildWriterUserTurn", () => {
  const input = (recent: ThreadMessage[]): WriterInput => ({ brief: BRIEF, recent, ownerName: "Nahum" });

  it("contains the brief JSON, the transcript and the reminder", () => {
    const text = buildWriterUserTurn(input(thread(4)), H, NOW);
    expect(text).toContain('"goal": "Que se sienta escuchada"');
    expect(text).toContain('"addressAs": "Marta"');
    expect(text).toContain("Persona (hace 1 h): mensaje 0");
    expect(text).toContain("Nahum (hace 59 min): mensaje 1");
    expect(text).toContain("Devuelve solo el JSON");
    expect(text).toContain('"bubbles"');
  });

  it("shows only the last 10 messages", () => {
    const text = buildWriterUserTurn(input(thread(15)), H, NOW);
    expect(text).toContain("mensaje 14");
    expect(text).toContain("mensaje 5");
    expect(text).not.toContain("mensaje 4");
  });

  it("hides URLs in the transcript", () => {
    const t = [msg(0, "outgoing", "Mira https://calendar.app.google/test")];
    const text = buildWriterUserTurn(input(t), H, NOW);
    expect(text).not.toContain("calendar.app.google");
    expect(text).toContain("[ENLACE_ACTIVA]");
  });
});

describe("dmWriterSpecialist", () => {
  it("calls the LLM with the writer model, schema and agent name", async () => {
    const out: WriterOutput = { bubbles: ["Hola Marta", "Cuéntame"], selfCheck: "ok" };
    const llm = createFakeLlm(() => out);
    const ctx: SpecialistCtx = { harness: H, llm, lessons: null, accountKey: "test.client" };
    const res = await dmWriterSpecialist.run({ brief: BRIEF, recent: thread(3), ownerName: "Nahum" }, ctx);
    expect(res.output).toEqual(out);
    expect(res.usage[0].agent).toBe("writer");
    const req = llm.calls[0];
    expect(req.agent).toBe("writer");
    expect(req.model).toBe("claude-sonnet-5-5");
    expect(req.maxTokens).toBe(4000);
    expect(req.system).toHaveLength(2);
    expect(dmWriterSpecialist.agent).toBe("writer");
  });
});

// ─── Repair ──────────────────────────────────────────────────────────────────

describe("repairWriterOutput", () => {
  const violations: Violation[] = [
    { code: "too_many_questions", message: "Hay 2 preguntas y el máximo es 1.", severity: "hard", bubbleIndex: 1 },
    { code: "long_bubble", message: "La burbuja es larga.", severity: "soft" },
  ];
  const previous: WriterOutput = { bubbles: ["Hola, qué tal?", "Y cómo duermes? Y cómo comes?"], selfCheck: "ok" };
  const input: WriterInput = { brief: BRIEF, recent: thread(3), ownerName: "Nahum" };

  it("makes one extra call with the same system blocks as the writer", async () => {
    const llm = createFakeLlm(() => ({ bubbles: ["Hola, qué tal"], selfCheck: "corregido" }));
    const ctx: SpecialistCtx = { harness: H, llm, lessons: "Lección Y", accountKey: "test.client" };
    const res = await repairWriterOutput(input, previous, violations, ctx);
    expect(res.output.bubbles).toEqual(["Hola, qué tal"]);
    expect(res.usage).toHaveLength(1);
    expect(res.usage[0].agent).toBe("repair");
    expect(llm.calls).toHaveLength(1);
    expect(llm.calls[0].agent).toBe("repair");
    expect(llm.calls[0].model).toBe("claude-sonnet-5-5");
    expect(llm.calls[0].system).toEqual(buildWriterSystem(H, "Lección Y"));
  });

  it("asks for a corrected version listing brief, previous bubbles and violations in Spanish", () => {
    const text = buildRepairUserTurn(input, previous, violations, H, NOW);
    expect(text).toContain('"goal": "Que se sienta escuchada"');
    expect(text).toContain("1. Hola, qué tal?");
    expect(text).toContain("2. Y cómo duermes? Y cómo comes?");
    expect(text).toContain("- [obligatorio corregir] Hay 2 preguntas y el máximo es 1. (burbuja 2)");
    expect(text).toContain("- [mejor corregir] La burbuja es larga.");
    expect(text).toContain("mantén el significado");
    expect(text).toContain("Devuelve solo el JSON");
  });
});

// ─── Registry ────────────────────────────────────────────────────────────────

describe("registry", () => {
  it("registers dm_writer by default, with followup_writer as an alias of the same writer", () => {
    expect(DEFAULT_WRITER_ID).toBe("dm_writer");
    expect(getSpecialist(DEFAULT_WRITER_ID)).toBe(dmWriterSpecialist);
    expect(getSpecialist("followup_writer")).toBe(dmWriterSpecialist);
    expect(hasSpecialist("dm_writer")).toBe(true);
  });

  it("throws on an unknown id", () => {
    expect(() => getSpecialist("no_existe")).toThrow(/no_existe/);
    expect(hasSpecialist("no_existe")).toBe(false);
  });

  it("registers custom specialists and aliases", async () => {
    const custom: Specialist<string, string> = {
      id: "custom_test_specialist",
      agent: "writer",
      async run(input) {
        return { output: input.toUpperCase(), usage: [] };
      },
    };
    registerSpecialist(custom, ["custom_alias"]);
    const found = getSpecialist<string, string>("custom_alias");
    expect(found).toBe(custom);
    const res = await found.run("hola", { harness: H, llm: createFakeLlm(() => ({})), lessons: null, accountKey: "x" });
    expect(res.output).toBe("HOLA");
  });
});
