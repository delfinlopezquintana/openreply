/**
 * Setter v2 — LlmPort that picks the provider from the model id.
 *
 * `claude-*` models go to Anthropic (the account's own port, as always); any
 * other id (e.g. `deepseek/deepseek-v4.1-flash-1017`) goes to OpenRouter. When
 * the OpenRouter call fails for any reason (no key configured, provider down,
 * output that does not fit the schema, refusal…) the same request is made once
 * with a Claude fallback model, so a lead never goes unanswered because of the
 * cheaper provider. Fallbacks are reported through `onFallback` (worker logs).
 */

import type { LlmParseRequest, LlmParseResult, LlmPort } from "../ports/llm";

export const DEFAULT_FALLBACK_MODEL = "claude-sonnet-5-5";

export function isClaudeModel(model: string): boolean {
  return model.startsWith("claude-");
}

export interface FallbackInfo {
  agent: string;
  model: string;
  fallbackModel: string;
  reason: string;
}

export interface ModelRouterOptions {
  /** Anthropic port (already bound to the account's key). */
  claude: LlmPort;
  /** OpenRouter port, or null when OPENROUTER_API_KEY is not set. */
  other: LlmPort | null;
  /** Claude model used when `other` is missing or fails. */
  fallbackModel?: string;
  onFallback?: (info: FallbackInfo) => void;
}

function isAbort(e: unknown): boolean {
  const name = (e as { name?: unknown } | null)?.name;
  return name === "AbortError" || name === "APIUserAbortError";
}

function describe(e: unknown): string {
  if (e instanceof Error) return `${e.name}: ${e.message}`.slice(0, 300);
  return String(e).slice(0, 300);
}

export function createModelRouterLlm(opts: ModelRouterOptions): LlmPort {
  const fallbackModel = opts.fallbackModel ?? DEFAULT_FALLBACK_MODEL;
  const viaFallback = <T>(req: LlmParseRequest<T>, reason: string): Promise<LlmParseResult<T>> => {
    opts.onFallback?.({ agent: req.agent, model: req.model, fallbackModel, reason });
    return opts.claude.parse({ ...req, model: fallbackModel });
  };

  return {
    async parse<T>(req: LlmParseRequest<T>): Promise<LlmParseResult<T>> {
      if (isClaudeModel(req.model)) return opts.claude.parse(req);
      if (!opts.other) return viaFallback(req, "OPENROUTER_API_KEY no configurada");
      try {
        return await opts.other.parse(req);
      } catch (e) {
        if (isAbort(e)) throw e;
        return viaFallback(req, describe(e));
      }
    },
  };
}
