import { describe, expect, it } from "vitest";
import { engineFor, pinnedEngineFromState, setterV2Enabled } from "@/lib/setter/engine/router";
import type { AccountSettingsRow } from "@/lib/setter/ports/store";

const settings = (over: Partial<AccountSettingsRow> = {}): AccountSettingsRow => ({
  instagramAccountId: "a",
  clientKey: "c",
  engine: "V2",
  pinnedHarnessVersion: null,
  crmEnabled: false,
  canaryNewConversations: false,
  ...over,
});
const base = { settings: settings(), conversationPinned: null, isNewConversation: true, globalV2Enabled: true } as const;

describe("engineFor", () => {
  it("is LEGACY without settings", () => {
    expect(engineFor({ ...base, settings: null })).toBe("LEGACY");
  });
  it("is LEGACY whenever the global flag is off, even for a pinned V2 conversation", () => {
    expect(engineFor({ ...base, globalV2Enabled: false })).toBe("LEGACY");
    expect(engineFor({ ...base, globalV2Enabled: false, conversationPinned: "V2" })).toBe("LEGACY");
  });
  it("follows the settings engine", () => {
    expect(engineFor(base)).toBe("V2");
    expect(engineFor({ ...base, settings: settings({ engine: "SHADOW" }) })).toBe("SHADOW");
    expect(engineFor({ ...base, settings: settings({ engine: "LEGACY" }) })).toBe("LEGACY");
  });
  it("canary: only new conversations go to V2, existing ones stay LEGACY", () => {
    const canary = settings({ canaryNewConversations: true });
    expect(engineFor({ ...base, settings: canary, isNewConversation: true })).toBe("V2");
    expect(engineFor({ ...base, settings: canary, isNewConversation: false })).toBe("LEGACY");
  });
  it("canary does not touch SHADOW", () => {
    expect(engineFor({ ...base, settings: settings({ engine: "SHADOW", canaryNewConversations: true }), isNewConversation: false })).toBe("SHADOW");
  });
  it("a pinned conversation keeps its engine, canary or not", () => {
    const canary = settings({ canaryNewConversations: true });
    expect(engineFor({ ...base, settings: canary, isNewConversation: false, conversationPinned: "V2" })).toBe("V2");
  });
});

describe("pinnedEngineFromState / setterV2Enabled", () => {
  it("only a V2 state pins", () => {
    expect(pinnedEngineFromState({ engine: "V2" })).toBe("V2");
    expect(pinnedEngineFromState({ engine: "SHADOW" })).toBeNull();
    expect(pinnedEngineFromState(null)).toBeNull();
  });
  it("the flag is exactly 'true'", () => {
    expect(setterV2Enabled({ SETTER_V2_ENABLED: "true" })).toBe(true);
    expect(setterV2Enabled({ SETTER_V2_ENABLED: "1" })).toBe(false);
    expect(setterV2Enabled({})).toBe(false);
  });
});

import { isNewForCanary } from "@/lib/setter/engine/shadow";

describe("canary: what counts as a new conversation", () => {
  const since = new Date("2026-12-09T02:00:00Z");
  it("no row yet is new", () => {
    expect(isNewForCanary(null, { canarySince: since })).toBe(true);
  });
  it("a row a campaign created after the canary started is new", () => {
    expect(isNewForCanary({ createdAt: new Date("2026-12-09T03:00:00Z") }, { canarySince: since })).toBe(true);
  });
  it("a conversation that was already open stays old", () => {
    expect(isNewForCanary({ createdAt: new Date("2026-12-08T20:00:00Z") }, { canarySince: since })).toBe(false);
    expect(isNewForCanary({ createdAt: new Date("2026-12-09T03:00:00Z") }, { canarySince: null })).toBe(false);
  });
});
