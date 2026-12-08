import type { ZodType } from "zod";
import type { LlmUsage } from "../core/types";

/** A piece of the system prompt; `cache` marks the end of a cacheable prefix. */
export interface CachedBlock {
  text: string;
  /** Cache breakpoint with this TTL after the block; null/absent = no breakpoint. */
  cache?: "5m" | "1h" | null;
}

export interface LlmMessage {
  role: "user" | "assistant";
  content: string;
}

export type LlmEffort = "low" | "medium" | "high";

export interface LlmParseRequest<T> {
  /** "orchestrator" | "writer" | "repair" | "judge" | a specialist id. Copied to usage.agent. */
  agent: string;
  model: string;
  effort: LlmEffort;
  maxTokens: number;
  system: CachedBlock[];
  messages: LlmMessage[];
  /** Structured-output schema; the response is parsed and validated against it. */
  schema: ZodType<T>;
  /** Name for the schema/tool, e.g. "orchestrator_decision". */
  schemaName?: string;
  signal?: AbortSignal;
}

export interface LlmParseResult<T> {
  parsed: T;
  usage: LlmUsage;
  stopReason: string;
}

export interface LlmPort {
  /**
   * One structured call. Throws LlmTransientError (retry later), LlmRefusalError
   * (the model refused: do not retry as is) or LlmSchemaError (the output did not
   * fit the schema even after the adapter's own retry).
   */
  parse<T>(req: LlmParseRequest<T>): Promise<LlmParseResult<T>>;
}

/** Network, 429, 5xx, overloaded, timeout: safe to retry. */
export class LlmTransientError extends Error {
  readonly retryAfterMs?: number;
  readonly status?: number;
  constructor(message: string, opts: { retryAfterMs?: number; status?: number; cause?: unknown } = {}) {
    super(message, opts.cause === undefined ? undefined : { cause: opts.cause });
    this.name = "LlmTransientError";
    this.retryAfterMs = opts.retryAfterMs;
    this.status = opts.status;
  }
}

/** The model declined (stop_reason "refusal"). */
export class LlmRefusalError extends Error {
  /** Usage of the refused call, when known (it was billed). */
  readonly usage?: LlmUsage;
  constructor(message: string, opts: { usage?: LlmUsage } = {}) {
    super(message);
    this.name = "LlmRefusalError";
    this.usage = opts.usage;
  }
}

/** The output was cut off or did not validate against the schema. */
export class LlmSchemaError extends Error {
  readonly raw?: string;
  readonly issues?: unknown;
  readonly usage?: LlmUsage;
  constructor(message: string, opts: { raw?: string; issues?: unknown; usage?: LlmUsage } = {}) {
    super(message);
    this.name = "LlmSchemaError";
    this.raw = opts.raw;
    this.issues = opts.issues;
    this.usage = opts.usage;
  }
}
