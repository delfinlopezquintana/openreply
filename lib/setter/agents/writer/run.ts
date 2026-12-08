/**
 * Setter v2 — DM writer specialist: turns the orchestrator's brief into the
 * bubbles, in the client's own voice. It also writes follow-ups (brief intent
 * "follow_up"), so the registry exposes it under two ids.
 */

import { WriterOutputSchema, type WriterOutput } from "../../core/types";
import type { Specialist, WriterInput } from "../types";
import { buildWriterSystem, buildWriterUserTurn } from "./prompt";

export const DM_WRITER_ID = "dm_writer";

export const dmWriterSpecialist: Specialist<WriterInput, WriterOutput> = {
  id: DM_WRITER_ID,
  agent: "writer",
  async run(input, ctx) {
    const m = ctx.harness.models.writer;
    const result = await ctx.llm.parse({
      agent: "writer",
      model: m.model,
      effort: m.effort,
      maxTokens: m.maxTokens,
      system: buildWriterSystem(ctx.harness, ctx.lessons),
      messages: [{ role: "user", content: buildWriterUserTurn(input, ctx.harness) }],
      schema: WriterOutputSchema,
      schemaName: "writer_output",
    });
    return { output: result.parsed, usage: [result.usage] };
  },
};
