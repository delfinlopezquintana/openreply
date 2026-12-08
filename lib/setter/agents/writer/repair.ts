/**
 * Setter v2 — writer repair: one extra call, with the SAME system blocks as the
 * first draft (so the prompt cache is reused), asking for a corrected version
 * that fixes the validator's violations without changing what the message means.
 */

import { WriterOutputSchema, type LlmUsage, type Violation, type WriterOutput } from "../../core/types";
import type { EffectiveHarness } from "../../harness/schema";
import { redactLinks } from "../shared";
import type { SpecialistCtx, WriterInput } from "../types";
import { buildWriterSystem, renderBriefJson, renderWriterTranscript } from "./prompt";

/** The violation list as the writer reads it. */
export function renderViolations(violations: Violation[]): string {
  if (violations.length === 0) return "(ninguna)";
  return violations
    .map((v) => {
      const where = v.bubbleIndex === undefined ? "" : ` (burbuja ${v.bubbleIndex + 1})`;
      const kind = v.severity === "hard" ? "obligatorio corregir" : "mejor corregir";
      return `- [${kind}] ${v.message}${where}`;
    })
    .join("\n");
}

export function buildRepairUserTurn(
  input: WriterInput,
  previous: WriterOutput,
  violations: Violation[],
  h: EffectiveHarness,
  now: Date = new Date()
): string {
  const previousBubbles = previous.bubbles.length
    ? previous.bubbles.map((b, i) => `${i + 1}. ${b}`).join("\n")
    : "(sin burbujas)";
  const text = [
    `Brief original (JSON):\n${renderBriefJson(input.brief)}`,
    `Conversación reciente, de los mensajes más antiguos a los más recientes:\n\n${renderWriterTranscript(input, h, now)}`,
    `Tu borrador anterior, que no se puede enviar tal cual:\n${previousBubbles}`,
    `Lo que hay que corregir:\n${renderViolations(violations)}`,
    `Escribe una versión corregida del mensaje de ${input.ownerName}: arregla todos los puntos de la lista, mantén el significado y el tono del borrador y sigue cumpliendo el brief y las restricciones. No añadas ideas ni preguntas nuevas. Devuelve solo el JSON {"bubbles": [...], "selfCheck": "..."}.`,
  ].join("\n\n");
  return redactLinks(text, h.links);
}

export async function repairWriterOutput(
  input: WriterInput,
  previous: WriterOutput,
  violations: Violation[],
  ctx: SpecialistCtx
): Promise<{ output: WriterOutput; usage: LlmUsage[] }> {
  const m = ctx.harness.models.writer;
  const result = await ctx.llm.parse({
    agent: "repair",
    model: m.model,
    effort: m.effort,
    maxTokens: m.maxTokens,
    system: buildWriterSystem(ctx.harness, ctx.lessons),
    messages: [{ role: "user", content: buildRepairUserTurn(input, previous, violations, ctx.harness) }],
    schema: WriterOutputSchema,
    schemaName: "writer_output",
  });
  return { output: result.parsed, usage: [result.usage] };
}
