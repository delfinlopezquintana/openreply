import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Job } from "bullmq";
import type { ThreadMessage } from "@/lib/setter/thread";

const h = vi.hoisted(() => {
  const record = {
    id: "sc1", instagramAccountId: "acc1", participantId: "p1", participantUsername: "ana", zernioConversationId: "conv1", status: "ACTIVE", phase: null,
    statusReason: null, sentMessageIds: [] as string[], sentTexts: [] as string[], linkSent: false, turns: 0, lastIncomingAt: null, lastReplyAt: null,
    reminderSentAt: null as Date | null, createdAt: new Date(), updatedAt: new Date(),
  };
  return {
    record, findUnique: vi.fn(), upsert: vi.fn(), update: vi.fn(), eventCreate: vi.fn(), accountFind: vi.fn(), automationFind: vi.fn(), fetchThread: vi.fn(),
    generateReply: vi.fn(), sendDirectMessage: vi.fn(), sendAlert: vi.fn(), queueAdd: vi.fn(), getJob: vi.fn(), remembered: vi.fn(), eventFindMany: vi.fn(),
    stageCreate: vi.fn(), lessonFindMany: vi.fn(),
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

import { processSetterReply } from "@/lib/setter/worker";
import { registerV2Runtime, type V2Runtime } from "@/lib/setter/engine/shadow";

const TEMPLATE = "hola! 🙂 gracias por seguirme… ¿qué te trajo por aquí?";
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);
let seq = 0;
const msg = (direction: ThreadMessage["direction"], text: string, minutes: number): ThreadMessage => ({ id: `m${++seq}`, direction, text, createdAt: ago(minutes), sentVia: null, hasAttachments: false });
const job = { id: "job1", data: { accountConnectionId: "acc1", instagramAccountId: "ig1", participantId: "p1", participantUsername: "ana", zernioConversationId: "conv1" } } as unknown as Job<never>;

function runtime(engine: "LEGACY" | "SHADOW" | "V2"): V2Runtime {
  return {
    engineFor: vi.fn().mockResolvedValue(engine),
    processReply: vi.fn().mockResolvedValue(undefined),
    processShadow: vi.fn(),
    processFollowUp: vi.fn(),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(process.env, {
    SETTER_ENABLED: "true", SETTER_ACCOUNT_USERNAMES: "cuenta_prueba", SETTER_PROMPT: "prompt de prueba", SETTER_TEMPLATE_PHRASE: "gracias por seguirme",
    SETTER_DRY_RUN: "false", SETTER_BUBBLE_DELAY_MS: "0",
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
  h.fetchThread.mockResolvedValue([msg("outgoing", TEMPLATE, 120), msg("incoming", "piloto automático total", 2)]);
  h.generateReply.mockResolvedValue({ mensajes: ["te entiendo 🤍"], accion: "seguir", motivo: "sigue", fase: "fase 1" });
});

afterEach(() => {
  delete process.env.SETTER_V2_ENABLED;
  registerV2Runtime(null);
});

describe("legacy worker hooks for setter v2", () => {
  it("with the flag off the v2 runtime is never consulted and legacy answers", async () => {
    const rt = runtime("V2");
    registerV2Runtime(rt);
    await processSetterReply(job);
    expect(rt.engineFor).not.toHaveBeenCalled();
    expect(h.sendDirectMessage).toHaveBeenCalledOnce();
    expect(h.queueAdd.mock.calls.some(([name]) => String(name).startsWith("setter-shadow"))).toBe(false);
  });

  it("with the flag on but no runtime registered, legacy answers as before", async () => {
    process.env.SETTER_V2_ENABLED = "true";
    await processSetterReply(job);
    expect(h.sendDirectMessage).toHaveBeenCalledOnce();
  });

  it("a V2 conversation is handed to the v2 runtime before legacy touches anything", async () => {
    process.env.SETTER_V2_ENABLED = "true";
    const rt = runtime("V2");
    registerV2Runtime(rt);
    await processSetterReply(job);
    expect(rt.processReply).toHaveBeenCalledWith(job);
    expect(h.accountFind).not.toHaveBeenCalled();
    expect(h.fetchThread).not.toHaveBeenCalled();
    expect(h.sendDirectMessage).not.toHaveBeenCalled();
  });

  it("a SHADOW account is answered by legacy and also queues a shadow job with the thread", async () => {
    process.env.SETTER_V2_ENABLED = "true";
    registerV2Runtime(runtime("SHADOW"));
    await processSetterReply(job);
    expect(h.sendDirectMessage).toHaveBeenCalledOnce();
    const shadow = h.queueAdd.mock.calls.find(([name]) => name === "setter-shadow");
    expect(shadow).toBeTruthy();
    expect(shadow![1]).toMatchObject({ accountConnectionId: "acc1", instagramAccountId: "ig1", participantId: "p1" });
    expect(shadow![1].threadSnapshot).toHaveLength(2);
  });

  it("a failing shadow queue never affects the legacy reply", async () => {
    process.env.SETTER_V2_ENABLED = "true";
    registerV2Runtime(runtime("SHADOW"));
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    h.queueAdd.mockImplementation(async (name: string) => {
      if (name === "setter-shadow") throw new Error("redis down");
    });
    await processSetterReply(job);
    expect(h.sendDirectMessage).toHaveBeenCalledOnce();
    spy.mockRestore();
  });

  it("a LEGACY account is not shadowed", async () => {
    process.env.SETTER_V2_ENABLED = "true";
    registerV2Runtime(runtime("LEGACY"));
    await processSetterReply(job);
    expect(h.queueAdd.mock.calls.some(([name]) => name === "setter-shadow")).toBe(false);
  });
});
