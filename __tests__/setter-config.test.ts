import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  accountEnvSuffix,
  getSetterConfig,
  hasAccountSettings,
  setterActiveFor,
  setterListedFor,
} from "@/lib/setter/config";

const saved = { ...process.env };

function clearSetterEnv() {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("SETTER_") || key.startsWith("ANTHROPIC_API_KEY__")) delete process.env[key];
  }
}

// Account A uses the general variables (as the first account always did);
// account B has its own block.
const GENERAL = {
  SETTER_ENABLED: "true",
  SETTER_ACCOUNT_USERNAMES: "cuenta_a,cuenta.b",
  SETTER_DRY_RUN: "false",
  SETTER_PROMPT: "prompt de A",
  SETTER_TEMPLATE_PHRASE: "frase de A",
  SETTER_OWNER_NAME: "A",
  SETTER_CONTACT_LABEL: "Seguidora",
  SETTER_CALENDAR_URL: "https://agenda.example/a",
  SETTER_REMINDER_AFTER_LINK: "recordatorio A con enlace",
  SETTER_REMINDER_NO_REPLY: "recordatorio A sin respuesta",
  SETTER_MODEL: "modelo-general",
  SETTER_EFFORT: "high",
  SETTER_ALERT_PROVIDER: "telegram",
  SETTER_TELEGRAM_BOT_TOKEN: "token-general",
  SETTER_ALERT_TELEGRAM_CHAT_ID: "chat-de-A",
  SETTER_DRYRUN_TELEGRAM_CHAT_ID: "revisor-de-A",
};

beforeEach(() => {
  clearSetterEnv();
  Object.assign(process.env, GENERAL);
});

afterEach(() => {
  clearSetterEnv();
  Object.assign(process.env, saved);
});

describe("setter config per account", () => {
  it("turns usernames into env suffixes", () => {
    expect(accountEnvSuffix("@Cuenta.B")).toBe("CUENTA_B");
    expect(accountEnvSuffix("nahummelgar")).toBe("NAHUMMELGAR");
  });

  it("an account without its own variables gets exactly the general settings", () => {
    const general = getSetterConfig();
    const forA = getSetterConfig("cuenta_a");
    expect(forA).toEqual(general);
    expect(forA).toMatchObject({
      account: null,
      dryRun: false,
      prompt: "prompt de A",
      templatePhrase: "frase de A",
      calendarUrl: "https://agenda.example/a",
      alertTelegramChatId: "chat-de-A",
    });
  });

  it("adding another account's block leaves the general account unchanged", () => {
    const before = getSetterConfig("cuenta_a");
    process.env.SETTER_PROMPT__CUENTA_B = "prompt de B";
    process.env.SETTER_DRY_RUN__CUENTA_B = "false";
    expect(getSetterConfig("cuenta_a")).toEqual(before);
  });

  it("an account with its own block never inherits the general content", () => {
    process.env.SETTER_PROMPT__CUENTA_B = "prompt de B";
    const b = getSetterConfig("@Cuenta.B");
    expect(hasAccountSettings("cuenta.b")).toBe(true);
    expect(b.account).toBe("cuenta.b");
    expect(b.prompt).toBe("prompt de B");
    expect(b.templatePhrase).toBe("");
    expect(b.calendarUrl).toBe("");
    expect(b.links).toEqual([]);
    expect(b.ownerName).toBe("la cuenta");
    expect(b.contactLabel).toBe("Persona");
    expect(b.reminderAfterLink).not.toContain("A");
    expect(b.alertTelegramChatId).toBeUndefined();
    expect(b.dryRunTelegramChatId).toBeUndefined();
  });

  it("reads the prompt's links: the agenda first, then SETTER_LINKS, each account its own", () => {
    expect(getSetterConfig("cuenta_a").links).toEqual([{ placeholder: "ENLACE_AGENDA", url: "https://agenda.example/a" }]);
    process.env.SETTER_LINKS = "ENLACE_EXTRA=https://extra.example/a";
    expect(getSetterConfig("cuenta_a").links).toEqual([
      { placeholder: "ENLACE_AGENDA", url: "https://agenda.example/a" },
      { placeholder: "ENLACE_EXTRA", url: "https://extra.example/a" },
    ]);
    process.env.SETTER_LINKS__CUENTA_B =
      "ENLACE_ACTIVA=https://agenda.example/activa\\n[enlace_integra]=https://calendly.example/integra  basura sin=enlace ENLACE_ACTIVA=https://repetido.example";
    expect(getSetterConfig("cuenta.b").links).toEqual([
      { placeholder: "ENLACE_ACTIVA", url: "https://agenda.example/activa" },
      { placeholder: "ENLACE_INTEGRA", url: "https://calendly.example/integra" },
    ]);
  });

  it("an account's dry run defaults to true even when the general one is off", () => {
    process.env.SETTER_PROMPT__CUENTA_B = "prompt de B";
    expect(getSetterConfig("cuenta.b").dryRun).toBe(true);
    process.env.SETTER_DRY_RUN__CUENTA_B = "false";
    expect(getSetterConfig("cuenta.b").dryRun).toBe(false);
  });

  it("uses the account's own content and shares the technical settings", () => {
    Object.assign(process.env, {
      SETTER_PROMPT__CUENTA_B: "prompt de B",
      SETTER_OWNER_NAME__CUENTA_B: "B",
      SETTER_CALENDAR_URL__CUENTA_B: "https://agenda.example/b",
      SETTER_REMINDER_NO_REPLY__CUENTA_B: "recordatorio B",
      SETTER_ALERT_TELEGRAM_CHAT_ID__CUENTA_B: "chat-de-B",
      SETTER_EFFORT__CUENTA_B: "low",
    });
    const b = getSetterConfig("cuenta.b");
    expect(b).toMatchObject({
      ownerName: "B",
      calendarUrl: "https://agenda.example/b",
      reminderNoReply: "recordatorio B",
      alertTelegramChatId: "chat-de-B",
      // Shared: own value when set, general otherwise.
      effort: "low",
      model: "modelo-general",
      alertProvider: "telegram",
      telegramBotToken: "token-general",
    });
  });

  it("reads each account's own Anthropic key without giving it its own block", () => {
    process.env.ANTHROPIC_API_KEY__CUENTA_A = " sk-ant-de-A ";
    process.env.SETTER_PROMPT__CUENTA_B = "prompt de B";
    process.env.ANTHROPIC_API_KEY__CUENTA_B = "sk-ant-de-B";
    const a = getSetterConfig("cuenta_a");
    expect(a).toMatchObject({ account: null, prompt: "prompt de A", anthropicApiKey: "sk-ant-de-A" });
    expect(hasAccountSettings("cuenta_a")).toBe(false);
    expect(getSetterConfig("cuenta.b")).toMatchObject({ account: "cuenta.b", anthropicApiKey: "sk-ant-de-B" });
    // Without a username, or for an account without one, the general ANTHROPIC_API_KEY.
    expect(getSetterConfig().anthropicApiKey).toBeUndefined();
    expect(getSetterConfig("otra").anthropicApiKey).toBeUndefined();
  });

  it("takes new conversations only when the account says so, never by inheritance", () => {
    expect(getSetterConfig("cuenta_a").takeNewConversations).toBe(false);
    process.env.SETTER_TAKE_NEW_CONVERSATIONS = "true";
    expect(getSetterConfig("cuenta_a").takeNewConversations).toBe(true);
    // An account with its own block does not inherit the general value.
    process.env.SETTER_PROMPT__CUENTA_B = "prompt de B";
    expect(getSetterConfig("cuenta.b").takeNewConversations).toBe(false);
    process.env.SETTER_TAKE_NEW_CONVERSATIONS__CUENTA_B = "true";
    expect(getSetterConfig("cuenta.b").takeNewConversations).toBe(true);
    process.env.SETTER_TAKE_NEW_CONVERSATIONS__CUENTA_B = "false";
    expect(getSetterConfig("cuenta.b").takeNewConversations).toBe(false);
    // The general account is untouched by another account's block.
    expect(getSetterConfig("cuenta_a").takeNewConversations).toBe(true);
  });

  it("an account's take-new-conversations variable alone gives it its own block", () => {
    process.env.SETTER_TAKE_NEW_CONVERSATIONS__CUENTA_B = "true";
    expect(hasAccountSettings("cuenta.b")).toBe(true);
    const b = getSetterConfig("cuenta.b");
    expect(b).toMatchObject({ account: "cuenta.b", takeNewConversations: true, prompt: "", templatePhrase: "" });
    expect(setterActiveFor("cuenta.b")).toBe(false);
  });

  it("reads each campaign's promised link, each account its own", () => {
    expect(getSetterConfig("cuenta_a").resources).toEqual({});
    process.env.SETTER_RESOURCES = "auto_a=https://guia.example/a";
    expect(getSetterConfig("cuenta_a").resources).toEqual({ auto_a: "https://guia.example/a" });
    process.env.SETTER_RESOURCES__CUENTA_B =
      "cmwxiddh4000008jm4ckda4cd=https://openreply.example/r/-o7G0Bx-Ww\\nauto-2=http://guia.example/b\n basura sin=enlace =https://sin-id.example auto-2=https://repetido.example";
    expect(getSetterConfig("cuenta.b").resources).toEqual({
      cmwxiddh4000008jm4ckda4cd: "https://openreply.example/r/-o7G0Bx-Ww",
      "auto-2": "http://guia.example/b",
    });
    // Never inherited by an account with its own block.
    process.env.SETTER_PROMPT__OTRA = "prompt de otra";
    expect(getSetterConfig("otra").resources).toEqual({});
    delete process.env.SETTER_PROMPT__OTRA;
  });

  it("ignores empty per-account variables when deciding whether an account has its own block", () => {
    process.env.SETTER_TEMPLATE_PHRASE__CUENTA_B = "   ";
    expect(hasAccountSettings("cuenta.b")).toBe(false);
  });
});

describe("where the setter may act", () => {
  it("the web only needs the switch and the account list", () => {
    process.env.SETTER_PROMPT__CUENTA_B = "prompt de B";
    expect(setterListedFor("cuenta.b")).toBe(true);
    expect(setterListedFor("otra")).toBe(false);
    process.env.SETTER_ENABLED = "false";
    expect(setterListedFor("cuenta_a")).toBe(false);
  });

  it("the worker needs a prompt but not a template phrase", () => {
    process.env.SETTER_DRY_RUN__CUENTA_B = "true";
    expect(setterActiveFor("cuenta.b")).toBe(false);
    process.env.SETTER_PROMPT_PATH__CUENTA_B = "prompt-b.md";
    expect(setterActiveFor("cuenta.b")).toBe(true);
    expect(setterActiveFor("cuenta_a")).toBe(true);
    delete process.env.SETTER_PROMPT;
    expect(setterActiveFor("cuenta_a")).toBe(false);
  });
});
