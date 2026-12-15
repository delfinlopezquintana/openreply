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

  it("never calls Claude for a non-Claude model, even without an OpenRouter key", async () => {
    const claude = fakePort("claude");
    const llmFor = createLlmByAccount({ ANTHROPIC_API_KEY: "sk-general" }, () => claude);
    const e = await llmFor(null)
      .parse({ agent: "writer", model: "deepseek/deepseek-v4.1-flash-1017" } as Parameters<LlmPort["parse"]>[0])
      .catch((x) => x);
    expect(String(e)).toMatch(/OPENROUTER_API_KEY/);
    expect(claude.parse).not.toHaveBeenCalled();
  });

  it("without any Anthropic key, Claude is never built and a claude-* model fails", async () => {
    const factory = vi.fn(() => fakePort("claude"));
    const other = fakePort("other");
    const llmFor = createLlmByAccount({ OPENROUTER_API_KEY: "sk-or-x" }, factory, () => other);
    await llmFor("nahummelgar").parse({ agent: "writer", model: "deepseek/deepseek-v4.1-flash-1017" } as Parameters<LlmPort["parse"]>[0]);
    expect(other.parse).toHaveBeenCalledTimes(1);
    const e = await llmFor("nahummelgar")
      .parse({ agent: "orchestrator", model: "claude-opus-5-5" } as Parameters<LlmPort["parse"]>[0])
      .catch((x) => x);
    expect(String(e)).toMatch(/Claude desactivado/);
    expect(factory).not.toHaveBeenCalled();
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
