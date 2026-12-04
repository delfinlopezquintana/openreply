import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ add: vi.fn(), set: vi.fn() }));
vi.mock("@/lib/queue/client", () => ({
  getDMQueue: () => ({ add: h.add }),
  getRedisConnection: () => ({ set: h.set, get: vi.fn() }),
  SETTER_REPLY_JOB_NAME: "setter-reply",
}));

import { enqueueSetterFromZernio } from "@/lib/setter/enqueue";

const account = { id: "acc1", instagramId: "ig1", username: "cuenta_prueba" };
const incoming = {
  id: "evt1",
  event: "message.received",
  account: { id: "za1", platform: "instagram" },
  message: { id: "z1", conversationId: "conv1", platformMessageId: "mid1", direction: "incoming", text: "hola", sender: { id: "p1", username: "ana" } },
  conversation: { id: "conv1" },
};

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(process.env, { SETTER_ENABLED: "true", SETTER_ACCOUNT_USERNAMES: "@Cuenta_Prueba", SETTER_DEBOUNCE_MS: "60000", SETTER_PROMPT: "prompt de prueba", SETTER_TEMPLATE_PHRASE: "gracias por seguirme" });
});

describe("setter enqueue from the Zernio webhook", () => {
  it("queues one debounced job per conversation and remembers the conversation id", async () => {
    await expect(enqueueSetterFromZernio({ payload: incoming, account })).resolves.toBe(true);
    expect(h.set).toHaveBeenCalledWith("setter:conv:acc1:p1", "conv1", "EX", expect.any(Number));
    expect(h.add).toHaveBeenCalledWith(
      "setter-reply",
      expect.objectContaining({ participantId: "p1", participantUsername: "ana", zernioConversationId: "conv1" }),
      expect.objectContaining({ delay: 60000, deduplication: expect.objectContaining({ id: "setter_acc1_p1", extend: true, replace: true }) })
    );
  });

  it("ignores other accounts, outgoing messages, button taps and a switched-off setter", async () => {
    await enqueueSetterFromZernio({ payload: incoming, account: { ...account, username: "otra" } });
    await enqueueSetterFromZernio({ payload: { ...incoming, message: { ...incoming.message, direction: "outgoing" } }, account });
    await enqueueSetterFromZernio({ payload: { ...incoming, metadata: { postbackPayload: "reveal:x" } }, account });
    await enqueueSetterFromZernio({ payload: { ...incoming, event: "comment.received" }, account });
    process.env.SETTER_ENABLED = "false";
    await enqueueSetterFromZernio({ payload: incoming, account });
    expect(h.add).not.toHaveBeenCalled();
  });

  it("the web only needs the switch and the account list: prompts and phrases stay in the worker", async () => {
    delete process.env.SETTER_PROMPT;
    delete process.env.SETTER_TEMPLATE_PHRASE;
    await expect(enqueueSetterFromZernio({ payload: incoming, account })).resolves.toBe(true);
    process.env.SETTER_PROMPT = "prompt de prueba";
    process.env.SETTER_TEMPLATE_PHRASE = "gracias por seguirme";
  });

  it("queues for every listed account, each with its own settings in the worker", async () => {
    process.env.SETTER_ACCOUNT_USERNAMES = "cuenta_prueba,otra";
    await enqueueSetterFromZernio({ payload: incoming, account: { ...account, id: "acc2", username: "otra" } });
    expect(h.add).toHaveBeenCalledWith("setter-reply", expect.objectContaining({ accountConnectionId: "acc2" }), expect.anything());
  });

  it("never throws into the webhook", async () => {
    h.add.mockRejectedValueOnce(new Error("redis down"));
    await expect(enqueueSetterFromZernio({ payload: incoming, account })).resolves.toBe(false);
  });
});
