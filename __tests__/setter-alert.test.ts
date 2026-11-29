import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ log: vi.fn() }));
vi.mock("@/lib/db/client", () => ({ prisma: { operationalEvent: { create: h.log } } }));

import { sendAlert } from "@/lib/setter/alert";
import type { SetterConfig } from "@/lib/setter/config";

const base = {
  alertProvider: "telegram",
  telegramBotToken: "tok",
  alertTelegramChatId: "111",
  dryRunTelegramChatId: "222",
} as SetterConfig;

const fetchMock = vi.fn();
beforeEach(() => {
  vi.clearAllMocks();
  h.log.mockResolvedValue({});
  fetchMock.mockResolvedValue({ ok: true, status: 200 });
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe("setter alerts", () => {
  it("sends owner alerts to the owner's Telegram chat and drafts to the reviewer's", async () => {
    await expect(sendAlert({ config: base, target: "owner", text: "hola" })).resolves.toBe("sent");
    await sendAlert({ config: base, target: "reviewer", text: "borrador" });
    expect(fetchMock.mock.calls[0][0]).toBe("https://api.telegram.org/bottok/sendMessage");
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({ chat_id: "111", text: "hola" });
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toMatchObject({ chat_id: "222" });
  });

  it("only logs when the provider is not configured", async () => {
    await expect(sendAlert({ config: { ...base, alertTelegramChatId: undefined }, target: "owner", text: "x" })).resolves.toBe("logged");
    await expect(sendAlert({ config: { ...base, alertProvider: "log" }, target: "owner", text: "x" })).resolves.toBe("logged");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(h.log).toHaveBeenCalledTimes(2);
  });

  it("logs a failed send instead of throwing", async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 403 });
    await expect(sendAlert({ config: base, target: "owner", text: "x" })).resolves.toBe("failed");
    expect(h.log.mock.calls[0][0].data.level).toBe("ERROR");
  });
});
