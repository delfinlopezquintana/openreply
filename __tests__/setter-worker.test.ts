import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Job } from "bullmq";
import type { ThreadMessage } from "@/lib/setter/thread";

const h = vi.hoisted(() => {
  const record = {
    id: "sc1",
    instagramAccountId: "acc1",
    participantId: "p1",
    participantUsername: "ana",
    zernioConversationId: "conv1",
    status: "ACTIVE",
    phase: null,
    statusReason: null,
    sentMessageIds: [] as string[],
    sentTexts: [] as string[],
    linkSent: false,
    turns: 0,
    lastIncomingAt: null,
    lastReplyAt: null,
    reminderSentAt: null as Date | null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  return {
    record,
    findUnique: vi.fn(),
    upsert: vi.fn(),
    update: vi.fn(),
    eventCreate: vi.fn(),
    accountFind: vi.fn(),
    automationFind: vi.fn(),
    fetchThread: vi.fn(),
    generateReply: vi.fn(),
    sendDirectMessage: vi.fn(),
    sendAlert: vi.fn(),
    queueAdd: vi.fn(),
    getJob: vi.fn(),
    remembered: vi.fn(),
    eventFindMany: vi.fn(),
    stageCreate: vi.fn(),
    lessonFindMany: vi.fn(),
    settingsFind: vi.fn(),
  };
});

vi.mock("@/lib/db/client", () => ({
  prisma: {
    setterConversation: { findUnique: h.findUnique, upsert: h.upsert, update: h.update },
    setterEvent: { create: h.eventCreate, findMany: h.eventFindMany },
    setterStageChange: { create: h.stageCreate },
    setterLesson: { findMany: h.lessonFindMany },
    instagramAccount: { findUnique: h.accountFind },
    automation: { findUnique: h.automationFind },
    setterAccountSettings: { findUnique: h.settingsFind },
    operationalEvent: { create: vi.fn().mockResolvedValue({}) },
  },
}));
vi.mock("@/lib/instagram/context", () => ({
  createInstagramContext: vi.fn().mockResolvedValue({ provider: "ZERNIO", apiKey: "k", accountId: "za1", instagramId: "ig1" }),
}));
vi.mock("@/lib/instagram/send-messages", () => ({ sendDirectMessage: h.sendDirectMessage }));
vi.mock("@/lib/setter/thread", () => ({ fetchThread: h.fetchThread }));
vi.mock("@/lib/setter/brain", () => ({ generateReply: h.generateReply }));
vi.mock("@/lib/setter/alert", () => ({ sendAlert: h.sendAlert, dmLink: (u: string) => `https://ig.me/m/${u}` }));
vi.mock("@/lib/setter/enqueue", () => ({ rememberedConversationId: h.remembered }));
vi.mock("@/lib/queue/client", () => ({
  getDMQueue: () => ({ add: h.queueAdd, getJob: h.getJob }),
  SETTER_REMINDER_JOB_NAME: "setter-reminder",
}));

import { processSetterReminder, processSetterReply, setterOwnsConversation } from "@/lib/setter/worker";
import { ZernioApiError } from "@/lib/zernio/client";

const TEMPLATE = "hola! 🙂 gracias por seguirme… ¿qué te trajo por aquí?";
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);
let seq = 0;
const msg = (direction: ThreadMessage["direction"], text: string, minutes: number, extra: Partial<ThreadMessage> = {}): ThreadMessage => ({
  id: `m${++seq}`, direction, text, createdAt: ago(minutes), sentVia: null, hasAttachments: false, ...extra,
});

const replyJob = {
  id: "job1",
  data: { accountConnectionId: "acc1", instagramAccountId: "ig1", participantId: "p1", participantUsername: "ana", zernioConversationId: "conv1" },
} as unknown as Job<never>;

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(process.env, {
    SETTER_ENABLED: "true",
    SETTER_ACCOUNT_USERNAMES: "cuenta_prueba",
    SETTER_PROMPT: "prompt de prueba",
    SETTER_TEMPLATE_PHRASE: "gracias por seguirme",
    SETTER_DRY_RUN: "false",
    SETTER_BUBBLE_DELAY_MS: "0",
  });
  h.accountFind.mockResolvedValue({ id: "acc1", provider: "ZERNIO", username: "cuenta_prueba", instagramId: "ig1", workspaceId: "w1", zernioAccountId: "za1", accessToken: "" });
  h.findUnique.mockResolvedValue(null);
  h.upsert.mockResolvedValue({ ...h.record });
  h.update.mockImplementation(async ({ data }) => ({ ...h.record, ...data }));
  h.eventCreate.mockResolvedValue({ id: "ev1" });
  h.eventFindMany.mockResolvedValue([]);
  h.stageCreate.mockResolvedValue({});
  h.lessonFindMany.mockResolvedValue([]);
  h.sendDirectMessage.mockImplementation(async () => ({ message_id: `sent${++seq}` }));
  h.getJob.mockResolvedValue(null);
});

describe("setter reply job", () => {
  it("takes on a template conversation, sends each bubble and schedules one reminder", async () => {
    h.fetchThread.mockResolvedValue([msg("outgoing", TEMPLATE, 120), msg("incoming", "piloto automático total", 2)]);
    h.generateReply.mockResolvedValue({ mensajes: ["te entiendo 🤍", "¿cuánto tiempo llevas así?"], accion: "seguir", motivo: "sigue", fase: "fase 1" });

    await processSetterReply(replyJob);

    expect(h.upsert).toHaveBeenCalledOnce();
    expect(h.sendDirectMessage).toHaveBeenCalledTimes(2);
    expect(h.sendDirectMessage.mock.calls.map((c) => c[0].message)).toEqual(["te entiendo 🤍", "¿cuánto tiempo llevas así?"]);
    // Each bubble gets its own idempotency key.
    expect(new Set(h.sendDirectMessage.mock.calls.map((c) => c[0].context.operationId)).size).toBe(2);
    expect(h.queueAdd).toHaveBeenCalledWith("setter-reminder", expect.objectContaining({ setterConversationId: "sc1" }), expect.objectContaining({ jobId: "setter_reminder_sc1" }));
    const delay = h.queueAdd.mock.calls[0][2].delay / 3_600_000;
    expect(delay).toBeGreaterThan(19.9);
    expect(delay).toBeLessThan(22);
  });

  it("does not count the agenda link as sent when there is no link to send", async () => {
    h.fetchThread.mockResolvedValue([msg("outgoing", TEMPLATE, 120), msg("incoming", "piloto automático total", 2)]);
    h.generateReply.mockResolvedValue({ mensajes: ["¿desde cuándo te pasa?"], accion: "seguir", motivo: "sigue", fase: "fase 1" });
    await processSetterReply(replyJob);
    expect(h.update).toHaveBeenCalled();
    expect(h.update.mock.calls.some(([arg]) => arg.data.linkSent)).toBe(false);
  });

  it("does nothing on conversations without the template", async () => {
    h.fetchThread.mockResolvedValue([msg("outgoing", "hola, gracias!", 120), msg("incoming", "CAMBIO", 2)]);
    await processSetterReply(replyJob);
    expect(h.generateReply).not.toHaveBeenCalled();
    expect(h.upsert).not.toHaveBeenCalled();
    expect(h.sendDirectMessage).not.toHaveBeenCalled();
  });

  it("in dry run drafts the reply for the reviewer and sends nothing to the person", async () => {
    process.env.SETTER_DRY_RUN = "true";
    h.fetchThread.mockResolvedValue([msg("outgoing", TEMPLATE, 120), msg("incoming", "dudo de si soy capaz", 2)]);
    h.generateReply.mockResolvedValue({ mensajes: ["gracias por decírmelo 🤍"], accion: "seguir", motivo: "sigue", fase: "fase 1" });

    await processSetterReply(replyJob);

    expect(h.sendDirectMessage).not.toHaveBeenCalled();
    expect(h.queueAdd).not.toHaveBeenCalled();
    expect(h.sendAlert).toHaveBeenCalledWith(expect.objectContaining({ target: "reviewer", text: expect.stringContaining("gracias por decírmelo") }));
  });

  it("marks the conversation as the owner's when she typed in the app", async () => {
    h.findUnique.mockResolvedValue({ ...h.record, createdAt: ago(60) });
    h.fetchThread.mockResolvedValue([msg("outgoing", TEMPLATE, 120), msg("incoming", "hola", 50), msg("outgoing", "te escribo yo ahora", 30), msg("incoming", "vale", 2)]);
    await processSetterReply(replyJob);
    expect(h.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "OWNER_TOOK_OVER" }) }));
    expect(h.generateReply).not.toHaveBeenCalled();
  });

  describe("when the owner steps in while the setter is writing", () => {
    const base = () => [msg("outgoing", TEMPLATE, 120), msg("incoming", "por la tarde cualquier día menos miércoles", 2)];
    const twoBubbles = { mensajes: ["Perfecto !!!", "Te dejo mi agenda"], accion: "seguir", motivo: "sigue", fase: "fase 5" };

    it("sends nothing when the owner wrote after the reply was decided", async () => {
      const thread = base();
      h.fetchThread.mockResolvedValueOnce(thread).mockResolvedValueOnce([...thread, msg("outgoing", "Genial Rocio !", 0)]);
      h.generateReply.mockResolvedValue(twoBubbles);
      await processSetterReply(replyJob);
      expect(h.sendDirectMessage).not.toHaveBeenCalled();
      expect(h.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "OWNER_TOOK_OVER" }) }));
      expect(h.eventCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ kind: "TAKEOVER", detail: expect.objectContaining({ during: "reply", sentBubbles: 0 }) }) });
      // No reminder for a conversation the owner has now.
      expect(h.queueAdd).not.toHaveBeenCalledWith("setter-reminder", expect.anything(), expect.anything());
    });

    it("stops between bubbles: what went out stays, the rest is not sent", async () => {
      const thread = base();
      h.fetchThread
        .mockResolvedValueOnce(thread)
        .mockResolvedValueOnce(thread)
        .mockResolvedValueOnce([...thread, msg("outgoing", "Perfecto !!!", 0, { sentVia: "api" }), msg("outgoing", "Genial Rocio !", 0)]);
      h.generateReply.mockResolvedValue(twoBubbles);
      await processSetterReply(replyJob);
      expect(h.sendDirectMessage.mock.calls.map((c) => c[0].message)).toEqual(["Perfecto !!!"]);
      expect(h.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "OWNER_TOOK_OVER" }) }));
    });

    it("is not fooled by its own bubbles, campaign sends or old automation buttons", async () => {
      const thread = base();
      const card = msg("outgoing", "", 0, { attachmentTypes: ["template"], hasAttachments: true });
      h.fetchThread
        .mockResolvedValueOnce(thread)
        // Before the first bubble: only an old automation card has appeared.
        .mockResolvedValueOnce([...thread, card])
        .mockResolvedValue([
          ...thread,
          card,
          msg("outgoing", "Perfecto !!!", 0, { sentVia: "api" }),
          // Zernio may return the setter's bubble without sentVia for a moment: its text gives it away.
          msg("outgoing", "Perfecto !!!", 0),
        ]);
      h.generateReply.mockResolvedValue(twoBubbles);
      await processSetterReply(replyJob);
      expect(h.sendDirectMessage).toHaveBeenCalledTimes(2);
      expect(h.update.mock.calls.some(([arg]) => arg.data.status === "OWNER_TOOK_OVER")).toBe(false);
    });

    it("still sends when the thread cannot be read before a bubble", async () => {
      const thread = base();
      h.fetchThread.mockResolvedValueOnce(thread).mockRejectedValueOnce(new Error("zernio down")).mockResolvedValue(thread);
      h.generateReply.mockResolvedValue(twoBubbles);
      vi.spyOn(console, "error").mockImplementation(() => {});
      await processSetterReply(replyJob);
      expect(h.sendDirectMessage).toHaveBeenCalledTimes(2);
    });
  });

  it("sends the crisis message, then hands off to the owner without a reminder", async () => {
    h.fetchThread.mockResolvedValue([msg("outgoing", TEMPLATE, 120), msg("incoming", "no quiero seguir viviendo", 2)]);
    h.generateReply.mockResolvedValue({ mensajes: ["gracias por confiar en mí… 024"], accion: "pasar_a_humano", motivo: "posible crisis", fase: "fase 1" });

    await processSetterReply(replyJob);

    expect(h.sendDirectMessage).toHaveBeenCalledOnce();
    expect(h.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "HANDED_OFF", statusReason: "posible crisis" }) }));
    expect(h.sendAlert).toHaveBeenCalledWith(expect.objectContaining({ target: "owner", text: expect.stringContaining("posible crisis") }));
    expect(h.queueAdd).not.toHaveBeenCalled();
  });

  it("hands off when Instagram refuses the send (thread owned by another app)", async () => {
    h.fetchThread.mockResolvedValue([msg("outgoing", TEMPLATE, 120), msg("incoming", "hola", 2)]);
    h.generateReply.mockResolvedValue({ mensajes: ["hola!"], accion: "seguir", motivo: "sigue", fase: "fase 1" });
    h.sendDirectMessage.mockRejectedValue(new ZernioApiError(409));

    await processSetterReply(replyJob);

    expect(h.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "HANDED_OFF" }) }));
    expect(h.sendAlert).toHaveBeenCalledWith(expect.objectContaining({ target: "owner" }));
  });

  it("hands off instead of guessing when the model fails", async () => {
    h.fetchThread.mockResolvedValue([msg("outgoing", TEMPLATE, 120), msg("incoming", "hola", 2)]);
    h.generateReply.mockRejectedValue(new Error("boom"));
    await processSetterReply(replyJob);
    expect(h.sendDirectMessage).not.toHaveBeenCalled();
    expect(h.sendAlert).toHaveBeenCalledWith(expect.objectContaining({ target: "owner" }));
  });

  it("does not answer after Meta's 24 h window", async () => {
    h.fetchThread.mockResolvedValue([msg("outgoing", TEMPLATE, 30 * 60), msg("incoming", "hola", 24 * 60)]);
    await processSetterReply(replyJob);
    expect(h.generateReply).not.toHaveBeenCalled();
  });
});

describe("setter reminder job", () => {
  const reminderJob = { data: { accountConnectionId: "acc1", instagramAccountId: "ig1", participantId: "p1", setterConversationId: "sc1" } } as unknown as Job<never>;

  it("sends the single reminder when her last message went unanswered", async () => {
    h.findUnique.mockResolvedValue({ ...h.record, sentTexts: ["¿cuánto tiempo llevas así?"] });
    h.fetchThread.mockResolvedValue([msg("outgoing", TEMPLATE, 1400), msg("incoming", "uf", 21 * 60), msg("outgoing", "¿cuánto tiempo llevas así?", 21 * 60 - 1, { sentVia: "api" })]);
    await processSetterReminder(reminderJob);
    expect(h.sendDirectMessage).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("¿todo bien?") }));
  });

  it("uses the agenda reminder once the link went out", async () => {
    h.findUnique.mockResolvedValue({ ...h.record, linkSent: true, sentTexts: ["aquí tienes el enlace"] });
    h.fetchThread.mockResolvedValue([msg("incoming", "sí!", 21 * 60), msg("outgoing", "aquí tienes el enlace", 21 * 60 - 1)]);
    await processSetterReminder(reminderJob);
    expect(h.sendDirectMessage).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("hueco") }));
  });

  it("skips when she already wrote back, a reminder went out, or the conversation is not active", async () => {
    h.findUnique.mockResolvedValue({ ...h.record });
    h.fetchThread.mockResolvedValue([msg("outgoing", "pregunta", 300), msg("incoming", "respuesta", 200)]);
    await processSetterReminder(reminderJob);
    h.findUnique.mockResolvedValue({ ...h.record, reminderSentAt: new Date() });
    await processSetterReminder(reminderJob);
    h.findUnique.mockResolvedValue({ ...h.record, status: "CLOSED" });
    await processSetterReminder(reminderJob);
    expect(h.sendDirectMessage).not.toHaveBeenCalled();
  });
});

describe("keyword campaigns and the setter", () => {
  it("keeps campaigns out of conversations the setter runs, but not in dry run", async () => {
    h.findUnique.mockResolvedValue({ id: "sc1" });
    await expect(setterOwnsConversation({ accountConnectionId: "acc1", participantId: "p1" })).resolves.toBe(true);
    process.env.SETTER_DRY_RUN = "true";
    await expect(setterOwnsConversation({ accountConnectionId: "acc1", participantId: "p1" })).resolves.toBe(false);
  });

  it("keeps campaigns out of a v2-only account's conversations (no legacy prompt)", async () => {
    delete process.env.SETTER_PROMPT;
    process.env.SETTER_V2_ENABLED = "true";
    h.findUnique.mockResolvedValue({ id: "sc1" });
    h.settingsFind.mockResolvedValue({ engine: "V2" });
    try {
      await expect(setterOwnsConversation({ accountConnectionId: "acc1", participantId: "p1" })).resolves.toBe(true);
      h.settingsFind.mockResolvedValue({ engine: "SHADOW" });
      await expect(setterOwnsConversation({ accountConnectionId: "acc1", participantId: "p1" })).resolves.toBe(false);
      h.settingsFind.mockResolvedValue({ engine: "V2" });
      h.findUnique.mockResolvedValue(null);
      await expect(setterOwnsConversation({ accountConnectionId: "acc1", participantId: "p1" })).resolves.toBe(false);
    } finally {
      delete process.env.SETTER_V2_ENABLED;
    }
  });

  it("claims a conversation whose last owner message is the template", async () => {
    h.remembered.mockResolvedValue("conv1");
    h.fetchThread.mockResolvedValue([msg("outgoing", TEMPLATE, 120), msg("incoming", "cambio", 0)]);
    await expect(setterOwnsConversation({ accountConnectionId: "acc1", participantId: "p1" })).resolves.toBe(true);
    h.fetchThread.mockResolvedValue([msg("outgoing", "hola!", 120), msg("incoming", "cambio", 0)]);
    await expect(setterOwnsConversation({ accountConnectionId: "acc1", participantId: "p1" })).resolves.toBe(false);
  });
});

describe("an account with its own settings and campaign hand-overs", () => {
  const OPENING = "¡Hola, ana! 🙌 ¿Qué te gustaría mejorar ahora mismo?";
  const OWN = {
    SETTER_ACCOUNT_USERNAMES: "cuenta_prueba,cuenta_b",
    SETTER_PROMPT__CUENTA_B: "prompt de B",
    SETTER_DRY_RUN__CUENTA_B: "false",
    SETTER_ALERT_TELEGRAM_CHAT_ID__CUENTA_B: "chat-de-B",
    SETTER_DRYRUN_TELEGRAM_CHAT_ID__CUENTA_B: "revisor-de-B",
  };
  const handedOver = (overrides: Record<string, unknown> = {}) => ({
    ...h.record,
    sourceAutomationId: "auto1",
    zernioConversationId: null,
    createdAt: ago(11),
    sentTexts: [OPENING],
    ...overrides,
  });

  beforeEach(() => {
    Object.assign(process.env, OWN);
    h.accountFind.mockResolvedValue({ id: "acc1", provider: "ZERNIO", username: "cuenta_b", instagramId: "ig1", workspaceId: "w1", zernioAccountId: "za1", accessToken: "" });
    h.automationFind.mockResolvedValue({ keywords: ["PALABRA"] });
  });

  afterEach(() => {
    for (const key of Object.keys(process.env)) if (key.endsWith("__CUENTA_B")) delete process.env[key];
  });

  it("without a template phrase, does not even read Zernio for conversations nobody handed over", async () => {
    await processSetterReply(replyJob);
    expect(h.fetchThread).not.toHaveBeenCalled();
    expect(h.generateReply).not.toHaveBeenCalled();
  });

  it("answers a handed-over conversation, tells the model the keyword and saves Zernio's conversation id", async () => {
    h.findUnique.mockResolvedValue(handedOver());
    h.fetchThread.mockResolvedValue([msg("outgoing", OPENING, 10, { sentVia: "api" }), msg("incoming", "perder grasa, llevo años igual", 2)]);
    h.generateReply.mockResolvedValue({ mensajes: ["Te entiendo 🙌", "¿Desde cuándo te pasa?"], accion: "seguir", motivo: "sigue", fase: "fase 2" });

    await processSetterReply(replyJob);

    expect(h.upsert).not.toHaveBeenCalled();
    expect(h.generateReply).toHaveBeenCalledWith(expect.objectContaining({ handover: expect.objectContaining({ keywords: ["PALABRA"] }) }));
    expect(h.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ zernioConversationId: "conv1" }) }));
    expect(h.sendDirectMessage).toHaveBeenCalledTimes(2);
  });

  it("remembers the link went out, whichever of the account's links it was", async () => {
    process.env.SETTER_LINKS__CUENTA_B = "ENLACE_ACTIVA=https://agenda.example/activa ENLACE_INTEGRA=https://calendly.example/integra";
    h.findUnique.mockResolvedValue(handedOver({ zernioConversationId: "conv1" }));
    h.fetchThread.mockResolvedValue([msg("outgoing", OPENING, 10, { sentVia: "api" }), msg("incoming", "vale, me parece bien", 2)]);
    h.generateReply.mockResolvedValue({ mensajes: ["Te dejo aquí el enlace 👇", "https://calendly.example/integra"], accion: "seguir", motivo: "enlace", fase: "fase 9 · enlace" });

    await processSetterReply(replyJob);

    expect(h.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ linkSent: true }) }));
  });

  it("uses the account's own alert chat when it hands off", async () => {
    h.findUnique.mockResolvedValue(handedOver({ zernioConversationId: "conv1" }));
    h.fetchThread.mockResolvedValue([msg("outgoing", OPENING, 10, { sentVia: "api" }), msg("incoming", "tomo metformina, ¿puedo hacer ayuno?", 2)]);
    h.generateReply.mockResolvedValue({ mensajes: ["Esto prefiero verlo contigo en persona."], accion: "pasar_a_humano", motivo: "medicación", fase: "fase 2" });

    await processSetterReply(replyJob);

    expect(h.sendAlert).toHaveBeenCalledWith(expect.objectContaining({ target: "owner", config: expect.objectContaining({ alertTelegramChatId: "chat-de-B" }) }));
  });

  it("in dry run drafts its answer even after the campaign's fixed follow-up went out", async () => {
    process.env.SETTER_DRY_RUN__CUENTA_B = "true";
    h.findUnique.mockResolvedValue(handedOver({ zernioConversationId: "conv1" }));
    h.fetchThread.mockResolvedValue([
      msg("outgoing", OPENING, 10, { sentVia: "api" }),
      msg("incoming", "perder grasa", 3),
      msg("outgoing", "Te dejo aquí la agenda", 2, { sentVia: "api" }),
    ]);
    h.generateReply.mockResolvedValue({ mensajes: ["Te entiendo 🙌"], accion: "seguir", motivo: "sigue", fase: "fase 2" });

    await processSetterReply(replyJob);

    expect(h.generateReply.mock.calls[0][0].thread).toHaveLength(2);
    expect(h.sendDirectMessage).not.toHaveBeenCalled();
    expect(h.sendAlert).toHaveBeenCalledWith(expect.objectContaining({ target: "reviewer", config: expect.objectContaining({ dryRunTelegramChatId: "revisor-de-B" }) }));
  });

  it("the account's dry run defaults to on, whatever the general setting says", async () => {
    delete process.env.SETTER_DRY_RUN__CUENTA_B;
    expect(process.env.SETTER_DRY_RUN).toBe("false");
    h.findUnique.mockResolvedValue({ id: "sc1" });
    await expect(setterOwnsConversation({ accountConnectionId: "acc1", participantId: "p1" })).resolves.toBe(false);
    process.env.SETTER_DRY_RUN__CUENTA_B = "false";
    await expect(setterOwnsConversation({ accountConnectionId: "acc1", participantId: "p1" })).resolves.toBe(true);

    delete process.env.SETTER_DRY_RUN__CUENTA_B;
    h.findUnique.mockResolvedValue({ ...handedOver({ zernioConversationId: "conv1" }), sentTexts: ["¿Desde cuándo?"] });
    h.fetchThread.mockResolvedValue([msg("incoming", "uf", 21 * 60), msg("outgoing", "¿Desde cuándo?", 21 * 60 - 1)]);
    await processSetterReminder({ data: { accountConnectionId: "acc1", instagramAccountId: "ig1", participantId: "p1", setterConversationId: "sc1" } } as unknown as Job<never>);
    expect(h.sendDirectMessage).not.toHaveBeenCalled();
  });

  it("keeps the first account on the general settings", async () => {
    h.accountFind.mockResolvedValue({ id: "acc1", provider: "ZERNIO", username: "cuenta_prueba", instagramId: "ig1", workspaceId: "w1", zernioAccountId: "za1", accessToken: "" });
    h.fetchThread.mockResolvedValue([msg("outgoing", TEMPLATE, 120), msg("incoming", "hola", 2)]);
    h.generateReply.mockResolvedValue({ mensajes: ["hola!"], accion: "seguir", motivo: "sigue", fase: "fase 1" });
    await processSetterReply(replyJob);
    expect(h.generateReply).toHaveBeenCalledWith(expect.objectContaining({ config: expect.objectContaining({ account: null, prompt: "prompt de prueba" }), handover: undefined }));
    expect(h.sendDirectMessage).toHaveBeenCalledOnce();
  });
});

describe("calls, notices, stages and drafts", () => {
  const OPENING = "¡Hola, ana! 🙌 ¿Qué te gustaría mejorar ahora mismo?";
  const extra = { programa: "sin_decidir", hueco: null, avisar: null, llamada_reservada: false };
  const handedOver = (overrides: Record<string, unknown> = {}) => ({
    ...h.record,
    stage: "OPEN",
    sourceAutomationId: "auto1",
    zernioConversationId: "conv1",
    createdAt: ago(30),
    sentTexts: [OPENING],
    ...overrides,
  });

  beforeEach(() => {
    Object.assign(process.env, {
      SETTER_ACCOUNT_USERNAMES: "cuenta_c",
      SETTER_PROMPT__CUENTA_C: "prompt de C",
      SETTER_DRY_RUN__CUENTA_C: "false",
      SETTER_OWNER_NAME__CUENTA_C: "Ana",
      SETTER_PUBLIC_URL: "https://app.example",
      ENCRYPTION_KEY: "a".repeat(64),
    });
    h.accountFind.mockResolvedValue({ id: "acc1", provider: "ZERNIO", username: "cuenta_c", instagramId: "ig1", workspaceId: "w1", zernioAccountId: "za1", accessToken: "" });
    h.automationFind.mockResolvedValue({ keywords: ["CAMBIO"] });
    h.update.mockImplementation(async ({ data }) => ({ ...handedOver(), ...((await h.findUnique()) ?? {}), ...data }));
  });

  afterEach(() => {
    for (const key of Object.keys(process.env)) if (key.endsWith("__CUENTA_C")) delete process.env[key];
    delete process.env.SETTER_PUBLIC_URL;
  });

  it("asks the owner to book the call, moves the stage and schedules no reminder", async () => {
    h.findUnique.mockResolvedValue(handedOver());
    h.fetchThread.mockResolvedValue([msg("outgoing", OPENING, 20, { sentVia: "api" }), msg("incoming", "el jueves por la tarde, soy de Perú, ana@example.com", 2)]);
    h.generateReply.mockResolvedValue({
      ...extra,
      mensajes: ["Genial, lo miro y te confirmo 😄💪🏻"],
      accion: "pedir_hueco",
      motivo: "quiere perder grasa",
      fase: "fase 9",
      programa: "Activa",
      hueco: { disponibilidad: "jueves por la tarde", zona_horaria: "Perú", correo: "ana@example.com" },
    });

    await processSetterReply(replyJob);

    expect(h.sendDirectMessage).toHaveBeenCalledOnce();
    expect(h.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ program: "activa" }) }));
    expect(h.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ stage: "SLOT_REQUESTED" }) }));
    expect(h.stageCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ fromStage: "OPEN", toStage: "SLOT_REQUESTED", dryRun: false }) });
    const alert = h.sendAlert.mock.calls.find(([arg]) => arg.target === "owner")?.[0];
    expect(alert.details).toEqual(expect.arrayContaining(["Disponibilidad: jueves por la tarde", "Zona horaria: Perú", "Correo: ana@example.com"]));
    expect(alert.links[0].url).toMatch(/^https:\/\/app\.example\/setter\/[\w-]+\.[\w-]+$/);
    expect(h.queueAdd).not.toHaveBeenCalled();
  });

  it("marks a second call request in the same conversation as new data", async () => {
    h.findUnique.mockResolvedValue(handedOver({ stage: "SLOT_REQUESTED" }));
    h.fetchThread.mockResolvedValue([msg("outgoing", OPENING, 20, { sentVia: "api" }), msg("incoming", "mi correo es ana@example.com", 2)]);
    h.generateReply.mockResolvedValue({ ...extra, mensajes: ["Perfecto !!!"], accion: "pedir_hueco", motivo: "da el correo", fase: "fase 5", programa: "activa", hueco: { disponibilidad: "jueves", zona_horaria: "Perú", correo: "ana@example.com" } });

    await processSetterReply(replyJob);

    const alert = h.sendAlert.mock.calls.find(([arg]) => arg.target === "owner")?.[0];
    expect(alert.subject).toBe("Datos nuevos · Llamada: @ana (activa)");
    expect(h.stageCreate).not.toHaveBeenCalled();
  });

  it("tells the owner something once while it keeps talking", async () => {
    h.findUnique.mockResolvedValue(handedOver());
    h.fetchThread.mockResolvedValue([msg("outgoing", OPENING, 20, { sentVia: "api" }), msg("incoming", "tomo omeprazol desde hace años", 2)]);
    h.generateReply.mockResolvedValue({ ...extra, mensajes: ["Te entiendo, yo también pasé por ahí."], accion: "seguir", motivo: "sigue", fase: "fase 4", avisar: "toma omeprazol" });

    await processSetterReply(replyJob);
    const notices = () => h.sendAlert.mock.calls.filter(([arg]) => String(arg.text).includes("para que lo sepas"));
    expect(notices()).toHaveLength(1);
    expect(notices()[0][0].target).toBe("owner");

    h.eventFindMany.mockResolvedValue([{ id: "n1" }]);
    await processSetterReply(replyJob);
    expect(notices()).toHaveLength(1);
  });

  it("counts a booked call even when it closes the conversation", async () => {
    h.findUnique.mockResolvedValue(handedOver({ stage: "LINK_SENT" }));
    h.fetchThread.mockResolvedValue([msg("outgoing", OPENING, 20, { sentVia: "api" }), msg("incoming", "ya está, he reservado el martes", 2)]);
    h.generateReply.mockResolvedValue({ ...extra, mensajes: ["Genial, nos vemos el martes 😄"], accion: "cerrar", motivo: "ha reservado", fase: "fase 10", llamada_reservada: true });

    await processSetterReply(replyJob);

    expect(h.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "CLOSED" }) }));
    expect(h.stageCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ toStage: "CALL_BOOKED" }) });
    expect(h.stageCreate).not.toHaveBeenCalledWith({ data: expect.objectContaining({ toStage: "CLOSED" }) });
  });

  it("marks the conversation handed off when the owner types in it", async () => {
    h.findUnique.mockResolvedValue(handedOver({ createdAt: ago(60) }));
    h.fetchThread.mockResolvedValue([msg("outgoing", OPENING, 50, { sentVia: "api" }), msg("outgoing", "te escribo yo", 30), msg("incoming", "vale", 2)]);
    await processSetterReply(replyJob);
    expect(h.stageCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ fromStage: "OPEN", toStage: "HANDED_OFF" }) });
  });

  it("in dry run carries on from its earlier drafts and sends the reviewer a link to correct this one", async () => {
    process.env.SETTER_DRY_RUN__CUENTA_C = "true";
    h.findUnique.mockResolvedValue(handedOver());
    h.fetchThread.mockResolvedValue([
      msg("outgoing", OPENING, 20, { sentVia: "api" }),
      msg("incoming", "perder grasa", 15),
      msg("incoming", "desde hace dos años", 2),
    ]);
    h.eventFindMany.mockResolvedValue([
      { id: "d1", createdAt: ago(14), detail: { mensajes: ["¿Desde cuándo?"], review: { status: "corrected", mensajes: ["¿Desde cuándo llevas así?"] } } },
    ]);
    h.generateReply.mockResolvedValue({ ...extra, mensajes: ["Dos años es mucho tiempo."], accion: "pedir_hueco", motivo: "encaja", fase: "fase 9", programa: "activa", hueco: { disponibilidad: "lunes", zona_horaria: "", correo: "" } });

    await processSetterReply(replyJob);

    const thread = h.generateReply.mock.calls[0][0].thread as ThreadMessage[];
    expect(thread.map((m) => m.text)).toEqual([OPENING, "perder grasa", "¿Desde cuándo llevas así?", "desde hace dos años"]);
    expect(thread[2].sentVia).toBe("draft");
    expect(h.sendDirectMessage).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ stage: "SLOT_REQUESTED" }) }));
    expect(h.stageCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ toStage: "SLOT_REQUESTED", dryRun: true }) });
    const draft = h.sendAlert.mock.calls.find(([arg]) => arg.target === "reviewer")?.[0];
    expect(draft.text).toContain("Dos años es mucho tiempo.");
    expect(draft.details).toEqual(expect.arrayContaining(["A Ana le llegaría la petición de llamada:", "Disponibilidad: lunes"]));
    expect(draft.links.map((l: { label: string }) => l.label)).toEqual(["Aprobar o corregir", "Reglas aprendidas", "Abrir el DM"]);
    expect(h.eventCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ kind: "DRAFT", detail: expect.objectContaining({ contexto: ["perder grasa", "desde hace dos años"] }) }) });
  });
});

describe("an account that takes new conversations (SETTER_TAKE_NEW_CONVERSATIONS)", () => {
  const account = { id: "acc1", provider: "ZERNIO", username: "cuenta_n", instagramId: "ig1", workspaceId: "w1", zernioAccountId: "za1", accessToken: "" };

  beforeEach(() => {
    Object.assign(process.env, {
      SETTER_ACCOUNT_USERNAMES: "cuenta_n",
      SETTER_PROMPT__CUENTA_N: "prompt de N",
      SETTER_DRY_RUN__CUENTA_N: "false",
      SETTER_TAKE_NEW_CONVERSATIONS__CUENTA_N: "true",
    });
    h.accountFind.mockResolvedValue(account);
  });

  afterEach(() => {
    for (const key of Object.keys(process.env)) if (key.endsWith("__CUENTA_N")) delete process.env[key];
  });

  it("reads Zernio even without a template phrase, takes a new DM with words and tells the model she started it", async () => {
    h.fetchThread.mockResolvedValue([msg("incoming", "hola! quería información del programa", 2)]);
    h.generateReply.mockResolvedValue({ mensajes: ["¡Hola! Claro, cuéntame qué te gustaría mejorar"], accion: "seguir", motivo: "sigue", fase: "fase 1" });

    await processSetterReply(replyJob);

    // Read once to decide, then again right before each bubble (the owner may have stepped in).
    expect(h.fetchThread).toHaveBeenCalled();
    expect(h.fetchThread.mock.calls[0][0]).toMatchObject({ conversationId: "conv1" });
    expect(h.upsert).toHaveBeenCalledOnce();
    expect(h.stageCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ toStage: "OPEN", reason: "la empezó la persona" }) });
    expect(h.generateReply).toHaveBeenCalledWith(expect.objectContaining({ handover: expect.objectContaining({ source: "contact", keywords: [] }) }));
    expect(h.sendDirectMessage).toHaveBeenCalledOnce();
  });

  it("leaves alone emoji-only messages and conversations someone typed in by hand", async () => {
    h.fetchThread.mockResolvedValue([msg("incoming", "🔥🔥", 2)]);
    await processSetterReply(replyJob);
    h.fetchThread.mockResolvedValue([msg("outgoing", "jaja gracias guapa", 300), msg("incoming", "oye, ¿cómo funciona tu programa?", 2)]);
    await processSetterReply(replyJob);
    h.fetchThread.mockResolvedValue([msg("incoming", "", 2, { hasAttachments: true })]);
    await processSetterReply(replyJob);
    expect(h.upsert).not.toHaveBeenCalled();
    expect(h.generateReply).not.toHaveBeenCalled();
    expect(h.sendAlert).not.toHaveBeenCalled();
  });

  it("keeps telling the model on later replies, and only while the mode is on", async () => {
    const record = { ...h.record, sourceAutomationId: null, createdAt: ago(30), sentTexts: ["¿Qué te gustaría mejorar?"] };
    h.findUnique.mockResolvedValue(record);
    h.fetchThread.mockResolvedValue([
      msg("incoming", "PROTOCOLO", 60),
      msg("outgoing", "¡Aquí tienes la guía!", 59, { sentVia: "api" }),
      msg("incoming", "gracias! una duda", 31),
      msg("outgoing", "¿Qué te gustaría mejorar?", 29, { sentVia: "api" }),
      msg("incoming", "perder grasa", 2),
    ]);
    h.generateReply.mockResolvedValue({ mensajes: ["Te entiendo"], accion: "seguir", motivo: "sigue", fase: "fase 2" });

    await processSetterReply(replyJob);
    expect(h.upsert).not.toHaveBeenCalled();
    expect(h.generateReply.mock.calls[0][0].handover).toMatchObject({ source: "contact" });

    process.env.SETTER_TAKE_NEW_CONVERSATIONS__CUENTA_N = "false";
    await processSetterReply(replyJob);
    expect(h.generateReply.mock.calls[1][0].handover).toBeUndefined();
  });

  it("a template conversation in the same account is still told as the template", async () => {
    process.env.SETTER_TEMPLATE_PHRASE__CUENTA_N = "gracias por seguirme";
    h.findUnique.mockResolvedValue(null);
    h.fetchThread.mockResolvedValue([msg("outgoing", TEMPLATE, 120), msg("incoming", "piloto automático total", 2)]);
    h.generateReply.mockResolvedValue({ mensajes: ["te entiendo"], accion: "seguir", motivo: "sigue", fase: "fase 1" });
    await processSetterReply(replyJob);
    expect(h.stageCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ reason: "plantilla" }) });
    expect(h.generateReply.mock.calls[0][0].handover).toBeUndefined();
  });

  it("keyword campaigns still answer a new conversation first; ownership starts with the record", async () => {
    await expect(setterOwnsConversation({ accountConnectionId: "acc1", participantId: "p1" })).resolves.toBe(false);
    // Also with a template phrase, when Zernio is read: an eligible new DM is not owned yet.
    process.env.SETTER_TEMPLATE_PHRASE__CUENTA_N = "gracias por seguirme";
    h.remembered.mockResolvedValue("conv1");
    h.fetchThread.mockResolvedValue([msg("incoming", "PROTOCOLO", 0)]);
    await expect(setterOwnsConversation({ accountConnectionId: "acc1", participantId: "p1" })).resolves.toBe(false);
    h.findUnique.mockResolvedValue({ id: "sc1" });
    await expect(setterOwnsConversation({ accountConnectionId: "acc1", participantId: "p1" })).resolves.toBe(true);
  });
});

describe("the link a campaign promised (SETTER_RESOURCES)", () => {
  const OPENING = "¡Hola, ana! 🙌 ¿Qué te gustaría mejorar ahora mismo?";
  const GUIDE = "https://guia.example/r/-o7G0Bx-Ww";
  const extra = { programa: "sin_decidir", hueco: null, avisar: null, llamada_reservada: false };
  const handedOver = (overrides: Record<string, unknown> = {}) => ({
    ...h.record,
    stage: "OPEN",
    sourceAutomationId: "cmwxiddh4000008jm4ckda4cd",
    zernioConversationId: "conv1",
    createdAt: ago(30),
    sentTexts: [OPENING],
    ...overrides,
  });
  const sentTexts = () => h.sendDirectMessage.mock.calls.map((c) => c[0].message);
  const thread = () => [msg("outgoing", OPENING, 20, { sentVia: "api" }), msg("incoming", "perder grasa, llevo años igual", 2)];

  beforeEach(() => {
    Object.assign(process.env, {
      SETTER_ACCOUNT_USERNAMES: "cuenta_r",
      SETTER_PROMPT__CUENTA_R: "prompt de R",
      SETTER_DRY_RUN__CUENTA_R: "false",
      SETTER_RESOURCES__CUENTA_R: `cmwxiddh4000008jm4ckda4cd=${GUIDE} otra=https://otra.example`,
    });
    h.accountFind.mockResolvedValue({ id: "acc1", provider: "ZERNIO", username: "cuenta_r", instagramId: "ig1", workspaceId: "w1", zernioAccountId: "za1", accessToken: "" });
    h.automationFind.mockResolvedValue({ keywords: ["PROTOCOLO"] });
    h.findUnique.mockResolvedValue(handedOver());
    h.fetchThread.mockResolvedValue(thread());
  });

  afterEach(() => {
    for (const key of Object.keys(process.env)) if (key.endsWith("__CUENTA_R")) delete process.env[key];
  });

  it("adds it right after the first bubble when the model forgot it", async () => {
    h.generateReply.mockResolvedValue({ ...extra, mensajes: ["Te entiendo 🙌", "¿Desde cuándo te pasa?", "Cuéntame"], accion: "seguir", motivo: "sigue", fase: "fase 2" });
    await processSetterReply(replyJob);
    expect(sentTexts()).toEqual(["Te entiendo 🙌", GUIDE, "¿Desde cuándo te pasa?", "Cuéntame"]);
    expect(h.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ sentTexts: { push: GUIDE } }) }));
    expect(h.eventCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ kind: "REPLY_SENT", detail: expect.objectContaining({ resourceAdded: true }) }) });
  });

  it("also with pedir_hueco and cerrar", async () => {
    for (const accion of ["pedir_hueco", "cerrar"] as const) {
      h.sendDirectMessage.mockClear();
      h.generateReply.mockResolvedValue({ ...extra, mensajes: ["Genial"], accion, motivo: "m", fase: "f", hueco: accion === "pedir_hueco" ? { disponibilidad: "lunes", zona_horaria: "", correo: "" } : null });
      await processSetterReply(replyJob);
      expect(sentTexts()).toEqual(["Genial", GUIDE]);
    }
  });

  it("tells the owner to send it when they step in before it went out", async () => {
    const before = thread();
    h.fetchThread.mockResolvedValueOnce(before).mockResolvedValue([...before, msg("outgoing", "Hola! te escribo yo", 0)]);
    h.generateReply.mockResolvedValue({ ...extra, mensajes: ["Te entiendo 🙌", "¿Desde cuándo te pasa?"], accion: "seguir", motivo: "sigue", fase: "fase 2" });
    await processSetterReply(replyJob);
    expect(h.sendDirectMessage).not.toHaveBeenCalled();
    expect(h.sendAlert).toHaveBeenCalledWith(expect.objectContaining({ target: "owner", text: expect.stringContaining(GUIDE) }));
  });

  it("leaves the reply alone when the model already sent it", async () => {
    h.generateReply.mockResolvedValue({ ...extra, mensajes: ["Te entiendo", `Aquí la tienes 👉 ${GUIDE}`], accion: "seguir", motivo: "sigue", fase: "fase 2" });
    await processSetterReply(replyJob);
    expect(sentTexts()).toEqual(["Te entiendo", `Aquí la tienes 👉 ${GUIDE}`]);
  });

  it("only the first time: once it is in the thread it never goes again", async () => {
    h.findUnique.mockResolvedValue(handedOver({ sentTexts: [OPENING, GUIDE] }));
    h.fetchThread.mockResolvedValue([
      msg("outgoing", OPENING, 60, { sentVia: "api" }),
      msg("incoming", "perder grasa", 50),
      msg("outgoing", GUIDE, 49, { sentVia: "api" }),
      msg("incoming", "gracias!", 2),
    ]);
    h.generateReply.mockResolvedValue({ ...extra, mensajes: ["A ti 🙌", "¿La has podido mirar?"], accion: "seguir", motivo: "sigue", fase: "fase 3" });
    await processSetterReply(replyJob);
    expect(sentTexts()).toEqual(["A ti 🙌", "¿La has podido mirar?"]);
  });

  it("does not send it when the conversation passes to the owner, and tells the owner to send it", async () => {
    h.generateReply.mockResolvedValue({ ...extra, mensajes: ["Esto prefiero verlo contigo en persona."], accion: "pasar_a_humano", motivo: "medicación", fase: "fase 2" });
    await processSetterReply(replyJob);
    // Silent hand-offs: nothing goes out, the owner is told.
    expect(sentTexts()).toEqual([]);
    const alert = h.sendAlert.mock.calls.find(([arg]) => arg.target === "owner")?.[0];
    expect(alert.text).toContain("medicación");
    expect(alert.text).toContain(`todavía no le ha llegado el enlace que prometía la campaña. Mándaselo tú: ${GUIDE}`);

    h.sendAlert.mockClear();
    h.sendDirectMessage.mockClear();
    h.generateReply.mockResolvedValue({ ...extra, mensajes: [], accion: "no_contestar", motivo: "spam", fase: "f" });
    await processSetterReply(replyJob);
    expect(h.sendDirectMessage).not.toHaveBeenCalled();
    expect(h.sendAlert.mock.calls[0][0].text).toContain(GUIDE);
  });

  it("tells the owner when Instagram stops the send before the link went out", async () => {
    h.generateReply.mockResolvedValue({ ...extra, mensajes: ["Te entiendo"], accion: "seguir", motivo: "sigue", fase: "fase 2" });
    h.sendDirectMessage.mockRejectedValue(new ZernioApiError(409));
    await processSetterReply(replyJob);
    expect(h.sendAlert).toHaveBeenCalledWith(expect.objectContaining({ target: "owner", text: expect.stringContaining(GUIDE) }));
  });

  it("changes nothing for a campaign without a link, or a conversation no campaign handed over", async () => {
    h.generateReply.mockResolvedValue({ ...extra, mensajes: ["Te entiendo"], accion: "seguir", motivo: "sigue", fase: "fase 2" });
    h.findUnique.mockResolvedValue(handedOver({ sourceAutomationId: "sin_enlace" }));
    await processSetterReply(replyJob);
    h.findUnique.mockResolvedValue(handedOver({ sourceAutomationId: "toString" }));
    await processSetterReply(replyJob);
    expect(sentTexts()).toEqual(["Te entiendo", "Te entiendo"]);

    h.generateReply.mockResolvedValue({ ...extra, mensajes: ["Te entiendo"], accion: "pasar_a_humano", motivo: "m", fase: "f" });
    await processSetterReply(replyJob);
    expect(h.sendAlert.mock.calls.every(([arg]) => !String(arg.text).includes("prometía la campaña"))).toBe(true);
  });

  it("in dry run the draft carries it too, once", async () => {
    process.env.SETTER_DRY_RUN__CUENTA_R = "true";
    h.generateReply.mockResolvedValue({ ...extra, mensajes: ["Te entiendo 🙌", "¿Desde cuándo?"], accion: "seguir", motivo: "sigue", fase: "fase 2" });
    await processSetterReply(replyJob);
    expect(h.sendDirectMessage).not.toHaveBeenCalled();
    expect(h.eventCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ kind: "DRAFT", detail: expect.objectContaining({ mensajes: ["Te entiendo 🙌", GUIDE, "¿Desde cuándo?"], resourceAdded: true }) }) });
    const draft = h.sendAlert.mock.calls.find(([arg]) => arg.target === "reviewer")?.[0];
    expect(draft.text).toContain(GUIDE);

    // An earlier draft already carried it: the next one does not add it again.
    h.eventCreate.mockClear();
    h.fetchThread.mockResolvedValue([msg("outgoing", OPENING, 20, { sentVia: "api" }), msg("incoming", "perder grasa", 15), msg("incoming", "desde hace dos años", 2)]);
    h.eventFindMany.mockResolvedValue([{ id: "d1", createdAt: ago(14), detail: { mensajes: ["Te entiendo 🙌", GUIDE, "¿Desde cuándo?"] } }]);
    h.generateReply.mockResolvedValue({ ...extra, mensajes: ["Dos años es mucho"], accion: "seguir", motivo: "sigue", fase: "fase 3" });
    await processSetterReply(replyJob);
    expect(h.eventCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ kind: "DRAFT", detail: expect.objectContaining({ mensajes: ["Dos años es mucho"] }) }) });
  });

  it("in dry run a hand-off draft tells the reviewer the owner would be asked to send it", async () => {
    process.env.SETTER_DRY_RUN__CUENTA_R = "true";
    h.generateReply.mockResolvedValue({ ...extra, mensajes: ["Esto lo vemos en persona."], accion: "pasar_a_humano", motivo: "medicación", fase: "fase 2" });
    await processSetterReply(replyJob);
    const draft = h.sendAlert.mock.calls.find(([arg]) => arg.target === "reviewer")?.[0];
    expect(draft.text).not.toContain(GUIDE);
    expect(draft.details).toEqual(expect.arrayContaining([expect.stringContaining(GUIDE)]));
  });
});
