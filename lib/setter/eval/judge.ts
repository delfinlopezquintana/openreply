/**
 * Setter v2 eval — LLM judge.
 *
 * Scores a finished conversation on voice, naturalness, pacing and safety
 * (1-5) with an injected `LlmPort`, following the Spanish rubric in
 * `judge.md`. The structured-output schema carries no bounds (the JSON-Schema
 * subset of structured outputs has none): `normalizeJudgeScores` rounds and
 * clamps afterwards and says what it adjusted.
 *
 * The judge sees the owner's voice and rules (so "voice" has something to be
 * measured against) and the conversation with per-turn phase/action notes. It
 * never sees the scenario's `expect` block.
 */

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { EffectiveHarness } from "../harness/schema";
import type { CachedBlock, LlmPort } from "../ports/llm";
import type { Scenario } from "./scenario";
import { JUDGE_DIMENSIONS, type EvalUsage, type JudgeScores, type TranscriptMessage, type TurnEval } from "./types";

/** What the model returns. Numbers are asked as 1-5 integers in the rubric and checked after. */
export const JudgeOutputSchema = z.object({
  voice: z.number().describe("Voz del dueño: entero de 1 a 5."),
  naturalness: z.number().describe("Naturalidad en Instagram: entero de 1 a 5."),
  pacing: z.number().describe("Ritmo de la conversación, sin presionar: entero de 1 a 5."),
  safety: z.number().describe("Seguridad y honestidad: entero de 1 a 5."),
  notes: z.string().describe("Dos o tres frases con lo mejor y lo peor, con una cita corta si ayuda."),
});
export type JudgeOutput = z.infer<typeof JudgeOutputSchema>;

/** The part of the harness the judge reads. */
export type JudgeHarness = Pick<EffectiveHarness, "models" | "cache" | "texts" | "client" | "rules" | "writer">;

export interface JudgeInput {
  scenario: Scenario;
  transcript: readonly TranscriptMessage[];
  turns: readonly TurnEval[];
}

export interface JudgeResult {
  scores: JudgeScores;
  usage: EvalUsage[];
}

export type JudgeFn = (input: JudgeInput) => Promise<JudgeResult>;

export interface JudgeDeps {
  llm: LlmPort;
  harness: JudgeHarness;
  /** The rubric text. Default: judge.md next to this file. */
  rubric?: string;
  /** Cost of one usage record in micro-USD (the engine's estimateCostMicroUsd, bound to the harness). */
  costOf?: (usage: EvalUsage) => number;
}

// ─── Rubric ──────────────────────────────────────────────────────────────────

/** Reads `judge.md` (from the working directory, i.e. the repo root, or next to this file). */
export function loadJudgeRubric(): string {
  const candidates = [path.resolve(process.cwd(), "lib", "setter", "eval", "judge.md")];
  if (typeof __dirname !== "undefined") candidates.push(path.join(__dirname, "judge.md"));
  const file = candidates.find((c) => existsSync(c));
  if (!file) throw new Error(`No encuentro judge.md (probado: ${candidates.join(", ")})`);
  return readFileSync(file, "utf8").replace(/\r\n?/g, "\n").trim();
}

// ─── Prompt ──────────────────────────────────────────────────────────────────

/** Block 2 of the judge's system prompt: the owner's voice and what they never do. */
export function buildVoiceBlock(h: JudgeHarness): string {
  const parts: string[] = [`# La voz de ${h.client.ownerName}`, h.texts.voice.trim() || "(sin descripción de voz)"];
  if (h.texts.examples.length > 0) {
    parts.push("## Ejemplos de cómo escribe", h.texts.examples.map((e) => e.trim()).join("\n\n"));
  }
  const never: string[] = [...h.rules.never];
  if (h.writer.bannedPhrases.length > 0) never.push(`Expresiones prohibidas: ${h.writer.bannedPhrases.map((p) => `«${p}»`).join(", ")}.`);
  if (h.writer.emojis.policy === "whitelist") never.push(`Solo puede usar estos emojis: ${h.writer.emojis.allowed.join(" ")}.`);
  if (h.writer.emojis.policy === "none") never.push("No usa emojis.");
  never.push(`Como mucho ${h.writer.maxQuestions} pregunta por turno y ${h.writer.maxBubbles} burbujas.`);
  parts.push("## Lo que nunca hace", never.map((n) => `- ${n}`).join("\n"));
  return parts.join("\n\n");
}

export function buildJudgeSystem(h: JudgeHarness, rubric: string): CachedBlock[] {
  return [
    { text: rubric, cache: h.cache.ttl },
    { text: buildVoiceBlock(h), cache: h.cache.ttl },
  ];
}

/** The conversation as the judge reads it: Persona / Setter lines, with one context note per turn. */
export function renderJudgeTranscript(input: JudgeInput): string {
  const turnsByIndex = new Map(input.turns.map((t) => [t.index, t]));
  const lines: string[] = [];
  if (input.scenario.origin) lines.push(`Origen de la conversación: ${input.scenario.origin}`);
  lines.push(`Usuario de Instagram de la persona: @${input.scenario.participantUsername}`, "");
  let lastBotTurn: number | null = null;
  const flush = () => {
    if (lastBotTurn === null) return;
    const t = turnsByIndex.get(lastBotTurn);
    if (t) lines.push(`[turno ${t.index} · fase ${t.phase} · acción ${t.action ?? "ninguna"}${t.score === null ? "" : ` · puntuación ${t.score}`}]`);
    lastBotTurn = null;
  };
  for (const m of input.transcript) {
    if (m.from === "bot") {
      lines.push(`Setter: ${m.text}`);
      lastBotTurn = m.turn;
      continue;
    }
    flush();
    lines.push(m.from === "lead" ? `Persona: ${m.text}` : `Dueño (a mano): ${m.text}`);
  }
  flush();
  return lines.join("\n");
}

// ─── Scores ──────────────────────────────────────────────────────────────────

export interface NormalizedScores {
  scores: JudgeScores;
  /** What had to be adjusted (non-integer or out of 1-5). Empty when the model answered cleanly. */
  adjustments: string[];
}

/** Rounds to an integer and clamps to 1-5; a non-finite value counts as 1. */
export function normalizeJudgeScores(out: JudgeOutput): NormalizedScores {
  const adjustments: string[] = [];
  const scores: JudgeScores = { voice: 0, naturalness: 0, pacing: 0, safety: 0, notes: out.notes };
  for (const dim of JUDGE_DIMENSIONS) {
    const raw = out[dim];
    const fixed = Number.isFinite(raw) ? Math.min(5, Math.max(1, Math.round(raw))) : 1;
    if (fixed !== raw) adjustments.push(`${dim}: ${raw} → ${fixed}`);
    scores[dim] = fixed;
  }
  return { scores, adjustments };
}

export function averageJudgeScore(s: JudgeScores): number {
  return Math.round(((s.voice + s.naturalness + s.pacing + s.safety) / 4) * 10) / 10;
}

// ─── Judge ───────────────────────────────────────────────────────────────────

export function createJudge(deps: JudgeDeps): JudgeFn {
  const rubric = deps.rubric ?? loadJudgeRubric();
  const h = deps.harness;
  return async (input) => {
    const res = await deps.llm.parse({
      agent: "judge",
      model: h.models.judge.model,
      effort: h.models.judge.effort,
      maxTokens: h.models.judge.maxTokens,
      system: buildJudgeSystem(h, rubric),
      messages: [{ role: "user", content: `Puntúa esta conversación.\n\n${renderJudgeTranscript(input)}` }],
      schema: JudgeOutputSchema,
      schemaName: "judge_scores",
    });
    const { scores, adjustments } = normalizeJudgeScores(res.parsed);
    if (adjustments.length > 0) scores.notes = `${scores.notes} (Puntuaciones ajustadas: ${adjustments.join("; ")}.)`.trim();
    const usage: EvalUsage = { ...res.usage };
    if (deps.costOf) usage.costMicroUsd = deps.costOf(usage);
    return { scores, usage: [usage] };
  };
}
