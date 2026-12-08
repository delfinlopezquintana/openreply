import { describe, expect, it } from "vitest";
import { checkLocks, parseLockPath } from "@/lib/setter/harness/locks";
import type { HarnessLayer } from "@/lib/setter/harness/schema";

const base: HarnessLayer = {
  schemaVersion: 1,
  safety: {
    crisisLines: { "es-ES": "112" },
    minorText: { "es-ES": "menor" },
    aiDisclosure: { "es-ES": "ia" },
    crisisKeywords: { "es-ES": ["suicid"] },
    minorKeywords: { "es-ES": ["tengo 15"] },
  },
  rules: {
    handoff: [
      { id: "crisis", when: "daño", message: "msg", urgent: true },
      { id: "price", when: "precio", message: null, urgent: false },
    ],
  },
  writer: { maxQuestions: 2, bannedPhrases: ["a", "b"] },
  phases: [{ id: "CONEXION_INICIAL", label: "C", goal: "g", exitCriteria: [], allowedActions: ["REPLY"], enabled: true }],
  crm: { fieldPolicy: { deny: ["pains", "desires"], allow: ["stage"] } },
  texts: { orchestrator: "ORCH", writer: "WRI", safety: "SAFE" },
};

const LOCKS = [
  "safety",
  "rules.handoff[crisis]",
  "writer.maxQuestions:max",
  "phases[CONEXION_INICIAL].enabled",
  "crm.fieldPolicy.deny",
  "texts.orchestrator",
  "texts.writer",
  "texts.safety",
];

describe("parseLockPath", () => {
  it("parses keys, ids and bounds", () => {
    expect(parseLockPath("phases[CONEXION_INICIAL].enabled")).toEqual({ tokens: [{ key: "phases", id: "CONEXION_INICIAL" }, { key: "enabled", id: undefined }], bound: null });
    expect(parseLockPath("writer.maxQuestions:max").bound).toBe("max");
    expect(parseLockPath("rules.handoff[crisis]").tokens[1]).toEqual({ key: "handoff", id: "crisis" });
  });
  it("rejects malformed paths", () => {
    expect(() => parseLockPath("rules.handoff[crisis")).toThrow();
  });
});

describe("checkLocks (table)", () => {
  const cases: Array<[string, HarnessLayer, string[]]> = [
    ["an empty layer breaks nothing", {}, []],
    ["unrelated edits are fine", { links: { A: "https://a" }, rules: { handoff: [{ id: "price", message: "otro" }] } }, []],
    ["changing safety (whole section) is a violation", { safety: { crisisLines: { "es-ES": "otro" } } }, ["safety"]],
    ["adding a locale to safety is a violation too", { safety: { crisisLines: { "es-AR": "x" } } }, ["safety"]],
    ["editing a locked keyed item", { rules: { handoff: [{ id: "crisis", message: "otro" }] } }, ["rules.handoff[crisis]"]],
    ["removing a locked keyed item", { rules: { handoff: [{ id: "crisis", $remove: true }] } }, ["rules.handoff[crisis]"]],
    ["maxQuestions: raising is a violation", { writer: { maxQuestions: 3 } }, ["writer.maxQuestions:max"]],
    ["maxQuestions: lowering is fine", { writer: { maxQuestions: 1 } }, []],
    ["maxQuestions: keeping is fine", { writer: { maxQuestions: 2 } }, []],
    ["disabling a locked phase", { phases: [{ id: "CONEXION_INICIAL", enabled: false }] }, ["phases[CONEXION_INICIAL].enabled"]],
    ["editing another field of a locked phase is fine", { phases: [{ id: "CONEXION_INICIAL", goal: "otro" }] }, []],
    ["deny: appending is fine", { crm: { fieldPolicy: { deny: { $append: ["name"] } } } }, []],
    ["deny: replacing with a smaller list is a violation", { crm: { fieldPolicy: { deny: ["pains"] } } }, ["crm.fieldPolicy.deny"]],
    ["deny: $remove is a violation", { crm: { fieldPolicy: { deny: { $remove: ["Desires"] } } } }, ["crm.fieldPolicy.deny"]],
    ["deny: bare array that keeps the items and adds more is fine", { crm: { fieldPolicy: { deny: ["desires", "pains", "x"] } } }, []],
    ["texts.orchestrator", { texts: { orchestrator: "otro" } }, ["texts.orchestrator"]],
    ["texts.writer and texts.safety together", { texts: { writer: "otro", safety: "otro" } }, ["texts.writer", "texts.safety"]],
    ["identical global text is harmless", { texts: { orchestrator: "ORCH" } }, []],
    ["playbook text is not locked", { texts: { playbook: "mío" } }, []],
    ["several violations are all reported", { writer: { maxQuestions: 5 }, rules: { handoff: [{ id: "crisis", $remove: true }] } }, ["rules.handoff[crisis]", "writer.maxQuestions:max"]],
  ];
  it.each(cases)("%s", (_name, layer, expected) => {
    expect(checkLocks(base, layer, LOCKS).sort()).toEqual([...expected].sort());
  });

  it("nothing to protect when the base does not have the item", () => {
    expect(checkLocks({}, { rules: { handoff: [{ id: "crisis", when: "w", message: null, urgent: false }] } }, ["rules.handoff[crisis]"])).toEqual([]);
  });

  it("no locks, no work", () => {
    expect(checkLocks(base, { safety: { crisisLines: { x: "y" } } }, [])).toEqual([]);
  });
});
