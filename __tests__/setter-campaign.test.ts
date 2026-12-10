import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  findUnique: vi.fn(),
  settingsFindUnique: vi.fn(),
  upsert: vi.fn(),
  update: vi.fn(),
  eventCreate: vi.fn(),
  stageCreate: vi.fn(),
  sendAlert: vi.fn(),
}));

vi.mock("@/lib/db/client", () => ({
  prisma: {
    setterConversation: { findUnique: h.findUnique, upsert: h.upsert, update: h.update },
    setterEvent: { create: h.eventCreate },
    setterStageChange: { create: h.stageCreate },
    setterAccountSettings: { findUnique: h.settingsFindUnique },
  },
}));
vi.mock("@/lib/setter/alert", () => ({ sendAlert: h.sendAlert, dmLink: (u: string) => `https://ig.me/m/${u}` }));

import { followUpHandsOverToSetter, handsOverToSetter, registerCampaignHandover, setterTakesCampaignsFor } from "@/lib/setter/campaign";

const saved = { ...process.env };
const account = { id: "acc1", instagramId: "ig1", username: "cuenta.b", provider: "ZERNIO" };
const input = {
  account,
  participantId: "p1",
  participantUsername: "ana",
  automationId: "auto1",
  keyword: "PALABRA",
  openingText: "¡Hola, ana! ¿Qué te gustaría mejorar?",
  openingMessageId: "mid-open",
};
const row = (overrides: Record<string, unknown> = {}) => ({
  id: "sc1",
  status: "ACTIVE",
  sourceAutomationId: null,
  sentTexts: [],
  sentMessageIds: [],
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  for (const key of Object.keys(process.env)) if (key.startsWith("SETTER_")) delete process.env[key];
  Object.assign(process.env, {
    SETTER_ENABLED: "true",
    SETTER_ACCOUNT_USERNAMES: "cuenta.b",
    SETTER_PROMPT__CUENTA_B: "prompt de B",
  });
  h.findUnique.mockResolvedValue(null);
  h.upsert.mockResolvedValue(row({ sourceAutomationId: "auto1" }));
  h.update.mockResolvedValue(row());
  h.eventCreate.mockResolvedValue({});
});

afterEach(() => {
  for (const key of Object.keys(process.env)) if (key.startsWith("SETTER_")) delete process.env[key];
  Object.assign(process.env, saved);
});

describe("campaign option", () => {
  it("only hands over on top of wait-for-a-reply with an opening message", () => {
    const base = { openingDmEnabled: true, openingDmMessage: "¿qué tal?", openingDmAwaitReply: true, openingDmHandToSetter: true };
    expect(handsOverToSetter(base)).toBe(true);
    expect(handsOverToSetter({ ...base, openingDmHandToSetter: false })).toBe(false);
    expect(handsOverToSetter({ ...base, openingDmAwaitReply: false })).toBe(false);
    expect(handsOverToSetter({ ...base, openingDmEnabled: false })).toBe(false);
    expect(handsOverToSetter({ ...base, openingDmMessage: " " })).toBe(false);
  });

  it("also hands over after a follow-up message, with the option on", () => {
    const base = { followUpEnabled: true, followUpMessage: "¿qué objetivo tienes?", openingDmHandToSetter: true };
    expect(followUpHandsOverToSetter(base)).toBe(true);
    expect(followUpHandsOverToSetter({ ...base, openingDmHandToSetter: false })).toBe(false);
    expect(followUpHandsOverToSetter({ ...base, followUpEnabled: false })).toBe(false);
    expect(followUpHandsOverToSetter({ ...base, followUpMessage: " " })).toBe(false);
  });
});

describe("registering a campaign conversation for the setter", () => {
  it("creates an active conversation with the campaign as its origin and the opening DM as the setter's own", async () => {
    await expect(registerCampaignHandover(input)).resolves.toBe(true);
    expect(h.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          instagramAccountId: "acc1",
          participantId: "p1",
          participantUsername: "ana",
          sourceAutomationId: "auto1",
          sentTexts: [input.openingText],
          sentMessageIds: ["mid-open"],
        }),
      })
    );
    expect(h.eventCreate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ kind: "CAMPAIGN_HANDOVER" }) }));
  });

  it("does nothing when the setter is off, the account is not listed, it has no prompt, or it is not on Zernio", async () => {
    process.env.SETTER_ENABLED = "false";
    await expect(registerCampaignHandover(input)).resolves.toBe(false);
    process.env.SETTER_ENABLED = "true";
    await expect(registerCampaignHandover({ ...input, account: { ...account, username: "otra" } })).resolves.toBe(false);
    delete process.env.SETTER_PROMPT__CUENTA_B;
    process.env.SETTER_DRY_RUN__CUENTA_B = "true";
    await expect(registerCampaignHandover(input)).resolves.toBe(false);
    process.env.SETTER_PROMPT__CUENTA_B = "prompt de B";
    await expect(registerCampaignHandover({ ...input, account: { ...account, provider: "META" } })).resolves.toBe(false);
    expect(h.upsert).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
  });

  it("registers in dry run too, so the setter can draft its answers", async () => {
    process.env.SETTER_DRY_RUN__CUENTA_B = "true";
    await expect(registerCampaignHandover(input)).resolves.toBe(true);
    expect(h.upsert).toHaveBeenCalledOnce();
  });

  it("keeps an active conversation and remembers the new opening DM as its own", async () => {
    h.findUnique.mockResolvedValue(row({ sourceAutomationId: "auto0" }));
    await expect(registerCampaignHandover(input)).resolves.toBe(true);
    expect(h.update).toHaveBeenCalledWith({
      where: { id: "sc1" },
      data: { sentTexts: { push: input.openingText }, sentMessageIds: { push: "mid-open" } },
    });
  });

  it("reopens a closed conversation for the new campaign", async () => {
    h.findUnique.mockResolvedValue(row({ status: "CLOSED", sourceAutomationId: "auto0" }));
    await expect(registerCampaignHandover(input)).resolves.toBe(true);
    expect(h.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "ACTIVE", sourceAutomationId: "auto1", reminderSentAt: null, createdAt: expect.any(Date) }),
      })
    );
  });

  it("never takes back a conversation the owner has, and tells the owner", async () => {
    process.env.SETTER_DRY_RUN__CUENTA_B = "false";
    for (const status of ["HANDED_OFF", "OWNER_TOOK_OVER"]) {
      h.findUnique.mockResolvedValue(row({ status }));
      await expect(registerCampaignHandover(input)).resolves.toBe(false);
    }
    expect(h.update).not.toHaveBeenCalled();
    expect(h.sendAlert).toHaveBeenCalledTimes(2);
    expect(h.sendAlert).toHaveBeenCalledWith(expect.objectContaining({ target: "owner", text: expect.stringContaining("@ana") }));
  });

  it("never throws into the campaign", async () => {
    h.findUnique.mockRejectedValue(new Error("db down"));
    await expect(registerCampaignHandover(input)).resolves.toBe(false);
  });
});

describe("new campaigns start with the hand-over on where the setter is live", () => {
  it("is on for a listed account with the setter set up", async () => {
    expect(await setterTakesCampaignsFor(account)).toBe(true);
  });

  it("is on for an account run only by setter v2", async () => {
    delete process.env.SETTER_PROMPT__CUENTA_B;
    process.env.SETTER_V2_ENABLED = "true";
    h.settingsFindUnique.mockResolvedValue({ engine: "V2" });
    expect(await setterTakesCampaignsFor(account)).toBe(true);
  });

  it("is off for an account the setter does not run", async () => {
    expect(await setterTakesCampaignsFor({ ...account, username: "otra.cuenta" })).toBe(false);
    expect(await setterTakesCampaignsFor({ ...account, provider: "META" })).toBe(false);
  });

  it("is off when v2 is not on for the account", async () => {
    delete process.env.SETTER_PROMPT__CUENTA_B;
    process.env.SETTER_V2_ENABLED = "true";
    h.settingsFindUnique.mockResolvedValue({ engine: "SHADOW" });
    expect(await setterTakesCampaignsFor(account)).toBe(false);
  });
});
