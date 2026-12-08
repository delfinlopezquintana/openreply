import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  createAnthropicLlm,
  toSystemBlocks,
  type AnthropicLike,
  type AnthropicParseParams,
  type AnthropicParsedResponse,
} from "@/lib/setter/adapters/anthropic-llm";
import { createFakeLlm } from "@/lib/setter/adapters/fake/llm";
import { LlmRefusalError, LlmSchemaError, LlmTransientError, type LlmParseRequest } from "@/lib/setter/ports/llm";

const Schema = z.object({ answer: z.string() });

function request(overrides: Partial<LlmParseRequest<{ answer: string }>> = {}): LlmParseRequest<{ answer: string }> {
  return {
    agent: "orchestrator",
    model: "claude-sonnet-5-5",
    effort: "medium",
    maxTokens: 1234,
    system: [
      { text: "B1", cache: "1h" },
      { text: "B2", cache: "1h" },
      { text: "B3 sin cache" },
    ],
    messages: [{ role: "user", content: "hola" }],
    schema: Schema,
    ...overrides,
  };
}

function okResponse(extra: Partial<AnthropicParsedResponse> = {}): AnthropicParsedResponse {
  return {
    stop_reason: "end_turn",
    parsed_output: { answer: "vale" },
    usage: { input_tokens: 100, output_tokens: 40, cache_read_input_tokens: 900, cache_creation_input_tokens: 300 },
    ...extra,
  };
}

function fakeClient(impl: (p: AnthropicParseParams) => Promise<AnthropicParsedResponse> | AnthropicParsedResponse) {
  const seen: Array<{ params: AnthropicParseParams; options?: { signal?: AbortSignal } }> = [];
  const client: AnthropicLike = {
    beta: {
      messages: {
        async parse(params, options) {
          seen.push({ params, options });
          return impl(params);
        },
      },
    },
  };
  return { client, seen };
}

function ticking(...values: number[]): () => number {
  let i = 0;
  return () => values[Math.min(i++, values.length - 1)];
}

describe("anthropic-llm: request", () => {
  it("places cache_control with the TTL on cached blocks only", () => {
    const blocks = toSystemBlocks([{ text: "a", cache: "1h" }, { text: "b", cache: "5m" }, { text: "c" }, { text: "d", cache: null }]);
    expect(blocks[0]).toEqual({ type: "text", text: "a", cache_control: { type: "ephemeral", ttl: "1h" } });
    expect(blocks[1]).toEqual({ type: "text", text: "b", cache_control: { type: "ephemeral", ttl: "5m" } });
    expect(blocks[2]).toEqual({ type: "text", text: "c" });
    expect(blocks[3]).toEqual({ type: "text", text: "d" });
    expect("cache_control" in blocks[2]).toBe(false);
  });

  it("sends model, max_tokens, effort, structured output format, fallback beta and messages", async () => {
    const { client, seen } = fakeClient(() => okResponse());
    await createAnthropicLlm({ client }).parse(request());
    const p = seen[0].params;
    expect(p.model).toBe("claude-sonnet-5-5");
    expect(p.max_tokens).toBe(1234);
    expect(p.output_config.effort).toBe("medium");
    expect((p.output_config.format as { type: string }).type).toBe("json_schema");
    expect(p.betas).toEqual(["server-side-fallback-2026-07-01"]);
    expect(p.fallbacks).toBe("default");
    expect(p.system).toHaveLength(3);
    expect(p.system[0].cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    expect(p.system[2].cache_control).toBeUndefined();
    expect(p.messages).toEqual([{ role: "user", content: "hola" }]);
  });

  it("forwards the abort signal", async () => {
    const { client, seen } = fakeClient(() => okResponse());
    const ctrl = new AbortController();
    await createAnthropicLlm({ client }).parse(request({ signal: ctrl.signal }));
    expect(seen[0].options?.signal).toBe(ctrl.signal);
  });
});

describe("anthropic-llm: result", () => {
  it("maps usage, latency (injected clock) and stop reason", async () => {
    const { client } = fakeClient(() => okResponse());
    const r = await createAnthropicLlm({ client, now: ticking(1000, 1250) }).parse(request({ agent: "writer", model: "claude-opus-5-5" }));
    expect(r.parsed).toEqual({ answer: "vale" });
    expect(r.stopReason).toBe("end_turn");
    expect(r.usage).toEqual({
      agent: "writer",
      model: "claude-opus-5-5",
      inputTokens: 100,
      outputTokens: 40,
      cacheReadTokens: 900,
      cacheWriteTokens: 300,
      latencyMs: 250,
      stopReason: "end_turn",
    });
  });

  it("treats missing or null cache counters as 0", async () => {
    const { client } = fakeClient(() =>
      okResponse({ usage: { input_tokens: 5, output_tokens: 6, cache_read_input_tokens: null } })
    );
    const r = await createAnthropicLlm({ client }).parse(request());
    expect(r.usage.cacheReadTokens).toBe(0);
    expect(r.usage.cacheWriteTokens).toBe(0);
  });
});

describe("anthropic-llm: error mapping", () => {
  const parseWith = (impl: () => never | Promise<never>) => createAnthropicLlm({ client: fakeClient(impl).client }).parse(request());

  it.each([429, 500, 502, 503, 504, 529])("status %i -> LlmTransientError", async (status) => {
    const err = Object.assign(new Error(`HTTP ${status}`), { status });
    const e = await parseWith(() => Promise.reject(err)).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(LlmTransientError);
    expect((e as LlmTransientError).status).toBe(status);
    expect((e as LlmTransientError).cause).toBe(err);
  });

  it("reads retry-after (seconds) and retry-after-ms from the response headers", async () => {
    const seconds = Object.assign(new Error("slow down"), { status: 429, headers: new Headers({ "retry-after": "7" }) });
    const ms = Object.assign(new Error("overloaded"), { status: 529, headers: new Headers({ "retry-after-ms": "1500", "retry-after": "9" }) });
    const a = (await parseWith(() => Promise.reject(seconds)).catch((x: unknown) => x)) as LlmTransientError;
    const b = (await parseWith(() => Promise.reject(ms)).catch((x: unknown) => x)) as LlmTransientError;
    expect(a.retryAfterMs).toBe(7000);
    expect(b.retryAfterMs).toBe(1500);
  });

  it("connection errors and timeouts -> LlmTransientError", async () => {
    class APIConnectionError extends Error {}
    class APIConnectionTimeoutError extends APIConnectionError {}
    for (const err of [new APIConnectionError("down"), new APIConnectionTimeoutError("timeout"), Object.assign(new Error("x"), { code: "ECONNRESET" })]) {
      const e = await parseWith(() => Promise.reject(err)).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(LlmTransientError);
    }
  });

  it("other HTTP errors (400, 401) are not retryable and pass through untouched", async () => {
    const err = Object.assign(new Error("bad request"), { status: 400 });
    const e = await parseWith(() => Promise.reject(err)).catch((x: unknown) => x);
    expect(e).toBe(err);
  });

  it("an aborted call passes through untouched", async () => {
    const err = Object.assign(new Error("aborted"), { name: "AbortError" });
    const e = await parseWith(() => Promise.reject(err)).catch((x: unknown) => x);
    expect(e).toBe(err);
  });

  it("refusal -> LlmRefusalError carrying the usage", async () => {
    const { client } = fakeClient(() => okResponse({ stop_reason: "refusal", parsed_output: null }));
    const e = await createAnthropicLlm({ client }).parse(request()).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(LlmRefusalError);
    expect((e as LlmRefusalError).usage?.inputTokens).toBe(100);
  });

  it("null parsed output -> LlmSchemaError (with the usage; max_tokens named)", async () => {
    const { client } = fakeClient(() => okResponse({ stop_reason: "max_tokens", parsed_output: null }));
    const e = await createAnthropicLlm({ client }).parse(request()).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(LlmSchemaError);
    expect((e as LlmSchemaError).message).toContain("max_tokens");
    expect((e as LlmSchemaError).usage?.outputTokens).toBe(40);
  });

  it("an SDK structured-output parse failure -> LlmSchemaError", async () => {
    const err = new Error("Failed to parse structured output: nope");
    const e = await parseWith(() => Promise.reject(err)).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(LlmSchemaError);
  });

  it("a ZodError keeps its issues", async () => {
    const zerr = Schema.safeParse({ answer: 1 }).error!;
    const e = await parseWith(() => Promise.reject(zerr)).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(LlmSchemaError);
    expect((e as LlmSchemaError).issues).toEqual(zerr.issues);
  });

  it("unknown bugs are not disguised as schema errors", async () => {
    const err = new TypeError("boom");
    const e = await parseWith(() => Promise.reject(err)).catch((x: unknown) => x);
    expect(e).toBe(err);
  });
});

describe("fake llm", () => {
  it("records calls and answers through the schema", async () => {
    const llm = createFakeLlm(() => ({ answer: "hola" }));
    const r = await llm.parse(request());
    expect(r.parsed).toEqual({ answer: "hola" });
    expect(r.usage.agent).toBe("orchestrator");
    expect(r.usage.model).toBe("claude-sonnet-5-5");
    expect(r.stopReason).toBe("end_turn");
    expect(llm.calls).toHaveLength(1);
    expect(llm.calls[0].messages[0].content).toBe("hola");
  });

  it("rejects output that does not fit the schema, like a real model would", async () => {
    const llm = createFakeLlm(() => ({ wrong: true }));
    await expect(llm.parse(request())).rejects.toThrow();
  });

  it("lets the responder throw to simulate errors", async () => {
    const llm = createFakeLlm(() => {
      throw new LlmTransientError("overloaded", { status: 529 });
    });
    await expect(llm.parse(request())).rejects.toBeInstanceOf(LlmTransientError);
    expect(llm.calls).toHaveLength(1);
  });
});
