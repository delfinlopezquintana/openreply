import { afterEach, describe, expect, it } from "vitest";
import { typingDelayMs } from "@/lib/setter/typing";
import { getSetterConfig } from "@/lib/setter/config";

const settings = { minMs: 2_500, charsPerSecond: 5, maxMs: 40_000 };
const noJitter = () => 0.5; // 0.85 + 0.5 * 0.3 = 1

describe("typingDelayMs", () => {
  it("waits as long as typing the bubble takes", () => {
    const twoLines = "a".repeat(100);
    expect(typingDelayMs(twoLines, settings, noJitter)).toBe(20_000);
  });

  it("never goes below the shortest pause", () => {
    expect(typingDelayMs("Jaja!", settings, noJitter)).toBe(2_500);
  });

  it("never goes above the longest pause", () => {
    expect(typingDelayMs("a".repeat(1_000), settings, noJitter)).toBe(40_000);
  });

  it("adds at most 15% either way", () => {
    const text = "a".repeat(100);
    expect(typingDelayMs(text, settings, () => 0)).toBe(17_000);
    expect(typingDelayMs(text, settings, () => 1)).toBe(23_000);
  });

  it("counts an emoji as one character", () => {
    expect(typingDelayMs("🥰".repeat(50), settings, noJitter)).toBe(10_000);
  });

  it("turns off with a shortest pause of 0", () => {
    expect(typingDelayMs("a".repeat(100), { ...settings, minMs: 0 }, noJitter)).toBe(0);
  });

  it("keeps only the shortest pause with a typing speed of 0", () => {
    expect(typingDelayMs("a".repeat(100), { ...settings, charsPerSecond: 0 }, noJitter)).toBe(2_500);
  });
});

describe("typing settings", () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it("defaults to 5 characters a second and 40 s at most", () => {
    delete process.env.SETTER_TYPING_CHARS_PER_SEC;
    delete process.env.SETTER_TYPING_MAX_MS;
    const config = getSetterConfig();
    expect(config.typingCharsPerSecond).toBe(5);
    expect(config.typingMaxMs).toBe(40_000);
  });

  it("reads both from the environment, and 0 turns the speed off", () => {
    process.env.SETTER_TYPING_CHARS_PER_SEC = "0";
    process.env.SETTER_TYPING_MAX_MS = "15000";
    const config = getSetterConfig();
    expect(config.typingCharsPerSecond).toBe(0);
    expect(config.typingMaxMs).toBe(15_000);
  });
});
