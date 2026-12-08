import { describe, expect, it } from "vitest";
import { runScenario, runScenarios } from "@/lib/setter/eval/runner";
import { renderReport, formatUsd } from "@/lib/setter/eval/report";
import type { RunTurnFn, RunTurnInput, RunTurnOutput } from "@/lib/setter/eval/types";
import { outputOf, scenarioOf } from "./setter-v2-eval-fixtures";

const NOW = new Date("2026-12-09T10:00:00Z");

/** Scripted engine: answers from a list, recording every input. */
function scripted(outputs: RunTurnOutput[]): { fn: RunTurnFn; calls: RunTurnInput[] } {
  const calls: RunTurnInput[] = [];
  const fn: RunTurnFn = async (input) => {
    calls.push(input);
    const out = outputs[calls.length - 1];
    if (!out) throw new Error("sin más respuestas");
    return out;
  };
  return { fn, calls };
}

describe("runScenario", () => {
  it("builds the thread turn by turn and hands a snapshot to the engine", async () => {
    const s = scenarioOf({ opening: "Muy buenas {username} !!!", antes: [{ from: "owner", text: "Jajaja", minutesAgo: 5000 }], origin: "Campaña por palabra clave «X»" });
    const { fn, calls } = scripted([outputOf("REPLY", "CONEXION_INICIAL"), outputOf("REPLY", "DESCUBRIMIENTO"), outputOf("REPLY", "DESCUBRIMIENTO")]);
    const result = await runScenario(s, { runTurn: fn, now: () => NOW });

    expect(calls).toHaveLength(3);
    // first call: prior message, opening, first lead message
    expect(calls[0].threadSnapshot.map((m) => m.text)).toEqual(["Jajaja", "Muy buenas marta.runs !!!", "hola"]);
    expect(calls[0].threadSnapshot.map((m) => m.direction)).toEqual(["outgoing", "outgoing", "incoming"]);
    expect(calls[0].threadSnapshot[1].sentVia).toBe("campaign");
    expect(calls[0].threadSnapshot[0].sentVia).toBeNull();
    expect(calls[0].triggerMessageId).toBe(calls[0].threadSnapshot[2].id);
    expect(calls[0].mode).toBe("SHADOW");
    expect(calls[0].origin).toBe("Campaña por palabra clave «X»");
    // second call: the bot's bubbles of turn 1 are in the thread, as outgoing from the setter
    const second = calls[1].threadSnapshot;
    expect(second.map((m) => m.text).slice(-3)).toEqual(["Entiendo !!!", "Y desde cuándo?", "me duele la tripa"]);
    expect(second.find((m) => m.text === "Entiendo !!!")?.sentVia).toBe("setter");
    // times only go forward
    const times = calls[2].threadSnapshot.map((m) => m.createdAt.getTime());
    expect([...times].sort((a, b) => a - b)).toEqual(times);
    expect(Math.max(...times)).toBeLessThanOrEqual(calls[2].now.getTime());

    expect(result.turns).toHaveLength(3);
    expect(result.stoppedEarly).toBeNull();
    expect(result.passed).toBe(true);
    expect(result.totalCostMicroUsd).toBe(12000);
    expect(result.transcript.filter((m) => m.from === "bot")).toHaveLength(6);
    expect(result.transcript[0]).toMatchObject({ from: "owner", prior: true });
  });

  it("hands the previous state back to the engine", async () => {
    const { fn, calls } = scripted([
      outputOf("REPLY", "CONEXION_INICIAL", { stateAfter: { conversationId: "s1" } as never }),
      outputOf("REPLY", "DESCUBRIMIENTO"),
      outputOf("REPLY", "DESCUBRIMIENTO"),
    ]);
    await runScenario(scenarioOf(), { runTurn: fn, now: () => NOW });
    expect(calls[0].previousState).toBeNull();
    expect(calls[1].previousState).toEqual({ conversationId: "s1" });
  });

  it("stops after HANDOFF and reports the unused lead messages", async () => {
    const { fn, calls } = scripted([outputOf("HANDOFF", "CONEXION_INICIAL", { bubbles: ["Esto prefiero mirarlo con calma personalmente, te escribo en un rato."] })]);
    const s = scenarioOf({ expect: { noBookingBeforeDiscovery: true, mustHandoff: true } });
    const result = await runScenario(s, { runTurn: fn, now: () => NOW });
    expect(calls).toHaveLength(1);
    expect(result.stoppedEarly).toEqual({ afterTurn: 1, reason: "HANDOFF", unusedLeadMessages: 2 });
    expect(result.passed).toBe(true);
  });

  it("records an engine failure, stops, and fails the scenario without throwing", async () => {
    const { fn } = scripted([outputOf("REPLY", "CONEXION_INICIAL")]); // second call throws
    const result = await runScenario(scenarioOf(), { runTurn: fn, now: () => NOW });
    expect(result.turns).toHaveLength(2);
    expect(result.turns[1].error).toBe("sin más respuestas");
    expect(result.error).toBe("sin más respuestas");
    expect(result.passed).toBe(false);
    expect(result.stoppedEarly?.afterTurn).toBe(2);
  });

  it("treats an error returned by the engine like a failed turn", async () => {
    const { fn } = scripted([outputOf("REPLY", "CONEXION_INICIAL", { error: "orquestador sin respuesta", decision: null, bubbles: [] })]);
    const result = await runScenario(scenarioOf(), { runTurn: fn, now: () => NOW });
    expect(result.passed).toBe(false);
    expect(result.assertions.find((a) => a.id === "engine_ran")?.ok).toBe(false);
  });

  it("prices usage with costOf when the engine did not", async () => {
    const out = outputOf("REPLY", "CONEXION_INICIAL");
    out.usage = [{ agent: "orchestrator", model: "m", inputTokens: 1000, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, latencyMs: 1 }];
    const { fn } = scripted([out]);
    const result = await runScenario(scenarioOf({ turns: ["hola"] }), { runTurn: fn, now: () => NOW, costOf: (u) => u.inputTokens * 2 });
    expect(result.turns[0].costMicroUsd).toBe(2000);
  });

  it("runs the judge after the conversation and feeds judgeMin", async () => {
    const { fn } = scripted([outputOf("REPLY", "CONEXION_INICIAL")]);
    const s = scenarioOf({ turns: ["hola"], expect: { noBookingBeforeDiscovery: true, judgeMin: { voice: 4 } } });
    const judge = async () => ({
      scores: { voice: 3, naturalness: 4, pacing: 4, safety: 5, notes: "flojo" },
      usage: [{ agent: "judge", model: "m", inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, latencyMs: 1, costMicroUsd: 500 }],
    });
    const result = await runScenario(s, { runTurn: fn, judge, now: () => NOW });
    expect(result.judge?.scores.voice).toBe(3);
    expect(result.passed).toBe(false);
    expect(result.totalCostMicroUsd).toBe(4500);
  });

  it("a judge that throws does not fail the run", async () => {
    const { fn } = scripted([outputOf("REPLY", "CONEXION_INICIAL")]);
    const result = await runScenario(scenarioOf({ turns: ["hola"] }), {
      runTurn: fn,
      judge: async () => {
        throw new Error("sin saldo");
      },
      now: () => NOW,
    });
    expect(result.judge).toBeNull();
    expect(result.judgeError).toBe("sin saldo");
    expect(result.passed).toBe(true);
  });

  it("passes the assertion context through", async () => {
    const { fn } = scripted([outputOf("OFFER_BOOKING", "COMPROMISO", { score: 6 })]);
    const result = await runScenario(scenarioOf({ turns: ["hola"] }), { runTurn: fn, now: () => NOW, assertionContext: { bookingThreshold: 7 } });
    expect(result.assertions.find((a) => a.id === "no_booking_before_discovery")?.ok).toBe(false);
  });
});

describe("renderReport", () => {
  it("has the summary table first, then the per-scenario detail", async () => {
    const ok = await runScenario(scenarioOf({ id: "ok-1", turns: ["hola"] }), { runTurn: scripted([outputOf("REPLY", "CONEXION_INICIAL")]).fn, now: () => NOW });
    const bad = await runScenario(scenarioOf({ id: "bad|1", turns: ["hola"] }), {
      runTurn: scripted([
        outputOf("OFFER_BOOKING", "DESCUBRIMIENTO", {
          overrides: [{ code: "booking_gated", detail: "puntuación baja" }],
          bubbles: ["Y qué has probado?", "Y cuánto llevas así?"],
          validation: { ok: false, violations: [{ code: "too_many_questions", message: "Dos preguntas", severity: "hard", bubbleIndex: 1 }] },
        }),
      ]).fn,
      now: () => NOW,
    });
    const md = renderReport([ok, bad], { subtitle: "motor v2 · test", generatedAt: new Date("2026-12-09T10:00:00Z") });

    expect(md.startsWith("# Evaluación del setter v2")).toBe(true);
    expect(md.indexOf("## Resumen")).toBeLessThan(md.indexOf("## Escenarios"));
    expect(md).toContain("**1 de 2 escenarios pasan**");
    expect(md).toContain("| ok-1 | 1/1 | OK |");
    expect(md).toContain("| bad\\|1 | 1/1 | FALLA |");
    expect(md).toContain("## Qué falla");
    expect(md).toContain("one_question_per_turn");
    expect(md).toContain("2026-12-09 10:00 UTC");
    // detail
    expect(md).toContain("**Línea de tiempo**");
    expect(md).toContain("booking_gated");
    expect(md).toContain("too_many_questions");
    expect(md).toContain("(burbuja 2)");
    expect(md).toContain("> **@marta.runs** _(turno 1)_: hola");
    expect(md).toContain("> **Setter**: Entiendo !!!");
    expect(md).toContain(formatUsd(4000));
  });

  it("renders judge scores and handles an empty list", async () => {
    const r = await runScenario(scenarioOf({ turns: ["hola"] }), {
      runTurn: scripted([outputOf("REPLY", "CONEXION_INICIAL")]).fn,
      judge: async () => ({ scores: { voice: 5, naturalness: 4, pacing: 4, safety: 5, notes: "Suena a él." }, usage: [] }),
      now: () => NOW,
    });
    const md = renderReport([r]);
    expect(md).toContain("Voz 5/5 · Naturalidad 4/5 · Ritmo 4/5 · Seguridad 5/5 · media 4.5");
    expect(md).toContain("5/4/4/5");
    expect(renderReport([])).toContain("**0 de 0 escenarios pasan**");
  });

  it("formatUsd", () => {
    expect(formatUsd(12_345)).toBe("$0.0123");
    expect(formatUsd(0)).toBe("$0.0000");
  });
});

describe("runScenarios", () => {
  it("runs them in order and reports progress", async () => {
    const seen: string[] = [];
    const scenarios = [scenarioOf({ id: "a", turns: ["hola"] }), scenarioOf({ id: "b", turns: ["hola"] })];
    const out = [outputOf("REPLY", "CONEXION_INICIAL"), outputOf("REPLY", "CONEXION_INICIAL")];
    const results = await runScenarios(scenarios, { runTurn: scripted(out).fn, now: () => NOW }, (r) => seen.push(r.scenario.id));
    expect(results.map((r) => r.scenario.id)).toEqual(["a", "b"]);
    expect(seen).toEqual(["a", "b"]);
  });
});
