/**
 * Setter v2 — LlmPort that picks the provider from the model id.
 *
 * `claude-*` models go to Anthropic (the account's own port, as always); any
 * other id (e.g. `deepseek/deepseek-v4.1-flash-1017`) goes to OpenRouter. When
 * the OpenRouter call fails for any reason (no key configured, provider down,
 * output that does not fit the schema, refusal…) the same request is made once
 * with the Claude model that role used before (Opus for the orchestrator, Sonnet
 * for the writer and the repair), so a lead never goes unanswered and, without
 * an OpenRouter key, behaviour is exactly the Claude one. Fallbacks are reported
 * through `onFallback` (worker logs).
 */

import type { LlmParseRequest, LlmParseResult, LlmPort } from "../ports/llm";

/** Claude model per role when OpenRouter is missing or fails; anything else uses `default`. */
export const DEFAULT_FALLBACK_MODELS: Readonly<Record<string, string>> = {
  orchestrator: "claude-opus-5-5",
  default: "claude-sonnet-5-5",
};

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
  /** One Claude model for every role (SETTER_LLM_FALLBACK_MODEL); default: per role, see DEFAULT_FALLBACK_MODELS. */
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

export const NO_KEY_REASON = "OPENROUTER_API_KEY no configurada";

export function createModelRouterLlm(opts: ModelRouterOptions): LlmPort {
  const fallbackFor = (agent: string) => opts.fallbackModel ?? DEFAULT_FALLBACK_MODELS[agent] ?? DEFAULT_FALLBACK_MODELS.default;
  const viaFallback = <T>(req: LlmParseRequest<T>, reason: string): Promise<LlmParseResult<T>> => {
    const fallbackModel = fallbackFor(req.agent);
    opts.onFallback?.({ agent: req.agent, model: req.model, fallbackModel, reason });
    return opts.claude.parse({ ...req, model: fallbackModel });
  };

  return {
    async parse<T>(req: LlmParseRequest<T>): Promise<LlmParseResult<T>> {
      if (isClaudeModel(req.model)) return opts.claude.parse(req);
      if (!opts.other) return viaFallback(req, NO_KEY_REASON);
      try {
        return await opts.other.parse(req);
      } catch (e) {
        if (isAbort(e)) throw e;
        return viaFallback(req, describe(e));
      }
    },
  };
}
