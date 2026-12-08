/**
 * Setter v2 — LlmPort backed by the Anthropic SDK.
 *
 * Same SDK pattern as the legacy brain (`beta.messages.parse` with
 * `betaZodOutputFormat`, `output_config.effort`, the server-side fallback beta),
 * but behind the LlmPort: the request carries model/effort/maxTokens, the system
 * prompt arrives as cache-annotated blocks, and the result carries normalised
 * usage. Failures are translated into the port's three error classes so the
 * engine never has to know about SDK types. The client is injectable (tests).
 */

import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { ZodError } from "zod";
import type { LlmUsage } from "../core/types";
import { isTransientError, retryAfterMsFromHeaders, statusOf } from "../engine/retry";
import {
  LlmRefusalError,
  LlmSchemaError,
  LlmTransientError,
  type CachedBlock,
  type LlmEffort,
  type LlmParseRequest,
  type LlmParseResult,
  type LlmPort,
} from "../ports/llm";

// ─── Minimal client surface (what the adapter actually uses) ─────────────────

export interface AnthropicSystemBlock {
  type: "text";
  text: string;
  cache_control?: { type: "ephemeral"; ttl: "5m" | "1h" };
}

export interface AnthropicParseParams {
  model: string;
  max_tokens: number;
  betas: string[];
  fallbacks: "default";
  output_config: { effort: LlmEffort; format: unknown };
  system: AnthropicSystemBlock[];
  messages: Array<{ role: "user" | "assistant"; content: string }>;
}

export interface AnthropicParsedResponse {
  stop_reason: string | null;
  parsed_output: unknown;
  usage: {
    input_tokens: number;
    output_tokens: number;
    cache_read_input_tokens?: number | null;
    cache_creation_input_tokens?: number | null;
  };
}

/** The slice of `Anthropic` the adapter calls; tests pass a fake. */
export interface AnthropicLike {
  beta: {
    messages: {
      parse(params: AnthropicParseParams, options?: { signal?: AbortSignal }): Promise<AnthropicParsedResponse>;
    };
  };
}

export interface AnthropicLlmOptions {
  /** Per-account key (ANTHROPIC_API_KEY__X); default: the SDK reads ANTHROPIC_API_KEY. */
  apiKey?: string;
  client?: AnthropicLike;
  /** Clock for latency, in ms. Default Date.now. */
  now?: () => number;
}

const FALLBACK_BETA = "server-side-fallback-2026-07-01";

// ─── Pure helpers ────────────────────────────────────────────────────────────

/** CachedBlock[] -> SDK text blocks; `cache` becomes an ephemeral breakpoint with its TTL. */
export function toSystemBlocks(blocks: CachedBlock[]): AnthropicSystemBlock[] {
  return blocks.map((b) => ({
    type: "text" as const,
    text: b.text,
    ...(b.cache ? { cache_control: { type: "ephemeral" as const, ttl: b.cache } } : {}),
  }));
}

export function toUsage(
  agent: string,
  model: string,
  usage: AnthropicParsedResponse["usage"],
  latencyMs: number,
  stopReason: string | null
): LlmUsage {
  return {
    agent,
    model,
    inputTokens: usage.input_tokens ?? 0,
    outputTokens: usage.output_tokens ?? 0,
    cacheReadTokens: usage.cache_read_input_tokens ?? 0,
    cacheWriteTokens: usage.cache_creation_input_tokens ?? 0,
    latencyMs,
    ...(stopReason ? { stopReason } : {}),
  };
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function isAbort(e: unknown): boolean {
  const names = [(e as { name?: unknown } | null)?.name, (e as object | null)?.constructor?.name];
  return names.includes("AbortError") || names.includes("APIUserAbortError");
}

function isParseFailure(e: unknown): boolean {
  return e instanceof ZodError || e instanceof SyntaxError || /parse structured output/i.test(messageOf(e));
}

/** SDK/network failure -> the port's error classes. Anything unrecognised is returned untouched. */
export function mapAnthropicError(e: unknown, nowMs: number = Date.now()): unknown {
  if (e instanceof LlmTransientError || e instanceof LlmRefusalError || e instanceof LlmSchemaError) return e;
  if (isAbort(e)) return e;
  if (isTransientError(e)) {
    const headers = (e as { headers?: unknown } | null)?.headers;
    return new LlmTransientError(messageOf(e), {
      retryAfterMs: retryAfterMsFromHeaders(headers, nowMs),
      status: statusOf(e),
      cause: e,
    });
  }
  if (isParseFailure(e)) {
    return new LlmSchemaError(`La salida no cumple el esquema: ${messageOf(e)}`, {
      issues: e instanceof ZodError ? e.issues : undefined,
    });
  }
  return e;
}

// ─── Adapter ─────────────────────────────────────────────────────────────────

export function createAnthropicLlm(opts: AnthropicLlmOptions = {}): LlmPort {
  const now = opts.now ?? Date.now;
  let client: AnthropicLike | undefined = opts.client;
  // Built on first use so that constructing the port never needs credentials.
  const getClient = (): AnthropicLike => {
    client ??= (opts.apiKey ? new Anthropic({ apiKey: opts.apiKey }) : new Anthropic()) as unknown as AnthropicLike;
    return client;
  };

  return {
    async parse<T>(req: LlmParseRequest<T>): Promise<LlmParseResult<T>> {
      const params: AnthropicParseParams = {
        model: req.model,
        max_tokens: req.maxTokens,
        betas: [FALLBACK_BETA],
        fallbacks: "default",
        output_config: { effort: req.effort, format: betaZodOutputFormat(req.schema) },
        system: toSystemBlocks(req.system),
        messages: req.messages.map((m) => ({ role: m.role, content: m.content })),
      };

      const started = now();
      let response: AnthropicParsedResponse;
      try {
        response = await getClient().beta.messages.parse(params, req.signal ? { signal: req.signal } : undefined);
      } catch (e) {
        throw mapAnthropicError(e, now());
      }
      const usage = toUsage(req.agent, req.model, response.usage, Math.max(0, now() - started), response.stop_reason);
      const stopReason = response.stop_reason ?? "end_turn";

      if (response.stop_reason === "refusal") {
        throw new LlmRefusalError("El modelo ha rechazado la petición.", { usage });
      }
      if (response.parsed_output === null || response.parsed_output === undefined) {
        const why = response.stop_reason === "max_tokens" ? "respuesta cortada por max_tokens" : "sin salida estructurada";
        throw new LlmSchemaError(`La salida no se pudo leer: ${why}.`, { usage });
      }
      return { parsed: response.parsed_output as T, usage, stopReason };
    },
  };
}
