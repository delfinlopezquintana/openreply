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
  };
});

vi.mock("@/lib/db/client", () => ({
  prisma: {
    setterConversation: { findUnique: h.findUnique, upsert: h.upsert, update: h.update },
    setterEvent: { create: h.eventCreate },
    instagramAccount: { findUnique: h.accountFind },
    automation: { findUnique: h.automationFind },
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
  h.eventCreate.mockResolvedValue({});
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
