/**
 * Setter v2 — LlmPort backed by OpenRouter (OpenAI-compatible chat completions).
 *
 * Lets the engine run non-Anthropic models (DeepSeek, Qwen…) behind the same
 * port. Structured output goes through `response_format: json_schema` (built
 * from the zod schema) and is validated again with zod here; one repair retry
 * is made when the JSON does not fit. Providers are restricted to those that
 * honour every request parameter and do not keep the data
 * (`require_parameters`, `data_collection: "deny"`). Cost comes from OpenRouter's
 * own usage accounting (`usage.cost`, USD) and is returned next to the usage.
 *
 * Uses fetch only: no new dependency.
 */

import { z, type ZodType } from "zod";
import type { LlmUsage } from "../core/types";
import { LlmSchemaError, LlmTransientError, type LlmParseRequest, type LlmParseResult, type LlmPort } from "../ports/llm";

const ENDPOINT = "https://openrouter.ai/api/v1/chat/completions";

export interface OpenRouterLlmOptions {
  apiKey: string;
  /** Extra provider routing preferences, merged over the defaults. */
  provider?: Record<string, unknown>;
  now?: () => number;
  fetchImpl?: typeof fetch;
}

/** LlmUsage plus what OpenRouter tells about the call. */
export type OpenRouterUsage = LlmUsage & { costUsd?: number; provider?: string };

interface ChatResponse {
  provider?: string;
  choices?: Array<{ message?: { content?: string | null; refusal?: string | null }; finish_reason?: string | null }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    cost?: number;
    prompt_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
  };
  error?: { message?: string; code?: number };
}

/** zod -> JSON schema in the strict subset (every object closed, every key required). */
export function strictJsonSchema(schema: ZodType<unknown>): Record<string, unknown> {
  const raw = z.toJSONSchema(schema, { target: "draft-7", unrepresentable: "any" }) as Record<string, unknown>;
  const fix = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(fix);
    if (!node || typeof node !== "object") return node;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node)) out[k] = fix(v);
    if (out.type === "object" && out.properties && typeof out.properties === "object") {
      out.additionalProperties = false;
      out.required = Object.keys(out.properties as object);
    }
    return out;
  };
  const fixed = fix(raw) as Record<string, unknown>;
  delete fixed.$schema;
  return fixed;
}

/** First JSON object in the text (tolerates ```json fences and text around it). */
export function extractJson(text: string): unknown {
  const trimmed = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) return JSON.parse(trimmed.slice(start, end + 1));
    throw new SyntaxError("No hay JSON en la respuesta.");
  }
}

function isTransientStatus(status: number): boolean {
  return status === 408 || status === 409 || status === 429 || status >= 500;
}

export function createOpenRouterLlm(opts: OpenRouterLlmOptions): LlmPort {
  const now = opts.now ?? Date.now;
  const doFetch = opts.fetchImpl ?? fetch;

  async function call(body: Record<string, unknown>, signal?: AbortSignal): Promise<ChatResponse> {
    let res: Response;
    try {
      res = await doFetch(ENDPOINT, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${opts.apiKey}`,
          "Content-Type": "application/json",
          "X-Title": "OpenReply setter bench",
        },
        body: JSON.stringify(body),
        signal,
      });
    } catch (e) {
      if ((e as { name?: string })?.name === "AbortError") throw e;
      throw new LlmTransientError(`Red: ${(e as Error)?.message ?? e}`, { cause: e });
    }
    const text = await res.text();
    let json: ChatResponse;
    try {
      json = JSON.parse(text) as ChatResponse;
    } catch {
      if (isTransientStatus(res.status)) throw new LlmTransientError(`HTTP ${res.status}`, { status: res.status });
      throw new Error(`OpenRouter HTTP ${res.status}: ${text.slice(0, 300)}`);
    }
    if (!res.ok || json.error) {
      const status = json.error?.code ?? res.status;
      const msg = `OpenRouter ${status}: ${json.error?.message ?? text.slice(0, 300)}`;
      if (isTransientStatus(status)) {
        const ra = Number(res.headers.get("retry-after"));
        throw new LlmTransientError(msg, { status, retryAfterMs: Number.isFinite(ra) && ra > 0 ? ra * 1000 : undefined });
      }
      throw new Error(msg);
    }
    return json;
  }

  return {
    async parse<T>(req: LlmParseRequest<T>): Promise<LlmParseResult<T>> {
      const system = req.system.map((b) => b.text).join("\n\n");
      const messages: Array<{ role: string; content: string }> = [
        { role: "system", content: system },
        ...req.messages.map((m) => ({ role: m.role, content: m.content })),
      ];
      const base = {
        model: req.model,
        max_tokens: req.maxTokens,
        response_format: {
          type: "json_schema",
          json_schema: { name: req.schemaName ?? "output", strict: true, schema: strictJsonSchema(req.schema as ZodType<unknown>) },
        },
        reasoning: { effort: req.effort },
        provider: { require_parameters: true, data_collection: "deny", ...(opts.provider ?? {}) },
        usage: { include: true },
      };

      const started = now();
      const total: OpenRouterUsage = {
        agent: req.agent,
        model: req.model,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        latencyMs: 0,
        costUsd: 0,
      };
      let lastRaw = "";
      let lastIssue = "";
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const body =
          attempt === 0
            ? { ...base, messages }
            : {
                ...base,
                messages: [
                  ...messages,
                  { role: "assistant", content: lastRaw },
                  { role: "user", content: `Tu respuesta no cumple el esquema JSON pedido (${lastIssue}). Devuelve solo el objeto JSON corregido.` },
                ],
              };
        const json = await call(body, req.signal);
        const u = json.usage ?? {};
        const cached = u.prompt_tokens_details?.cached_tokens ?? 0;
        total.inputTokens += Math.max(0, (u.prompt_tokens ?? 0) - cached);
        total.cacheReadTokens += cached;
        total.cacheWriteTokens += u.prompt_tokens_details?.cache_write_tokens ?? 0;
        total.outputTokens += u.completion_tokens ?? 0;
        total.costUsd = (total.costUsd ?? 0) + (u.cost ?? 0);
        if (json.provider) total.provider = json.provider;
        const choice = json.choices?.[0];
        total.stopReason = choice?.finish_reason ?? undefined;
        lastRaw = choice?.message?.content ?? "";
        if (!lastRaw) {
          lastIssue = choice?.finish_reason === "length" ? "respuesta cortada por max_tokens" : "respuesta vacía";
          continue;
        }
        try {
          const parsed = req.schema.parse(extractJson(lastRaw));
          total.latencyMs = Math.max(0, now() - started);
          return { parsed, usage: total, stopReason: total.stopReason ?? "stop" };
        } catch (e) {
          lastIssue = e instanceof Error ? e.message.slice(0, 400) : String(e);
        }
      }
      total.latencyMs = Math.max(0, now() - started);
      throw new LlmSchemaError(`La salida no cumple el esquema: ${lastIssue}`, { raw: lastRaw.slice(0, 2000), usage: total });
    },
  };
}
