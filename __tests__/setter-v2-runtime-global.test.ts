import { afterEach, describe, expect, it } from "vitest";
import { getV2Runtime, registerV2Runtime, type V2Runtime } from "@/lib/setter/engine/shadow";

describe("v2 runtime registry", () => {
  afterEach(() => registerV2Runtime(null));
  it("lives on globalThis, so any copy of the module sees it", () => {
    const rt = { engineFor: async () => "SHADOW" } as unknown as V2Runtime;
    registerV2Runtime(rt);
    expect(getV2Runtime()).toBe(rt);
    expect((globalThis as Record<symbol, unknown>)[Symbol.for("openreply.setter-v2.runtime")]).toBe(rt);
  });
});
