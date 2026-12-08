import type { EffectiveHarness } from "../harness/schema";
import type { LlmUsage, WriterBrief } from "../core/types";
import type { LlmPort } from "../ports/llm";
import type { ThreadMessage } from "../thread";

export interface SpecialistCtx {
  harness: EffectiveHarness;
  llm: LlmPort;
  /** Lessons block already formatted for this agent, or null. */
  lessons: string | null;
  /** Instagram username (or client key) used in logs and cache keys. */
  accountKey: string;
}

/** A unit that makes one LLM-backed step: the orchestrator, the writer, or a harness-defined specialist. */
export interface Specialist<I, O> {
  id: string;
  agent: "writer" | "orchestrator";
  run(input: I, ctx: SpecialistCtx): Promise<{ output: O; usage: LlmUsage[] }>;
}

export interface WriterInput {
  brief: WriterBrief;
  /** Recent thread, oldest first. */
  recent: ThreadMessage[];
  ownerName: string;
}
