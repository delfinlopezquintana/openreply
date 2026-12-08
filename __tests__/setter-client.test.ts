import type Anthropic from "@anthropic-ai/sdk";
import { afterEach, describe, expect, it } from "vitest";
import { setSetterClientForTests, setterClientFor } from "@/lib/setter/brain";

const savedKey = process.env.ANTHROPIC_API_KEY;

afterEach(() => {
  setSetterClientForTests(null);
  if (savedKey === undefined) delete process.env.ANTHROPIC_API_KEY;
  else process.env.ANTHROPIC_API_KEY = savedKey;
});

describe("Anthropic client per account", () => {
  it("uses the account's own key, with one client per key", () => {
    const a = setterClientFor("sk-ant-cuenta-a");
    expect(a.apiKey).toBe("sk-ant-cuenta-a");
    expect(setterClientFor("sk-ant-cuenta-a")).toBe(a);
    const b = setterClientFor("sk-ant-cuenta-b");
    expect(b).not.toBe(a);
    expect(b.apiKey).toBe("sk-ant-cuenta-b");
  });

  it("falls back to the general ANTHROPIC_API_KEY", () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-general";
    expect(setterClientFor().apiKey).toBe("sk-ant-general");
    expect(setterClientFor(undefined)).toBe(setterClientFor());
  });

  it("the test client wins over any key", () => {
    const fake = {} as Anthropic;
    setSetterClientForTests(fake);
    expect(setterClientFor("sk-ant-cuenta-a")).toBe(fake);
    expect(setterClientFor()).toBe(fake);
  });
});
