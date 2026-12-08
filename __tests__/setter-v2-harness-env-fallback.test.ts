import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { getSetterConfig } from "@/lib/setter/config";
import { clientLayerFromEnv } from "@/lib/setter/harness/env-fallback";
import { clearLayerCache } from "@/lib/setter/harness/load-global";
import { resolveHarness } from "@/lib/setter/harness/resolve";

const tmp = mkdtempSync(path.join(os.tmpdir(), "harness-env-"));
const promptFile = path.join(tmp, "prompt.md");
const knowledgeFile = path.join(tmp, "knowledge.md");
writeFileSync(promptFile, "Prompt desde archivo.\nSegunda línea.");
writeFileSync(knowledgeFile, "\n  Estado de la agenda: abierta.  \n");

const BASE_ENV: Record<string, string> = {
  SETTER_PROMPT__NAHUM_MELGAR: "Eres Nahum.\\nSe amable.",
  SETTER_KNOWLEDGE__NAHUM_MELGAR: "Programa Integra: digestivo.",
  SETTER_LINKS__NAHUM_MELGAR: "ENLACE_INTEGRA=https://calendly.com/x/integra [ENLACE_ACTIVA]=https://cal.test/activa",
  SETTER_CALENDAR_URL__NAHUM_MELGAR: "https://cal.test/agenda",
  SETTER_RESOURCES__NAHUM_MELGAR: "auto1=https://guia.test/pdf",
  SETTER_DRY_RUN__NAHUM_MELGAR: "false",
  SETTER_OWNER_NAME__NAHUM_MELGAR: "Nahum",
  SETTER_CONTACT_LABEL__NAHUM_MELGAR: "Alumna",
  SETTER_TEMPLATE_PHRASE__NAHUM_MELGAR: "Tienes un hueco",
  SETTER_TAKE_NEW_CONVERSATIONS__NAHUM_MELGAR: "true",
  SETTER_DEBOUNCE_MS: "45000",
  SETTER_MODEL: "claude-sonnet-5-5",
  SETTER_EFFORT: "max",
};

const saved = process.env;
beforeEach(() => clearLayerCache());
afterEach(() => {
  process.env = saved;
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

/** What the legacy engine sees for the same variables. */
function legacyConfig(env: Record<string, string>, username: string) {
  process.env = { ...env } as NodeJS.ProcessEnv;
  try {
    return getSetterConfig(username);
  } finally {
    process.env = saved;
  }
}

describe("clientLayerFromEnv", () => {
  it("returns null without a prompt", () => {
    expect(clientLayerFromEnv("nahum.melgar", {})).toBeNull();
    expect(clientLayerFromEnv("nahum.melgar", { SETTER_OWNER_NAME__NAHUM_MELGAR: "Nahum" })).toBeNull();
  });

  it("prompt, knowledge and links equal what getSetterConfig produces", () => {
    const config = legacyConfig(BASE_ENV, "nahum.melgar");
    const layer = clientLayerFromEnv("nahum.melgar", BASE_ENV);
    expect(layer).not.toBeNull();
    expect(layer?.texts?.playbook).toBe(config.prompt);
    expect(layer?.texts?.knowledge).toBe(config.knowledge);
    expect(layer?.links).toEqual(Object.fromEntries(config.links.map((l) => [l.placeholder, l.url])));
    expect(layer?.links).toEqual({
      ENLACE_AGENDA: "https://cal.test/agenda",
      ENLACE_INTEGRA: "https://calendly.com/x/integra",
      ENLACE_ACTIVA: "https://cal.test/activa",
    });
    expect(layer?.resources).toEqual(config.resources);
    expect(config.prompt).toBe("Eres Nahum.\nSe amable.");
  });

  it("maps the runtime settings of the account", () => {
    const config = legacyConfig(BASE_ENV, "nahum.melgar");
    const layer = clientLayerFromEnv("nahum.melgar", BASE_ENV);
    expect(layer?.client).toEqual({ key: "nahum.melgar", accounts: ["nahum.melgar"], ownerName: "Nahum", contactLabel: "Alumna" });
    expect(layer?.runtime).toMatchObject({
      dryRun: false,
      takeNewConversations: true,
      templatePhrase: "Tienes un hueco",
      debounceMs: 45000,
      typing: { charsPerSecond: config.typingCharsPerSecond, minMs: config.bubbleDelayMs, maxMs: config.typingMaxMs },
      followUps: { minHours: 20, maxHours: 22 },
    });
    expect(layer?.models?.writer).toEqual({ model: "claude-sonnet-5-5", effort: "high" });
  });

  it("defaults to dry run and does not leak another account's variables", () => {
    const env = { ...BASE_ENV, SETTER_PROMPT__OTRA: "Otro prompt" };
    const other = clientLayerFromEnv("otra", env);
    expect(other?.texts?.playbook).toBe("Otro prompt");
    expect(other?.runtime?.dryRun).toBe(true);
    expect(other?.texts?.knowledge).toBe("");
    expect(other?.links).toEqual({});
  });

  it("reads the prompt and knowledge from files like the legacy engine", () => {
    const env = { SETTER_PROMPT_PATH__ANA: promptFile, SETTER_KNOWLEDGE_PATH__ANA: knowledgeFile };
    const layer = clientLayerFromEnv("ana", env);
    expect(layer?.texts?.playbook).toBe("Prompt desde archivo.\nSegunda línea.");
    expect(layer?.texts?.knowledge).toBe("Estado de la agenda: abierta.");
  });

  it("uses process.env by default and restores it", () => {
    process.env = { ...BASE_ENV } as NodeJS.ProcessEnv;
    expect(clientLayerFromEnv("nahum.melgar")?.texts?.playbook).toBe("Eres Nahum.\nSe amable.");
    expect(process.env.SETTER_MODEL).toBe("claude-sonnet-5-5");
  });

  it("restores process.env even with a custom env", () => {
    const before = process.env;
    clientLayerFromEnv("nahum.melgar", BASE_ENV);
    expect(process.env).toBe(before);
  });

  it("the layer resolves into a valid harness on top of the global one", () => {
    const layer = clientLayerFromEnv("nahum.melgar", BASE_ENV);
    if (!layer) throw new Error("no layer");
    const h = resolveHarness({ client: layer, clientSource: { name: "env:nahum.melgar", version: null, hash: "" } });
    expect(h.client.ownerName).toBe("Nahum");
    expect(h.texts.playbook).toContain("Eres Nahum.");
    expect(h.runtime.dryRun).toBe(false);
    expect(h.links.ENLACE_INTEGRA).toBe("https://calendly.com/x/integra");
  });
});
