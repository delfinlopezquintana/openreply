import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createOpenRouterLlm, extractJson, strictJsonSchema } from "@/lib/setter/adapters/openrouter-llm";
import { createModelRouterLlm, isClaudeModel } from "@/lib/setter/adapters/model-router";
import { LlmSchemaError, LlmTransientError, type LlmParseRequest, type LlmPort } from "@/lib/setter/ports/llm";
import { OrchestratorDecisionDtoSchema } from "@/lib/setter/agents/orchestrator/decision-dto";

const Schema = z.object({ bubbles: z.array(z.string()), selfCheck: z.string() });

function req(over: Partial<LlmParseRequest<z.infer<typeof Schema>>> = {}): LlmParseRequest<z.infer<typeof Schema>> {
  return {
    agent: "writer",
    model: "deepseek/deepseek-v4.1-flash-1017",
    effort: "medium",
    maxTokens: 4000,
    system: [{ text: "parte 1", cache: "1h" }, { text: "parte 2" }],
    messages: [{ role: "user", content: "hola" }],
    schema: Schema,
    schemaName: "writer_output",
    ...over,
  };
}

function okBody(content: string, extra: Record<string, unknown> = {}) {
  return {
    provider: "DeepInfra",
    choices: [{ message: { content }, finish_reason: "stop" }],
    usage: { prompt_tokens: 1000, completion_tokens: 50, cost: 0.0002, prompt_tokens_details: { cached_tokens: 400 } },
    ...extra,
  };
}

function fakeFetch(...bodies: Array<{ status?: number; body: unknown; headers?: Record<string, string> }>) {
  const calls: Array<Record<string, unknown>> = [];
  const fn = vi.fn(async (_url: string, init: { body: string }) => {
    calls.push(JSON.parse(init.body));
    const next = bodies.shift() ?? { body: okBody("{}") };
    return new Response(JSON.stringify(next.body), { status: next.status ?? 200, headers: next.headers });
  });
  return { fn: fn as unknown as typeof fetch, calls };
}

describe("openrouter-llm: schema", () => {
  it("closes every object and requires every key (strict json_schema subset)", () => {
    const s = strictJsonSchema(z.object({ a: z.string(), b: z.object({ c: z.number() }) }));
    expect(s).toMatchObject({ type: "object", additionalProperties: false, required: ["a", "b"] });
    expect((s.properties as Record<string, unknown>).b).toMatchObject({ additionalProperties: false, required: ["c"] });
    expect(s.$schema).toBeUndefined();
  });

  it("the orchestrator DTO converts without anyOf / $ref", () => {
    const text = JSON.stringify(strictJsonSchema(OrchestratorDecisionDtoSchema));
    expect(text).not.toMatch(/"(anyOf|\$ref|\$defs|oneOf)"/);
  });

  it("extracts JSON from fenced or surrounded text", () => {
    expect(extractJson('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(extractJson('Aquí va: {"a":2} fin')).toEqual({ a: 2 });
  });
});

describe("openrouter-llm: request and result", () => {
  it("sends the model, the schema, the effort and the privacy routing", async () => {
    const { fn, calls } = fakeFetch({ body: okBody('{"bubbles":["hola"],"selfCheck":"ok"}') });
    const llm = createOpenRouterLlm({ apiKey: "sk-or-test", provider: { zdr: true }, fetchImpl: fn });
    const res = await llm.parse(req());
    const body = calls[0];
    expect(body.model).toBe("deepseek/deepseek-v4.1-flash-1017");
    expect(body.reasoning).toEqual({ effort: "medium" });
    expect(body.provider).toEqual({ require_parameters: true, data_collection: "deny", zdr: true });
    expect(body.response_format).toMatchObject({ type: "json_schema", json_schema: { name: "writer_output", strict: true } });
    expect((body.messages as Array<{ role: string; content: string }>)[0]).toEqual({ role: "system", content: "parte 1\n\nparte 2" });
    expect(res.parsed).toEqual({ bubbles: ["hola"], selfCheck: "ok" });
    expect(res.usage).toMatchObject({ agent: "writer", inputTokens: 600, cacheReadTokens: 400, outputTokens: 50, costUsd: 0.0002, provider: "DeepInfra" });
  });

  it("asks once more when the JSON does not fit, then succeeds", async () => {
    const { fn, calls } = fakeFetch({ body: okBody('{"bubbles":"no es lista"}') }, { body: okBody('{"bubbles":["bien"],"selfCheck":"ok"}') });
    const res = await createOpenRouterLlm({ apiKey: "k", fetchImpl: fn }).parse(req());
    expect(calls).toHaveLength(2);
    expect(res.parsed.bubbles).toEqual(["bien"]);
    expect(res.usage.outputTokens).toBe(100);
  });

  it("throws LlmSchemaError after the repair attempt also fails", async () => {
    const { fn } = fakeFetch({ body: okBody("") }, { body: okBody("") });
    await expect(createOpenRouterLlm({ apiKey: "k", fetchImpl: fn }).parse(req())).rejects.toBeInstanceOf(LlmSchemaError);
  });

  it("maps 429 and 5xx to LlmTransientError, other errors to plain errors", async () => {
    const rate = fakeFetch({ status: 429, body: { error: { message: "rate", code: 429 } }, headers: { "retry-after": "7" } });
    const e = await createOpenRouterLlm({ apiKey: "k", fetchImpl: rate.fn }).parse(req()).catch((x) => x);
    expect(e).toBeInstanceOf(LlmTransientError);
    expect((e as LlmTransientError).retryAfterMs).toBe(7000);
    const bad = fakeFetch({ status: 400, body: { error: { message: "bad", code: 400 } } });
    const e2 = await createOpenRouterLlm({ apiKey: "k", fetchImpl: bad.fn }).parse(req()).catch((x) => x);
    expect(e2).not.toBeInstanceOf(LlmTransientError);
    expect(String(e2)).toMatch(/400/);
  });
});

describe("model-router", () => {
  const port = (impl: () => Promise<unknown>) => ({ parse: vi.fn(impl) }) as unknown as LlmPort & { parse: ReturnType<typeof vi.fn> };

  it("recognises Claude model ids", () => {
    expect(isClaudeModel("claude-sonnet-5-5")).toBe(true);
    expect(isClaudeModel("deepseek/deepseek-v4.1-flash-1017")).toBe(false);
  });

  it("keeps Claude models on Anthropic and the rest on the other port", async () => {
    const claude = port(async () => "claude");
    const other = port(async () => "other");
    const llm = createModelRouterLlm({ claude, other });
    expect(await llm.parse(req({ model: "claude-opus-5-5" }))).toBe("claude");
    expect(await llm.parse(req())).toBe("other");
  });

  it("retries once on the Claude fallback when the other provider fails", async () => {
    const claude = port(async () => "claude");
    const other = port(async () => {
      throw new LlmSchemaError("roto");
    });
    const onFallback = vi.fn();
    const llm = createModelRouterLlm({ claude, other, fallbackModel: "claude-sonnet-5-5", onFallback });
    expect(await llm.parse(req())).toBe("claude");
    expect(claude.parse).toHaveBeenCalledWith(expect.objectContaining({ model: "claude-sonnet-5-5", agent: "writer" }));
    expect(onFallback).toHaveBeenCalledWith(expect.objectContaining({ model: "deepseek/deepseek-v4.1-flash-1017", reason: expect.stringContaining("roto") }));
  });

  it("without a fixed fallback, each role falls back to its own Claude model", async () => {
    const claude = port(async () => "claude");
    const llm = createModelRouterLlm({ claude, other: null });
    await llm.parse(req({ agent: "orchestrator" }));
    await llm.parse(req({ agent: "writer" }));
    await llm.parse(req({ agent: "repair" }));
    expect(claude.parse.mock.calls.map((c) => (c[0] as { model: string }).model)).toEqual([
      "claude-opus-5-5",
      "claude-sonnet-5-5",
      "claude-sonnet-5-5",
    ]);
  });

  it("does not fall back on an abort", async () => {
    const claude = port(async () => "claude");
    const abort = Object.assign(new Error("aborted"), { name: "AbortError" });
    const other = port(async () => {
      throw abort;
    });
    await expect(createModelRouterLlm({ claude, other }).parse(req())).rejects.toBe(abort);
    expect(claude.parse).not.toHaveBeenCalled();
  });
});
