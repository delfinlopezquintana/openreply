import { describe, expect, it } from "vitest";
import { describeV2Env, readV2Env, V2EnvError } from "@/lib/setter/harness/env";

const OK = { SETTER_V2_ENABLED: "true", REDIS_URL: "rediss://default:pw@host:6379", ANTHROPIC_API_KEY: "sk-test-general" };

function problemsOf(env: Record<string, string>): string[] {
  try {
    readV2Env(env);
  } catch (error) {
    expect(error).toBeInstanceOf(V2EnvError);
    return (error as V2EnvError).problems;
  }
  throw new Error("should have thrown");
}

describe("readV2Env", () => {
  it("is off by default and needs nothing", () => {
    const v = readV2Env({});
    expect(v).toMatchObject({ enabled: false, redisUrl: null, anthropicApiKey: null, crmSecretNames: [] });
  });

  it.each([
    ["true", true], ["1", true], ["YES", true], ["on", true],
    ["false", false], ["0", false], ["off", false], ["", false],
  ])("SETTER_V2_ENABLED=%j -> %s", (value, expected) => {
    expect(readV2Env({ ...OK, SETTER_V2_ENABLED: value }).enabled).toBe(expected);
  });

  it("rejects garbage values", () => {
    expect(problemsOf({ SETTER_V2_ENABLED: "quizás" })[0]).toMatch(/SETTER_V2_ENABLED/);
  });

  it("enabled needs Redis and a model key (OpenRouter or Anthropic), and lists every problem", () => {
    const problems = problemsOf({ SETTER_V2_ENABLED: "true" });
    expect(problems).toHaveLength(2);
    expect(problems.join("\n")).toMatch(/REDIS_URL/);
    expect(problems.join("\n")).toMatch(/OPENROUTER_API_KEY/);
  });

  it("an OpenRouter key alone is enough: Claude stays off", () => {
    const v = readV2Env({ SETTER_V2_ENABLED: "true", REDIS_URL: "redis://localhost:6379", OPENROUTER_API_KEY: "or-key" });
    expect(v.enabled).toBe(true);
    expect(v.anthropicKeyFor("nahummelgar")).toBeFalsy();
  });

  it("validates the REDIS_URL scheme", () => {
    expect(problemsOf({ ...OK, REDIS_URL: "http://x" }).join("\n")).toMatch(/redis:\/\//);
  });

  it("an account key alone is enough, and keys are found per account", () => {
    const v = readV2Env({ SETTER_V2_ENABLED: "true", REDIS_URL: "redis://localhost:6379", ANTHROPIC_API_KEY__NAHUM_MELGAR: "sk-nahum" });
    expect(v.anthropicKeyFor("nahum.melgar")).toBe("sk-nahum");
    expect(v.anthropicKeyFor("otra")).toBeNull();
  });

  it("falls back to the general key", () => {
    const v = readV2Env({ ...OK, ANTHROPIC_API_KEY__ANA: "sk-ana" });
    expect(v.anthropicKeyFor("ana")).toBe("sk-ana");
    expect(v.anthropicKeyFor("bea")).toBe("sk-test-general");
    expect(v.anthropicKeyFor(null)).toBe("sk-test-general");
  });

  it("CRM secrets: names listed, values by name, minimum length enforced", () => {
    const v = readV2Env({ SETTER_CRM_SECRET__NAHUM: "a".repeat(32), SETTER_CRM_SECRET__ANA: "b".repeat(20) });
    expect(v.crmSecretNames).toEqual(["SETTER_CRM_SECRET__ANA", "SETTER_CRM_SECRET__NAHUM"]);
    expect(v.crmSecret("SETTER_CRM_SECRET__NAHUM")).toBe("a".repeat(32));
    expect(v.crmSecret("SETTER_CRM_SECRET__NOPE")).toBeNull();
    expect(problemsOf({ SETTER_CRM_SECRET__X: "corto" })[0]).toMatch(/SETTER_CRM_SECRET__X.*16/);
  });

  it("ignores empty values and never prints secrets in the description", () => {
    const v = readV2Env({ ...OK, ANTHROPIC_API_KEY__ANA: "  ", SETTER_CRM_SECRET__X: "c".repeat(30) });
    expect(v.accountAnthropicKeys).toEqual({});
    const text = JSON.stringify(describeV2Env(v));
    expect(text).not.toContain("sk-test-general");
    expect(text).not.toContain("c".repeat(30));
    expect(text).not.toContain("pw@host");
  });
});
