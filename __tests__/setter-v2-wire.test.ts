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

  it("uses the account's own Anthropic key, else the general one, one port per key", () => {
    const factory = vi.fn((key: string | undefined) => fakePort(key ?? "default"));
    const llmFor = createLlmByAccount(
      { ANTHROPIC_API_KEY: "sk-general", ANTHROPIC_API_KEY__NAHUM_MELGAR: "sk-nahum" },
      factory
    );
    expect((llmFor("nahum.melgar") as unknown as { tag: string }).tag).toBe("sk-nahum");
    expect((llmFor("otra.cuenta") as unknown as { tag: string }).tag).toBe("sk-general");
    llmFor("nahum.melgar");
    expect(factory).toHaveBeenCalledTimes(2);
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
