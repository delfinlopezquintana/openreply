/**
 * Setter v2 — LlmPort that picks the provider from the model id.
 *
 * `claude-*` models go to Anthropic, only when the harness names one and an
 * Anthropic key is configured; any other id (e.g. `deepseek/deepseek-v4.1-flash-1017`)
 * goes to OpenRouter. There is NO fallback to Claude (decision of Delfín,
 * 16/12/2026): when OpenRouter fails, the error goes up as it is, so the
 * pipeline retries transient failures and, if it still fails, keeps the
 * conversation active and alerts the reviewer (see `failTurn` in pipeline.ts).
 */

import type { LlmParseRequest, LlmParseResult, LlmPort } from "../ports/llm";

export function isClaudeModel(model: string): boolean {
  return model.startsWith("claude-");
}

export interface ModelRouterOptions {
  /** Anthropic port (already bound to the account's key), or null when no Anthropic key is configured. */
  claude: LlmPort | null;
  /** OpenRouter port, or null when OPENROUTER_API_KEY is not set. */
  other: LlmPort | null;
}

/** A model the router cannot reach with the keys it has: a configuration problem, never retried. */
export class LlmNotConfiguredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LlmNotConfiguredError";
  }
}

export const NO_OPENROUTER_KEY = "OPENROUTER_API_KEY no configurada";
export const NO_ANTHROPIC_KEY = "Claude desactivado: no hay clave de Anthropic";

export function createModelRouterLlm(opts: ModelRouterOptions): LlmPort {
  return {
    parse<T>(req: LlmParseRequest<T>): Promise<LlmParseResult<T>> {
      if (isClaudeModel(req.model)) {
        if (!opts.claude) return Promise.reject(new LlmNotConfiguredError(`${NO_ANTHROPIC_KEY} (${req.agent} pide ${req.model})`));
        return opts.claude.parse(req);
      }
      if (!opts.other) return Promise.reject(new LlmNotConfiguredError(`${NO_OPENROUTER_KEY} (${req.agent} pide ${req.model})`));
      return opts.other.parse(req);
    },
  };
}
