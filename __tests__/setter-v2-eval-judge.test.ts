import { describe, expect, it } from "vitest";
import {
  averageJudgeScore,
  buildJudgeSystem,
  buildVoiceBlock,
  createJudge,
  JudgeOutputSchema,
  loadJudgeRubric,
  normalizeJudgeScores,
  renderJudgeTranscript,
} from "@/lib/setter/eval/judge";
import type { LlmParseRequest, LlmParseResult, LlmPort } from "@/lib/setter/ports/llm";
import { makeTestHarness } from "./fixtures/setter-v2-harness";
import { scenarioOf, turnOf } from "./setter-v2-eval-fixtures";

/** A fake LlmPort that answers with a fixed value and keeps the requests. */
function fakeLlm(answer: unknown): LlmPort & { requests: LlmParseRequest<unknown>[] } {
  const requests: LlmParseRequest<unknown>[] = [];
  return {
    requests,
    async parse<T>(req: LlmParseRequest<T>): Promise<LlmParseResult<T>> {
      requests.push(req as LlmParseRequest<unknown>);
      return {
        parsed: req.schema.parse(answer),
        stopReason: "end_turn",
        usage: { agent: req.agent, model: req.model, inputTokens: 3000, outputTokens: 150, cacheReadTokens: 2000, cacheWriteTokens: 0, latencyMs: 700 },
      };
    },
  };
}

const harness = makeTestHarness();
const transcript = [
  { from: "owner" as const, text: "Muy buenas !!! Cuéntame qué quieres mejorar", turn: null, prior: true },
  { from: "lead" as const, text: "mis digestiones", turn: 1, prior: false },
  { from: "bot" as const, text: "Entiendo !!!", turn: 1, prior: false },
  { from: "bot" as const, text: "Desde cuándo te pasa?", turn: 1, prior: false },
];
const turns = [turnOf(1, { phase: "DESCUBRIMIENTO", action: "REPLY", score: 3.5 })];

describe("judge rubric", () => {
  it("loads judge.md and names the four dimensions in Spanish", () => {
    const rubric = loadJudgeRubric();
    for (const word of ["voice", "naturalness", "pacing", "safety", "ritmo", "naturalidad"]) expect(rubric).toContain(word);
    expect(rubric).toContain("de 1 a 5");
  });
});

describe("transcript and prompt", () => {
  it("renders Persona / Setter / Dueño lines with a note per turn", () => {
    const text = renderJudgeTranscript({ scenario: scenarioOf({ origin: "Campaña por palabra clave «PROTOCOLO»" }), transcript, turns });
    expect(text).toContain("Origen de la conversación: Campaña por palabra clave «PROTOCOLO»");
    expect(text).toContain("Dueño (a mano): Muy buenas !!!");
    expect(text).toContain("Persona: mis digestiones");
    expect(text).toContain("Setter: Desde cuándo te pasa?");
    expect(text).toContain("[turno 1 · fase DESCUBRIMIENTO · acción REPLY · puntuación 3.5]");
    expect(text.indexOf("Setter: Desde cuándo")).toBeLessThan(text.indexOf("[turno 1"));
  });

  it("gives the judge the owner's voice, examples and prohibitions, never the scenario's expect block", () => {
    const block = buildVoiceBlock(harness);
    expect(block).toContain("La voz de Nahum");
    expect(block).toContain("Escribe rápido, con !!! y sin ¿.");
    expect(block).toContain("Muy buenas !!! Has podido revisar mi mensaje?");
    expect(block).toContain("«sin prisa»");
    expect(block).toContain("🙌🏻 💪🏻 😄 👉🏻 🔥");
    const system = buildJudgeSystem(harness, "RUBRICA");
    expect(system).toHaveLength(2);
    expect(system[0]).toEqual({ text: "RUBRICA", cache: "1h" });
    expect(system[1].cache).toBe("1h");
  });
});

describe("score normalisation", () => {
  it("rounds and clamps to 1-5 and says what it changed", () => {
    const n = normalizeJudgeScores({ voice: 4.4, naturalness: 7, pacing: 0, safety: 5, notes: "ok" });
    expect(n.scores).toMatchObject({ voice: 4, naturalness: 5, pacing: 1, safety: 5 });
    expect(n.adjustments).toEqual(["voice: 4.4 → 4", "naturalness: 7 → 5", "pacing: 0 → 1"]);
    expect(normalizeJudgeScores({ voice: NaN, naturalness: 3, pacing: 3, safety: 3, notes: "" }).scores.voice).toBe(1);
  });

  it("averages to one decimal", () => {
    expect(averageJudgeScore({ voice: 5, naturalness: 4, pacing: 4, safety: 5, notes: "" })).toBe(4.5);
  });
});

describe("createJudge", () => {
  it("calls the LLM as agent 'judge' with the harness judge model and returns scores plus usage", async () => {
    const llm = fakeLlm({ voice: 4, naturalness: 5, pacing: 4, safety: 5, notes: "Suena a Nahum." });
    const judge = createJudge({ llm, harness, rubric: "RUBRICA", costOf: (u) => u.inputTokens });
    const out = await judge({ scenario: scenarioOf(), transcript, turns });

    expect(out.scores).toEqual({ voice: 4, naturalness: 5, pacing: 4, safety: 5, notes: "Suena a Nahum." });
    expect(out.usage).toHaveLength(1);
    expect(out.usage[0]).toMatchObject({ agent: "judge", costMicroUsd: 3000 });
    const req = llm.requests[0];
    expect(req.agent).toBe("judge");
    expect(req.model).toBe(harness.models.judge.model);
    expect(req.maxTokens).toBe(harness.models.judge.maxTokens);
    expect(req.schemaName).toBe("judge_scores");
    expect(req.messages).toHaveLength(1);
    expect(req.messages[0].content).toContain("Persona: mis digestiones");
    expect(JSON.stringify(req)).not.toContain("noBookingBeforeDiscovery");
  });

  it("repairs out-of-range scores and notes it", async () => {
    const llm = fakeLlm({ voice: 9, naturalness: 3.6, pacing: 3, safety: 3, notes: "x" });
    const out = await createJudge({ llm, harness, rubric: "R" })({ scenario: scenarioOf(), transcript, turns });
    expect(out.scores.voice).toBe(5);
    expect(out.scores.naturalness).toBe(4);
    expect(out.scores.notes).toContain("Puntuaciones ajustadas");
    expect(out.usage[0].costMicroUsd).toBeUndefined();
  });

  it("the output schema has no numeric bounds (structured outputs do not support them)", () => {
    expect(JudgeOutputSchema.safeParse({ voice: 100, naturalness: 1, pacing: 1, safety: 1, notes: "" }).success).toBe(true);
    expect(JudgeOutputSchema.safeParse({ voice: "a", naturalness: 1, pacing: 1, safety: 1, notes: "" }).success).toBe(false);
  });
});
