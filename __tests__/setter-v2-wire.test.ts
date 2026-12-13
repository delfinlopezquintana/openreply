import { describe, expect, it, vi } from "vitest";
import { createLlmByAccount, installSetterV2Runtime, withAccountLlm, createPrismaOutboxStore } from "@/lib/setter/engine/wire";
import { getV2Runtime } from "@/lib/setter/engine/shadow";
import type { LlmPort } from "@/lib/setter/ports/llm";
import type { Specialist } from "@/lib/setter/agents/types";
import { makeTestHarness } from "./fixtures/setter-v2-harness";

function fakePort(tag: string): LlmPort & { tag: string } {
  return { tag, parse: vi.fn() } as unknown as LlmPort & { tag: string };
}

describe("setter v2 wiring", () => {
  it("does nothing while SETTER_V2_ENABLED is off", () => {
    expect(installSetterV2Runtime({})).toBe(false);
    expect(installSetterV2Runtime({ SETTER_V2_ENABLED: "false" })).toBe(false);
    expect(getV2Runtime()).toBeNull();
  });

  it("uses the account's own Anthropic key, else the general one, one port per key", async () => {
    const ports: Record<string, LlmPort & { tag: string }> = {};
    const factory = vi.fn((key: string | undefined) => (ports[key ?? "default"] = fakePort(key ?? "default")));
    const llmFor = createLlmByAccount(
      { ANTHROPIC_API_KEY: "sk-general", ANTHROPIC_API_KEY__NAHUM_MELGAR: "sk-nahum" },
      factory
    );
    const req = { agent: "writer", model: "claude-sonnet-5-5" } as Parameters<LlmPort["parse"]>[0];
    await llmFor("nahum.melgar").parse(req);
    await llmFor("otra.cuenta").parse(req);
    expect(ports["sk-nahum"].parse).toHaveBeenCalledTimes(1);
    expect(ports["sk-general"].parse).toHaveBeenCalledTimes(1);
    expect(llmFor("nahum.melgar")).toBe(llmFor("nahum.melgar"));
    expect(factory).toHaveBeenCalledTimes(2);
  });

  it("sends non-Claude models to OpenRouter when OPENROUTER_API_KEY is set", async () => {
    const claude = fakePort("claude");
    const openrouter = fakePort("openrouter");
    const orFactory = vi.fn(() => openrouter);
    const llmFor = createLlmByAccount({ ANTHROPIC_API_KEY: "sk-general", OPENROUTER_API_KEY: "sk-or-x" }, () => claude, orFactory);
    const req = { agent: "orchestrator", model: "deepseek/deepseek-v4.1-flash-1017" } as Parameters<LlmPort["parse"]>[0];
    await llmFor("nahum.melgar").parse(req);
    expect(orFactory).toHaveBeenCalledWith("sk-or-x");
    expect(openrouter.parse).toHaveBeenCalledWith(req);
    expect(claude.parse).not.toHaveBeenCalled();
  });

  it("falls back to Claude when there is no OpenRouter key", async () => {
    const claude = fakePort("claude");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const llmFor = createLlmByAccount({ ANTHROPIC_API_KEY: "sk-general", SETTER_LLM_FALLBACK_MODEL: "claude-opus-5-5" }, () => claude);
    await llmFor(null).parse({ agent: "writer", model: "deepseek/deepseek-v4.1-flash-1017" } as Parameters<LlmPort["parse"]>[0]);
    expect(claude.parse).toHaveBeenCalledWith(expect.objectContaining({ model: "claude-opus-5-5" }));
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("without a key, keeps each role on its usual Claude model and warns only once", async () => {
    const claude = fakePort("claude");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const llmFor = createLlmByAccount({ ANTHROPIC_API_KEY: "sk-general" }, () => claude);
    const model = "deepseek/deepseek-v4.1-flash-1017";
    await llmFor(null).parse({ agent: "orchestrator", model } as Parameters<LlmPort["parse"]>[0]);
    await llmFor(null).parse({ agent: "writer", model } as Parameters<LlmPort["parse"]>[0]);
    expect((claude.parse as ReturnType<typeof vi.fn>).mock.calls.map((c) => (c[0] as { model: string }).model)).toEqual([
      "claude-opus-5-5",
      "claude-sonnet-5-5",
    ]);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("withAccountLlm swaps ctx.llm for the account's port", async () => {
    const seen: string[] = [];
    const inner: Specialist<string, string> = {
      id: "x",
      agent: "writer",
      run: async (_input, ctx) => {
        seen.push((ctx.llm as unknown as { tag: string }).tag);
        return { output: "ok", usage: [] };
      },
    };
    const wrapped = withAccountLlm(inner, (account) => fakePort(`port:${account}`));
    await wrapped.run("hola", { harness: makeTestHarness(), llm: fakePort("original"), lessons: null, accountKey: "nahum.melgar" });
    expect(seen).toEqual(["port:nahum.melgar"]);
  });

  it("outbox store maps rows and status updates", async () => {
    const update = vi.fn(async () => ({}));
    const store = createPrismaOutboxStore({
      setterCrmOutbox: {
        findUnique: async () => ({ id: "o1", instagramAccountId: "a1", payload: { type: "lead.created" }, status: "PENDING", attempts: 0 }),
        update,
      },
    });
    expect(await store.load("o1")).toEqual({ id: "o1", instagramAccountId: "a1", event: { type: "lead.created" }, status: "PENDING", attempts: 0 });
    await store.markFailed("o1", 8, "HTTP 500");
    expect(update).toHaveBeenCalledWith({ where: { id: "o1" }, data: { status: "FAILED", attempts: 8, lastError: "HTTP 500" } });
  });
});
